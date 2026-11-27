// Private transport for one owned app-server process. No reconnect or replay.
import { spawn } from "node:child_process";
import { codexInteractiveStartup } from "./codex-interactive-auth.mjs";
const NativePromise = Promise,
  nativeThen = Promise.prototype.then,
  nativeApply = Reflect.apply;
const promiseSpecies = Object.freeze({ [Symbol.species]: NativePromise });
function ownedDeferred() {
  let resolve, reject;
  const promise = new NativePromise((a, b) => {
    resolve = a;
    reject = b;
  });
  Object.defineProperty(promise, "constructor", { value: promiseSpecies });
  nativeApply(nativeThen, promise, [() => {}, () => {}]);
  return { promise, resolve, reject };
}
import {
  MAX_FRAME_BYTES,
  MAX_PROCESS_WIRE_BYTES,
  isCapacityError,
} from "./codex-limits.mjs";
// The complete serialized JSONL frame, including all RPC/item envelopes.
export const CODEX_FRAME_MAX_BYTES = MAX_FRAME_BYTES;
export const protocolError = (code, outcome = "outcome_unknown") =>
  Object.assign(new Error(`Managed Codex: ${code}`), { code, outcome });

// Registry persistence is synchronous. A returned promise is a contract error,
// even when fulfilled; consume rejection before taking the normal stop path.
function trackProcess(registry, info) {
  const result = registry?.track(info);
  if (result == null) return;
  let nativePromise = false;
  try {
    // Use the intrinsic rather than result.then: a native rejected Promise can
    // shadow its then property with a throwing getter and still need draining.
    void Promise.prototype.then.call(
      result,
      () => {},
      () => {},
    );
    nativePromise = true;
  } catch {
    /* Non-Promise values use the thenable contract below. */
  }
  if (nativePromise) throw protocolError("process_registry_failed");
  const then = result.then;
  if (typeof then === "function") {
    // Capture then exactly once. A getter may throw or change on a second read.
    void new Promise((resolve, reject) => {
      Reflect.apply(then, result, [resolve, reject]);
    }).catch(() => {});
    throw protocolError("process_registry_failed");
  }
}

async function exitWithin(exited, ms) {
  let timer;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function stopChild(child, exited, processRegistry) {
  child.kill("SIGTERM");
  if (await exitWithin(exited, 500)) return;
  child.kill("SIGKILL");
  if (!(await exitWithin(exited, 1500))) {
    // The registry records orphan state; never treat signal acknowledgement or
    // elapsed shutdown budget as physical-stop evidence.
    try {
      processRegistry?.assertStopped?.();
    } catch {}
    throw protocolError("close_unconfirmed");
  }
}

// Version discovery owns a process too: a TERM-only execFile timeout can hang.
export async function probeCodexVersion({
  executable,
  cwd,
  env,
  timeoutMs,
  processRegistry,
  beforeSpawn,
  onOwnedProbe,
}) {
  let child;
  try {
    beforeSpawn?.();
    child = spawn(executable, ["--version"], {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw protocolError("version_probe_failed", "not_submitted");
  }
  let physicallyClosed = false,
    stopping;
  const exited = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      physicallyClosed = true;
      resolve({ code, signal });
    });
  });
  let failed = false,
    failProbe;
  const failure = new Promise((resolve) => {
    failProbe = () => {
      failed = true;
      resolve(null);
    };
  });
  let stdout = Buffer.alloc(0),
    stdoutBytes = 0,
    stderrBytes = 0;
  child.on("error", failProbe);
  child.stdout.on("error", failProbe);
  child.stderr.on("error", failProbe);
  child.stdout.on("data", (chunk) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > 4096) failProbe();
    if (!failed) stdout = Buffer.concat([stdout, chunk]);
  });
  child.stderr.on("data", (chunk) => {
    stderrBytes += chunk.length;
    if (stderrBytes > 4096) failProbe();
  });
  // Private A3 cancellation owns this SAME probe, before registry callbacks.
  // A pending version request cannot be mistaken for an absent app-server.
  const stopOwned = () => {
    if (!stopping) {
      const owned = ownedDeferred();
      stopping = owned.promise;
      if (physicallyClosed) owned.resolve();
      else
        nativeApply(nativeThen, stopChild(child, exited, processRegistry), [
          owned.resolve,
          owned.reject,
        ]);
    }
    return stopping;
  };
  try {
    if (onOwnedProbe && onOwnedProbe(stopOwned) !== undefined) throw Error();
  } catch {
    await stopOwned();
    throw protocolError("process_registry_failed", "not_submitted");
  }
  try {
    trackProcess(processRegistry, { role: "probe", child });
  } catch {
    await stopOwned();
    throw protocolError("process_registry_failed", "not_submitted");
  }
  const timer = setTimeout(failProbe, timeoutMs);
  const result = await Promise.race([exited, failure]);
  clearTimeout(timer);
  if (failed || !result) {
    await stopOwned();
    throw protocolError("version_probe_failed", "not_submitted");
  }
  if (result.code !== 0 || result.signal)
    throw protocolError("version_probe_failed", "not_submitted");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  } catch {
    throw protocolError("version_probe_failed", "not_submitted");
  }
}
// Only the measured restricted device-start RPC emits these pinned errors. Do
// not propagate native message text, HTTP body, URL or arbitrary status prose.
function deviceStartError(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !Number.isSafeInteger(value.code) || typeof value.message !== "string")
    return "invalid_protocol";
  const msg = value.message;
  if (msg.length > 256 || /[\r\n]/.test(msg)) return "request_rejected";
  if (value.code === -32600 && msg ===
      "device code login is not enabled for this Codex server. Use the browser login or verify the server URL.")
    return "device_start_unavailable";
  if (value.code !== -32603) return "request_rejected";
  const status = /^failed to request device code: device code request failed with status ([45][0-9]{2})(?: [A-Za-z '-]+)?$/.exec(msg)?.[1];
  if (!status) return "request_rejected";
  if (status === "403") return "device_start_http_403";
  if (status === "429") return "device_start_http_429";
  return status[0] === "4" ? "device_start_http_4xx" : "device_start_http_5xx";
}
export class CodexStdio {
  #child;
  #pending = new Map();
  #buffer = Buffer.alloc(0);
  #bytes = 0;
  #stderrBytes = 0;
  #id = 0;
  #failure;
  #closing;
  #exited;
  #processRegistry;
  #interactive;
  #authListeners = new Set();
  #incarnation = Object.freeze({});
  #authPort;
  constructor({
    executable,
    cwd,
    env,
    timeoutMs,
    onNotification,
    onFailure,
    onBytes,
    processRegistry,
    interactiveAuth,
    timestampedNotifications = false,
  }) {
    this.#processRegistry = processRegistry;
    this.timeoutMs = timeoutMs;
    this.onNotification = onNotification;
    this.onFailure = onFailure;
    this.onBytes = onBytes;
    this.timestampedNotifications = timestampedNotifications;
    this.#interactive =
      interactiveAuth === undefined
        ? null
        : codexInteractiveStartup(interactiveAuth);
    this.#interactive?.guard();
    this.#child = spawn(
      executable,
      this.#interactive?.argv ?? ["app-server", "--listen", "stdio://"],
      {
        cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.#exited = new Promise((resolve) => this.#child.once("close", resolve));
    this.#child.on("error", () => this.fail("process_error"));
    this.#child.on("exit", () => this.fail("process_exit"));
    this.#child.stdin.on("error", () => this.fail("write_failed"));
    this.#child.stdout.on("data", (chunk) => this.#read(chunk));
    this.#child.stdout.on("end", () =>
      this.fail(this.#buffer.length ? "partial_frame" : "stream_ended"),
    );
    // Drain, discard, never print or retain upstream stderr (which may be secret).
    this.#child.stderr.on("data", (chunk) => {
      this.#stderrBytes += chunk.length;
      if (this.#stderrBytes > 16 * 1024 * 1024)
        this.fail("stderr_capacity_exceeded");
    });
    try {
      trackProcess(processRegistry, { role: "app-server", child: this.#child });
    } catch {
      // Construction remains synchronous. request() rejects immediately, while
      // open's catch awaits close() and therefore the actual close event.
      this.fail("process_registry_failed");
      void this.close().catch(() => {});
    }
  }
  #read(chunk) {
    if (this.#failure) return;
    this.#bytes += chunk.length;
    if (this.#bytes > MAX_PROCESS_WIRE_BYTES)
      return this.fail("stream_capacity_exceeded");
    try {
      this.onBytes?.(chunk.length);
    } catch (error) {
      return this.fail(
        isCapacityError(error) ? error.code : "invalid_protocol",
      );
    }
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (!this.#failure) {
      const end = this.#buffer.indexOf(10);
      if (
        (end < 0 && this.#buffer.length > CODEX_FRAME_MAX_BYTES) ||
        end > CODEX_FRAME_MAX_BYTES
      )
        return this.fail("frame_capacity_exceeded");
      if (end < 0) return;
      const line = this.#buffer.subarray(0, end);
      this.#buffer = this.#buffer.subarray(end + 1);
      try {
        const value = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(line),
        );
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw Error();
        if (value.jsonrpc !== undefined && value.jsonrpc !== "2.0")
          throw Error();
        // The measured standalone server timestamps notifications before fanout.
        // Downstream notification validators consume the original method/params.
        if (
          (this.#interactive?.restricted || this.timestampedNotifications) &&
          Object.hasOwn(value, "emittedAtMs")
        ) {
          if (
            !Object.hasOwn(value, "method") ||
            Object.hasOwn(value, "id") ||
            !Number.isSafeInteger(value.emittedAtMs) ||
            value.emittedAtMs < 0
          )
            throw Error();
          delete value.emittedAtMs;
        }
        // Unknown root fields have no classified budget: reject before discarding
        // them, including on ACK replies whose result is delivered separately.
        const rootKeys = Object.hasOwn(value, "method")
          ? ["jsonrpc", "method", "params", "id"]
          : ["jsonrpc", "id", "result", "error"];
        if (Object.keys(value).some((key) => !rootKeys.includes(key)))
          throw Error();
        if (Object.hasOwn(value, "method")) {
          if (
            typeof value.method !== "string" ||
            Object.hasOwn(value, "result") ||
            Object.hasOwn(value, "error")
          )
            throw Error();
          if (Object.hasOwn(value, "id")) {
            if (
              !(typeof value.id === "string" || Number.isSafeInteger(value.id))
            )
              throw Error();
            this.#write({
              id: value.id,
              error: { code: -32601, message: "Capability unavailable" },
            });
            return this.fail("capability_unavailable");
          }
          if (value.method.startsWith("account/") && this.#interactive) {
            // Same original parsed frame and exact private transport incarnation.
            // These events never enter the thread/turn reducer.
            if (!this.#authListeners.size) throw Error();
            for (const fn of this.#authListeners) fn(value, this.#incarnation);
          } else this.onNotification(value);
        } else {
          const entry = this.#pending.get(value.id);
          if (
            !entry ||
            Object.hasOwn(value, "result") === Object.hasOwn(value, "error")
          )
            throw Error();
          this.#pending.delete(value.id);
          clearTimeout(entry.timer);
          if (Object.hasOwn(value, "error"))
            entry.reject(protocolError(
              this.#interactive?.restricted && entry.method === "account/login/start"
                ? deviceStartError(value.error) : "request_rejected",
            ));
          else entry.resolve(value.result);
        }
      } catch (error) {
        this.fail(isCapacityError(error) ||
          (this.#interactive?.restricted && error?.code === "unsupported_event")
          ? error.code : "invalid_protocol");
      }
    }
  }
  #write(value, beforeWrite) {
    if (this.#failure) throw this.#failure;
    const data = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(data) > 256 * 1024)
      throw protocolError("input_budget", "not_submitted");
    this.#interactive?.guard();
    if (this.#failure || this.#closing)
      throw this.#failure ?? protocolError("closed");
    // The restricted fork commits its one intent before any login bytes leave.
    if (value.method === "account/login/start")
      this.#interactive?.reserveLogin?.();
    beforeWrite?.();
    if (this.#failure || this.#closing)
      throw this.#failure ?? protocolError("closed");
    const restrictedLogin = this.#interactive?.restricted && value.method === "account/login/start";
    const writeFailed = () => {
      if (restrictedLogin && !this.#failure && this.#pending.has(value.id))
        this.#interactive.loginWriteFailed();
      this.fail("write_failed");
    };
    try {
      this.#child.stdin.write(data, error => { if (error) writeFailed(); });
    } catch (error) {
      if (restrictedLogin) {
        // Capture the actual pipe stage before synchronous cleanup can fence
        // the original auth promise. A write exception cannot refund its intent.
        writeFailed();
        throw protocolError("write_failed");
      }
      throw error;
    }
  }
  request(method, params, beforeWrite) {
    // Rejection ownership and protected species exist BEFORE any timer/write,
    // callbacks or escape. JSON replies cannot contain callable then values.
    const { promise, resolve, reject } = ownedDeferred();
    if (this.#failure) {
      reject(this.#failure);
      return promise;
    }
    if (this.#pending.size >= 16) {
      reject(protocolError("request_capacity", "not_submitted"));
      return promise;
    }
    const id = `cingcing-${++this.#id}`;
    let timeoutMs = this.timeoutMs;
    if (method === "account/login/start" && this.#interactive?.deviceStartWait) {
      try { timeoutMs = this.#interactive.deviceStartWait(); }
      catch (error) { reject(error); return promise; }
    }
    const timer = setTimeout(() => this.fail("request_timeout"), timeoutMs);
    this.#pending.set(id, { resolve, reject, timer, method });
    try {
      this.#write({ id, method, params }, beforeWrite);
    } catch (error) {
      this.#pending.delete(id);
      clearTimeout(timer);
      reject(error);
      if (!beforeWrite || error.code !== "vision_context_changed")
        this.fail("write_failed");
    }
    return promise;
  }
  deviceAuthPort() {
    if (!this.#interactive)
      throw protocolError("capability_unavailable", "not_submitted");
    return (this.#authPort ??= Object.freeze({
      incarnation: this.#incarnation,
      assertCurrent: (proof) => {
        this.#interactive.guard();
        if (proof !== this.#incarnation || this.#failure || this.#closing)
          throw protocolError("session_unavailable");
      },
      subscribe: (fn) => {
        if (
          typeof fn !== "function" ||
          this.#authListeners.size ||
          this.#failure ||
          this.#closing
        )
          throw protocolError("session_unavailable");
        this.#authListeners.add(fn);
        return () => {
          this.#authListeners.delete(fn);
        };
      },
      request: (method, params) => this.request(method, params),
      close: (cause) => {
        if (this.#interactive?.restricted && cause === "invalid_protocol") this.fail("invalid_protocol");
        return this.close();
      },
    }));
  }
  notify(method) {
    this.#write({ method });
  }
  readCapacity() {
    return {
      usedBytes: this.#bytes,
      remainingBytes: Math.max(0, MAX_PROCESS_WIRE_BYTES - this.#bytes),
      wireLimitBytes: MAX_PROCESS_WIRE_BYTES,
      frameLimitBytes: MAX_FRAME_BYTES,
    };
  }
  fail(code) {
    if (this.#failure) return;
    this.#failure = protocolError(code);
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(this.#failure);
    }
    this.#pending.clear();
    this.#buffer = Buffer.alloc(0);
    this.onFailure(this.#failure);
    this.#child.kill("SIGTERM");
  }
  close() {
    if (!this.#closing) {
      const source = ownedDeferred();
      this.#closing = source.promise;
      const job = (async () => {
        this.fail("closed");
        await stopChild(this.#child, this.#exited, this.#processRegistry);
      })();
      nativeApply(nativeThen, job, [source.resolve, source.reject]);
    }
    return this.#closing;
  }
}
