// Offline isolation foundation. No HTTP/send client, retries, source authority,
// credential lease or production adapter wiring. workerFactory is trusted host
// construction only, never an IPC/import/method selection capability.
// Async producers must own rejection at creation and hand off observable native
// promises. Native brand alone cannot make a poisoned original observable.
import { Worker } from "node:worker_threads";
import { types } from "node:util";
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { isFeishuWsControl, isFeishuWsDisconnect } from "./feishu-ws-control.mjs";
import { isCanonicalFeishuInbound } from "./feishu-inbound.mjs";
const apply = Reflect.apply,
  intrinsicThen = Promise.prototype.then,
  nativePost = Worker.prototype.postMessage,
  mapGet = Map.prototype.get,
  monotonic = performance.now.bind(performance);
const registryHosts = new WeakMap();
const ingressHosts = new WeakMap();
const pendingMessageReaders = new WeakMap();
// INTERNAL: only the original host can supply its validated, bounded IPC frames.
export function pendingFeishuWsMessages(host) {
  return pendingMessageReaders.get(host)?.() ?? [];
}
// INTERNAL, captured by the original owned adapter before start. Publication
// unblocks this host's event lane only; observers still authorize their work.
export function holdFeishuWsIngressForReadySlot(host, assertCurrent) {
  const bind = ingressHosts.get(host);
  if (!bind || typeof assertCurrent !== "function" || types.isProxy(assertCurrent))
    throw error("ready_slot_unavailable");
  return bind(assertCurrent);
}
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
const healthKeys = [
  "state", "reconnectAttempts", "lastConnectTime", "nextConnectTime",
  "lastCanonicalEventAt", "observedAt", "requestId",
];
function validHealth(p) {
  if (!p || typeof p !== "object") return false;
  const includesDisconnect = Object.hasOwn(p, "lastDisconnect");
  return (
    exact(p, includesDisconnect ? [...healthKeys, "lastDisconnect"] : healthKeys) &&
    ["idle", "unknown", "connecting", "connected", "reconnecting", "failed"].includes(p.state) &&
    [p.reconnectAttempts, p.lastConnectTime, p.nextConnectTime, p.lastCanonicalEventAt]
      .every((v) => v === null || (Number.isSafeInteger(v) && v >= 0)) &&
    Number.isSafeInteger(p.observedAt) && p.observedAt >= 0 &&
    (p.requestId === null || id(p.requestId)) &&
    (!includesDisconnect || isFeishuWsDisconnect(p.lastDisconnect))
  );
}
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
  return createHost(options, false);
}
export function createFeishuWsAsyncHost(options) {
  return createHost(options, true);
}
function createHost(options, asyncObservers) {
  const allowed = [
    "runId",
    "generation",
    "onEvent",
    "onFault",
    "onHealth",
    "workerFactory",
    "startTimeoutMs",
    "disposalTimeoutMs",
    ...(asyncObservers
      ? [
          "onCard",
          "onComment",
          "enterParentCallback",
          "beforeStartPost",
          "beforeAcknowledge",
          "callbackTimeoutMs",
          "startupRetryLimitMs",
          "holdIngressAck",
        ]
      : []),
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
    options.generation < 1 ||
    (options.holdIngressAck !== undefined && options.holdIngressAck !== true)
  )
    throw error("invalid_options");
  for (const k of [
    "onEvent", "onCard", "onComment", "onFault", "onHealth", "workerFactory",
  ])
    if (options[k] !== undefined && typeof options[k] !== "function")
      throw error("invalid_options");
  if (
    asyncObservers &&
    [
      "onEvent",
      "enterParentCallback",
      "beforeStartPost",
      "beforeAcknowledge",
    ].some((k) => typeof options[k] !== "function")
  )
    throw error("invalid_options");
  const callbackTimeoutMs = asyncObservers
    ? (options.callbackTimeoutMs ?? 60000)
    : 60000;
  if (
    asyncObservers &&
    (!Number.isInteger(callbackTimeoutMs) ||
      callbackTimeoutMs < 5 ||
      callbackTimeoutMs > 60000)
  )
    throw error("invalid_options");
  // Copy trusted ports once; later caller mutation is not authority.
  if (asyncObservers) options = { ...options };
  const eventObservers = {
    "canonical-event": options.onEvent,
    "card-event": options.onCard,
    "comment-event": options.onComment,
  };
  const controlEvents = ["card-event", "comment-event"].filter(
    (type) => typeof eventObservers[type] === "function",
  );
  const enter = asyncObservers ? options.enterParentCallback : (fn) => fn();
  const clean =
    (fn) =>
    (...args) =>
      apply(enter, undefined, [() => fn(...args)]);
  const observeNative = (promise, yes, no) =>
    apply(intrinsicThen, promise, [clean(yes), clean(no)]);
  // Best-effort drain for trusted, observable private ports. Intrinsic then
  // bypasses a shadowed then property, but SpeciesConstructor can throw before
  // any rejection handler is installed. This cannot repair an already-poisoned,
  // unowned caller promise; its producer retains that rejection responsibility.
  const consumeNative = (value) => {
    if (!types.isPromise(value)) return;
    try {
      apply(enter, undefined, [
        () =>
          observeNative(
            value,
            () => {},
            () => {},
          ),
      ]);
    } catch {}
  };
  const guard = (fn) => {
    const result = fn();
    if (result !== undefined) {
      consumeNative(result);
      throw error("callback_failed");
    }
  };
  const startTimeoutMs = options.startTimeoutMs ?? 10000,
    disposalTimeoutMs = options.disposalTimeoutMs ?? 5000,
    startupRetryLimitMs = options.startupRetryLimitMs ?? startTimeoutMs;
  if (!Number.isInteger(startupRetryLimitMs) || startupRetryLimitMs < startTimeoutMs || startupRetryLimitMs > 60000)
    throw error("invalid_options");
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
    holdIngressAck = options.holdIngressAck === true,
    fenced = false,
    openingReject,
    openingResolve,
    startTimer,
    startBeganAt,
    startWallTime,
    grantedStartupRetry = false,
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
  const pending = new Map(),
    lanes = { event: null, observation: null };
  let terminalRecord, capturedTerminate, assertIngressCurrent;
  let ingressPublished = false, startAcknowledged = false;
  const listeners = [];
  const listen = (target, name, fn) => {
    target.on(name, fn);
    if (asyncObservers) listeners.push([target, name, fn]);
  };
  const detach = () => {
    if (asyncObservers && exitObserved && terminationConfirmed)
      for (const [target, name, fn] of listeners.splice(0))
        target.removeListener(name, fn);
  };
  let state = {
    state: "idle",
    ...context,
    faultCode: null,
    observedAt: null,
    receivedAt: null,
    ...(asyncObservers ? { sdkState: null } : {}),
    sequence: null,
    capabilities: {
      messageEvents: true,
      cardEvents: controlEvents.includes("card-event"),
      commentEvents: controlEvents.includes("comment-event"),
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
    if (asyncObservers) {
      fenceCallbacks();
      if (options.onFault && !terminalRecord) {
        terminalRecord = { terminal: true, timer: null };
        apply(enter, undefined, [
          () =>
            invokeAsync(terminalRecord, options.onFault, {
              code,
              runId: context.runId,
              instanceId: context.instanceId,
              generation: context.generation,
            }),
        ]);
      }
      consumeNative(dispose());
      return;
    }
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
    if (asyncObservers) apply(nativePost, worker, [frame]);
    else worker.postMessage(frame);
  }
  function fenceCallbacks() {
    for (const record of pending.values()) {
      if (record.entered) clearTimeout(record.timer);
      else finishRecord(record);
    }
    if (terminalRecord) clearTimeout(terminalRecord.timer);
  }
  function current(record) {
    return (
      !fenced &&
      record.worker === worker &&
      apply(mapGet, pending, [record.seq]) === record
    );
  }
  function finishRecord(record) {
    clearTimeout(record.timer);
    record.original = null;
    if (record.terminal) {
      record.settled = true;
      return;
    }
    if (apply(mapGet, pending, [record.seq]) === record) {
      pending.delete(record.seq);
      inFlightFrames--;
      inFlightBytes -= record.size;
    }
    if (lanes[record.lane] === record) lanes[record.lane] = null;
  }
  function observeStartupRetry(health) {
    if (startAcknowledged || grantedStartupRetry || startupRetryLimitMs === startTimeoutMs ||
        health.state !== "connecting" || health.lastConnectTime === null ||
        health.lastConnectTime < startWallTime || health.nextConnectTime === null ||
        health.nextConnectTime < health.lastConnectTime) return;

    const elapsed = monotonic() - startBeganAt;
    const budget = startupRetryLimitMs - elapsed;
    const untilRetry = health.nextConnectTime - Date.now();
    const remaining = Math.min(budget, untilRetry + startTimeoutMs);
    if (elapsed >= startTimeoutMs || untilRetry >= budget || remaining <= startTimeoutMs - elapsed) return;

    // The original Worker has an SDK retry scheduled within its absolute limit.
    // A timer never publishes a connection, re-enters start or returns an ACK.
    grantedStartupRetry = true;
    clearTimeout(startTimer);
    startTimer = setTimeout(clean(() => fail("start_timeout")), remaining);
  }
  function completeAsync(record, raw, rejected = false) {
    if (rejected || raw !== undefined) {
      finishRecord(record);
      fail("callback_failed");
      return;
    }
    if (record.terminal) {
      finishRecord(record);
      return;
    }
    if (!current(record)) {
      finishRecord(record);
      return;
    }
    if (monotonic() >= record.deadline) {
      fail("callback_timeout");
      finishRecord(record);
      return;
    }
    try {
      const ack = JSON.stringify({
        ...context,
        type: "ack",
        payload: { seq: record.seq },
      });
      guard(options.beforeAcknowledge);
      if (!current(record)) {
        finishRecord(record);
        return;
      }
      if (monotonic() >= record.deadline) {
        fail("callback_timeout");
        finishRecord(record);
        return;
      }
      // Immutable ACK bytes and captured intrinsic: no callback/property lookup after the fence.
      apply(nativePost, record.worker, [ack]);
      const health = record.health;
      finishRecord(record);
      if (!fenced && health) {
        if (
          health.requestId !== null &&
          refreshPending?.requestId === health.requestId
        ) {
          const r = refreshPending;
          clearTimeout(r.timer);
          refreshPending = null;
          r.resolve({
            ...snapshot(),
            freshness: "refreshed",
            requestId: health.requestId,
          });
        }
        observeStartupRetry(health);
        if (state.state === "connected") {
          startAcknowledged = true;
          clearTimeout(startTimer);
          openingResolve?.(snapshot());
        }
      }
      pump();
    } catch {
      finishRecord(record);
      fail("callback_failed");
    }
  }
  function armCallbackDeadline(record) {
    if (record.deadline !== undefined) return;
    record.deadline = monotonic() + callbackTimeoutMs;
    record.timer = setTimeout(
      clean(() => fail("callback_timeout")),
      callbackTimeoutMs,
    );
  }
  function invokeAsync(record, fn, value) {
    armCallbackDeadline(record);
    if (monotonic() >= record.deadline) {
      fail("callback_timeout");
      return;
    }
    record.entered = true;
    if (!fn) {
      completeAsync(record, undefined);
      return;
    }
    let original;
    try {
      original = fn(value);
      if (!types.isPromise(original)) {
        finishRecord(record);
        fail("callback_failed");
        return;
      }
      record.original = original;
      observeNative(
        original,
        (raw) => completeAsync(record, raw),
        () => completeAsync(record, undefined, true),
      );
    } catch {
      // An intrinsic observer may refuse during species/constructor reentry.
      // Without a registered settlement observer the original remains unknown.
      // Keep its record: reference retention is neither rejection consumption
      // nor a settlement receipt. The source producer must already own rejection;
      // do not retry observers, mutate its promise or use a global error handler.
      if (!record.original) finishRecord(record);
      fail("callback_failed");
    }
  }
  function pump() {
    if (fenced) return;
    for (const lane of ["event", "observation"]) {
      let record = lanes[lane];
      if (record?.entered) continue;
      if (!record)
        for (const r of pending.values())
          if (!r.entered && r.lane === lane) {
            record = r;
            break;
          }
      if (!record) continue;
      lanes[lane] = record;
      if (lane === "event" && assertIngressCurrent && !ingressPublished) {
        armCallbackDeadline(record);
        continue;
      }
      const f = JSON.parse(record.encoded);
      if (f.type === "health") {
        const p = f.payload;
        if (p.requestId !== null && p.requestId !== refreshPending?.requestId) {
          if (!expiredRefresh.has(p.requestId)) {
            fail("protocol_error");
            return;
          }
          expiredRefresh.delete(p.requestId);
          invokeAsync(record, undefined, undefined);
          continue;
        }
        state = {
          ...state,
          ...p,
          sdkState: p.state,
          state: p.state === "idle" ? "unknown" : p.state,
          sequence: f.seq,
          receivedAt: Date.now(),
        };
        record.health = p;
        invokeAsync(record, options.onHealth, snapshot());
      } else if (f.type === "fault") {
        state = { ...state, faultCode: f.payload.code };
        invokeAsync(record, options.onFault, { code: f.payload.code });
      } else {
        const observer = eventObservers[f.type];
        if (assertIngressCurrent) {
          try {
            guard(assertIngressCurrent);
          } catch {
            // This record never entered business work. Fence its original
            // host and discard unentered credits without an event ACK.
            consumeNative(dispose());
            return;
          }
          if (!current(record)) return;
        }
        invokeAsync(
          record,
          f.type === "card-event"
            ? (event) => observer(event, record.deadline)
            : observer,
          f.payload,
        );
      }
    }
  }
  function bindIngressReady(assertCurrent) {
    if (used || fenced || assertIngressCurrent) throw error("ready_slot_unavailable");
    assertIngressCurrent = assertCurrent;
    return () => {
      if (fenced || ingressPublished)
        throw error("ready_slot_unavailable");
      try {
        if (!startAcknowledged) throw error("ready_slot_unavailable");
        guard(assertIngressCurrent);
      } catch {
        consumeNative(dispose());
        throw error("ready_slot_unavailable");
      }
      if (fenced || ingressPublished) throw error("ready_slot_unavailable");
      const head = lanes.event;
      if (head && monotonic() >= head.deadline) {
        fail("callback_timeout");
        throw error("ready_slot_unavailable");
      }
      ingressPublished = true;
      queueMicrotask(() => {
        if (!fenced) apply(enter, undefined, [pump]);
      });
    };
  }
  function receiveAsync(encoded) {
    if (fenced) return;
    try {
      if (typeof encoded !== "string") throw error("protocol_error");
      const size = Buffer.byteLength(encoded);
      if (size > MAX) throw error("frame_too_large");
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
      if (f.type === "fault") {
        if (!exact(f.payload, ["code"]) || !codes.has(f.payload.code))
          throw error("protocol_error");
        if (!["sdk_event_error", "event_invalid"].includes(f.payload.code)) {
          if (size > 8192) throw error("frame_too_large");
          received = f.seq;
          fail(f.payload.code);
          return;
        }
      } else if (f.type === "canonical-event") {
        if (!isCanonicalFeishuInbound(f.payload)) throw error("protocol_error");
      } else if (controlEvents.includes(f.type)) {
        if (!isFeishuWsControl(f.type, f.payload)) throw error("protocol_error");
      } else if (f.type === "health") {
        const p = f.payload;
        if (!validHealth(p)) throw error("protocol_error");
        if (
          p.requestId !== null &&
          p.requestId !== refreshPending?.requestId &&
          !expiredRefresh.has(p.requestId)
        )
          throw error("protocol_error");
      } else throw error("protocol_error");
      if (inFlightFrames >= COUNT || inFlightBytes + size > TOTAL)
        throw error("overload");
      received = f.seq;
      inFlightFrames++;
      inFlightBytes += size;
      pending.set(f.seq, {
        encoded,
        size,
        seq: f.seq,
        lane: Object.hasOwn(eventObservers, f.type) ? "event" : "observation",
        worker,
        entered: false,
      });
      pump();
    } catch (e) {
      fail(codes.has(e?.code) ? e.code : "protocol_error");
    }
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
        if (!validHealth(p)) throw error("protocol_error");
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
    if (asyncObservers) fenceCallbacks();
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
    const physicallyClose = async () => {
      try {
        send("dispose", {});
      } catch {}
      let finished;
      const completed = new Promise((r) => (finished = r));
      const check = () => {
        if (exitObserved && terminationConfirmed) {
          detach();
          finished();
        }
      };
      const onCheck = clean(check);
      worker.once("exit", onCheck);
      try {
        const result = asyncObservers
          ? apply(capturedTerminate, worker, [])
          : worker.terminate();
        const attach = asyncObservers
          ? observeNative
          : (p, yes, no) => Promise.resolve(p).then(yes, no);
        attach(
          result,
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
          timeout = setTimeout(clean(r), disposalTimeoutMs);
        }),
      ]);
      clearTimeout(timeout);
      worker.removeListener("exit", onCheck);
      const proof = evidence();
      state = { ...state, state: proof.state };
      return proof;
    };
    // Assign the join before any trusted termination callback can reenter.
    closing = asyncObservers
      ? apply(enter, undefined, [
          () => observeNative(Promise.resolve(), physicallyClose, () => {}),
        ])
      : physicallyClose();
    return closing;
  }
  const methods = {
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
          const acceptLate = (late) => {
            if (!(late instanceof Worker)) return;
            // Invalid async factory: never start, but retain and retire a handle
            // that arrives after refusal rather than orphaning its resources.
            worker = late;
            if (asyncObservers) capturedTerminate = worker.terminate;
            listen(
              worker,
              "error",
              clean(() => {}),
            );
            listen(
              worker,
              "exit",
              clean((code) => {
                exitObserved = true;
                exitCode = Number.isInteger(code) ? code : null;
                detach();
              }),
            );
            if (asyncObservers) consumeNative(dispose());
            else void dispose().catch(() => {});
          };
          if (asyncObservers) {
            ownershipUnknown = types.isPromise(candidate);
            if (ownershipUnknown)
              apply(enter, undefined, [
                () => observeNative(candidate, acceptLate, () => {}),
              ]);
          } else ownershipUnknown = drainThenable(candidate, acceptLate);
          throw Error();
        }
        if (asyncObservers) capturedTerminate = worker.terminate;
        listen(
          worker,
          "message",
          clean(asyncObservers ? receiveAsync : receive),
        );
        listen(
          worker,
          "error",
          clean(() => fail("worker_failed")),
        );
        listen(
          worker,
          "exit",
          clean((code) => {
            exitObserved = true;
            exitCode = Number.isInteger(code) ? code : null;
            detach();
            if (!fenced) fail("worker_exit");
          }),
        );
        for (const stream of [worker.stdout, worker.stderr])
          if (stream)
            listen(
              stream,
              "data",
              clean((chunk) => {
                stdoutBytes += chunk.length;
                if (stdoutBytes > 65536) fail("overload");
              }),
            );
        startBeganAt = monotonic();
        startWallTime = Date.now();
        startTimer = setTimeout(
          clean(() => fail("start_timeout")),
          startTimeoutMs,
        );
        if (asyncObservers) {
          const encoded = JSON.stringify({
            ...context,
            type: "start",
            payload: {
              appId: input.appId,
              appSecret: input.appSecret,
              botId: input.botId,
              ...(holdIngressAck && { holdIngressAck: true }),
              ...(controlEvents.length ? { controlEvents } : {}),
            },
          });
          if (fenced) throw error("host_unavailable");
          guard(options.beforeStartPost);
          if (fenced) throw error("host_unavailable");
          apply(nativePost, worker, [encoded]);
        } else send("start", input);
      } catch {
        clearTimeout(startTimer);
        state = { ...state, state: "failed", faultCode: "host_unavailable" };
        fenced = true;
        openingReject(error("host_unavailable"));
        if (worker instanceof Worker) {
          if (asyncObservers) consumeNative(dispose());
          else void dispose().catch(() => {});
        }
      }
      return opening;
    },
    ...(holdIngressAck && {
      releaseIngressAck() {
        if (!holdIngressAck || fenced) return;
        try {
          if (used) send("release-ingress-ack", {});
          holdIngressAck = false;
        } catch {
          fail("protocol_error");
        }
      },
    }),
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
        const timer = setTimeout(
          clean(() => {
            if (refreshPending?.requestId !== requestId) return;
            expiredRefresh.add(requestId);
            refreshPending = null;
            reject(error("refresh_timeout"));
          }),
          timeoutMs,
        );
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
  };
  if (asyncObservers)
    for (const key of ["start", "refreshHealth", "dispose"]) {
      const method = methods[key];
      methods[key] = (...args) => {
        // Invoke start/guards in the caller's actual admission, never trampoline it.
        const result = apply(method, undefined, args);
        consumeNative(result);
        return result;
      };
    }
  const host = Object.freeze(methods);
  if (asyncObservers) {
    ingressHosts.set(host, bindIngressReady);
    pendingMessageReaders.set(host, () => {
      if (fenced || !ingressPublished || !startAcknowledged) return [];
      const events = [];
      for (const record of pending.values()) {
        if (record.lane !== "event") continue;
        const frame = JSON.parse(record.encoded);
        if (frame.type === "canonical-event") events.push(frame.payload);
      }
      return events;
    });
  }
  registryHosts.set(host, {
    identity: null,
    claimable: () => !used && !fenced && !ownershipUnknown,
    captured: Object.freeze({
      dispose: methods.dispose,
      getDisposalEvidence: evidence,
    }),
  });
  return host;
}
// v2 ACK releases only the exact sequence's stored byte cost. Legacy synchronous
// observers accept no async backlog; the separate async constructor retains a
// bounded encoded ledger and at most one event plus one observation callback. Trusted worker quotas bound in-flight clone
// traffic; a hostile custom Worker can allocate before receiver validation, so
// this is not a hard pre-allocation sandbox. Disposal does not attest receipts.
