// Trusted entry only. No module/method selection is accepted over IPC.
import { isMainThread, parentPort } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import * as sdkDefault from "@larksuiteoapi/node-sdk";
import {
  parseFeishuWsControl,
  unverifiedCardClickResponse,
} from "./feishu-ws-control.mjs";
import { parseFeishuInbound } from "./feishu-inbound.mjs";
const MAX = 1024 * 1024,
  COUNT = 128,
  TOTAL = 2 * MAX;
const MESSAGE_ACK_TIMEOUT_MS = 2500;
export function nextFeishuWsSequence(last) {
  if (
    !Number.isSafeInteger(last) ||
    last < 0 ||
    last >= Number.MAX_SAFE_INTEGER
  ) {
    throw Object.assign(new Error("WS sequence exhausted"), {
      code: "sequence_exhausted",
    });
  }
  return last + 1;
}
const exact = (o, keys) =>
  o &&
  typeof o === "object" &&
  !Array.isArray(o) &&
  Object.keys(o).sort().join() === keys.slice().sort().join();
const id = (v) =>
  typeof v === "string" &&
  v.trim() &&
  v.isWellFormed() &&
  !v.includes("\0") &&
  Buffer.byteLength(v) <= 512;
const time = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
function tree(v, depth = 0, budget = { n: 0 }) {
  if (depth > 12 || ++budget.n > 4096) throw Error();
  if (v && typeof v === "object") {
    if (Object.keys(v).length > 2048) throw Error();
    for (const x of Object.values(v)) tree(x, depth + 1, budget);
  }
}
const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
// This SDK has no public heartbeat or socket-close-reason callback.
const watchdogWarning = /^no pong\/inbound within [0-9]{1,3}(?:\.[0-9]{1,3})?s of last ping, terminating to trigger reconnect$/;
const consume = (v) => {
  if (v == null) return;
  let native = false;
  try {
    void Promise.prototype.then.call(
      v,
      () => {},
      () => {},
    );
    native = true;
  } catch {}
  if (native) return;
  try {
    const then = v.then;
    if (typeof then === "function")
      void new Promise((resolve, reject) =>
        Reflect.apply(then, v, [resolve, reject]),
      ).catch(() => {});
  } catch {}
};
export function runFeishuWsWorker({
  port = parentPort,
  sdk = sdkDefault,
} = {}) {
  let context,
    ws,
    started = false,
    holdIngressAck = false,
    closed = false,
    sent = 0,
    outstanding = new Map(),
    pendingHealth = null,
    bytes = 0,
    overflow = false,
    disposedSent = false,
    lastCanonicalEventAt = null,
    lastDisconnect = null;
  const send = (type, payload, reserved = false, receipt) => {
    if (!context) return;
    if (!reserved && sent >= Number.MAX_SAFE_INTEGER - 1) {
      overload("sequence_exhausted");
      return false;
    }
    const seq = nextFeishuWsSequence(sent);
    const frame = JSON.stringify({ ...context, seq, type, payload });
    const size = Buffer.byteLength(frame);
    if (
      size > (reserved ? 8192 : MAX) ||
      (!reserved && (outstanding.size >= COUNT || bytes + size > TOTAL))
    ) {
      overload();
      return false;
    }
    if (!reserved) {
      outstanding.set(seq, { size, type, receipt });
      bytes += size;
    }
    sent = seq;
    port.postMessage(frame);
    return seq; // String-only, no transfer list, checked before clone.
  };
  const forwardIngress = (type, event) => {
    // Messages keep exact receipts across binding cutover on every boot.
    // The staged option extends the same bound to control frames until go.
    if (type !== "canonical-event" && !holdIngressAck) {
      if (!send(type, event)) throw new Error("WS event not accepted");
      return {};
    }
    let settle;
    const receipt = new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(false), MESSAGE_ACK_TIMEOUT_MS);
      settle = (accepted) => {
        clearTimeout(timer);
        if (accepted) resolve(type === "card-event" ? unverifiedCardClickResponse() : {});
        else reject(new Error("WS event not accepted"));
      };
    });
    void receipt.catch(() => {});
    if (!send(type, event, false, settle)) settle(false);
    return receipt;
  };
  const closeSdk = () => {
    for (const pending of outstanding.values()) pending.receipt?.(false);
    try {
      consume(ws?.close({ force: true }));
    } catch {}
  };
  const fault = (code, fatal = true) => {
    if (closed) return;
    if (fatal) {
      closed = true;
      closeSdk();
    }
    send("fault", { code }, fatal);
  };
  const overload = (code = "overload") => {
    if (overflow) return;
    overflow = true;
    closed = true;
    closeSdk();
    send("fault", { code }, true);
  };
  const flushHealth = () => {
    if (
      closed ||
      !pendingHealth ||
      [...outstanding.values()].some((f) => f.type === "health")
    )
      return;
    // One coalesced health slot, and never consume the last frame/4KiB
    // reserved for event progress. No health production loop or event queue.
    const size = Buffer.byteLength(
      JSON.stringify({
        ...context,
        seq: sent + 1,
        type: "health",
        payload: pendingHealth,
      }),
    );
    if (outstanding.size >= COUNT - 1 || bytes + size > TOTAL - 4096) return;
    const payload = pendingHealth;
    pendingHealth = null;
    send("health", payload);
  };
  const health = (requestId = null) => {
    if (closed) return;
    let raw;
    try {
      raw = ws?.getConnectionStatus?.();
      if (raw && typeof raw.then === "function") {
        consume(raw);
        raw = null;
      }
    } catch {}
    const state = [
      "idle",
      "connecting",
      "connected",
      "reconnecting",
      "failed",
    ].includes(raw?.state)
      ? raw.state
      : "unknown";
    const payload = {
      state,
      reconnectAttempts: time(raw?.reconnectAttempts),
      lastConnectTime: time(raw?.lastConnectTime),
      // SDK retry jitter adds a fractional millisecond to Date.now().
      nextConnectTime: Number.isFinite(raw?.nextConnectTime) && raw.nextConnectTime >= 0
        ? time(Math.ceil(raw.nextConnectTime))
        : null,
      lastCanonicalEventAt,
      ...(lastDisconnect && { lastDisconnect }),
      observedAt: Date.now(),
      requestId,
    };
    if (requestId || !pendingHealth?.requestId) pendingHealth = payload;
    flushHealth();
  };
  async function handle(encoded) {
    if (typeof encoded !== "string" || Buffer.byteLength(encoded) > MAX)
      throw Error();
    const f = JSON.parse(encoded);
    tree(f);
    if (
      !exact(f, [
        "v",
        "runId",
        "instanceId",
        "generation",
        "type",
        "payload",
      ]) ||
      f.v !== 2 ||
      !id(f.runId) ||
      !id(f.instanceId) ||
      !Number.isSafeInteger(f.generation) ||
      f.generation < 1
    )
      throw Error();
    if (
      context &&
      (f.runId !== context.runId ||
        f.instanceId !== context.instanceId ||
        f.generation !== context.generation)
    )
      throw Error();
    if (!context)
      context = {
        v: 2,
        runId: f.runId,
        instanceId: f.instanceId,
        generation: f.generation,
      };
    if (f.type === "ack") {
      if (
        !started ||
        !exact(f.payload, ["seq"]) ||
        !Number.isSafeInteger(f.payload.seq) ||
        f.payload.seq < 1 ||
        f.payload.seq > sent
      )
        throw Error();
      const pending = outstanding.get(f.payload.seq);
      if (pending) {
        outstanding.delete(f.payload.seq);
        bytes -= pending.size;
        pending.receipt?.(true);
      }
      // Exact duplicate ACKs do not grant credit. Old entries need no tombstones.
      flushHealth();
      return;
    }
    if (f.type === "release-ingress-ack") {
      if (!started || closed || !holdIngressAck || !exact(f.payload, []))
        throw Error();
      holdIngressAck = false;
      return;
    }
    if (f.type === "refresh") {
      if (
        !started ||
        closed ||
        !exact(f.payload, ["requestId"]) ||
        !id(f.payload.requestId)
      )
        throw Error();
      health(f.payload.requestId);
      return;
    }
    if (f.type === "dispose") {
      if (!exact(f.payload, [])) throw Error();
      closed = true;
      closeSdk();
      if (!disposedSent) {
        disposedSent = true;
        send("disposed", { state: "closed" }, true);
      }
      return;
    }
    const hasHold = Object.hasOwn(f.payload ?? {}, "holdIngressAck");
    const startKeys = ["appId", "appSecret", "botId", ...(hasHold ? ["holdIngressAck"] : [])];
    if (
      f.type !== "start" ||
      started ||
      closed ||
      (hasHold && f.payload.holdIngressAck !== true) ||
      (!exact(f.payload, startKeys) &&
        !(
          exact(f.payload, [...startKeys, "controlEvents"]) &&
          Array.isArray(f.payload.controlEvents) &&
          f.payload.controlEvents.length >= 1 &&
          f.payload.controlEvents.length <= 2 &&
          new Set(f.payload.controlEvents).size === f.payload.controlEvents.length &&
          f.payload.controlEvents.every((type) =>
            ["card-event", "comment-event"].includes(type),
          )
        )) ||
      !id(f.payload.appId) ||
      !id(f.payload.botId) ||
      typeof f.payload.appSecret !== "string" ||
      !f.payload.appSecret.trim() ||
      !f.payload.appSecret.isWellFormed() ||
      f.payload.appSecret.includes("\0") ||
      Buffer.byteLength(f.payload.appSecret) > 8192
    )
      throw Error();
    started = true;
    holdIngressAck = hasHold;
    const { appId, appSecret, botId } = f.payload;
    let opened = false, pendingRetryObservation = false;
    let ping = null, lastPongAt = null, watchdog = null;
    const logger = {
      ...quiet,
      trace(args) {
        if (!Array.isArray(args) || args.length !== 2) return;
        const [channel, event] = args;
        if (channel !== "[ws]") return;
        if (event === "ping success") {
          ping = { at: Date.now(), monotonic: performance.now() };
          watchdog = null;
        } else if (event === "update wsConfig with pong data") lastPongAt = Date.now();
      },
      warn(args) {
        if (!Array.isArray(args) || args.length !== 2) return;
        const [channel, event] = args;
        if (channel !== "[ws]" || typeof event !== "string" || !watchdogWarning.test(event))
          return;
        const at = Date.now();
        watchdog = {
          at,
          elapsed: ping ? time(Math.round(performance.now() - ping.monotonic)) : null,
          wallElapsed: ping ? time(at - ping.at) : null,
        };
      },
      debug(args) {
        if (!Array.isArray(args) || args.length !== 2) return;
        const [channel, event] = args;
        if (channel !== "[ws]" || event !== "client closed") return;
        lastDisconnect = {
          reason: watchdog ? "heartbeat_timeout" : "socket_closed",
          at: watchdog?.at ?? Date.now(),
          lastPingAt: ping?.at ?? null,
          lastPongAt,
          watchdogElapsedMs: watchdog?.elapsed ?? null,
          watchdogWallElapsedMs: watchdog?.wallElapsed ?? null,
        };
        ping = null;
        lastPongAt = null;
        watchdog = null;
      },
      error() {
        fault("sdk_event_error", false);
        if (opened || closed || pendingRetryObservation) return;
        pendingRetryObservation = true;
        // The first SDK retry has no onReconnecting callback. Read its own
        // schedule after this turn, without copying SDK log arguments.
        setImmediate(() => {
          pendingRetryObservation = false;
          if (!opened && !closed) health();
        });
      },
    };
    const handlers = {
      "im.message.receive_v1": (raw) => {
        if (closed) throw new Error("WS event not accepted");
        let event;
        try {
          event = parseFeishuInbound(raw, botId);
        } catch {
          fault("event_invalid", false);
          throw new Error("WS event not accepted");
        }
        if (event) {
          lastCanonicalEventAt = Date.now();
          return forwardIngress("canonical-event", event);
        }
        return {};
      },
    };
    const control = (type) => (raw) => {
      if (closed) throw new Error("WS event not accepted");
      let event;
      try {
        event = parseFeishuWsControl(type, raw);
      } catch {
        fault("event_invalid", false);
          return type === "card-event" ? unverifiedCardClickResponse() : {};
      }
      lastCanonicalEventAt = Date.now();
      return forwardIngress(type, event);
    };
    const controlEvents = f.payload.controlEvents ?? [];
    if (controlEvents.includes("card-event"))
      handlers["card.action.trigger"] = control("card-event");
    if (controlEvents.includes("comment-event"))
      handlers["drive.notice.comment_add_v1"] = control("comment-event");
    const dispatcher = new sdk.EventDispatcher({ logger }).register(handlers);
    ws = new sdk.WSClient({
      appId,
      appSecret,
      logger,
      loggerLevel: sdk.LoggerLevel?.trace,
      // SDK discovery already has its own 15 s timeout. Bound the subsequent
      // upgrade so a silent peer can reach the SDK's normal retry path.
      handshakeTimeoutMs: 10000,
      wsConfig: { pingTimeout: 30 },
      // The installed SDK clears isConnecting after invoking these callbacks
      // on a successful retry. Read the actual socket state after that stack.
      onReady: () => {
        opened = true;
        queueMicrotask(() => health());
      },
      onReconnected: () => queueMicrotask(() => health()),
      // SDK publishes the newly scheduled retry after onReconnecting returns.
      onReconnecting: () => queueMicrotask(() => health()),
      onError: () => fault("sdk_failed"),
    });
    health();
    try {
      await ws.start({ eventDispatcher: dispatcher });
    } catch {
      fault("sdk_start_failed");
    }
  }
  port.on("message", (encoded) => {
    void handle(encoded).catch(() => {
      if (context) fault("protocol_error");
      else port.close();
    });
  });
}
if (!isMainThread && process.argv[1] === fileURLToPath(import.meta.url))
  runFeishuWsWorker();
