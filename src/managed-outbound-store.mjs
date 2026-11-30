// Trusted canonical SQLite storage, not approval/request evidence or a sender.
// Never open a second database here or expose these methods through model tools.
import { isIndependentApproval } from "./managed-owner-pilot-contract.mjs";
import { createHash } from "node:crypto";
import { types } from "node:util";
const faults = new WeakSet();
function fail(code) {
  const e = Object.assign(new Error("Managed outbound unavailable"), {
    code,
  });
  faults.add(e);
  throw e;
}
function shape(o, keys) {
  if (
    !o ||
    types.isProxy(o) ||
    Object.getPrototypeOf(o) !== Object.prototype ||
    Reflect.ownKeys(o).length !== keys.length ||
    keys.some((k) => {
      const d = Object.getOwnPropertyDescriptor(o, k);
      return !d || !Object.hasOwn(d, "value");
    })
  )
    fail("invalid_arguments");
}
function id(v) {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    !v.isWellFormed() ||
    /[\x00-\x1f\x7f-\x9f]/u.test(v) ||
    Buffer.byteLength(v) > 512
  )
    fail("invalid_arguments");
  return v;
}
function integer(v, min = 1) {
  if (!Number.isSafeInteger(v) || v < min) fail("invalid_arguments");
  return v;
}
function digest(v) {
  if (typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v))
    fail("invalid_arguments");
  return v;
}
const hash = (s) => createHash("sha256").update(s).digest("hex");
const targetKeys = [
  "approvalId",
  "approvalRevision",
  "appId",
  "brand",
  "externalChatId",
  "chatType",
  "targetId",
  "bindingRevision",
];
// INTERNAL nonsecret metadata validation only. Authority comes from future
// qualified assembly; a shape-correct target is not a proof or I/O permission.
export function managedSendTargetMetadata(value) {
  shape(value, targetKeys);
  if (
    !["feishu", "lark"].includes(value.brand) ||
    !["p2p", "group"].includes(value.chatType)
  )
    fail("invalid_arguments");
  return {
    approvalId: id(value.approvalId),
    approvalRevision: integer(value.approvalRevision),
    appId: id(value.appId),
    brand: value.brand,
    externalChatId: id(value.externalChatId),
    chatType: value.chatType,
    targetId: id(value.targetId),
    bindingRevision: integer(value.bindingRevision, 0),
  };
}
export function persistManagedSendTarget(
  db,
  {
    dispatchId,
    conversation,
    target,
    actorId,
    sourceKey,
    authorizationVersion,
    sendTarget,
    approvalId,
  },
) {
  if (
    sendTarget.approvalId !== approvalId ||
    sendTarget.chatType !== (conversation.kind === "group" ? "group" : "p2p")
  )
    fail("target_conflict");
  const full = {
    version: 1,
    projectId: id(conversation.project),
    channelId: id(conversation.channel),
    agentId: id(conversation.agent),
    conversationId: id(conversation.id),
    ownerId: id(target.ownerId),
    endpointId: id(target.endpointId),
    actorId: id(actorId),
    sourceKey: id(sourceKey),
    authorizationVersion: integer(authorizationVersion),
    ...sendTarget,
  };
  const encoded = JSON.stringify(full);
  if (Buffer.byteLength(encoded) > 16384) fail("invalid_arguments");
  db.prepare("INSERT INTO managed_send_targets VALUES(?,?,?)").run(
    dispatchId,
    encoded,
    hash(encoded),
  );
}
const joined = `SELECT o.id AS outbox_id,o.logical_key,o.turn_id,o.conversation,r.text,
 t.task,t.message,t.status AS turn_status,t.session,t.generation,t.ownership_epoch,t.provider_turn,
 s.runtime_owner AS session_owner,d.id AS dispatch_id,d.session AS dispatch_session,d.generation AS dispatch_generation,d.epoch AS dispatch_epoch,
 e.id AS enrollment_id,e.owner AS enrollment_owner,e.conversation AS enrollment_conversation,e.approval,e.authorization_version,e.profile,
 st.target_json,st.target_digest AS admitted_target_digest
 FROM managed_outbox o JOIN managed_results r ON r.turn_id=o.turn_id
 JOIN managed_turns t ON t.id=o.turn_id JOIN owned_sessions s ON s.id=t.session
 LEFT JOIN managed_dispatches d ON d.task=t.task AND d.message=t.message
 LEFT JOIN managed_enrollments e ON e.id=d.enrollment
 LEFT JOIN managed_send_targets st ON st.dispatch=d.id`;
function targetOf(r) {
  if (!r.target_json) return null;
  if (
    Buffer.byteLength(r.target_json) > 16384 ||
    hash(r.target_json) !== r.admitted_target_digest
  )
    fail("target_conflict");
  let t;
  try {
    t = JSON.parse(r.target_json);
  } catch {
    fail("target_conflict");
  }
  const derived = [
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
  ];
  shape(t, [...derived, ...targetKeys]);
  if (
    t.version !== 1 ||
    t.conversationId !== r.conversation ||
    t.approvalId !== r.approval
  )
    fail("target_conflict");
  integer(t.authorizationVersion);
  managedSendTargetMetadata(
    Object.fromEntries(targetKeys.map((k) => [k, t[k]])),
  );
  for (const k of derived.filter(
    (k) => !["version", "authorizationVersion"].includes(k),
  ))
    id(t[k]);
  return t;
}
// Called ONLY inside the existing completion/migration transaction. No sending.
export function joinManagedDelivery(db, outboxId) {
  if (
    db
      .prepare("SELECT 1 FROM managed_deliveries WHERE outbox_id=?")
      .get(outboxId)
  )
    return;
  const r = db.prepare(joined + " WHERE o.id=?").get(outboxId);
  if (!r) fail("delivery_unknown");
  const t = targetOf(r);
  const matched =
    t &&
    r.turn_status === "completed" &&
    r.dispatch_session === r.session &&
    r.dispatch_generation === r.generation &&
    r.dispatch_epoch === r.ownership_epoch &&
    r.enrollment_owner === r.session_owner &&
    r.enrollment_conversation === r.conversation;
  db.prepare(
    `INSERT INTO managed_deliveries(outbox_id,logical_key,runtime_owner,dispatch,target_digest,endpoint_id,state,blocked_code)
    VALUES(?,?,?,?,?,?,'pending',?)`,
  ).run(
    r.outbox_id,
    r.logical_key,
    r.session_owner,
    r.dispatch_id ?? null,
    matched ? r.admitted_target_digest : null,
    matched ? t.endpointId : null,
    matched ? null : "target_unavailable",
  );
}
export function migrateManagedOutbound(db, priorVersion) {
  const required = [
    ["managed_send_targets", "table", "managed_send_targets"],
    ["managed_deliveries", "table", "managed_deliveries"],
    ["managed_delivery_capacity", "table", "managed_delivery_capacity"],
    ["managed_send_target_immutable", "trigger", "managed_send_targets"],
    ["managed_send_target_retained", "trigger", "managed_send_targets"],
    ["managed_delivery_origin_immutable", "trigger", "managed_deliveries"],
  ];
  const objects = db
    .prepare(
      "SELECT name,type,tbl_name FROM sqlite_master WHERE name IN (?,?,?,?,?,?)",
    )
    .all(...required.map(([name]) => name));
  if (
    !Number.isInteger(priorVersion) ||
    priorVersion < 0 ||
    priorVersion > 6 ||
    (priorVersion < 5 && objects.length) ||
    (priorVersion >= 5 &&
      required.some(
        ([name, type, table]) =>
          !objects.some(
            (r) => r.name === name && r.type === type && r.tbl_name === table,
          ),
      ))
  )
    fail("schema_conflict");
  db.exec(`
 CREATE TABLE IF NOT EXISTS managed_send_targets (
 dispatch TEXT PRIMARY KEY REFERENCES managed_dispatches(id),target_json TEXT NOT NULL CHECK(length(CAST(target_json AS BLOB))<=16384),
 target_digest TEXT NOT NULL CHECK(length(target_digest)=64));
 CREATE TABLE IF NOT EXISTS managed_deliveries (
 outbox_id TEXT PRIMARY KEY REFERENCES managed_outbox(id),logical_key TEXT UNIQUE NOT NULL,runtime_owner TEXT NOT NULL,
 dispatch TEXT REFERENCES managed_dispatches(id),target_digest TEXT,endpoint_id TEXT,
 state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','uncertain')),
 attempt_id TEXT UNIQUE,attempted_at INTEGER CHECK(attempted_at>0),external_message_id TEXT,
 receipt_id TEXT UNIQUE,receipt_json TEXT CHECK(length(CAST(receipt_json AS BLOB))<=8192),blocked_code TEXT,
 CHECK((attempt_id IS NULL AND attempted_at IS NULL) OR (attempt_id IS NOT NULL AND attempted_at IS NOT NULL)),
 CHECK(state!='sent' OR (attempt_id IS NOT NULL AND external_message_id IS NOT NULL AND receipt_id IS NOT NULL AND receipt_json IS NOT NULL)),
 UNIQUE(endpoint_id,external_message_id));
 CREATE TABLE IF NOT EXISTS managed_delivery_capacity (
 slot INTEGER PRIMARY KEY CHECK(slot IN (1,2)),outbox_id TEXT UNIQUE NOT NULL REFERENCES managed_deliveries(outbox_id),
 receipt_budget INTEGER NOT NULL CHECK(receipt_budget=8192));
 CREATE TRIGGER IF NOT EXISTS managed_send_target_immutable BEFORE UPDATE ON managed_send_targets BEGIN SELECT RAISE(ABORT,'immutable send target'); END;
 CREATE TRIGGER IF NOT EXISTS managed_send_target_retained BEFORE DELETE ON managed_send_targets BEGIN SELECT RAISE(ABORT,'retained send target'); END;
 CREATE TRIGGER IF NOT EXISTS managed_delivery_origin_immutable BEFORE UPDATE OF outbox_id,logical_key,runtime_owner,dispatch,target_digest,endpoint_id ON managed_deliveries BEGIN SELECT RAISE(ABORT,'immutable delivery origin'); END;
 `);
  // Fail inside canonical migration transaction on incompatible existing objects.
  db.prepare(
    "SELECT dispatch,target_json,target_digest FROM managed_send_targets LIMIT 0",
  ).all();
  db.prepare(
    "SELECT outbox_id,logical_key,runtime_owner,dispatch,target_digest,endpoint_id,state,attempt_id,attempted_at,external_message_id,receipt_id,receipt_json,blocked_code FROM managed_deliveries LIMIT 0",
  ).all();
  db.prepare(
    "SELECT slot,outbox_id,receipt_budget FROM managed_delivery_capacity LIMIT 0",
  ).all();
  // Only pre-v5 local intents are backfilled, always blocked: no complete
  // admitted C1 target could have existed in that canonical schema. SQL keeps
  // migration memory independent of the number/size of historical results.
  if (priorVersion < 5)
    db.exec(`
    INSERT INTO managed_deliveries(outbox_id,logical_key,runtime_owner,dispatch,state,blocked_code)
    SELECT o.id,o.logical_key,s.runtime_owner,d.id,'pending','target_unavailable'
    FROM managed_outbox o JOIN managed_turns t ON t.id=o.turn_id
    JOIN owned_sessions s ON s.id=t.session
    LEFT JOIN managed_dispatches d ON d.task=t.task AND d.message=t.message;
  `);
  // Existing v5 evidence is never reconstructed from local completion: doing
  // so could erase an already-admitted attempt and fabricate a resend permit.
  if (
    db
      .prepare(
        "SELECT 1 FROM managed_outbox o LEFT JOIN managed_deliveries d ON d.outbox_id=o.id WHERE d.outbox_id IS NULL LIMIT 1",
      )
      .get()
  )
    fail("schema_conflict");
  db.exec("PRAGMA user_version=5");
}
const codes = new Set([
  "TIMEOUT",
  "TRANSPORT_ERROR",
  "MISSING_RECEIPT",
  "INVALID_RESPONSE",
  "OBSERVER_UNCONFIRMED",
  "DURABILITY_UNKNOWN",
  "CONNECTION_LOST",
  "AUTHORITY_REVOKED",
  "CONTEXT_CHANGED",
]);
export class ManagedOutboundStore {
  #db;
  #owner;
  constructor(db, identity) {
    shape(identity, ["runtimeOwner"]);
    this.#owner = id(identity.runtimeOwner);
    this.#db = db;
  }
  #safe(fn) {
    try {
      return fn();
    } catch (e) {
      if (faults.has(e)) throw e;
      fail("storage_unavailable");
    }
  }
  #tx(fn) {
    return this.#safe(() => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        const r = fn();
        this.#db.exec("COMMIT");
        return r;
      } catch (e) {
        try {
          this.#db.exec("ROLLBACK");
        } catch {}
        throw e;
      }
    });
  }
  #row(outboxId) {
    const r = this.#db
      .prepare(
        `SELECT dl.*,j.* FROM managed_deliveries dl JOIN (${joined}) j ON j.outbox_id=dl.outbox_id WHERE dl.outbox_id=?`,
      )
      .get(id(outboxId));
    if (!r) fail("delivery_unknown");
    if (r.runtime_owner !== this.#owner || r.session_owner !== r.runtime_owner)
      fail("owner_conflict");
    return r;
  }
  #attempt(attemptId) {
    const row = this.#db
      .prepare("SELECT outbox_id FROM managed_deliveries WHERE attempt_id=?")
      .get(id(attemptId));
    if (!row) fail("attempt_unknown");
    return this.#row(row.outbox_id);
  }
  #view(r) {
    const target = r.blocked_code === "target_unavailable" ? null : targetOf(r);
    return {
      outboxId: r.outbox_id,
      logicalDeliveryKey: r.logical_key,
      turnId: r.turn_id,
      dispatchId: r.dispatch_id,
      conversationId: r.conversation,
      enrollmentId: r.enrollment_id,
      sessionId: r.session,
      generation: r.generation,
      ownershipEpoch: r.ownership_epoch,
      providerTurnId: r.provider_turn,
      providerProfileId: r.profile,
      target,
      targetDigest: r.target_digest,
      approvalId: target?.approvalId ?? null,
      approvalRevision: target?.approvalRevision ?? null,
      authorizationVersion:
        target?.authorizationVersion ?? r.authorization_version,
      sourceMessageId: r.message,
      taskId: r.task,
      state: r.state,
      attemptId: r.attempt_id,
      attemptedAt: r.attempted_at,
      externalMessageId: r.external_message_id,
      receiptId: r.receipt_id,
      receipt: r.receipt_json ? JSON.parse(r.receipt_json) : null,
      blockedCode: r.blocked_code,
      result: { text: r.text },
    };
  }
  readStatus(a) {
    shape(a, ["outboxId"]);
    return this.#safe(() => this.#view(this.#row(a.outboxId)));
  }
  beginAttempt(a) {
    shape(a, [
      "outboxId",
      "approvalId",
      "approvalRevision",
      "targetDigest",
      "attemptId",
    ]);
    id(a.outboxId);
    id(a.approvalId);
    integer(a.approvalRevision);
    digest(a.targetDigest);
    id(a.attemptId);
    return this.#tx(() => {
      const r = this.#row(a.outboxId);
      if (r.blocked_code === "target_unavailable") fail("delivery_blocked");
      const target = targetOf(r);
      if (
        !target ||
        target.approvalId !== a.approvalId ||
        target.approvalRevision !== a.approvalRevision ||
        r.target_digest !== a.targetDigest
      )
        fail("target_conflict");
      if (r.attempt_id) {
        if (r.attempt_id !== a.attemptId) fail("attempt_conflict");
        return { attemptId: r.attempt_id, shouldSend: false };
      }
      if (r.state !== "pending") fail("attempt_conflict");
      if (r.authorization_version !== target.authorizationVersion)
        fail("delivery_blocked");
      if (
        this.#db
          .prepare(
            "SELECT 1 FROM managed_enrollment_lifecycle WHERE enrollment=?",
          )
          .get(r.enrollment_id)
      )
        fail("delivery_blocked");
      const used = this.#db
          .prepare("SELECT slot FROM managed_delivery_capacity")
          .all()
          .map((x) => x.slot),
        slot = [1, 2].find((x) => !used.includes(x));
      if (!slot) fail("capacity_exhausted");
      if (
        this.#db
          .prepare("SELECT 1 FROM managed_deliveries WHERE attempt_id=?")
          .get(a.attemptId)
      )
        fail("attempt_conflict");
      this.#db
        .prepare("INSERT INTO managed_delivery_capacity VALUES(?,?,8192)")
        .run(slot, r.outbox_id);
      const update = this.#db
        .prepare(
          "UPDATE managed_deliveries SET state='sending',attempt_id=?,attempted_at=? WHERE outbox_id=? AND state='pending' AND attempt_id IS NULL",
        )
        .run(a.attemptId, Date.now(), r.outbox_id);
      if (update.changes !== 1) fail("attempt_conflict");
      return { attemptId: a.attemptId, shouldSend: true };
    });
  }
  recordReceipt(a) {
    return this.#recordReceipt(a,false);
  }
  settleForkReceipt(a) {
    return this.#recordReceipt(a,true);
  }
  #recordReceipt(a, classify) {
    shape(a, ["attemptId", "targetDigest", "externalMessageId", "receiptId"]);
    id(a.attemptId);
    digest(a.targetDigest);
    id(a.externalMessageId);
    id(a.receiptId);
    const encoded = JSON.stringify({
      attemptId: a.attemptId,
      targetDigest: a.targetDigest,
      externalMessageId: a.externalMessageId,
      receiptId: a.receiptId,
    });
    if (Buffer.byteLength(encoded) > 8192) fail("invalid_arguments");
    return this.#tx(() => {
      const r = this.#attempt(a.attemptId);
      if (r.target_digest !== a.targetDigest) fail("target_conflict");
      if (r.state === "sent") {
        if (r.receipt_json !== encoded) fail("receipt_conflict");
        return { duplicate: true };
      }
      if (!["sending", "uncertain"].includes(r.state)) fail("attempt_conflict");
      const target = classify ? targetOf(r) : null;
      const known = this.#db.prepare(
        "SELECT 1 FROM managed_deliveries WHERE receipt_id=? OR (endpoint_id=? AND external_message_id=?)"
      ).get(a.receiptId,r.endpoint_id,a.externalMessageId);
      const independent = isIndependentApproval(target?.approvalId);
      // Endpoint handles may differ across projects sharing a Feishu app.
      // Include the immutable incoming source IDs as well as outgoing receipts.
      const assigned = independent && this.#db.prepare(`
        SELECT 1 FROM managed_send_targets s JOIN managed_dispatches d ON d.id=s.dispatch
        LEFT JOIN managed_deliveries y ON y.dispatch=d.id
        WHERE json_extract(s.target_json,'$.appId')=? AND
          (d.source_key=? OR y.external_message_id=?) LIMIT 1
      `).get(target.appId,a.externalMessageId,a.externalMessageId);
      if (known || assigned) {
        if (!independent) fail("receipt_conflict");
        this.#db.prepare("UPDATE managed_deliveries SET state='uncertain',blocked_code='INVALID_RESPONSE' WHERE outbox_id=?").run(r.outbox_id);
        return {receiptConflict:true};
      }
      this.#db
        .prepare(
          "UPDATE managed_deliveries SET state='sent',external_message_id=?,receipt_id=?,receipt_json=?,blocked_code=NULL WHERE outbox_id=?",
        )
        .run(a.externalMessageId, a.receiptId, encoded, r.outbox_id);
      this.#db
        .prepare("DELETE FROM managed_delivery_capacity WHERE outbox_id=?")
        .run(r.outbox_id);
      return { duplicate: false };
    });
  }
  markUncertain(a) {
    shape(a, ["attemptId", "code"]);
    id(a.attemptId);
    if (!codes.has(a.code)) fail("invalid_arguments");
    return this.#tx(() => {
      const r = this.#attempt(a.attemptId);
      if (r.state !== "sent")
        this.#db
          .prepare(
            "UPDATE managed_deliveries SET state='uncertain',blocked_code=coalesce(blocked_code,?) WHERE outbox_id=?",
          )
          .run(a.code, r.outbox_id);
      return this.#view(this.#row(r.outbox_id));
    });
  }
  recoverSending() {
    // No current producer proves qualified exclusive startup. Mere opening,
    // owner string, PID or DTO cannot fence an original live sender.
    fail("recovery_unqualified");
  }
}
