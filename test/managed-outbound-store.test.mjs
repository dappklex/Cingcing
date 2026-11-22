import test from "node:test";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationStore } from "../src/conversation-store.mjs";
// Exact empty canonical v4 DDL, captured from the pre-C1 source c1eec9f.
const v4Schema =
  "CREATE TABLE agents (\n        project TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(project,id));\nCREATE TABLE channels (\n        project TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('private','group')),\n        main_agent TEXT NOT NULL, PRIMARY KEY(project,id),\n        FOREIGN KEY(project,main_agent) REFERENCES agents(project,id));\nCREATE TABLE conversations (\n        id TEXT PRIMARY KEY, project TEXT NOT NULL, channel TEXT NOT NULL, agent TEXT NOT NULL,\n        UNIQUE(project,channel,agent),\n        FOREIGN KEY(project,channel) REFERENCES channels(project,id),\n        FOREIGN KEY(project,agent) REFERENCES agents(project,id));\nCREATE TABLE managed_dispatch_targets (\n dispatch TEXT PRIMARY KEY REFERENCES managed_dispatches(id),target_json TEXT NOT NULL);\nCREATE TABLE managed_dispatches (\n id TEXT PRIMARY KEY, enrollment TEXT NOT NULL REFERENCES managed_enrollments(id),\n task TEXT UNIQUE NOT NULL REFERENCES tasks(id),message TEXT UNIQUE NOT NULL REFERENCES messages(id),\n source_key TEXT NOT NULL,input_json TEXT NOT NULL,launch TEXT REFERENCES managed_launches(id),\n session TEXT REFERENCES owned_sessions(id),generation INTEGER,epoch INTEGER,code TEXT,\n UNIQUE(enrollment,source_key));\nCREATE TABLE managed_enrollment_lifecycle (\n enrollment TEXT PRIMARY KEY REFERENCES managed_enrollments(id),\n state TEXT NOT NULL CHECK(state IN ('disabled','revoked')),\n reason TEXT NOT NULL CHECK(reason IN ('disabled','revoked','shutdown')));\nCREATE TABLE managed_enrollments (\n id TEXT PRIMARY KEY, conversation TEXT UNIQUE NOT NULL REFERENCES conversations(id), approval TEXT UNIQUE NOT NULL,\n owner TEXT NOT NULL, authorization_version INTEGER NOT NULL CHECK(authorization_version>0),\n workspace TEXT NOT NULL, profile TEXT NOT NULL, enabled_after INTEGER NOT NULL CHECK(enabled_after>=0));\nCREATE TABLE managed_launches (\n id TEXT PRIMARY KEY, enrollment TEXT NOT NULL REFERENCES managed_enrollments(id), owner TEXT NOT NULL,\n workspace TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('active','orphaned','stopped')),code TEXT,stop_receipt TEXT);\nCREATE TABLE managed_outbox (\n      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,\n      logical_key TEXT UNIQUE NOT NULL, turn_id TEXT UNIQUE NOT NULL REFERENCES managed_results(turn_id),\n      conversation TEXT NOT NULL REFERENCES conversations(id), target_json TEXT NOT NULL,\n      status TEXT NOT NULL CHECK(status='pending'));\nCREATE TABLE managed_processes (\n launch TEXT NOT NULL REFERENCES managed_launches(id), process_key TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('probe','app-server')),\n pid INTEGER NOT NULL CHECK(pid>0), exit_receipt TEXT, PRIMARY KEY(launch,process_key));\nCREATE TABLE managed_receipts (\n      session TEXT NOT NULL REFERENCES owned_sessions(id), receipt TEXT NOT NULL,\n      turn_id TEXT NOT NULL, kind TEXT NOT NULL, payload_hash TEXT NOT NULL,\n      PRIMARY KEY(session,receipt));\nCREATE TABLE managed_results (\n      turn_id TEXT PRIMARY KEY REFERENCES managed_turns(id), text TEXT NOT NULL);\nCREATE TABLE managed_turns (\n      id TEXT PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversations(id),\n      session TEXT NOT NULL REFERENCES owned_sessions(id), generation INTEGER NOT NULL,\n      ownership_epoch INTEGER NOT NULL, task TEXT UNIQUE NOT NULL REFERENCES tasks(id),\n      message TEXT NOT NULL REFERENCES messages(id), input_json TEXT NOT NULL,\n      input_seq INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN\n        ('prepared','submitting','accepted','completed','failed','interrupted','uncertain')),\n      writer_held INTEGER NOT NULL CHECK(writer_held IN (0,1)),\n      submission_id TEXT, provider_turn TEXT, accept_receipt TEXT, terminal_receipt TEXT, uncertain_reason TEXT,\n      UNIQUE(session,provider_turn), UNIQUE(session,submission_id));\nCREATE TABLE managed_workspace_reservations (\n workspace TEXT PRIMARY KEY, launch TEXT UNIQUE NOT NULL REFERENCES managed_launches(id));\nCREATE TABLE messages (\n        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,\n        project TEXT NOT NULL, channel TEXT NOT NULL, source_key TEXT NOT NULL,\n        conversation TEXT NOT NULL, agent TEXT NOT NULL, actor TEXT NOT NULL, body TEXT NOT NULL,\n        UNIQUE(project,channel,source_key),\n        FOREIGN KEY(conversation) REFERENCES conversations(id));\nCREATE TABLE owned_sessions (\n      id TEXT PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversations(id),\n      provider TEXT NOT NULL, provider_session TEXT NOT NULL,\n      capability_version TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0),\n      contract_version TEXT NOT NULL, runtime_owner TEXT NOT NULL,\n      ownership_epoch INTEGER NOT NULL CHECK(ownership_epoch>0),\n      creation_receipt TEXT NOT NULL,\n      origin TEXT NOT NULL CHECK(origin='new-owned'), access_mode TEXT NOT NULL CHECK(access_mode='read-only'),\n      channel_kind TEXT NOT NULL CHECK(channel_kind IN ('private','group')),\n      state TEXT NOT NULL CHECK(state IN ('active','released')),\n      contract_receipt TEXT, stop_receipt TEXT,\n      prepared_cursor INTEGER NOT NULL DEFAULT 0, accepted_cursor INTEGER NOT NULL DEFAULT 0,\n      UNIQUE(provider_session), UNIQUE(provider,creation_receipt), UNIQUE(conversation,generation));\nCREATE TABLE tasks (\n        id TEXT PRIMARY KEY, message TEXT UNIQUE NOT NULL REFERENCES messages(id),\n        status TEXT NOT NULL CHECK(status IN ('queued','accepted','completed','uncertain')));\nCREATE INDEX managed_dispatch_launch ON managed_dispatches(launch);\nCREATE INDEX messages_view ON messages(project,channel,agent,seq);\nCREATE UNIQUE INDEX one_enrollment_launch ON managed_launches(enrollment) WHERE state!='stopped';\nCREATE UNIQUE INDEX one_owned_session ON owned_sessions(conversation) WHERE state='active';\nCREATE UNIQUE INDEX one_turn_writer ON managed_turns(conversation) WHERE writer_held=1;\nPRAGMA user_version=4;\n";
const owner = "runtime-original";
const scope = { projectId: "p", channelId: "group", agentId: "child" };
const sendTarget = {
  approvalId: "approved-local",
  approvalRevision: 7,
  appId: "app-original",
  brand: "feishu",
  externalChatId: "chat-original",
  chatType: "group",
  targetId: "target-original",
  bindingRevision: 0,
};
const errorCode = (code) => (e) =>
  e.code === code && e.message === "Managed outbound unavailable";
function fixture(t, { legacy = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "managed-outbound-"))),
    file = join(dir, "db.sqlite"),
    workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const raw = new DatabaseSync(file);
  if (legacy) raw.exec(v4Schema);
  else raw.close();
  const store = legacy ? null : new ConversationStore(file),
    sql = legacy ? raw : new DatabaseSync(file);
  const handles = store ? [store] : [];
  t.after(() => {
    for (const h of handles) h.close();
    sql.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = () => {
    const s = new ConversationStore(file);
    handles.push(s);
    return s;
  };
  if (legacy) return { dir, file, sql, open, workspace };
  assert.equal(
    typeof store.managedOutboundState,
    "function",
    "canonical store must expose C1 internal factory",
  );
  for (const agentId of ["owner", "child"])
    store.registerAgent({ projectId: "p", agentId });
  store.registerChannel({
    projectId: "p",
    channelId: "group",
    kind: "group",
    mainAgentId: "owner",
  });
  const ctl = store.managedExecutorState({ runtimeOwner: owner }),
    ledger = store.ownedSessions({ runtimeOwner: owner }),
    out = store.managedOutboundState({ runtimeOwner: owner });
  const e = ctl.enroll({
    scope,
    approvalId: sendTarget.approvalId,
    authorizationVersion: 3,
    workspacePath: workspace,
    providerProfileId: "fixture",
  });
  ctl.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "launch" });
  const session = ledger.createSession(scope, {
    provider: "codex",
    providerSessionId: "thread",
    capabilityVersion: "v1",
    contractVersion: "v1",
    creationReceiptId: "created",
    origin: "new-owned",
    accessMode: "read-only",
  });
  const proof = {
    sessionId: session.id,
    generation: session.generation,
    ownershipEpoch: session.ownershipEpoch,
  };
  ledger.confirmContract(scope, proof, {
    contractVersion: "v1",
    receiptId: "contract",
  });
  const input = (key = "source-1", full = true) => ({
    enrollmentId: e.enrollmentId,
    authorizationVersion: 3,
    sourceKey: key,
    actorId: "actor-original",
    body: `Current body ${key}`,
    references: [],
    target: { ownerId: "owner-original", endpointId: "endpoint-original" },
    ...(full ? { sendTarget: { ...sendTarget } } : {}),
  });
  function completed(key = "source-1", full = true) {
    const a = ctl.admit(input(key, full));
    ctl.bindSession({ dispatchId: a.dispatchId, launchId: "launch", ...proof });
    const { turn } = ledger.prepareTurn(scope, proof, {
      taskId: a.taskId,
      messageId: a.messageId,
      references: [],
    });
    ledger.markSubmitting(scope, proof, {
      turnId: turn.id,
      submissionId: `submit:${key}`,
    });
    ledger.acceptTurn(scope, proof, {
      turnId: turn.id,
      submissionId: `submit:${key}`,
      providerTurnId: `provider:${key}`,
      receiptId: `accept:${key}`,
    });
    const terminal = {
      turnId: turn.id,
      providerTurnId: `provider:${key}`,
      receiptId: `complete:${key}`,
      result: { text: `Actual local result ${key}` },
    };
    const done = ledger.completeTurn(scope, proof, terminal);
    return { a, turn, terminal, outbox: done.outbox };
  }
  return {
    dir,
    file,
    workspace,
    store,
    sql,
    open,
    ctl,
    ledger,
    out,
    e,
    session,
    proof,
    input,
    completed,
  };
}
function begin(f, x, attemptId = "attempt-1") {
  const s = f.out.readStatus({ outboxId: x.outbox.id });
  return {
    outboxId: x.outbox.id,
    approvalId: sendTarget.approvalId,
    approvalRevision: 7,
    targetDigest: s.targetDigest,
    attemptId,
  };
}
function receipt(a, patch = {}) {
  return {
    attemptId: a.attemptId,
    targetDigest: a.targetDigest,
    externalMessageId: "sdk-message-original",
    receiptId: "native-receipt-original",
    ...patch,
  };
}
function legacyRows(db) {
  db.exec(`INSERT INTO agents VALUES('old','owner');INSERT INTO channels VALUES('old','c','private','owner');
INSERT INTO conversations VALUES('old-c','old','c','owner');
INSERT INTO messages VALUES(1,'old-m','old','c','old-source','old-c','owner','old-human','Preserve exact old body');
INSERT INTO tasks VALUES('old-task','old-m','completed');
INSERT INTO owned_sessions(id,conversation,provider,provider_session,capability_version,generation,contract_version,runtime_owner,ownership_epoch,creation_receipt,origin,access_mode,channel_kind,state,contract_receipt) VALUES('old-s','old-c','codex','old-thread','v1',1,'v1','old-owner',1,'old-created','new-owned','read-only','private','active','old-contract');
INSERT INTO managed_turns(id,conversation,session,generation,ownership_epoch,task,message,input_json,input_seq,status,writer_held,submission_id,provider_turn,accept_receipt,terminal_receipt) VALUES('old-t','old-c','old-s',1,1,'old-task','old-m','{}',1,'completed',0,'old-submit','old-provider','old-accept','old-final');
INSERT INTO managed_results VALUES('old-t','Preserve exact result');
INSERT INTO managed_outbox VALUES(1,'old-outbox','managed-turn:old-t:final','old-t','old-c','{}','pending');
INSERT INTO managed_enrollments VALUES('old-e','old-c','old-approval','old-owner',1,'/SYNTHETIC/old','fixture',0);
INSERT INTO managed_launches VALUES('old-l','old-e','old-owner','/SYNTHETIC/old','active',NULL,NULL);
INSERT INTO managed_workspace_reservations VALUES('/SYNTHETIC/old','old-l');
INSERT INTO managed_processes VALUES('old-l','old-process','app-server',123,NULL);
INSERT INTO managed_dispatches VALUES('old-d','old-e','old-task','old-m','old-source','{}','old-l','old-s',1,1,NULL);
INSERT INTO managed_dispatch_targets VALUES('old-d','{"ownerId":"old-human","endpointId":"old-endpoint"}');
INSERT INTO managed_receipts VALUES('old-s','old-final','old-t','completed','old-hash');
INSERT INTO managed_enrollment_lifecycle VALUES('old-e','disabled','disabled');`);
}
function snapshot(db) {
  return Object.fromEntries(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map(({ name }) => [
        name,
        db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all(),
      ]),
  );
}

test("real v4 migration preserves every canonical row and blocks all unqualified old targets", (t) => {
  const f = fixture(t, { legacy: true });
  legacyRows(f.sql);
  const before = snapshot(f.sql),
    s = f.open();
  assert.equal(f.sql.prepare("PRAGMA user_version").get().user_version, 6);
  for (const [table, rows] of Object.entries(before))
    assert.deepEqual(
      f.sql.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all(),
      rows,
      table,
    );
  const o = s.managedOutboundState({ runtimeOwner: "old-owner" }),
    status = o.readStatus({ outboxId: "old-outbox" });
  assert.equal(status.state, "pending");
  assert.equal(status.blockedCode, "target_unavailable");
  assert.equal(status.target, null);
  assert.throws(
    () =>
      o.beginAttempt({
        outboxId: "old-outbox",
        approvalId: "old-approval",
        approvalRevision: 1,
        targetDigest: "a".repeat(64),
        attemptId: "x",
      }),
    errorCode("delivery_blocked"),
  );
  const second = f.open();
  assert.deepEqual(
    second
      .managedOutboundState({ runtimeOwner: "old-owner" })
      .readStatus({ outboxId: "old-outbox" }),
    status,
  );
});

test("canonical migration DDL and version roll back on an incompatible v4 object", (t) => {
  const f = fixture(t, { legacy: true });
  legacyRows(f.sql);
  const before = snapshot(f.sql);
  f.sql.exec("CREATE VIEW managed_deliveries AS SELECT 1");
  const schema = f.sql
    .prepare("SELECT name,sql FROM sqlite_master ORDER BY name")
    .all();
  assert.throws(() => f.open());
  assert.equal(f.sql.prepare("PRAGMA user_version").get().user_version, 4);
  assert.deepEqual(
    f.sql.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all(),
    schema,
  );
  for (const [name, rows] of Object.entries(before))
    assert.deepEqual(
      f.sql.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all(),
      rows,
    );
  f.sql.exec("DROP VIEW managed_deliveries");
  f.open();
  assert.equal(f.sql.prepare("PRAGMA user_version").get().user_version, 6);
});

test("unknown future version rejects before DDL and preserves database bytes", (t) => {
  const f = fixture(t, { legacy: true });
  legacyRows(f.sql);
  f.sql.exec("PRAGMA user_version=99");
  const bytes = readFileSync(f.file);
  assert.throws(() => f.open(), /Unsupported conversation schema/);
  assert.deepEqual(readFileSync(f.file), bytes);
});

test("admission fixes full target and distinct approval/auth revisions; result completion is not sent", (t) => {
  const f = fixture(t),
    x = f.completed(),
    s = f.out.readStatus({ outboxId: x.outbox.id });
  assert.equal(s.state, "pending");
  assert.equal(s.attemptId, null);
  assert.equal(s.externalMessageId, null);
  assert.equal(s.receipt, null);
  assert.deepEqual(s.target, {
    version: 1,
    ...scope,
    conversationId: f.e.conversationId,
    ownerId: "owner-original",
    endpointId: "endpoint-original",
    actorId: "actor-original",
    sourceKey: "source-1",
    authorizationVersion: 3,
    ...sendTarget,
  });
  assert.equal(s.dispatchId, x.a.dispatchId);
  assert.equal(s.providerTurnId, "provider:source-1");
  assert.equal(s.generation, 1);
  assert.equal(s.ownershipEpoch, 1);
  assert.equal(s.result.text, "Actual local result source-1");
  assert.match(s.targetDigest, /^[0-9a-f]{64}$/);
  assert.equal(
    f.ledger.completeTurn(scope, f.proof, x.terminal).duplicate,
    true,
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_deliveries").get().n,
    1,
  );
  s.target.ownerId = "changed";
  assert.equal(
    f.out.readStatus({ outboxId: x.outbox.id }).target.ownerId,
    "owner-original",
  );
  for (const patch of [
    { externalChatId: "swapped" },
    { ownerId: "not-a-sendTarget-field" },
    { approvalRevision: 8 },
    { approvalId: "other" },
  ])
    assert.throws(() =>
      f.ctl.admit({ ...f.input(), sendTarget: { ...sendTarget, ...patch } }),
    );
  assert.throws(() => f.ctl.admit(f.input("source-1", false)));
});

test("legacy admission stays compatible and cannot be retrofitted with send authority", (t) => {
  const f = fixture(t),
    x = f.completed("legacy", false),
    s = f.out.readStatus({ outboxId: x.outbox.id });
  assert.equal(s.blockedCode, "target_unavailable");
  assert.equal(s.target, null);
  assert.deepEqual(f.ctl.getDispatch({ dispatchId: x.a.dispatchId }).target, {
    ownerId: "owner-original",
    endpointId: "endpoint-original",
  });
  assert.throws(() => f.ctl.admit(f.input("legacy", true)));
});

for (const table of ["managed_send_targets", "managed_deliveries"])
  test(`failure at ${table} rolls back the entire admission/completion join`, (t) => {
    const f = fixture(t);
    f.sql.exec(
      `CREATE TRIGGER injected BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'SYNTHETIC');END`,
    );
    assert.throws(() => f.completed());
    assert.equal(f.sql.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
    if (table === "managed_send_targets")
      for (const name of [
        "messages",
        "tasks",
        "managed_dispatches",
        "managed_dispatch_targets",
      ])
        assert.equal(
          f.sql.prepare(`SELECT count(*) n FROM ${name}`).get().n,
          0,
        );
    else {
      assert.equal(
        f.sql.prepare("SELECT count(*) n FROM managed_results").get().n,
        0,
      );
      assert.equal(
        f.sql.prepare("SELECT count(*) n FROM managed_outbox").get().n,
        0,
      );
      assert.equal(
        f.sql.prepare("SELECT status FROM managed_turns").get().status,
        "accepted",
      );
    }
  });

test("CAS commits one sending permission across independent store wrappers; response loss cannot resend", (t) => {
  const f = fixture(t),
    x = f.completed(),
    a = begin(f, x),
    other = f.open().managedOutboundState({ runtimeOwner: owner });
  assert.deepEqual(f.out.beginAttempt(a), {
    attemptId: a.attemptId,
    shouldSend: true,
  });
  assert.deepEqual(other.beginAttempt(a), {
    attemptId: a.attemptId,
    shouldSend: false,
  });
  assert.throws(
    () => other.beginAttempt({ ...a, attemptId: "new" }),
    errorCode("attempt_conflict"),
  );
  assert.equal(other.readStatus({ outboxId: a.outboxId }).state, "sending");
  const third = f.open().managedOutboundState({ runtimeOwner: owner });
  assert.equal(
    third.readStatus({ outboxId: a.outboxId }).state,
    "sending",
    "opening is not exclusive recovery",
  );
  assert.throws(
    () => third.recoverSending(),
    errorCode("recovery_unqualified"),
  );
  assert.deepEqual(third.beginAttempt(a), {
    attemptId: a.attemptId,
    shouldSend: false,
  });
});

test("two global receipt reservations exist before sending; uncertain retains capacity", (t) => {
  const f = fixture(t),
    xs = [f.completed("one"), f.completed("two"), f.completed("three")],
    args = xs.map((x, i) => begin(f, x, `attempt-${i}`));
  f.out.beginAttempt(args[0]);
  f.out.beginAttempt(args[1]);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get().n,
    2,
  );
  assert.throws(
    () => f.out.beginAttempt(args[2]),
    errorCode("capacity_exhausted"),
  );
  assert.equal(
    f.out.readStatus({ outboxId: args[2].outboxId }).state,
    "pending",
  );
  f.out.markUncertain({ attemptId: args[0].attemptId, code: "TIMEOUT" });
  assert.throws(
    () => f.out.beginAttempt(args[2]),
    errorCode("capacity_exhausted"),
  );
  f.out.recordReceipt(receipt(args[0]));
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get().n,
    1,
  );
  assert.equal(f.out.beginAttempt(args[2]).shouldSend, true);
});

test("exact late receipt survives revocation and uncertain, duplicates recover without a send permission", (t) => {
  const f = fixture(t),
    x = f.completed(),
    a = begin(f, x);
  f.out.beginAttempt(a);
  f.out.markUncertain({ attemptId: a.attemptId, code: "TIMEOUT" });
  f.ctl.disableEnrollment({
    enrollmentId: f.e.enrollmentId,
    reason: "revoked",
  });
  const r = receipt(a);
  assert.equal(f.out.recordReceipt(r).duplicate, false);
  assert.equal(f.out.recordReceipt(r).duplicate, true);
  const s = f.out.readStatus({ outboxId: x.outbox.id });
  assert.equal(s.state, "sent");
  assert.equal(s.externalMessageId, r.externalMessageId);
  assert.deepEqual(s.receipt, r);
  assert(
    Buffer.byteLength(
      f.sql.prepare("SELECT receipt_json FROM managed_deliveries").get()
        .receipt_json,
    ) <= 8192,
  );
  assert.throws(
    () => f.out.recordReceipt({ ...r, externalMessageId: "other" }),
    errorCode("receipt_conflict"),
  );
  assert.throws(
    () => f.out.recordReceipt({ ...r, receiptId: "other" }),
    errorCode("receipt_conflict"),
  );
  f.out.markUncertain({ attemptId: a.attemptId, code: "TIMEOUT" });
  assert.equal(f.out.readStatus({ outboxId: a.outboxId }).state, "sent");
});

test("fixed target, approval and owner checks refuse foreign attempts and receipts", (t) => {
  const f = fixture(t),
    x = f.completed(),
    a = begin(f, x);
  for (const patch of [
    { approvalRevision: 3 },
    { approvalId: "other" },
    { targetDigest: "b".repeat(64) },
  ])
    assert.throws(() => f.out.beginAttempt({ ...a, ...patch }));
  assert.throws(
    () =>
      f.store
        .managedOutboundState({ runtimeOwner: "foreign" })
        .readStatus({ outboxId: a.outboxId }),
    errorCode("owner_conflict"),
  );
  f.out.beginAttempt(a);
  assert.throws(
    () => f.out.recordReceipt({ ...receipt(a), targetDigest: "b".repeat(64) }),
    errorCode("target_conflict"),
  );
  assert.throws(
    () => f.out.recordReceipt({ ...receipt(a), attemptId: "foreign" }),
    errorCode("attempt_unknown"),
  );
  for (const key of ["externalMessageId", "receiptId"])
    assert.throws(
      () => f.out.recordReceipt({ ...receipt(a), [key]: "x".repeat(513) }),
      errorCode("invalid_arguments"),
    );
  assert.equal(f.out.readStatus({ outboxId: a.outboxId }).state, "sending");
});

test("authorization revision changes block new sends but do not rewrite a prior actual receipt", (t) => {
  const f = fixture(t),
    x = f.completed(),
    a = begin(f, x);
  f.out.beginAttempt(a);
  f.sql
    .prepare(
      "UPDATE managed_enrollments SET authorization_version=4 WHERE id=?",
    )
    .run(f.e.enrollmentId);
  f.out.recordReceipt(receipt(a));
  const s = f.out.readStatus({ outboxId: a.outboxId });
  assert.equal(s.state, "sent");
  assert.equal(s.target.authorizationVersion, 3);
  assert.equal(s.approvalRevision, 7);
  assert.equal(s.authorizationVersion, 3);
});

for (const after of [false, true])
  test(`sending COMMIT ${after ? "response loss" : "failure"} never creates a second permission`, (t) => {
    const f = fixture(t),
      x = f.completed(),
      a = begin(f, x),
      exec = DatabaseSync.prototype.exec;
    let armed = true;
    DatabaseSync.prototype.exec = function (sql) {
      if (armed && sql === "COMMIT") {
        armed = false;
        if (after) Reflect.apply(exec, this, [sql]);
        throw Error("SYNTHETIC_PRIVATE_STORAGE");
      }
      return Reflect.apply(exec, this, [sql]);
    };
    try {
      assert.throws(
        () => f.out.beginAttempt(a),
        errorCode("storage_unavailable"),
      );
    } finally {
      DatabaseSync.prototype.exec = exec;
    }
    assert.equal(
      f.out.readStatus({ outboxId: a.outboxId }).state,
      after ? "sending" : "pending",
    );
    assert.equal(f.out.beginAttempt(a).shouldSend, !after);
  });

test("actual receipt commit response loss is recovered by exact receipt key without resend", (t) => {
  const f = fixture(t),
    x = f.completed(),
    a = begin(f, x);
  f.out.beginAttempt(a);
  const r = receipt(a),
    exec = DatabaseSync.prototype.exec;
  let armed = true;
  DatabaseSync.prototype.exec = function (sql) {
    if (armed && sql === "COMMIT") {
      armed = false;
      Reflect.apply(exec, this, [sql]);
      throw Error("SYNTHETIC_PRIVATE_STORAGE");
    }
    return Reflect.apply(exec, this, [sql]);
  };
  try {
    assert.throws(
      () => f.out.recordReceipt(r),
      errorCode("storage_unavailable"),
    );
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  assert.equal(f.out.readStatus({ outboxId: a.outboxId }).state, "sent");
  assert.equal(f.out.recordReceipt(r).duplicate, true);
  assert.equal(f.out.beginAttempt(a).shouldSend, false);
});

for (const table of ["managed_delivery_capacity", "managed_deliveries"])
  test(`begin failure at ${table} leaves pending and no reserved capacity`, (t) => {
    const f = fixture(t),
      x = f.completed(),
      a = begin(f, x),
      event = table === "managed_delivery_capacity" ? "INSERT" : "UPDATE";
    f.sql.exec(
      `CREATE TRIGGER injected BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT,'SYNTHETIC_PRIVATE_STORAGE');END`,
    );
    assert.throws(
      () => f.out.beginAttempt(a),
      errorCode("storage_unavailable"),
    );
    assert.equal(f.out.readStatus({ outboxId: a.outboxId }).state, "pending");
    assert.equal(
      f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get().n,
      0,
    );
    f.sql.exec("DROP TRIGGER injected");
    assert.equal(f.out.beginAttempt(a).shouldSend, true);
  });

test("failed receipt persistence keeps original sending plus slot, allowing only the exact later receipt", (t) => {
  const f = fixture(t),
    x = f.completed(),
    a = begin(f, x);
  f.out.beginAttempt(a);
  f.sql.exec(
    "CREATE TRIGGER injected BEFORE UPDATE ON managed_deliveries BEGIN SELECT RAISE(ABORT,'SYNTHETIC_PRIVATE_STORAGE');END",
  );
  assert.throws(
    () => f.out.recordReceipt(receipt(a)),
    errorCode("storage_unavailable"),
  );
  assert.equal(f.out.readStatus({ outboxId: a.outboxId }).state, "sending");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get().n,
    1,
  );
  f.sql.exec("DROP TRIGGER injected");
  assert.equal(f.out.beginAttempt(a).shouldSend, false);
  assert.equal(f.out.recordReceipt(receipt(a)).duplicate, false);
});

test("maximum valid receipt is within its pre-reserved byte budget; invalid fields never enter storage", (t) => {
  const f = fixture(t),
    x = f.completed(),
    a = begin(f, x, '"'.repeat(512));
  f.out.beginAttempt(a);
  const r = receipt(a, {
    externalMessageId: "\\".repeat(512),
    receiptId: '"'.repeat(512),
  });
  f.out.recordReceipt(r);
  assert(
    Buffer.byteLength(
      f.sql.prepare("SELECT receipt_json FROM managed_deliveries").get()
        .receipt_json,
    ) <= 8192,
  );
  let reads = 0;
  const invalids = [
    new Proxy(
      {},
      {
        get() {
          reads++;
          throw Error("PRIVATE");
        },
        getPrototypeOf() {
          reads++;
          throw Error("PRIVATE");
        },
      },
    ),
    { ...r, extra: "PRIVATE" },
    { ...r, externalMessageId: "\0" },
    { ...r, receiptId: "\ud800" },
    { ...r, receiptId: Promise.resolve("PRIVATE") },
  ];
  const getter = { ...r };
  Object.defineProperty(getter, "receiptId", {
    get() {
      reads++;
      throw Error("PRIVATE");
    },
  });
  invalids.push(getter);
  for (const v of invalids)
    assert.throws(() => f.out.recordReceipt(v), errorCode("invalid_arguments"));
  assert.equal(reads, 0);
});

test("SQL target/origin immutability and receipt cross-attempt uniqueness preserve all associations", (t) => {
  const f = fixture(t),
    x = f.completed(),
    y = f.completed("next"),
    a = begin(f, x),
    b = begin(f, y, "attempt-other");
  f.out.beginAttempt(a);
  f.out.beginAttempt(b);
  assert.throws(() =>
    f.sql.exec("UPDATE managed_send_targets SET target_json='{}'"),
  );
  assert.throws(() => f.sql.exec("DELETE FROM managed_send_targets"));
  assert.throws(() =>
    f.sql.exec("UPDATE managed_deliveries SET target_digest='bad'"),
  );
  f.out.recordReceipt(receipt(a));
  assert.throws(
    () => f.out.recordReceipt(receipt(b, { receiptId: "different" })),
    errorCode("receipt_conflict"),
  );
  assert.equal(f.out.readStatus({ outboxId: b.outboxId }).state, "sending");
});

test(
  "two real processes race the same canonical CAS and only one receives shouldSend",
  { timeout: 20000 },
  async (t) => {
    const f = fixture(t),
      x = f.completed(),
      a = begin(f, x),
      peers = [];
    const code = `import {ConversationStore} from ${JSON.stringify(new URL("../src/conversation-store.mjs", import.meta.url).href)};
 const store=new ConversationStore(${JSON.stringify(f.file)}),out=store.managedOutboundState({runtimeOwner:${JSON.stringify(owner)}});
 process.on('message',m=>{if(m!=='go')return;try{const r=out.beginAttempt(${JSON.stringify(a)});process.send({result:r},()=>{store.close();process.disconnect();});}catch(e){process.send({code:e.code},()=>{store.close();process.disconnect();});}});process.send({ready:true});`;
    function peer() {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "--eval", code],
        { env: {}, stdio: ["ignore", "pipe", "pipe", "ipc"] },
      );
      let stderr = "",
        stdout = "",
        closed = false;
      const queue = [],
        waiters = [];
      child.stderr.on("data", (b) => {
        stderr = (stderr + b.toString()).slice(-16384);
      });
      child.stdout.on("data", (b) => {
        stdout = (stdout + b.toString()).slice(-16384);
      });
      child.on("message", (v) => {
        if (waiters.length) waiters.shift().resolve(v);
        else queue.push(v);
      });
      const close = new Promise((resolve) => {
        child.on("error", (e) => {
          for (const w of waiters.splice(0))
            w.reject(Error("synthetic child error"));
        });
        child.once("close", (code, signal) => {
          closed = true;
          for (const w of waiters.splice(0))
            w.reject(
              Error(
                `synthetic child closed before receipt: ${code}/${signal}: ${stderr}`,
              ),
            );
          resolve({ code, signal });
        });
      });
      const next = () =>
        queue.length
          ? Promise.resolve(queue.shift())
          : new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                const at = waiters.indexOf(w);
                if (at >= 0) waiters.splice(at, 1);
                reject(Error(`bounded synthetic IPC deadline: ${stderr}`));
              }, 8000);
              const w = {
                resolve: (v) => {
                  clearTimeout(timer);
                  resolve(v);
                },
                reject: (e) => {
                  clearTimeout(timer);
                  reject(e);
                },
              };
              waiters.push(w);
            });
      return {
        child,
        next,
        close,
        async stop() {
          if (!closed) child.kill("SIGKILL");
          return close;
        },
      };
    }
    try {
      peers.push(peer(), peer());
      const ready = await Promise.allSettled(peers.map((p) => p.next()));
      for (const r of ready) {
        assert.equal(r.status, "fulfilled");
        assert.equal(r.value.ready, true);
      }
      for (const p of peers) p.child.send("go");
      const results = await Promise.allSettled(peers.map((p) => p.next()));
      for (const r of results) assert.equal(r.status, "fulfilled");
      assert.equal(
        results.filter((r) => r.value.result?.shouldSend === true).length,
        1,
      );
      assert.equal(
        results.filter((r) => r.value.result?.shouldSend === false).length,
        1,
      );
      const stopped = await Promise.all(peers.map((p) => p.close));
      for (const s of stopped) assert.deepEqual(s, { code: 0, signal: null });
      assert.equal(
        f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get()
          .n,
        1,
      );
    } finally {
      await Promise.allSettled(peers.map((p) => p.stop()));
    }
  },
);

test("complete target duplicate comparison is canonical and every destination field is immutable", (t) => {
  const f = fixture(t),
    a = f.input(),
    d = f.ctl.admit(a);
  assert.equal(
    f.ctl.admit({
      ...a,
      sendTarget: Object.fromEntries(Object.entries(sendTarget).reverse()),
    }).duplicate,
    true,
  );
  a.sendTarget.externalChatId = "caller-mutated";
  assert.equal(
    f.ctl.getDispatch({ dispatchId: d.dispatchId }).sendTarget.externalChatId,
    "chat-original",
  );
  for (const patch of [
    { appId: "other-app" },
    { brand: "lark" },
    { externalChatId: "other-chat" },
    { chatType: "p2p" },
    { targetId: "other-agent" },
    { bindingRevision: 1 },
    { approvalRevision: 8 },
  ])
    assert.throws(() =>
      f.ctl.admit({ ...f.input(), sendTarget: { ...sendTarget, ...patch } }),
    );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_send_targets").get().n,
    1,
  );
});

test("invalid or unqualified target metadata never consumes canonical admission", (t) => {
  const f = fixture(t);
  let traps = 0;
  const proxy = new Proxy(
    {},
    {
      get() {
        traps++;
        throw Error("PRIVATE");
      },
      ownKeys() {
        traps++;
        throw Error("PRIVATE");
      },
      getPrototypeOf() {
        traps++;
        throw Error("PRIVATE");
      },
    },
  );
  const getter = { ...sendTarget };
  Object.defineProperty(getter, "externalChatId", {
    get() {
      traps++;
      throw Error("PRIVATE");
    },
  });
  for (const target of [
    proxy,
    getter,
    { ...sendTarget, approvalRevision: 0 },
    { ...sendTarget, bindingRevision: -1 },
    { ...sendTarget, token: "PRIVATE" },
    { ...sendTarget, brand: "unknown" },
    { ...sendTarget, approvalId: "other" },
    { ...sendTarget, externalChatId: "x".repeat(513) },
  ])
    assert.throws(() => f.ctl.admit({ ...f.input(), sendTarget: target }));
  for (const table of [
    "messages",
    "tasks",
    "managed_dispatches",
    "managed_send_targets",
  ])
    assert.equal(f.sql.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
  assert.equal(traps, 0);
});

test("current authorization changes block a pending original target without mapping approval revision", (t) => {
  const f = fixture(t),
    x = f.completed(),
    a = begin(f, x);
  f.sql
    .prepare(
      "UPDATE managed_enrollments SET authorization_version=4 WHERE id=?",
    )
    .run(f.e.enrollmentId);
  assert.throws(() => f.out.beginAttempt(a), errorCode("delivery_blocked"));
  assert.equal(
    f.out.readStatus({ outboxId: a.outboxId }).target.authorizationVersion,
    3,
  );
  assert.equal(
    f.out.readStatus({ outboxId: a.outboxId }).target.approvalRevision,
    7,
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get().n,
    0,
  );
});

test("large canonical result remains linked losslessly and never copied into the bounded receipt", (t) => {
  const f = fixture(t),
    a = f.ctl.admit(f.input());
  f.ctl.bindSession({
    dispatchId: a.dispatchId,
    launchId: "launch",
    ...f.proof,
  });
  const { turn } = f.ledger.prepareTurn(scope, f.proof, {
    taskId: a.taskId,
    messageId: a.messageId,
    references: [],
  });
  f.ledger.markSubmitting(scope, f.proof, {
    turnId: turn.id,
    submissionId: "large-submit",
  });
  f.ledger.acceptTurn(scope, f.proof, {
    turnId: turn.id,
    submissionId: "large-submit",
    providerTurnId: "large-provider",
    receiptId: "large-accepted",
  });
  const text = "中".repeat(45000),
    done = f.ledger.completeTurn(scope, f.proof, {
      turnId: turn.id,
      providerTurnId: "large-provider",
      receiptId: "large-final",
      result: { text },
    }),
    x = { outbox: done.outbox },
    attempt = begin(f, x);
  f.out.beginAttempt(attempt);
  f.out.recordReceipt(receipt(attempt));
  assert.equal(
    f.out.readStatus({ outboxId: done.outbox.id }).result.text,
    text,
  );
  const saved = f.sql
    .prepare("SELECT receipt_json FROM managed_deliveries")
    .get().receipt_json;
  assert(!saved.includes("中"));
  assert(Buffer.byteLength(saved) <= 8192);
});

test("v4 name collision is refused rather than treating foreign C1-shaped storage as authority", (t) => {
  const f = fixture(t, { legacy: true });
  legacyRows(f.sql);
  f.sql.exec(
    "CREATE TABLE managed_delivery_capacity(slot,outbox_id,receipt_budget)",
  );
  assert.throws(() => f.open());
  assert.equal(f.sql.prepare("PRAGMA user_version").get().user_version, 4);
  assert.equal(
    f.sql
      .prepare(
        "SELECT count(*) n FROM sqlite_master WHERE name='managed_send_targets'",
      )
      .get().n,
    0,
  );
});

test("v5 reopen refuses missing delivery evidence and never regenerates pending from a result", (t) => {
  const f = fixture(t),
    x = f.completed(),
    a = begin(f, x);
  f.out.beginAttempt(a);
  f.sql.exec(
    "DELETE FROM managed_delivery_capacity;DELETE FROM managed_deliveries",
  );
  assert.throws(() => f.open());
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_deliveries").get().n,
    0,
  );
  assert.equal(f.sql.prepare("PRAGMA user_version").get().user_version, 6);
});

test("fault after v5 DDL and backfill rolls every new object and row back to v4", (t) => {
  const f = fixture(t, { legacy: true });
  legacyRows(f.sql);
  const rows = snapshot(f.sql),
    schema = f.sql
      .prepare("SELECT name,sql FROM sqlite_master ORDER BY name")
      .all(),
    exec = DatabaseSync.prototype.exec;
  let reached = false;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "PRAGMA user_version=5") {
      reached = true;
      throw Error("SYNTHETIC_POST_DDL");
    }
    return Reflect.apply(exec, this, [sql]);
  };
  try {
    assert.throws(() => f.open());
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  assert(reached);
  assert.equal(f.sql.prepare("PRAGMA user_version").get().user_version, 4);
  assert.deepEqual(
    f.sql.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all(),
    schema,
  );
  assert.deepEqual(snapshot(f.sql), rows);
  f.open();
  assert.equal(f.sql.prepare("PRAGMA user_version").get().user_version, 6);
});

test("startup recovery cannot be bypassed with a markUncertain restart code or asserted DTO", (t) => {
  const f = fixture(t),
    x = f.completed(),
    a = begin(f, x);
  f.out.beginAttempt(a);
  assert.throws(
    () =>
      f.out.markUncertain({
        attemptId: a.attemptId,
        code: "RESTART_UNRECONCILED",
      }),
    errorCode("invalid_arguments"),
  );
  assert.throws(
    () => f.out.recoverSending({ exclusive: true, runtimeOwner: owner }),
    errorCode("recovery_unqualified"),
  );
  assert.equal(f.out.readStatus({ outboxId: a.outboxId }).state, "sending");
  assert.equal(f.out.beginAttempt(a).shouldSend, false);
});
