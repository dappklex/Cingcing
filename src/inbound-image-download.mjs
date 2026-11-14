// Controlled injected operations only; no SDK client, network fallback, or retry.
import { fixedImageError } from "./inbound-image-store.mjs";
import {
  validateInboundImage,
  inspectImageHeaders,
} from "./inbound-image-validation.mjs";
const error = (code) => fixedImageError(code);
const defer = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
};
const immediate = () => new Promise((resolve) => setImmediate(resolve));
const stable = (v) =>
  Array.isArray(v)
    ? `[${v.map(stable).join(",")}]`
    : v !== null && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => JSON.stringify(k) + ":" + stable(v[k]))
          .join(",")}}`
      : JSON.stringify(v);
function remoteManifest(response, binding) {
  const items = response?.data?.items;
  if (
    (response?.code !== undefined && response.code !== 0) ||
    !Array.isArray(items) ||
    items.length !== 1
  )
    throw error("DOWNLOAD_FAILED");
  const item = items[0],
    c = binding.canonical;
  if (
    item?.message_id !== c.messageId ||
    item.chat_id !== c.chatId ||
    (item.chat_type !== undefined && item.chat_type !== c.chatType) ||
    item.deleted ||
    item.sender?.sender_type !== "user" ||
    item.sender?.id_type !== "open_id" ||
    item.sender.id !== c.actorId ||
    item.msg_type !== c.messageType ||
    typeof item.body?.content !== "string" ||
    Buffer.byteLength(item.body.content) > 65536
  )
    throw error("SOURCE_UNAVAILABLE");
  let body;
  try {
    body = JSON.parse(item.body.content);
  } catch {
    throw error("SOURCE_UNAVAILABLE");
  }
  const keys = [],
    parts = [];
  if (c.messageType === "image") {
    if (
      !body ||
      Object.keys(body).join(",") !== "image_key" ||
      typeof body.image_key !== "string"
    )
      throw error("SOURCE_UNAVAILABLE");
    keys.push(body.image_key);
    parts.push({ type: "image", index: 0 });
  } else {
    if (
      !body ||
      Object.keys(body).some((k) => !["title", "content"].includes(k)) ||
      !Array.isArray(body.content) ||
      body.content.length > 128
    )
      throw error("SOURCE_UNAVAILABLE");
    if (body.title) {
      if (typeof body.title !== "string") throw error("SOURCE_UNAVAILABLE");
      parts.push({ type: "text", role: "title", text: body.title });
    }
    for (const [i, row] of body.content.entries()) {
      if (!Array.isArray(row) || row.length > 128)
        throw error("SOURCE_UNAVAILABLE");
      if (i || parts.length) parts.push({ type: "break" });
      for (const node of row) {
        if (
          node?.tag === "text" &&
          typeof node.text === "string" &&
          Object.keys(node).every((k) =>
            ["tag", "text", "style", "un_escape"].includes(k),
          )
        )
          parts.push({ type: "text", text: node.text });
        else if (
          node?.tag === "img" &&
          typeof node.image_key === "string" &&
          Object.keys(node).every((k) =>
            [
              "tag",
              "image_key",
              "width",
              "height",
              "origin_width",
              "origin_height",
            ].includes(k),
          )
        ) {
          parts.push({ type: "image", index: keys.length });
          keys.push(node.image_key);
        } else throw error("SOURCE_UNAVAILABLE");
      }
    }
  }
  if (
    stable(parts) !== stable(c.parts) ||
    keys.length > 4 ||
    keys.some(
      (k) => !k.trim() || Buffer.byteLength(k) > 512 || !k.isWellFormed(),
    )
  )
    throw error("SOURCE_UNAVAILABLE");
  return keys.map((key, index) => ({ index, key }));
}
export function createImageDownload({
  transportFor,
  decoder,
  cache,
  catalog,
  clock,
} = {}) {
  if (
    typeof transportFor !== "function" ||
    !decoder ||
    typeof decoder.normalize !== "function" ||
    !cache ||
    !catalog ||
    typeof clock?.setTimeout !== "function" ||
    typeof clock?.clearTimeout !== "function"
  )
    throw error("CAPABILITY_UNAVAILABLE");
  const limits = catalog.limits,
    jobs = new Map();
  let closed = false;
  const now = () => catalog.tick();
  const safe = (e, fallback = "DOWNLOAD_FAILED") =>
    error(
      [
        "INVALID_INPUT",
        "SOURCE_UNAVAILABLE",
        "CONTEXT_CHANGED",
        "CAPACITY_EXCEEDED",
        "UNSUPPORTED_IMAGE",
        "DOWNLOAD_FAILED",
        "DECODE_FAILED",
        "DEADLINE_EXCEEDED",
        "TRANSPORT_UNCONFIRMED",
        "CLEANUP_UNCONFIRMED",
        "STORAGE_UNAVAILABLE",
        "OUTCOME_UNKNOWN",
      ].includes(e?.code)
        ? e.code
        : fallback,
    );
  const clear = (job) => {
    clock.clearTimeout(job.timer);
    clock.clearTimeout(job.idle);
    job.signal?.removeEventListener("abort", job.onAbort);
  };
  function uncertain(job) {
    return job.ops.some((op) => !op.closed && op.kind === "transport")
      ? "TRANSPORT_UNCONFIRMED"
      : "CLEANUP_UNCONFIRMED";
  }
  function release(job) {
    if (!job.released) {
      job.released = true;
      catalog.releaseCleanup(job.hold);
      clear(job);
      pump();
    }
  }
  function cancel(job, code) {
    if (job.done) return;
    job.error ??= error(code);
    job.controller.abort();
    job.stream?.destroy();
    job.interrupt.reject(job.error);
    for (const state of job.ops)
      if (!state.closed)
        try {
          state.operation.abort();
        } catch {}
    void failure(job);
  }
  async function failure(job) {
    if (job.cleaning || job.done) return job.cleanupPromise;
    job.cleaning = true;
    const cleanupDone = defer();
    job.cleanupPromise = cleanupDone.promise;
    try {
      await immediate();
      if (job.ops.some((op) => !op.closed) || !job.pipelineFinished) {
        const code = uncertain(job);
        try {
          catalog.cacheUpdate(job.ref, { phase: "uncertain", code });
        } catch {}
        job.public.reject(error(code));
        job.cleaning = false;
        return;
      }
      try {
        await cache.cleanup(job.ref, job.error?.code ?? "DOWNLOAD_FAILED");
        job.done = true;
        release(job);
        job.public.reject(job.error ?? error("DOWNLOAD_FAILED"));
      } catch {
        job.public.reject(error("CLEANUP_UNCONFIRMED"));
        job.cleaning = false;
      }
    } finally {
      cleanupDone.resolve();
    }
  }
  async function operation(job, kind, make, timeoutMs, openStream = false) {
    check(job);
    const phaseDeadline = timeoutMs
      ? Math.min(job.deadlineAt, now() + timeoutMs)
      : job.deadlineAt;
    // Starting an adapter may already own resources even if it throws before
    // returning its receipt. Retain an unknown operation in that case.
    const state = { operation: null, kind, closed: false };
    job.ops.push(state);
    let op;
    try {
      op = make();
    } catch (e) {
      throw safe(e, kind === "decoder" ? "DECODE_FAILED" : "DOWNLOAD_FAILED");
    }
    state.operation = op;
    if (op?.result && typeof op.result.then === "function")
      op.result.then(
        (value) => {
          if (job.error && value?.getReadableStream)
            try {
              value.getReadableStream().destroy();
            } catch {}
        },
        () => {},
      );
    if (
      !op ||
      !op.result ||
      typeof op.result.then !== "function" ||
      !op.settled ||
      typeof op.settled.then !== "function" ||
      typeof op.abort !== "function"
    )
      throw error("CLEANUP_UNCONFIRMED");
    const receipt = op.settled.then((value) => {
      if (value?.closed === true) {
        state.closed = true;
        if (job.error) void failure(job);
        return;
      }
      throw error("CLEANUP_UNCONFIRMED");
    });
    state.receipt = receipt;
    receipt.catch(() => {});
    let timer;
    const checkPhase = () => {
      check(job);
      if (now() >= phaseDeadline) {
        cancel(job, "DEADLINE_EXCEEDED");
        throw job.error;
      }
    };
    if (job.error)
      try {
        op.abort();
      } catch {}
    if (timeoutMs)
      timer = clock.setTimeout(
        () => cancel(job, "DEADLINE_EXCEEDED"),
        Math.max(0, phaseDeadline - now()),
      );
    try {
      checkPhase();
      const result = await Promise.race([op.result, job.interrupt.promise]);
      checkPhase();
      if (!openStream) {
        await Promise.race([receipt, job.interrupt.promise]);
        checkPhase();
      }
      return result;
    } catch (e) {
      throw safe(e, kind === "decoder" ? "DECODE_FAILED" : "DOWNLOAD_FAILED");
    } finally {
      clock.clearTimeout(timer);
    }
  }
  function check(job) {
    if (closed || job.error) throw job.error ?? error("CONTEXT_CHANGED");
    if (now() >= job.deadlineAt) {
      cancel(job, "DEADLINE_EXCEEDED");
      throw job.error;
    }
    job.check();
  }
  async function execute(job) {
    try {
      check(job);
      const transport = transportFor(job.binding.exactConnection);
      if (
        typeof transport?.messageGet !== "function" ||
        typeof transport?.resourceGet !== "function"
      )
        throw error("CAPABILITY_UNAVAILABLE");
      const options = {
        signal: job.controller.signal,
        deadlineAt: job.deadlineAt,
        beforeRequest: () => check(job),
      };
      const response = await operation(job, "transport", () =>
        transport.messageGet(
          {
            path: { message_id: job.binding.canonical.messageId },
            params: { user_id_type: "open_id" },
          },
          options,
        ),
      );
      check(job);
      const manifest = remoteManifest(response, job.binding);
      if (!job.binding.verifyManifest(manifest))
        throw error("SOURCE_UNAVAILABLE");
      const key = manifest[job.binding.imageIndex]?.key;
      if (!key) throw error("SOURCE_UNAVAILABLE");
      const resource = await operation(
        job,
        "transport",
        () =>
          transport.resourceGet(
            {
              path: {
                message_id: job.binding.canonical.messageId,
                file_key: key,
              },
              params: { type: "image" },
            },
            options,
          ),
        undefined,
        true,
      );
      check(job);
      const stream = resource.getReadableStream();
      job.stream = stream;
      const stop = () => stream.destroy();
      job.controller.signal.addEventListener("abort", stop, { once: true });
      try {
        inspectImageHeaders(resource.headers, limits);
        check(job);
        const idle = () => {
          clock.clearTimeout(job.idle);
          job.idle = clock.setTimeout(
            () => cancel(job, "DEADLINE_EXCEEDED"),
            limits.idleMs,
          );
        };
        idle();
        const stage = await cache.stage({ ref: job.ref }, () => check(job));
        check(job);
        let prefix = Buffer.alloc(0);
        for await (const value of stream) {
          check(job);
          idle();
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          if (prefix.length < 8) {
            prefix = Buffer.concat([
              prefix,
              chunk.subarray(0, 8 - prefix.length),
            ]);
            if (
              prefix.length >= 8 &&
              !prefix.equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
              !(prefix[0] === 255 && prefix[1] === 216 && prefix[2] === 255)
            )
              throw error("UNSUPPORTED_IMAGE");
          }
          await stage.write(chunk);
          check(job);
        }
        clock.clearTimeout(job.idle);
        stage.finishRaw();
        check(job);
        // A stream result is not a cleanup receipt. Wait for the actual close too.
        await Promise.race([
          Promise.all(
            job.ops.filter((o) => o.kind === "transport").map((o) => o.receipt),
          ),
          job.interrupt.promise,
        ]);
        check(job);
        const image = await stage.output("image");
        check(job);
        const raw = stage.get("raw");
        const imageMeta = await validateInboundImage({
          headers: resource.headers,
          inputFd: raw.fh.fd,
          outputFd: image.fh.fd,
          byteCount: raw.bytes,
          decoder,
          checkCurrent: () => check(job),
          runOperation: (kind, make, ms) => operation(job, kind, make, ms),
          limits,
          signal: job.controller.signal,
        });
        check(job);
        await stage.drop("raw");
        check(job); // physical close+unlink before third rendition
        const tool = await stage.output("tool");
        check(job);
        const toolMeta = await validateInboundImage({
          headers: { "content-type": imageMeta.mimeType },
          inputFd: image.fh.fd,
          outputFd: tool.fh.fd,
          byteCount: imageMeta.bytes,
          decoder,
          checkCurrent: () => check(job),
          runOperation: (kind, make, ms) => operation(job, kind, make, ms),
          limits,
          signal: job.controller.signal,
          mode: "tool",
        });
        check(job);
        await cache.commit(
          { ref: job.ref },
          { image: imageMeta, tool: toolMeta },
          () => check(job),
        );
        check(job);
      } finally {
        job.controller.signal.removeEventListener("abort", stop);
      }
      job.done = true;
      job.pipelineFinished = true;
      release(job);
      job.public.resolve(Object.freeze({ state: "ready" }));
    } catch (e) {
      job.error ??= safe(e);
      job.controller.abort();
      job.stream?.destroy();
      for (const op of job.ops)
        if (!op.closed)
          try {
            op.operation.abort();
          } catch {}
    } finally {
      job.pipelineFinished = true;
      if (!job.done) void failure(job);
    }
  }
  function pump() {
    if (closed) return;
    for (const job of jobs.values())
      if (!job.started && !job.error && !job.done) {
        try {
          check(job);
          if (!catalog.cacheActivate(job.ref)) continue;
          job.started = true;
          job.pipelineFinished = false;
          void execute(job);
        } catch (e) {
          job.error = safe(e);
          job.pipelineFinished = true;
          void failure(job);
        }
      }
  }
  return Object.freeze({
    run(binding, checkCurrent, { signal } = {}) {
      if (closed) return Promise.reject(error("CONTEXT_CHANGED"));
      const ref = binding.mediaRef,
        existing = jobs.get(ref);
      if (existing) {
        if (existing.done && !existing.error) {
          const cached = catalog.cacheJob(ref);
          if (
            !cached?.sourceAvailable ||
            now() >= cached.expiresAt ||
            cached.phase !== "ready"
          )
            return Promise.reject(error("IMAGE_UNAVAILABLE"));
        }
        return existing.public.promise;
      }
      checkCurrent();
      const old = catalog.cacheJob(ref);
      if (old) {
        if (
          old.currentBoot &&
          old.sourceAvailable &&
          old.phase === "ready" &&
          now() < old.expiresAt
        )
          return Promise.resolve({ state: "ready" });
        return Promise.reject(error(old.code ?? "SOURCE_UNAVAILABLE"));
      }
      const deadlineAt = now() + limits.downloadMs;
      catalog.cacheReserve(ref, {
        bytes: 2 * limits.maxImageBytes + limits.maxToolBytes,
        deadlineAt,
      });
      const job = {
        ref,
        binding,
        check: checkCurrent,
        deadlineAt,
        signal,
        controller: new AbortController(),
        public: defer(),
        interrupt: defer(),
        ops: [],
        pipelineFinished: true,
        started: false,
        done: false,
        cleaning: false,
        released: false,
        error: null,
        hold: catalog.holdCleanup(),
      };
      jobs.set(ref, job);
      job.onAbort = () => cancel(job, "CONTEXT_CHANGED");
      if (signal?.aborted) job.onAbort();
      else signal?.addEventListener("abort", job.onAbort, { once: true });
      job.timer = clock.setTimeout(
        () => cancel(job, "DEADLINE_EXCEEDED"),
        Math.max(0, deadlineAt - now()),
      );
      pump();
      return job.public.promise;
    },
    invalidate(ref) {
      const job = jobs.get(ref);
      if (job && !job.done) cancel(job, "CONTEXT_CHANGED");
    },
    async drainCleanup() {
      await Promise.all([...jobs.values()].map((job) => job.cleanupPromise));
    },
    async close() {
      closed = true;
      for (const job of jobs.values())
        if (!job.done) cancel(job, "CONTEXT_CHANGED");
      await immediate();
      for (const job of jobs.values())
        if (
          !job.done &&
          job.pipelineFinished &&
          job.ops.every((op) => op.closed)
        )
          void failure(job);
      if ([...jobs.values()].some((job) => !job.released))
        throw error("CLEANUP_UNCONFIRMED");
    },
  });
}
