// Trusted entry only. No module/method selection is accepted over IPC.
import { isMainThread, parentPort } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import * as sdkDefault from "@larksuiteoapi/node-sdk";
import { parseFeishuInbound } from "./feishu-inbound.mjs";
const MAX = 1024 * 1024,
  COUNT = 128,
  TOTAL = 2 * MAX;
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
    closed = false,
    sent = 0,
    bytes = 0,
    overflow = false,
    lastCanonicalEventAt = null;
  const send = (type, payload, reserved = false) => {
    if (!context) return;
    const frame = JSON.stringify({ ...context, type, payload });
    const size = Buffer.byteLength(frame);
    if (size > MAX || (!reserved && (sent >= COUNT || bytes + size > TOTAL))) {
      overload();
      return false;
    }
    if (!reserved) {
      sent++;
      bytes += size;
    }
    port.postMessage(frame);
    return true; // String-only, no transfer list, checked before clone.
  };
  const closeSdk = () => {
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
    send("fault", { code });
  };
  const overload = () => {
    if (overflow) return;
    overflow = true;
    closed = true;
    closeSdk();
    send("fault", { code: "overload" }, true);
  };
  const health = () => {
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
    send("health", {
      state,
      reconnectAttempts: time(raw?.reconnectAttempts),
      lastConnectTime: time(raw?.lastConnectTime),
      nextConnectTime: time(raw?.nextConnectTime),
      lastCanonicalEventAt,
    });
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
      f.v !== 1 ||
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
        v: 1,
        runId: f.runId,
        instanceId: f.instanceId,
        generation: f.generation,
      };
    if (f.type === "dispose") {
      if (!exact(f.payload, [])) throw Error();
      closed = true;
      closeSdk();
      send("disposed", { state: "closed" });
      return;
    }
    if (
      f.type !== "start" ||
      started ||
      closed ||
      !exact(f.payload, ["appId", "appSecret", "botId"]) ||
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
    const { appId, appSecret, botId } = f.payload;
    const logger = { ...quiet, error: () => fault("sdk_event_error", false) };
    const dispatcher = new sdk.EventDispatcher({ logger }).register({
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
          if (!send("canonical-event", event))
            throw new Error("WS event not accepted");
        }
        return {};
      },
    });
    ws = new sdk.WSClient({
      appId,
      appSecret,
      logger,
      wsConfig: { pingTimeout: 30 },
      onReady: health,
      onReconnected: health,
      onReconnecting: health,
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
