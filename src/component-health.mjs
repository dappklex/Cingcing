import { types } from "node:util";
import { isFeishuWsDisconnect } from "./feishu-ws-control.mjs";
// Display facts only. None of these fields grants source/routing authority.
const states = new Set([
  "connecting",
  "connected",
  "reconnecting",
  "closed",
  "blocked",
  "unknown",
]);
const startupFaults = new Set([
  "CONNECTION_PREPARATION_FAILED", "CONNECTION_CREDENTIAL_UNAVAILABLE",
  "CONNECTION_SOURCE_CHANGED", "BOT_IDENTITY_FAILED", "BOT_IDENTITY_NETWORK",
  "BOT_IDENTITY_API_REFUSED", "BOT_IDENTITY_TIMEOUT", "WS_START_FAILED",
  "WS_START_TIMEOUT", "WS_RETRY_START_TIMEOUT", "WS_READY_ACK_TIMEOUT",
  "WS_SDK_START_FAILED", "WS_HOST_START_FAILED",
  "WS_DISPOSAL_UNCONFIRMED",
]);
export function connectionFaultCode(error) {
  const code = error && typeof error === "object" && !types.isProxy(error)
    ? Object.getOwnPropertyDescriptor(error, "connectionFault")?.value
    : undefined;
  return startupFaults.has(code) ? code : "CONNECT_FAILED";
}
const codes = new Set([
  ...startupFaults,
  "WS_TRANSPORT_ERROR",
  "WS_CONNECTION_FAILED",
  "EVENT_ERROR",
  "HANDLER_FAILED",
  "CONNECT_FAILED",
  "OPERATION_FAILED",
  "SEND_UNCERTAIN",
  "DELIVERY_FAILED",
  "TIMEOUT",
]);
export const healthTime = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
export function healthFault(stage, code, generation, at) {
  return {
    stage: ["transport", "ingress", "execution", "egress"].includes(stage)
      ? stage
      : "execution",
    code: codes.has(code) ? code : "OPERATION_FAILED",
    generation: healthTime(generation) ?? 0,
    at: healthTime(at),
  };
}
const fault = (f) =>
  f ? healthFault(f.stage, f.code, f.generation, f.at) : null;
// Snapshot capability is synchronous. Drain rejected native promises even if
// they shadow then; failures and async/custom values degrade to unavailable.
function readSnapshot(read, keys) {
  try {
    const value = read();
    if (!value || typeof value !== "object") return null;
    let promise = false;
    try {
      void Promise.prototype.then.call(
        value,
        () => {},
        () => {},
      );
      promise = true;
    } catch {}
    if (promise) return null;
    const then = value.then;
    if (typeof then === "function") {
      void new Promise((resolve, reject) =>
        Reflect.apply(then, value, [resolve, reject]),
      ).catch(() => {});
      return null;
    }
    return Object.fromEntries(keys.map((key) => [key, value[key]]));
  } catch {
    return null;
  }
}
export function sdkHealth(
  ws,
  { generation = 0, lastCanonicalEventAt = null, closed = false } = {},
) {
  const raw = readSnapshot(
    () => ws?.getConnectionStatus?.(),
    ["state", "reconnectAttempts", "lastConnectTime", "nextConnectTime"],
  );
  const available = raw !== null;
  const sdkState = [
    "idle",
    "connecting",
    "connected",
    "reconnecting",
    "failed",
  ].includes(raw?.state)
    ? raw.state
    : "unknown";
  return {
    capability: available ? "available" : "unavailable",
    state: closed
      ? "closed"
      : sdkState === "failed"
        ? "blocked"
        : states.has(sdkState)
          ? sdkState
          : "unknown",
    sdkState,
    generation: healthTime(generation) ?? 0,
    reconnectAttempts: healthTime(raw?.reconnectAttempts),
    lastConnectTime: healthTime(raw?.lastConnectTime),
    nextConnectTime: healthTime(raw?.nextConnectTime),
    lastCanonicalEventAt: healthTime(lastCanonicalEventAt),
  };
}
export function componentHealth(
  project,
  connection,
  state,
  { closed = false } = {},
) {
  const saved = project.componentHealth ?? {},
    generation = saved.transport?.generation ?? 0;
  const observed = readSnapshot(
    () => connection?.getHealthSnapshot?.(),
    [
      "capability",
      "state",
      "reconnectAttempts",
      "lastConnectTime",
      "nextConnectTime",
      "lastCanonicalEventAt",
      "lastDisconnect",
    ],
  );
  const capability =
    observed?.capability === "available" ? "available" : "unavailable";
  const transport = {
    state:
      closed || project.status !== "active"
        ? "closed"
        : connection
          ? states.has(observed?.state)
            ? observed.state
            : "unknown"
          : states.has(saved.transport?.state) &&
              saved.transport.state !== "connected"
            ? saved.transport.state
            : "unknown",
    capability,
    legacyReady: Boolean(
      connection &&
        capability === "unavailable" &&
        project.connectionStatus === "connected",
    ),
    generation: healthTime(generation) ?? 0,
    lastTransitionAt: healthTime(saved.transport?.lastTransitionAt),
    reconnectAttempts: healthTime(observed?.reconnectAttempts),
    lastConnectTime: healthTime(observed?.lastConnectTime),
    nextConnectTime: healthTime(observed?.nextConnectTime),
    ...(isFeishuWsDisconnect(observed?.lastDisconnect) && {
      lastDisconnect: { ...observed.lastDisconnect },
    }),
    fault: fault(saved.transport?.fault),
  };
  const messages = (state.messages ?? []).filter(
      (m) => m.projectId === project.id && m.direction === "outbound",
    ),
    uncertain = messages.filter((m) => m.status === "uncertain");
  const deliveries = (state.deliveries ?? []).filter(
    (d) => d.projectId === project.id,
  );
  const count = (rows, status) =>
    rows.filter((r) => r.status === status).length;
  const uncertainAt = uncertain
    .map((m) => healthTime(m.attemptedAt ?? m.failedAt ?? m.createdAt))
    .filter((v) => v !== null);
  const lastCanonicalEventAt = healthTime(
    observed?.lastCanonicalEventAt ?? saved.ingress?.lastCanonicalEventAt,
  );
  return {
    transport,
    ingress: {
      state: saved.ingress?.fault
        ? "blocked"
        : lastCanonicalEventAt !== null
          ? "observing"
          : "unknown",
      lastCanonicalEventAt,
      fault: fault(saved.ingress?.fault),
      lastFault: fault(saved.ingress?.lastFault),
    },
    execution: {
      queuedCount: count(deliveries, "queued"),
      blockedCount: count(deliveries, "blocked"),
      acceptedCount: deliveries.filter((d) =>
        ["input_accepted", "turn_started"].includes(d.status),
      ).length,
      uncertainCount: count(deliveries, "uncertain"),
      fault: fault(saved.execution?.fault),
    },
    egress: {
      pendingCount: count(messages, "queued"),
      sendingCount: count(messages, "sending"),
      uncertainCount: uncertain.length,
      oldestUncertainAt: uncertainAt.length
        ? uncertainAt.reduce((a, b) => Math.min(a, b), Infinity)
        : null,
      fault: uncertain.length
        ? healthFault(
            "egress",
            uncertain.some((m) => m.errorCode === "TIMEOUT")
              ? "TIMEOUT"
              : "SEND_UNCERTAIN",
            generation,
            uncertainAt.length
              ? uncertainAt.reduce((a, b) => Math.min(a, b), Infinity)
              : null,
          )
        : fault(saved.egress?.fault),
    },
  };
}
export function connectionLabel(health, legacy) {
  const t = health.transport;
  if (t.state === "blocked") return "error";
  if (t.state === "closed") return legacy === "error" ? "error" : "offline";
  if (t.capability === "unavailable") {
    if (legacy === "connected") return t.legacyReady ? legacy : "unknown";
    return ["connecting", "reconnecting", "error", "offline"].includes(legacy)
      ? legacy
      : t.state;
  }
  return t.state;
}
