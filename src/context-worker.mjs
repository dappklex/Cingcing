// Private parent IPC only. HTTP/MCP never receives this control surface.
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createContextControl } from "./context-control.mjs";
import {
  INTERACTIVE_AUTH_CHANNEL,
  interactiveAuthFrame,
  interactiveAuthWire,
} from "./managed-interactive-auth-protocol.mjs";
import {
  MANAGED_OUTBOUND_CHANNEL,
  OUTBOUND_LIMITS,
  validateOutboundRequest,
  validateOutboundReply,
} from "./managed-outbound-protocol.mjs";
const privatePost = process.send?.bind(process);
import {
  validControlId,
  publicControlError,
  validateControl,
  controlError,
  AUTHORITY_CHANNEL,
  MANAGED_ROUTE_CHANNEL,
  validateManagedRouteFrame,
  validateManagedRouteReply,
  validateManagedOutboundReady,
} from "./context-protocol.mjs";
let service, store, ownership, control, initializing, closing;
let inflight = 0;
let routeInflight = 0,
  routeBytes = 0;
const ids = new Set();
const bootId = randomUUID();
const outboundReplies = new Map();
let outboundReplyBytes = 0;
function outboundReply(frame) {
  try {
    validateOutboundRequest(frame);
  } catch {
    return;
  }
  if (
    !control ||
    closing ||
    !process.connected ||
    !privatePost ||
    frame.bootId !== bootId
  )
    return;
  const reserved =
    frame.action === "prepare"
      ? OUTBOUND_LIMITS.prepareReplyBytes
      : OUTBOUND_LIMITS.frameBytes;
  if (
    outboundReplies.has(frame.nonce) ||
    outboundReplies.size >= OUTBOUND_LIMITS.flights ||
    outboundReplyBytes + reserved > OUTBOUND_LIMITS.reservedBytes ||
    [...outboundReplies.values()].filter((r) => r.claimId === frame.claimId)
      .length >= OUTBOUND_LIMITS.flightsPerClaim
  )
    return;
  let settle;
  const done = new Promise((resolve) => {
    settle = resolve;
  });
  const slot = { reserved, claimId: frame.claimId, done };
  outboundReplies.set(frame.nonce, slot);
  outboundReplyBytes += reserved;
  const release = () => {
    if (outboundReplies.get(frame.nonce) !== slot) return;
    outboundReplies.delete(frame.nonce);
    outboundReplyBytes -= reserved;
    settle();
  };
  const { input, ...header } = frame;
  try {
    let outcome;
    try {
      outcome = { result: control.managedOutboundFrame(frame) };
    } catch (e) {
      const { code: raw, outcome: status } = e ?? {};
      const code =
        raw === "store_unavailable"
          ? "storage_unavailable"
          : [
                "outbound_conflict",
                "authorization_revoked",
                "capacity_exhausted",
                "delivery_blocked",
                "target_conflict",
                "attempt_conflict",
                "receipt_conflict",
                "owner_conflict",
                "attempt_unknown",
              ].includes(raw)
            ? raw
            : "context_control_failed";
      outcome = {
        error: {
          code,
          outcome:
            status === "outcome_unknown" ? "outcome_unknown" : "not_submitted",
        },
      };
    }
    const reply = { ...header, ...outcome };
    validateOutboundReply(reply);
    privatePost(reply, release);
  } catch {
    release();
  }
}

function close() {
  return (closing ??= (async () => {
    await initializing?.catch(() => {});
    await Promise.all([...outboundReplies.values()].map((r) => r.done));
    let failure, result;
    try {
      if (control) result = await control.close();
      else await service?.close();
    } catch (e) {
      failure = e;
    } finally {
      store?.close();
      ownership?.close();
    }
    if (failure) throw failure;
    return result ?? true;
  })());
}
async function init(args) {
  if (
    !args ||
    Object.getPrototypeOf(args) !== Object.prototype ||
    Object.keys(args).length !== 1 ||
    typeof args.databasePath !== "string" ||
    args.databasePath.length > 4096 ||
    !isAbsolute(args.databasePath) ||
    args.databasePath.includes("\0")
  )
    throw controlError();
  if (Number(process.versions.node.split(".")[0]) < 24) throw controlError();
  const { ConversationStore } = await import("./conversation-store.mjs");
  const { createContextService } = await import("./context-service.mjs");
  const { DatabaseSync } = await import("node:sqlite");
  const lockPath = args.databasePath + ".owner.sqlite";
  try {
    if (lstatSync(lockPath).isSymbolicLink()) throw controlError();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  ownership = new DatabaseSync(lockPath);
  chmodSync(lockPath, 0o600);
  ownership.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
  store = new ConversationStore(args.databasePath);
  service = await createContextService({ store });
  control = createContextControl({
    store,
    service,
    authorityBoot: bootId,
    outboundReadyPost(frame) {
      validateManagedOutboundReady(frame);
      if (!closing && process.connected && privatePost)
        privatePost(frame, () => {});
    },
    interactivePost(frame, guard) {
      const packet = interactiveAuthWire(frame);
      if (guard() !== undefined) throw controlError("policy_unavailable");
      if (closing || !process.connected || !privatePost)
        throw controlError("policy_unavailable");
      privatePost(packet, () => {});
    },
  });
  return { endpoint: service.endpoint, bootId, ledgerFileId: store.ledgerFileId };
}
process.on("disconnect", () => {
  void close()
    .catch(() => {})
    .finally(() => process.exit(0));
});
process.on("message", (message) => {
  if (message?.channel === MANAGED_OUTBOUND_CHANNEL) {
    outboundReply(message);
    return;
  }
  if (message?.channel === INTERACTIVE_AUTH_CHANNEL) {
    try {
      if (control && !closing && process.connected) {
        const reply = control.interactiveFrame(message);
        if (reply) {
          const packet = interactiveAuthWire(reply);
          control.assertInteractiveReply(reply);
          if (!closing && process.connected) privatePost(packet, () => {});
        }
      }
    } catch {}
    return;
  }
  if (message?.channel === MANAGED_ROUTE_CHANNEL) {
    // Fixed original-fork port, separate from generic/model control actions.
    try {
      validateManagedRouteFrame(message);
    } catch {
      return;
    }
    const frame = JSON.parse(JSON.stringify(message)),
      bytes = Buffer.byteLength(JSON.stringify(frame));
    const head = {
      channel: MANAGED_ROUTE_CHANNEL,
      version: 1,
      bootId,
      nonce: frame.nonce,
      action: frame.action,
      activationId: frame.activationId,
      attachmentId: frame.attachmentId,
    };
    const reply = (value) => {
      const packet = { ...head, ...value };
      validateManagedRouteReply(packet);
      if (process.connected) process.send(packet, () => {});
    };
    if (routeInflight >= 128 || routeBytes + bytes > 2 * 1024 * 1024) {
      try {
        reply({
          error: publicControlError(controlError("activation_unconfirmed")),
        });
      } catch {}
      return;
    }
    routeInflight++;
    routeBytes += bytes;
    void (async () => {
      try {
        if (initializing) await initializing;
        if (!control || closing) throw controlError();
        reply({ result: await control.managedRouteFrame(frame) });
      } catch (e) {
        try {
          reply({ error: publicControlError(e) });
        } catch {}
      } finally {
        routeInflight--;
        routeBytes -= bytes;
      }
    })();
    return;
  }
  if (message?.channel === AUTHORITY_CHANNEL) {
    // Synchronous retirement bypasses the managed/model control queue.
    try {
      if (control && !closing && process.connected)
        process.send(control.authorityFrame(message), () => {});
    } catch {}
    return;
  }
  const { id, action, args = {} } = message ?? {};
  if (!validControlId(id)) return;
  const reply = (value) => {
    if (process.connected)
      process.send({ id, ...value }, () => {
        if (action === "close" && !value.error) process.disconnect();
      });
  };
  if (ids.has(id) || inflight >= 100) {
    reply({ error: publicControlError(controlError()) });
    return;
  }
  ids.add(id);
  inflight++;
  void (async () => {
    try {
      if (
        !message ||
        Object.keys(message).some((k) => !["id", "action", "args"].includes(k))
      )
        throw controlError();
      let result;
      if (action === "init") {
        if (initializing || control || closing) throw controlError();
        initializing = init(args);
        try {
          result = await initializing;
        } catch (e) {
          await close().catch(() => {});
          throw e;
        }
      } else {
        validateControl(action, args);
        if (initializing) await initializing;
        if (!control || closing) throw controlError();
        result =
          action === "close"
            ? await close()
            : await control.handle(action, args);
      }
      reply({ result: result ?? null });
    } catch (e) {
      reply({ error: publicControlError(e) });
    } finally {
      ids.delete(id);
      inflight--;
    }
  })();
});
