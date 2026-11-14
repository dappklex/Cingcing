// Offline isolation foundation. No HTTP/send client, retries, source authority,
// credential lease or production adapter wiring. workerFactory is trusted host
// construction only, never an IPC/import/method selection capability.
import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { isCanonicalFeishuInbound } from "./feishu-inbound.mjs";
const registryHosts = new WeakMap();
// INTERNAL trusted registry constructor only. Neither an evidence JSON shape nor
// a facade with identical methods establishes factory/physical-handle provenance.
export function claimFeishuWsHostForRegistry(host, registryIdentity) {
  const record = registryHosts.get(host);
  if (!record || !registryIdentity || typeof registryIdentity !== "object")
    throw error("host_claim_unavailable");
  if (record.identity === registryIdentity) return record.captured;
  if (record.identity || !record.claimable())
    throw error("host_claim_unavailable");
  record.identity = registryIdentity;
  return record.captured;
}
const MAX = 1024 * 1024,
  COUNT = 128,
  TOTAL = 2 * MAX;
const codes = new Set([
  "protocol_error",
  "frame_too_large",
  "overload",
  "sdk_event_error",
  "event_invalid",
  "sdk_failed",
  "sdk_start_failed",
  "worker_failed",
  "worker_exit",
  "callback_failed",
  "start_timeout",
  "cleanup_unconfirmed",
  "sequence_exhausted",
]);
const error = (code) =>
  Object.assign(new Error(`Feishu WS host: ${code}`), { code });
const exact = (o, keys) =>
  o &&
  Object.getPrototypeOf(o) === Object.prototype &&
  Reflect.ownKeys(o).every(
    (k) =>
      typeof k === "string" &&
      keys.includes(k) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(o, k), "value"),
  ) &&
  Object.keys(o).length === keys.length;
const id = (v) =>
  typeof v === "string" &&
  v.trim() &&
  v.isWellFormed() &&
  !v.includes("\0") &&
  Buffer.byteLength(v) <= 512;
function tree(v, depth = 0, b = { n: 0 }) {
  if (depth > 12 || ++b.n > 4096) throw error("protocol_error");
  if (v && typeof v === "object") {
    if (Object.keys(v).length > 2048) throw error("protocol_error");
    for (const x of Object.values(v)) tree(x, depth + 1, b);
  }
}
function drainThenable(v, onValue = () => {}) {
  const settled = (value) => {
    try {
      onValue(value);
    } catch {}
  };
  if (v == null) return false;
  let native = false;
  try {
    void Promise.prototype.then.call(v, settled, () => {});
    native = true;
  } catch {}
  if (native) return true;
  const then = v.then;
  if (typeof then !== "function") return false;
  void new Promise((resolve, reject) =>
    Reflect.apply(then, v, [resolve, reject]),
  ).then(settled, () => {});
  return true;
}
export function createFeishuWsHost(options) {
  const allowed = [
    "runId",
    "generation",
    "onEvent",
    "onFault",
    "onHealth",
    "workerFactory",
    "startTimeoutMs",
    "disposalTimeoutMs",
  ];
  if (
    !options ||
    Object.getPrototypeOf(options) !== Object.prototype ||
    Reflect.ownKeys(options).some(
      (k) =>
        !allowed.includes(k) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(options, k), "value"),
    ) ||
    !id(options.runId) ||
    !Number.isSafeInteger(options.generation) ||
    options.generation < 1
  )
    throw error("invalid_options");
  for (const k of ["onEvent", "onFault", "onHealth", "workerFactory"])
    if (options[k] !== undefined && typeof options[k] !== "function")
      throw error("invalid_options");
  const startTimeoutMs = options.startTimeoutMs ?? 10000,
    disposalTimeoutMs = options.disposalTimeoutMs ?? 5000;
  if (
    ![startTimeoutMs, disposalTimeoutMs].every(
      (v) => Number.isInteger(v) && v >= 5 && v <= 60000,
    )
  )
    throw error("invalid_options");
  const context = {
    v: 2,
    runId: options.runId,
    instanceId: randomUUID(),
    generation: options.generation,
  };
  let worker,
    ownershipUnknown = false,
    used = false,
    fenced = false,
    openingReject,
    openingResolve,
    startTimer,
    closing,
    exitObserved = false,
    terminationConfirmed = false,
    exitCode = null,
    received = 0,
    inFlightFrames = 0,
    inFlightBytes = 0,
    refreshPending = null,
    expiredRefresh = new Set(),
    stdoutBytes = 0;
  let state = {
    state: "idle",
    ...context,
    faultCode: null,
    observedAt: null,
    receivedAt: null,
    sequence: null,
    capabilities: {
      messageEvents: true,
      cardEvents: false,
      commentEvents: false,
      frameBytes: MAX,
      inFlightFrames: COUNT,
      inFlightBytes: TOTAL,
      flowControl: "exact-ack",
    },
  };
  const snapshot = () => ({
    ...structuredClone(state),
    freshness: state.observedAt === null ? "unavailable" : "cached",
    ageMs:
      state.observedAt === null
        ? null
        : Math.max(0, Date.now() - state.observedAt),
  });
  const rejectRefresh = (code) => {
    if (refreshPending) {
      clearTimeout(refreshPending.timer);
      refreshPending.reject(error(code));
      refreshPending = null;
    }
  };
  const evidence = () => ({
    state:
      !worker && !ownershipUnknown && !used
        ? "not_started"
        : exitObserved && terminationConfirmed
          ? "disposed"
          : "cleanup_unconfirmed",
    grade:
      exitObserved && terminationConfirmed
        ? "isolated_worker_terminated"
        : "unconfirmed",
    runId: context.runId,
    instanceId: context.instanceId,
    generation: context.generation,
    exitObserved,
    terminationConfirmed,
    exitCode,
  });
  const notify = (fn, value) => {
    if (!fn) return;
    try {
      if (drainThenable(fn(structuredClone(value)))) throw Error();
    } catch {
      fail("callback_failed");
    }
  };
  const fail = (code) => {
    if (fenced) return;
    fenced = true;
    clearTimeout(startTimer);
    state = { ...state, state: "failed", faultCode: code };
    openingReject?.(error(code));
    rejectRefresh(code);
    try {
      drainThenable(
        options.onFault?.({
          code,
          runId: context.runId,
          instanceId: context.instanceId,
          generation: context.generation,
        }),
      );
    } catch {}
    void dispose().catch(() => {});
  };
  function send(type, payload) {
    const frame = JSON.stringify({ ...context, type, payload });
    if (Buffer.byteLength(frame) > MAX) throw error("frame_too_large");
    worker.postMessage(frame);
  }
  function receive(encoded) {
    if (fenced) return;
    try {
      if (typeof encoded !== "string") throw error("protocol_error");
      const size = Buffer.byteLength(encoded);
      if (size > MAX) throw error("frame_too_large");
      if (++inFlightFrames > COUNT || inFlightBytes + size > TOTAL)
        throw error("overload");
      inFlightBytes += size;
      const f = JSON.parse(encoded);
      tree(f);
      if (
        !exact(f, [
          "v",
          "runId",
          "instanceId",
          "generation",
          "seq",
          "type",
          "payload",
        ]) ||
        f.v !== 2 ||
        f.runId !== context.runId ||
        f.instanceId !== context.instanceId ||
        f.generation !== context.generation ||
        !Number.isSafeInteger(f.seq) ||
        f.seq !== received + 1
      )
        throw error("protocol_error");
      received = f.seq;
      if (f.type === "health") {
        const p = f.payload;
        if (
          !exact(p, [
            "state",
            "reconnectAttempts",
            "lastConnectTime",
            "nextConnectTime",
            "lastCanonicalEventAt",
            "observedAt",
            "requestId",
          ]) ||
          ![
            "idle",
            "unknown",
            "connecting",
            "connected",
            "reconnecting",
            "failed",
          ].includes(p.state) ||
          [
            p.reconnectAttempts,
            p.lastConnectTime,
            p.nextConnectTime,
            p.lastCanonicalEventAt,
          ].some((v) => v !== null && (!Number.isSafeInteger(v) || v < 0)) ||
          !Number.isSafeInteger(p.observedAt) ||
          p.observedAt < 0 ||
          (p.requestId !== null && !id(p.requestId))
        )
          throw error("protocol_error");
        if (p.requestId !== null && p.requestId !== refreshPending?.requestId) {
          if (!expiredRefresh.has(p.requestId)) throw error("protocol_error");
          expiredRefresh.delete(p.requestId);
          send("ack", { seq: f.seq });
          inFlightFrames--;
          inFlightBytes -= size;
          return;
        }
        state = {
          ...state,
          ...p,
          state: p.state === "idle" ? "unknown" : p.state,
          sequence: f.seq,
          receivedAt: Date.now(),
        };
        notify(options.onHealth, snapshot());
        if (!fenced && p.requestId !== null && refreshPending) {
          const current = refreshPending;
          clearTimeout(current.timer);
          refreshPending = null;
          current.resolve({
            ...snapshot(),
            freshness: "refreshed",
            requestId: p.requestId,
          });
        }
        if (!fenced && state.state === "connected") {
          clearTimeout(startTimer);
          openingResolve?.(snapshot());
        }
      } else if (f.type === "canonical-event") {
        if (!isCanonicalFeishuInbound(f.payload)) throw error("protocol_error");
        notify(options.onEvent, f.payload);
      } else if (f.type === "fault") {
        if (!exact(f.payload, ["code"]) || !codes.has(f.payload.code))
          throw error("protocol_error");
        if (["sdk_event_error", "event_invalid"].includes(f.payload.code)) {
          state = { ...state, faultCode: f.payload.code };
          notify(options.onFault, { code: f.payload.code });
        } else fail(f.payload.code);
      } else throw error("protocol_error"); // Unsolicited disposed is not exit proof.
      if (!fenced) {
        send("ack", { seq: f.seq });
        inFlightFrames--;
        inFlightBytes -= size;
      }
    } catch (e) {
      fail(codes.has(e?.code) ? e.code : "protocol_error");
    }
  }
  async function dispose() {
    if (closing) return closing;
    fenced = true;
    clearTimeout(startTimer);
    openingReject?.(error("disposed"));
    rejectRefresh("disposed");
    if (!worker) {
      state = {
        ...state,
        state: ownershipUnknown
          ? "cleanup_unconfirmed"
          : used
            ? "failed"
            : "disposed",
      };
      return evidence();
    }
    state = { ...state, state: "disposing" };
    closing = (async () => {
      try {
        send("dispose", {});
      } catch {}
      let finished;
      const completed = new Promise((r) => (finished = r));
      const check = () => {
        if (exitObserved && terminationConfirmed) finished();
      };
      worker.once("exit", check);
      try {
        const result = worker.terminate();
        void Promise.resolve(result).then(
          () => {
            terminationConfirmed = true;
            check();
          },
          () => {},
        );
      } catch {}
      check();
      let timeout;
      await Promise.race([
        completed,
        new Promise((r) => {
          timeout = setTimeout(r, disposalTimeoutMs);
        }),
      ]);
      clearTimeout(timeout);
      worker.removeListener("exit", check);
      const proof = evidence();
      state = { ...state, state: proof.state };
      return proof;
    })();
    return closing;
  }
  const host = Object.freeze({
    async start(input) {
      if (used) throw error("already_started");
      if (
        !exact(input, ["appId", "appSecret", "botId"]) ||
        !id(input.appId) ||
        !id(input.botId) ||
        typeof input.appSecret !== "string" ||
        !input.appSecret.trim() ||
        !input.appSecret.isWellFormed() ||
        input.appSecret.includes("\0") ||
        Buffer.byteLength(input.appSecret) > 8192
      )
        throw error("invalid_start");
      if (fenced) throw error("already_started");
      used = true;
      state = { ...state, state: "starting" };
      const opening = new Promise((resolve, reject) => {
        openingResolve = resolve;
        openingReject = reject;
      });
      try {
        worker = (
          options.workerFactory ?? ((entry, opts) => new Worker(entry, opts))
        )(new URL("./feishu-ws-worker.mjs", import.meta.url), {
          argv: [],
          execArgv: [],
          env: {},
          stdout: true,
          stderr: true,
        });
        if (!(worker instanceof Worker)) {
          const candidate = worker;
          worker = undefined;
          ownershipUnknown = drainThenable(candidate, (late) => {
            if (!(late instanceof Worker)) return;
            // Invalid async factory: never start, but retain and retire a handle
            // that arrives after refusal rather than orphaning its resources.
            worker = late;
            worker.on("error", () => {});
            worker.once("exit", (code) => {
              exitObserved = true;
              exitCode = Number.isInteger(code) ? code : null;
            });
            void dispose().catch(() => {});
          });
          throw Error();
        }
        worker.on("message", receive);
        worker.on("error", () => fail("worker_failed"));
        worker.on("exit", (code) => {
          exitObserved = true;
          exitCode = Number.isInteger(code) ? code : null;
          if (!fenced) fail("worker_exit");
        });
        for (const stream of [worker.stdout, worker.stderr])
          stream?.on("data", (chunk) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > 65536) fail("overload");
          });
        startTimer = setTimeout(() => fail("start_timeout"), startTimeoutMs);
        send("start", input);
      } catch {
        clearTimeout(startTimer);
        state = { ...state, state: "failed", faultCode: "host_unavailable" };
        fenced = true;
        openingReject(error("host_unavailable"));
        if (worker instanceof Worker) void dispose().catch(() => {});
      }
      return opening;
    },
    refreshHealth(input = {}) {
      if (
        !input ||
        !exact(input, Object.keys(input)) ||
        Object.keys(input).some((k) => k !== "timeoutMs")
      )
        return Promise.reject(error("invalid_refresh"));
      const timeoutMs = input.timeoutMs ?? 1000;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 5 || timeoutMs > 10000)
        return Promise.reject(error("invalid_refresh"));
      if (!used || fenced || !worker)
        return Promise.reject(error("session_unavailable"));
      if (refreshPending) return Promise.reject(error("refresh_busy"));
      if (expiredRefresh.size >= 16)
        return Promise.reject(error("refresh_capacity"));
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (refreshPending?.requestId !== requestId) return;
          expiredRefresh.add(requestId);
          refreshPending = null;
          reject(error("refresh_timeout"));
        }, timeoutMs);
        refreshPending = { requestId, timer, resolve, reject };
        try {
          send("refresh", { requestId });
        } catch {
          rejectRefresh("protocol_error");
          fail("protocol_error");
        }
      });
    },
    dispose,
    getHealthSnapshot: snapshot,
    getDisposalEvidence: evidence,
  });
  registryHosts.set(host, {
    identity: null,
    claimable: () => !used && !fenced && !ownershipUnknown,
    captured: Object.freeze({ dispose, getDisposalEvidence: evidence }),
  });
  return host;
}
// v2 ACK releases only the exact sequence's stored byte cost. Synchronous-only
// observers accept no async backlog. Trusted worker quotas bound in-flight clone
// traffic; a hostile custom Worker can allocate before receiver validation, so
// this is not a hard pre-allocation sandbox. Disposal does not attest receipts.
