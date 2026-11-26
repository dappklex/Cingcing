import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Store, createProject } from "../../src/core.mjs";
import { createAuthorityTracker } from "../../src/authority-tracker.mjs";
import { openInboundImageCatalog } from "../../src/inbound-image-store.mjs";
import { createInboundImageService } from "../../src/inbound-image-service.mjs";

export function fakeClock() {
  let mono = 1000,
    wall = 1800000000000,
    serial = 0;
  const timers = new Map();
  return {
    now: () => mono,
    wallNow: () => wall,
    setTimeout(fn, ms) {
      const key = ++serial;
      timers.set(key, { at: mono + ms, fn });
      return key;
    },
    clearTimeout(key) {
      timers.delete(key);
    },
    advance(ms) {
      const end = mono + ms;
      for (;;) {
        const next = [...timers]
          .filter(([, v]) => v.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        wall += next[1].at - mono;
        mono = next[1].at;
        next[1].fn();
      }
      wall += end - mono;
      mono = end;
    },
    rollback(ms) {
      mono -= ms;
    },
    wallRollback(ms) {
      wall -= ms;
    },
  };
}
export function fakeRouting(initial) {
  let epoch = Symbol(),
    current = Object.freeze({ ...initial }),
    closed = false;
  const proofs = new WeakMap(),
    callers = new WeakMap(),
    listeners = new Set();
  const bad = () => {
    throw Error("private routing failure must not escape");
  };
  return {
    capture(route = current) {
      const p = Object.freeze({});
      proofs.set(p, { epoch, route: Object.freeze({ ...route }) });
      return p;
    },
    assertCurrent(p) {
      const v = proofs.get(p);
      if (closed || !v || v.epoch !== epoch) bad();
      return v.route;
    },
    newCaller(route = current) {
      const caller = Object.freeze({});
      callers.set(caller, { epoch, route: Object.freeze({ ...route }) });
      return caller;
    },
    assertCaller(caller, proof) {
      const actual = callers.get(caller),
        expected = proofs.get(proof);
      if (
        closed ||
        !actual ||
        !expected ||
        actual.epoch !== epoch ||
        expected.epoch !== epoch ||
        Object.keys(expected.route).some(
          (k) => actual.route[k] !== expected.route[k],
        )
      )
        bad();
    },
    subscribeInvalidated(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    change(patch = {}) {
      current = Object.freeze({ ...current, ...patch });
      epoch = Symbol();
      for (const fn of listeners) fn();
    },
    close() {
      closed = true;
      for (const fn of listeners) fn();
    },
  };
}
export function canonicalImage(overrides = {}) {
  return {
    eventId: "ev-1",
    messageId: "om-1",
    chatId: "chat-private",
    chatType: "p2p",
    actorId: "owner",
    senderType: "user",
    source: "feishu",
    mentionedBot: false,
    mentions: [],
    messageType: "image",
    parts: [{ type: "image", index: 0 }],
    ...overrides,
  };
}
export function privateManifest(keys = ["secret-resource-key"]) {
  return keys.map((key, index) => ({ index, key }));
}
export function rowFor(canonical, id = randomUUID()) {
  const source = Object.fromEntries(
    [
      "eventId",
      "messageId",
      "chatId",
      "chatType",
      "actorId",
      "senderType",
      "source",
      "mentionedBot",
      "parentId",
      "rootId",
      "threadId",
    ]
      .filter((k) => canonical[k] !== undefined)
      .map((k) => [k, canonical[k]]),
  );
  return {
    id,
    projectId: "p",
    direction: "inbound",
    kind: "inbound-media",
    status: "unsupported",
    text: "fixture media not delivered",
    mediaSummary: {
      status: "unsupported",
      messageType: canonical.messageType,
      imageCount: canonical.parts.filter((p) => p.type === "image").length,
      unsupportedCount: canonical.parts.filter((p) => p.type === "unsupported")
        .length,
      partTypes: canonical.parts.map((p) =>
        p.type === "unsupported" ? p.kind : p.type,
      ),
    },
    source,
    createdAt: 1800000000000,
  };
}
export async function imageFixture(
  t,
  { limits, faults, pipeline = false, cacheFaults } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "cingcing-image-a1-"));
  const store = new Store(join(directory, "state.json"));
  await store.load();
  await store.transact((s) =>
    s.projects.push(
      createProject(
        {
          id: "p",
          name: "Fixture",
          workspacePath: directory,
          worktreeId: "w",
          terminalHandle: "t",
          appId: "app",
          ownerId: "owner",
          brand: "feishu",
          bindingRevision: 1,
          allowedChatIds: ["group"],
          defaultTarget: "target",
          targets: [{ id: "target" }],
        },
        1800000000000,
      ),
    ),
  );
  const authority = createAuthorityTracker(store),
    clock = fakeClock();
  const routing = fakeRouting({
    projectId: "p",
    audienceId: "private:chat-private",
    targetId: "target",
    bindingRevision: 1,
    agentId: "agent",
    sessionId: "session",
    sessionGeneration: 1,
  });
  // Match FeishuConnection: app identity lives in options, no top-level brand.
  let connection = { options: { appId: "app" } },
    route = routing.capture();
  const catalogDirectory = join(directory, "media");
  let catalog,
    service,
    cache,
    download,
    cacheWritesCompleted = 0;
  const cacheWriteWaiters = new Map();
  const tools = new Set();
  const extraConnections = new Map();
  const transport = pipeline ? fakeImageTransport() : null,
    decoder = pipeline ? fakeImageDecoder() : null;
  async function reopen() {
    catalog = await openInboundImageCatalog({
      directory: catalogDirectory,
      clock,
      limits,
      faults,
    });
    if (pipeline) {
      const { createInboundImageCache } = await import(
        "../../src/inbound-image-cache.mjs"
      );
      const { createImageDownload } = await import(
        "../../src/inbound-image-download.mjs"
      );
      cache = await createInboundImageCache({
        directory: join(catalogDirectory, "cache"),
        catalog,
        clock,
        faults: cacheFaults,
      });
      // Fixture-only receipt observer, after the real stage.write await. Header
      // delivery/event-loop flushing cannot establish this physical I/O phase.
      const stageCache = cache;
      const downloadCache = Object.freeze({
        ...stageCache,
        async stage(...args) {
          const stage = await stageCache.stage(...args);
          return Object.freeze({
            ...stage,
            async write(...args) {
              await stage.write(...args);
              cacheWritesCompleted++;
              for (const [count, waiter] of cacheWriteWaiters)
                if (count <= cacheWritesCompleted) {
                  cacheWriteWaiters.delete(count);
                  waiter.resolve();
                }
            },
          });
        },
      });
      download = createImageDownload({
        transportFor: () => transport.forConnection(),
        decoder,
        cache: downloadCache,
        catalog,
        clock,
      });
    }
    service = createInboundImageService({
      store,
      authority,
      routingAuthority: routing,
      connectionFor: (id) =>
        id === "p" ? connection : extraConnections.get(id),
      catalog,
      clock,
      download,
      cache,
    });
  }
  await reopen();
  const f = {
    directory,
    catalogDirectory,
    transport,
    decoder,
    get cache() {
      return cache;
    },
    get download() {
      return download;
    },
    get cacheWritesCompleted() {
      return cacheWritesCompleted;
    },
    waitForCacheWrites(count) {
      if (!Number.isSafeInteger(count) || count < 1)
        throw Error("invalid fixture receipt count");
      if (cacheWritesCompleted >= count) return Promise.resolve();
      if (!cacheWriteWaiters.has(count))
        cacheWriteWaiters.set(count, deferred());
      return cacheWriteWaiters.get(count).promise;
    },
    async drain() {
      // Yield JS turns and join cleanup/GC already requested, not execution or
      // open/write actors. Release any intentionally held cleanup before joining.
      await flushImageTasks();
      await download?.drainCleanup();
      await cache?.drainGc();
    },
    store,
    authority,
    routing,
    clock,
    get route() {
      return route;
    },
    get caller() {
      return routing.newCaller(routing.assertCurrent(route));
    },
    newCaller(patch = {}, proof = route) {
      return routing.newCaller({ ...routing.assertCurrent(proof), ...patch });
    },
    issueGrant({ refs, route: proof = route, ttlMs = 60000 } = {}) {
      return service.issueReadGrant({
        ...routing.assertCurrent(proof),
        routingProof: proof,
        mediaRefs: refs,
        expiresAt: clock.now() + ttlMs,
      });
    },
    async receiveReady(overrides = {}) {
      const r = await f.receive(canonicalImage(overrides));
      for (const ref of r.mediaRefs) await service.ensure({ mediaRef: ref });
      return r;
    },
    async connectTool({ grant, caller = f.caller, beforePublish } = {}) {
      const { Client } = await import(
        "@modelcontextprotocol/sdk/client/index.js"
      );
      const { InMemoryTransport } = await import(
        "@modelcontextprotocol/sdk/inMemory.js"
      );
      const { createInboundImageMcp, bindInboundImageTransport } = await import(
        "../../src/inbound-image-tools.mjs"
      );
      const host = createInboundImageMcp({
        service,
        grant,
        callerProof: caller,
      });
      const client = new Client({ name: "image-fixture", version: "1" });
      const [serverTransport, clientTransport] =
        InMemoryTransport.createLinkedPair();
      const wrapped = bindInboundImageTransport(host.server, serverTransport, {
        beforePublish,
      });
      await host.server.connect(wrapped);
      await client.connect(clientTransport);
      const tool = {
        ...host,
        client,
        serverTransport,
        clientTransport,
        wrapped,
        async close() {
          await host.close();
          await client.close();
          tools.delete(tool);
        },
      };
      tools.add(tool);
      return tool;
    },
    get connection() {
      return connection;
    },
    setConnection(current) {
      connection = current;
    },
    get catalog() {
      return catalog;
    },
    get service() {
      return service;
    },
    capture(
      canonical = canonicalImage(),
      manifest = privateManifest(),
      proof = route,
    ) {
      transport?.setRemote(canonical, manifest);
      return service.captureReceive({
        projectId: "p",
        canonical,
        privateManifest: manifest,
        routingProof: proof,
      });
    },
    async commit(canonical = canonicalImage(), patch = {}) {
      const row = { ...rowFor(canonical), ...patch };
      await store.transact((s) => {
        s.events.push({
          id: `p:${canonical.eventId}`,
          projectId: "p",
          createdAt: 1800000000000,
        });
        s.messages.push(row);
      });
      return row;
    },
    observe(witness, row) {
      return service.observe({
        projectId: "p",
        localInboundId: row.id,
        witness,
      });
    },
    async addProject(id) {
      const base = store.snapshot().projects[0];
      await store.transact((s) =>
        s.projects.push(
          createProject({ ...base, id, appId: `app-${id}` }, clock.wallNow()),
        ),
      );
      extraConnections.set(id, { options: { appId: `app-${id}` } });
      return routing.capture({
        projectId: id,
        audienceId: "private:chat-private",
        targetId: "target",
        bindingRevision: 1,
        agentId: `agent-${id}`,
        sessionId: `session-${id}`,
        sessionGeneration: 1,
      });
    },
    async receiveInProject(projectId, proof, canonical) {
      const manifest = privateManifest();
      transport.setRemote(canonical, manifest);
      const witness = service.captureReceive({
        projectId,
        canonical,
        privateManifest: manifest,
        routingProof: proof,
      });
      const row = { ...rowFor(canonical), projectId };
      await store.transact((s) => s.messages.push(row));
      return {
        ...(await service.observe({
          projectId,
          localInboundId: row.id,
          witness,
        })),
        row,
        witness,
      };
    },
    async receive(canonical = canonicalImage(), manifest = privateManifest()) {
      const witness = f.capture(canonical, manifest);
      const row = await f.commit(canonical);
      return { ...(await f.observe(witness, row)), witness, row };
    },
    mutate(fn) {
      return store.transact(fn);
    },
    replaceConnection(appId = "app") {
      const original = connection;
      connection = { options: { appId } };
      return () => {
        connection = original;
      };
    },
    reRoute(patch) {
      routing.change(patch);
      route = routing.capture();
      return route;
    },
    async restart() {
      await service.close();
      await cache?.close();
      catalog.close();
      await reopen();
    },
    async containsPrivateMarker(marker) {
      for (const file of await readdir(catalogDirectory)) {
        if (file === "cache") continue;
        if (
          (await readFile(join(catalogDirectory, file))).includes(
            Buffer.from(marker),
          )
        )
          return true;
      }
      return false;
    },
  };
  t.after(async () => {
    for (const tool of tools) await tool.close();
    transport?.confirmClosed();
    decoder?.confirmClosed();
    await flushImageTasks();
    await download?.drainCleanup();
    await cache?.drainGc();
    await service.close();
    await cache?.close();
    catalog.close();
    authority.close();
    routing.close();
    await rm(directory, { recursive: true, force: true });
  });
  return f;
}

// Static synthetic one-pixel fixtures; decoder below is explicitly not a codec.
export const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQMgkDAAD4AJ3MaiF4AAAAAElFTkSuQmCC",
  "base64",
);
export const JPEG_BYTES = Buffer.from(
  "/9j/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD8t6KKK/XD8vP/2Q==",
  "base64",
);
export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
export async function flushImageTasks() {
  for (let i = 0; i < 8; i++)
    await new Promise((resolve) => setImmediate(resolve));
}
function controls() {
  const gates = new Map(),
    reached = new Map();
  return {
    pause(phase) {
      gates.set(phase, deferred());
    },
    resume(phase) {
      gates.get(phase)?.resolve();
      gates.delete(phase);
    },
    waitUntil(phase) {
      if (!reached.has(phase)) reached.set(phase, deferred());
      return reached.get(phase).promise;
    },
    async at(phase) {
      if (!reached.has(phase)) reached.set(phase, deferred());
      reached.get(phase).resolve();
      await gates.get(phase)?.promise;
    },
    release() {
      for (const g of gates.values()) g.resolve();
      gates.clear();
    },
  };
}
export function fakeImageTransport() {
  const control = controls(),
    options = {},
    requests = [],
    remotes = new Map(),
    ops = new Set();
  let abortCalls = 0;
  const api = {
    ...control,
    options,
    requests,
    remotes,
    get abortCalls() {
      return abortCalls;
    },
    setRemote(canonical, manifest) {
      const content =
        canonical.messageType === "image"
          ? { image_key: manifest[0].key }
          : {
              content: [
                canonical.parts
                  .filter((p) => p.type !== "break")
                  .map((p) =>
                    p.type === "image"
                      ? { tag: "img", image_key: manifest[p.index].key }
                      : { tag: "text", text: p.text ?? "" },
                  ),
              ],
            };
      remotes.set(canonical.messageId, {
        message_id: canonical.messageId,
        chat_id: canonical.chatId,
        chat_type: canonical.chatType,
        msg_type: canonical.messageType,
        deleted: false,
        sender: {
          sender_type: "user",
          id_type: "open_id",
          id: canonical.actorId,
        },
        body: { content: JSON.stringify(content) },
      });
    },
    forConnection() {
      return {
        messageGet: (p, o) => begin("get", p, o),
        resourceGet: (p, o) => begin("resource", p, o),
      };
    },
    confirmClosed() {
      for (const op of ops) {
        op.forced = true;
        op.stream?.destroy();
        op.finishDestroy?.();
        if (op.done && !op.stream) op.settled.resolve({ closed: true });
      }
      control.release();
    },
  };
  function begin(kind, payload, { beforeRequest, signal }) {
    const result = deferred(),
      settled = deferred(),
      state = { forced: false, stream: null, done: false, settled };
    ops.add(state);
    const abort = () => {
      abortCalls++;
      if (!options.ignoreAbort) {
        state.forced = true;
        state.stream?.destroy();
        control.release();
      }
    };
    const guard = () => {
      if (state.forced || signal.aborted) throw Error("fake closed");
      beforeRequest();
    };
    (async () => {
      try {
        await control.at(kind === "get" ? "auth" : "resource-open");
        guard();
        requests.push({ kind, payload: structuredClone(payload) });
        if (options.rejectKind === kind)
          throw Error("private transport detail");
        if (kind === "get") {
          const item = structuredClone(remotes.get(payload.path.message_id));
          Object.assign(item, options.itemPatch ?? {});
          result.resolve(
            options.response ?? { code: 0, data: { items: [item] } },
          );
          settled.resolve({ closed: true });
        } else {
          await control.at("headers");
          if (!options.lateResponse) guard();
          const { Readable } = await import("node:stream");
          let pushed = false;
          const stream = new Readable({
            destroy(err, callback) {
              if (options.ignoreStreamDestroy)
                state.finishDestroy = () => callback(err);
              else callback(err);
            },
            read() {
              if (pushed) return;
              pushed = true;
              if (options.holdStream) {
                this.push((options.bytes ?? PNG_BYTES).subarray(0, 8));
                return;
              }
              this.push(options.bytes ?? PNG_BYTES);
              this.push(null);
            },
          });
          state.stream = stream;
          stream.on("error", () => {});
          stream.once("close", () => {
            settled.resolve({ closed: true });
            ops.delete(state);
          });
          result.resolve({
            headers: options.headers ?? {},
            getReadableStream: () => stream,
          });
        }
      } catch (e) {
        result.reject(e);
        if (!options.ignoreAbort || state.forced)
          settled.resolve({ closed: true });
      } finally {
        state.done = true;
        if (kind === "get" && (!options.ignoreAbort || state.forced))
          ops.delete(state);
      }
    })();
    return { result: result.promise, settled: settled.promise, abort };
  }
  return api;
}
export function fakeImageDecoder() {
  const control = controls(),
    options = {},
    ops = new Set(),
    callWaiters = new Map();
  let calls = 0;
  return {
    ...control,
    options,
    get calls() {
      return calls;
    },
    waitForCalls(n) {
      if (calls >= n) return Promise.resolve();
      if (!callWaiters.has(n)) callWaiters.set(n, deferred());
      return callWaiters.get(n).promise;
    },
    confirmClosed() {
      for (const state of ops) {
        state.forced = true;
        if (state.done) {
          state.settled.resolve({ closed: true });
          ops.delete(state);
        }
      }
      control.release();
    },
    normalize({ outputFd, expectedFormat, mode = "image", signal }) {
      calls++;
      for (const [n, d] of callWaiters) if (calls >= n) d.resolve();
      const result = deferred(),
        settled = deferred(),
        state = { forced: false, done: false, settled };
      ops.add(state);
      const abort = () => {
        if (!options.ignoreAbort) {
          state.forced = true;
          control.release();
        }
      };
      (async () => {
        try {
          await control.at(mode === "tool" ? "tool" : "decode");
          if (state.forced || signal.aborted)
            throw Error("fake decoder stopped");
          if (options.reject) throw Error("private native decoder error");
          const { writeSync } = await import("node:fs");
          const data =
            options.bytes ??
            (expectedFormat === "jpeg" ? JPEG_BYTES : PNG_BYTES);
          writeSync(outputFd, data, 0, data.length, 0);
          result.resolve({
            format: expectedFormat,
            inputFormat: expectedFormat,
            mimeType: expectedFormat === "jpeg" ? "image/jpeg" : "image/png",
            width: 1,
            height: 1,
            frames: 1,
            bytes: data.length,
            complete: true,
            decoded: true,
            metadataStripped: true,
            orientationApplied: true,
            noTrailingData: true,
            encoderDerived: true,
            transformVersion: "fixture-v1",
            ...options.patch,
            ...(mode === "tool" ? options.toolPatch : options.imagePatch),
          });
        } catch (e) {
          result.reject(e);
        } finally {
          state.done = true;
          if (!options.ignoreAbort || state.forced) {
            settled.resolve({ closed: true });
            ops.delete(state);
          }
        }
      })();
      return { result: result.promise, settled: settled.promise, abort };
    },
  };
}
