// Fixed C2 wire validation and correlation only. The bridge must supply actual
// fork, source, transaction and native completion evidence at its boundaries.
import { createHash } from "node:crypto";
import { types } from "node:util";

export const MANAGED_OUTBOUND_CHANNEL = "managed-outbound-v1";
export const OUTBOUND_LIMITS = Object.freeze({
  decisionMs: 5000,
  prepareReplyBytes: 2 * 1024 * 1024,
  frameBytes: 32 * 1024,
  reservedBytes: 4 * 1024 * 1024,
  flights: 4,
  claims: 2,
  flightsPerClaim: 2,
  tombstones: 128,
  repeatsPerAction: 8,
});
const actions = ["prepare", "begin", "complete", "uncertain", "lookup"];
const headers = [
  "channel",
  "version",
  "bootId",
  "nonce",
  "action",
  "activationId",
  "attachmentId",
  "claimId",
];
const attemptKeys = ["outboxId", "attemptId", "targetDigest"];
const receiptKeys = [
  "attemptId",
  "targetDigest",
  "receiptId",
  "externalMessageId",
];
const targetKeys = [
  "version",
  "projectId",
  "channelId",
  "agentId",
  "conversationId",
  "ownerId",
  "endpointId",
  "actorId",
  "sourceKey",
  "authorizationVersion",
  "approvalId",
  "approvalRevision",
  "appId",
  "brand",
  "externalChatId",
  "chatType",
  "targetId",
  "bindingRevision",
];
const dispositions = [
  "TIMEOUT",
  "TRANSPORT_ERROR",
  "MISSING_RECEIPT",
  "INVALID_RESPONSE",
  "OBSERVER_UNCONFIRMED",
  "DURABILITY_UNKNOWN",
  "CONNECTION_LOST",
  "AUTHORITY_REVOKED",
  "CONTEXT_CHANGED",
];
const errorCodes = [
  "invalid_frame",
  "outbound_conflict",
  "capacity_exhausted",
  "already_begun",
  "authorization_revoked",
  "context_control_failed",
  "storage_unavailable",
  "delivery_unknown",
  "delivery_blocked",
  "target_conflict",
  "attempt_conflict",
  "receipt_conflict",
  "owner_conflict",
  "attempt_unknown",
];
const inputKeys = {
  prepare: ["sourceKey", "dispatchId"],
  begin: [...attemptKeys, "receiptId"],
  complete: ["outboxId", ...receiptKeys],
  uncertain: [...attemptKeys, "code"],
  lookup: [...attemptKeys, "operationNonce"],
};

function requireFact(ok, code = "invalid_frame") {
  if (!ok)
    throw Object.assign(new Error("Managed outbound protocol refused"), {
      code,
    });
}

// Copy own descriptors into null-prototype records before any serialization.
// The exact schema has fixed depth and permits no caller-defined callbacks.
function record(value, keys) {
  requireFact(
    value &&
      typeof value === "object" &&
      !types.isProxy(value) &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === keys.length,
  );
  const copy = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireFact(descriptor?.enumerable && Object.hasOwn(descriptor, "value"));
    copy[key] = descriptor.value;
  }
  return copy;
}
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uuid = (value) =>
  typeof value === "string" &&
  value.length === 36 &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    value,
  );
const id = (value) =>
  typeof value === "string" &&
  value.length <= 512 &&
  !!value.trim() &&
  value.isWellFormed() &&
  !/[\x00-\x1f\x7f-\x9f]/u.test(value) &&
  Buffer.byteLength(value) <= 512;
const hash = (value) =>
  typeof value === "string" &&
  value.length === 64 &&
  /^[a-f0-9]{64}$/.test(value);
const revision = (value, min) => Number.isSafeInteger(value) && value >= min;
const matches = (left, right, keys) =>
  keys.every((key) => left[key] === right[key]);

function header(raw, field) {
  const packet = record(raw, [...headers, field]);
  requireFact(
    packet.channel === MANAGED_OUTBOUND_CHANNEL &&
      packet.version === 1 &&
      uuid(packet.bootId) &&
      uuid(packet.nonce) &&
      uuid(packet.claimId) &&
      id(packet.attachmentId) &&
      id(packet.activationId) &&
      actions.includes(packet.action),
  );
  return packet;
}

function checkAttempt(value) {
  requireFact(
    id(value.outboxId) && uuid(value.attemptId) && hash(value.targetDigest),
  );
}

function checkReceipt(value) {
  requireFact(
    uuid(value.attemptId) &&
      hash(value.targetDigest) &&
      uuid(value.receiptId) &&
      id(value.externalMessageId),
  );
}

function copyRequest(raw) {
  const frame = header(raw, "input");
  const input = record(frame.input, inputKeys[frame.action]);
  if (frame.action === "prepare") {
    requireFact(id(input.sourceKey) && id(input.dispatchId));
  } else {
    checkAttempt(input);
    if (frame.action === "begin") requireFact(uuid(input.receiptId));
    if (frame.action === "complete") checkReceipt(input);
    if (frame.action === "uncertain")
      requireFact(dispositions.includes(input.code));
    if (frame.action === "lookup")
      requireFact(input.operationNonce === null || uuid(input.operationNonce));
  }
  frame.input = Object.freeze(input);
  requireFact(bytes(frame) <= OUTBOUND_LIMITS.frameBytes);
  return Object.freeze(frame);
}

function copyTarget(raw) {
  const target = record(raw, targetKeys);
  requireFact(
    target.version === 1 &&
      ["feishu", "lark"].includes(target.brand) &&
      ["p2p", "group"].includes(target.chatType) &&
      revision(target.authorizationVersion, 1) &&
      revision(target.approvalRevision, 1) &&
      revision(target.bindingRevision, 0),
  );
  for (const key of targetKeys) {
    if (
      ![
        "version",
        "brand",
        "chatType",
        "authorizationVersion",
        "approvalRevision",
        "bindingRevision",
      ].includes(key)
    )
      requireFact(id(target[key]));
  }
  requireFact(bytes(target) <= 16384);
  return Object.freeze(target);
}

function dataValue(value, key) {
  requireFact(value && typeof value === "object" && !types.isProxy(value));
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  requireFact(descriptor?.enumerable && Object.hasOwn(descriptor, "value"));
  return descriptor.value;
}

function copyResult(action, raw) {
  const state = dataValue(raw, "state");
  let value;
  switch (action) {
    case "prepare":
      if (state === "not_ready") return record(raw, ["state"]);
      if (state === "terminal") {
        value = record(raw, ["state", "outboxId", "status"]);
        requireFact(
          id(value.outboxId) &&
            ["sent", "uncertain", "already_attempted", "blocked"].includes(
              value.status,
            ),
        );
        return value;
      }
      value = record(raw, [
        "state",
        "outboxId",
        "target",
        "targetDigest",
        "text",
      ]);
      requireFact(
        state === "prepared" && id(value.outboxId) && hash(value.targetDigest),
      );
      requireFact(
        typeof value.text === "string" &&
          value.text.length <= 200000 &&
          value.text.isWellFormed() &&
          !!value.text.trim() &&
          !value.text.includes("\0") &&
          Buffer.byteLength(value.text) <= 200000,
      );
      value.target = copyTarget(value.target);
      requireFact(digest(value.target) === value.targetDigest);
      return value;
    case "begin":
      value = record(
        raw,
        state === "sending"
          ? ["state", ...attemptKeys, "grant"]
          : ["state", ...attemptKeys],
      );
      checkAttempt(value);
      requireFact(
        (state === "sending" && value.grant === "send_once") ||
          state === "already_begun",
      );
      return value;
    case "complete":
    case "uncertain":
      if (action === "complete" && state === "uncertain") {
        value=record(raw,["state",...attemptKeys,"code"]);
        checkAttempt(value);
        requireFact(value.code==="INVALID_RESPONSE");
        return value;
      }
      if (action === "uncertain" && state === "uncertain") {
        value = record(raw, ["state", ...attemptKeys]);
        checkAttempt(value);
        return value;
      }
      value = record(raw, ["state", "outboxId", ...receiptKeys]);
      requireFact(state === "sent" && id(value.outboxId));
      checkReceipt(value);
      return value;
    case "lookup":
      value = record(raw, [...attemptKeys, "state", "receipt", "operation"]);
      requireFact(["pending", "sending", "sent", "uncertain"].includes(state));
      if (state === "pending")
        requireFact(
          id(value.outboxId) &&
            value.attemptId === null &&
            hash(value.targetDigest),
        );
      else checkAttempt(value);
      if (state === "sent") {
        value.receipt = record(value.receipt, receiptKeys);
        checkReceipt(value.receipt);
        requireFact(
          matches(value.receipt, value, ["attemptId", "targetDigest"]),
        );
        Object.freeze(value.receipt);
      } else requireFact(value.receipt === null);
      if (value.operation !== null) {
        value.operation = record(value.operation, [
          "nonce",
          "payloadDigest",
          "state",
        ]);
        requireFact(
          uuid(value.operation.nonce) &&
            hash(value.operation.payloadDigest) &&
            ["completed", "unknown", "unobserved","receipt_conflict"].includes(
              value.operation.state,
            ),
        );
        Object.freeze(value.operation);
      }
      return value;
  }
}

function copyReply(raw) {
  requireFact(raw && typeof raw === "object" && !types.isProxy(raw));
  const failed = Object.hasOwn(raw, "error");
  const packet = header(raw, failed ? "error" : "result");
  if (failed) {
    const error = record(packet.error, ["code", "outcome"]);
    requireFact(
      errorCodes.includes(error.code) &&
        ["not_submitted", "outcome_unknown"].includes(error.outcome),
    );
    packet.error = Object.freeze(error);
  } else
    packet.result = Object.freeze(copyResult(packet.action, packet.result));
  const limit =
    packet.action === "prepare" && !failed
      ? OUTBOUND_LIMITS.prepareReplyBytes
      : OUTBOUND_LIMITS.frameBytes;
  requireFact(bytes(packet) <= limit);
  return Object.freeze(packet);
}

export function validateOutboundRequest(raw) {
  copyRequest(raw);
}

export function validateOutboundReply(raw) {
  copyReply(raw);
}

// The digest covers the complete captured request, including the original nonce
// and fork/claim correlation. Field order is fixed by copyRequest.
export function outboundOperationDigest(raw) {
  return digest(copyRequest(raw));
}

const associationKeys = ["bootId", "attachmentId", "activationId", "claimId"];
const sourceKeys = ["bootId", "attachmentId", "activationId"];
const mutation = (action) =>
  ["begin", "complete", "uncertain"].includes(action);

export function createOutboundOperationLedger() {
  const claims = new Map();
  const tombstones = new Map();
  const flights = new Map();
  let reservedBytes = 0;
  let bootId;
  let lastTime = 0;

  function clock(now) {
    requireFact(
      Number.isFinite(now) &&
        now >= lastTime &&
        now <= Number.MAX_SAFE_INTEGER - OUTBOUND_LIMITS.decisionMs,
    );
    lastTime = now;
  }

  function getFlight(nonce) {
    requireFact(uuid(nonce));
    const flight = flights.get(nonce);
    requireFact(flight, "outbound_conflict");
    return flight;
  }

  function release(flight) {
    flights.delete(flight.frame.nonce);
    flight.claim.flights.delete(flight);
    reservedBytes -= flight.reservation;
  }

  function reserve(raw, now) {
    const frame = copyRequest(raw);
    clock(now);
    requireFact(
      (bootId === undefined || bootId === frame.bootId) &&
        !tombstones.has(frame.claimId),
      "outbound_conflict",
    );
    const { action, input } = frame;
    const existing = claims.get(frame.claimId);
    if (!existing) {
      requireFact(action === "prepare", "outbound_conflict");
      requireFact(
        claims.size < OUTBOUND_LIMITS.claims &&
          claims.size + tombstones.size < OUTBOUND_LIMITS.tombstones,
        "capacity_exhausted",
      );
      for (const other of [...claims.values(), ...tombstones.values()]) {
        requireFact(
          !matches(other.header, frame, sourceKeys) ||
            (other.sourceKey !== input.sourceKey &&
              other.dispatchId !== input.dispatchId),
          "outbound_conflict",
        );
      }
    }
    const claim = existing ?? {
      header: frame,
      sourceKey: input.sourceKey,
      dispatchId: input.dispatchId,
      flights: new Set(),
      nonces: new Set(),
      counts: Object.create(null),
    };
    requireFact(
      matches(claim.header, frame, associationKeys),
      "outbound_conflict",
    );
    for (const other of [...claims.values(), ...tombstones.values()])
      requireFact(!other.nonces.has(frame.nonce), "outbound_conflict");
    // Separate plain reads and reconciliation from mutation allowances. A
    // flood of read attempts cannot consume the claim's receipt allowance.
    const allowance =
      action === "lookup" && input.operationNonce !== null
        ? "reconcile"
        : action;
    const count = claim.counts[allowance] ?? 0;
    requireFact(count < OUTBOUND_LIMITS.repeatsPerAction, "capacity_exhausted");

    const reservation =
      action === "prepare"
        ? OUTBOUND_LIMITS.prepareReplyBytes
        : OUTBOUND_LIMITS.frameBytes;
    requireFact(
      flights.size < OUTBOUND_LIMITS.flights &&
        claim.flights.size < OUTBOUND_LIMITS.flightsPerClaim &&
        reservedBytes + reservation <= OUTBOUND_LIMITS.reservedBytes,
      "capacity_exhausted",
    );

    let reconciles;
    if (action === "prepare") {
      requireFact(
        !claim.retired &&
          !claim.prepared &&
          !claim.terminal &&
          !claim.flights.size &&
          matches(claim, input, ["sourceKey", "dispatchId"]),
        "outbound_conflict",
      );
    } else if (action === "begin") {
      requireFact(
        !claim.retired &&
          claim.prepared &&
          !claim.begin &&
          !claim.flights.size &&
          matches(claim.prepared, input, ["outboxId", "targetDigest"]),
        "outbound_conflict",
      );
    } else {
      requireFact(
        claim.begin && matches(claim.begin.frame.input, input, attemptKeys),
        "outbound_conflict",
      );
      if (action === "complete") {
        requireFact(
          claim.begin.frame.input.receiptId === input.receiptId &&
            (!claim.receipt || matches(claim.receipt, input, receiptKeys)),
          "outbound_conflict",
        );
      }
      if (claim.flights.size) {
        const [original] = claim.flights;
        requireFact(
          mutation(original.frame.action) &&
            original.decisionClosed &&
            ((action === "lookup" &&
              input.operationNonce === original.frame.nonce) ||
              (action === "complete" &&
                original.frame.action === "complete" &&
                matches(original.frame.input, input, receiptKeys))),
          "outbound_conflict",
        );
        if (action === "lookup") reconciles = original;
      }
      if (action === "lookup" && input.operationNonce !== null)
        requireFact(reconciles, "outbound_conflict");
    }

    const flight = {
      frame,
      claim,
      reservation,
      reconciles,
      payloadDigest: digest(frame),
      deadline: now + OUTBOUND_LIMITS.decisionMs,
      decisionClosed: false,
    };
    bootId ??= frame.bootId;
    if (!existing) claims.set(frame.claimId, claim);
    claim.nonces.add(frame.nonce);
    claim.counts[allowance] = count + 1;
    claim.flights.add(flight);
    flights.set(frame.nonce, flight);
    reservedBytes += reservation;
    if (action === "begin") claim.begin = flight;
    if (action === "complete") claim.receipt ??= input;
    if (action !== "begin" && action !== "prepare") {
      claim.disarmed = true;
      claim.beginCandidate = false;
    }
    return Object.freeze({
      deadline: flight.deadline,
      reservedBytes: reservation,
      payloadDigest: flight.payloadDigest,
      frame: Object.freeze({ ...frame, input: Object.freeze({ ...input }) }),
    });
  }

  function reconcile(flight, result) {
    if (result.operation === null) return;
    const peer = flight.reconciles;
    requireFact(
      peer &&
        result.operation.nonce === peer.frame.nonce &&
        result.operation.payloadDigest === peer.payloadDigest,
      "outbound_conflict",
    );
    const conflict = result.operation.state === "receipt_conflict";
    if (conflict) requireFact(peer.frame.action==="complete" && result.state==="uncertain","outbound_conflict");
    if (
      (!conflict && result.operation.state !== "completed") ||
      flights.get(peer.frame.nonce) !== peer
    )
      return;
    const action = peer.frame.action;
    if (action === "complete" && !conflict) {
      requireFact(
        result.state === "sent" &&
          matches(result.receipt, peer.frame.input, receiptKeys),
        "outbound_conflict",
      );
    }
    if (action === "uncertain")
      requireFact(
        ["uncertain", "sent"].includes(result.state),
        "outbound_conflict",
      );
    release(peer);
    if (action === "begin" && result.state === "pending")
      peer.claim.beginAbsent = true;
    return peer.frame.nonce;
  }

  function receive(raw, now) {
    const packet = copyReply(raw);
    const flight = flights.get(packet.nonce);
    if (!flight) {
      const claim = claims.get(packet.claimId);
      if (
        claim?.beginCandidate &&
        matches(claim.begin.frame, packet, headers) &&
        claim.begin.replyDigest !== digest(packet)
      ) {
        claim.disarmed = true;
        claim.beginCandidate = false;
      }
      requireFact(false, "outbound_conflict");
    }
    const { frame, claim } = flight;
    requireFact(matches(frame, packet, headers), "outbound_conflict");
    clock(now);
    const timely = !flight.decisionClosed && now < flight.deadline;
    if (packet.error) {
      flight.decisionClosed = true;
      // A wire error on a posted mutation carries no proof that the original
      // handler finished. Explicit reconciliation or its actual result is required.
      if (packet.error.outcome === "not_submitted" && !mutation(frame.action))
        release(flight);
      return Object.freeze({ timely, error: packet.error });
    }
    const result = packet.result;
    let reconciledNonce;
    if (frame.action === "prepare") {
      if (result.state === "prepared") {
        requireFact(
          result.target.sourceKey === frame.input.sourceKey,
          "outbound_conflict",
        );
        if (timely && !claim.retired)
          claim.prepared = {
            outboxId: result.outboxId,
            targetDigest: result.targetDigest,
          };
      }
      if (result.state === "terminal") claim.terminal = true;
    } else {
      requireFact(
        matches(frame.input, result, ["outboxId", "targetDigest"]) &&
          (result.attemptId === frame.input.attemptId ||
            (frame.action === "lookup" && result.state === "pending")),
        "outbound_conflict",
      );
      if (result.state === "sent") {
        const receipt = frame.action === "lookup" ? result.receipt : result;
        requireFact(
          receipt.receiptId === claim.begin.frame.input.receiptId &&
            claim.receipt &&
            matches(receipt, claim.receipt, receiptKeys),
          "outbound_conflict",
        );
      }
      if (frame.action === "lookup")
        reconciledNonce = reconcile(flight, result);
      if (result.state === "sent") claim.terminal = true;
      if (frame.action === "begin") {
        flight.replyDigest = digest(packet);
        claim.beginCandidate =
          timely &&
          !claim.retired &&
          result.state === "sending" &&
          !claim.disarmed;
      }
    }
    release(flight);
    // Only consumeBegin exposes the wire candidate. Ordinary receive results
    // can report what was observed even after expiry without recreating it.
    const observed =
      frame.action === "begin"
        ? Object.freeze({
            state: result.state,
            outboxId: result.outboxId,
            attemptId: result.attemptId,
            targetDigest: result.targetDigest,
          })
        : result;
    return Object.freeze({
      timely,
      result: observed,
      ...(reconciledNonce ? { reconciledNonce } : {}),
    });
  }

  return Object.freeze({
    reserve,
    receive,
    expire(now) {
      clock(now);
      const expired = [];
      for (const flight of flights.values()) {
        if (!flight.decisionClosed && now >= flight.deadline) {
          flight.decisionClosed = true;
          expired.push(flight.frame.nonce);
        }
      }
      return Object.freeze(expired);
    },
    markUnknown(nonce) {
      getFlight(nonce).decisionClosed = true;
    },
    consumeBegin(nonce, now) {
      requireFact(uuid(nonce));
      clock(now);
      const claim = [...claims.values()].find(
        (item) => item.begin?.frame.nonce === nonce,
      );
      requireFact(
        claim?.beginCandidate &&
          !claim.retired &&
          !claim.disarmed &&
          now < claim.begin.deadline,
        "outbound_conflict",
      );
      claim.beginCandidate = false;
      return Object.freeze({
        kind: "send_once",
        attemptId: claim.begin.frame.input.attemptId,
      });
    },
    retire(claimId) {
      requireFact(uuid(claimId));
      const claim = claims.get(claimId);
      requireFact(claim, "outbound_conflict");
      claim.retired = true;
      claim.beginCandidate = false;
    },
    archiveRetiredClaim(claimId) {
      requireFact(uuid(claimId));
      const claim = claims.get(claimId);
      requireFact(
        claim?.retired &&
          claim.flights.size === 0 &&
          (!claim.begin || claim.beginAbsent || claim.terminal),
        "outbound_conflict",
      );
      const { header, sourceKey, dispatchId, nonces } = claim;
      tombstones.set(claimId, { header, sourceKey, dispatchId, nonces });
      claims.delete(claimId);
    },
    snapshot() {
      return Object.freeze({
        claims: claims.size,
        flights: flights.size,
        tombstones: tombstones.size,
        reservedBytes,
      });
    },
  });
}
