import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const scope = { projectId: "p1", channelId: "group:room", agentId: "owner" };
const digest = (value) => createHash("sha256").update(value).digest("hex");
const rawSource = {
  source: "feishu", messageId: "original-feishu", eventId: "event-1",
  chatId: "room", chatType: "group", actorId: "actor",
};
const privateText = "SYNTHETIC_BODY_TOKEN_SECRET";
const schemas = [
  ["conversation-store", /CREATE TABLE IF NOT EXISTS agents[\s\S]*?\n\s*\x60/],
  ["conversation-store", /CREATE TABLE IF NOT EXISTS owned_sessions[\s\S]*?PRAGMA user_version=2;/],
  ["managed-executor-store", /CREATE TABLE IF NOT EXISTS managed_enrollments[\s\S]*?PRAGMA user_version=4;/],
  ["managed-outbound-store", /CREATE TABLE IF NOT EXISTS managed_send_targets[\s\S]*?\n\s*\x60/],
].map(([file, pattern]) => {
  const source = readFileSync(new URL(`../src/${file}.mjs`, import.meta.url), "utf8");
  return source.match(pattern)[0].replace(/\x60$/, "");
});

function setup(t, { managed = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "managed-preflight-copy-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const corePath = join(dir, "snapshot.json");
  const sqlitePath = join(dir, "snapshot.sqlite");
  const core = {
    version: 1, projects: [{ id: "p1", credentials: privateText }],
    messages: [], deliveries: [], events: [], decisions: [],
  };
  const db = new DatabaseSync(sqlitePath);
  try {
    for (const schema of schemas) db.exec(schema);
    db.exec(`
      PRAGMA user_version=5;
      INSERT INTO agents VALUES ('p1','owner'),('p1','peer'),('p2','owner');
      INSERT INTO channels VALUES ('p1','group:room','group','owner'),
        ('p1','private:room','private','owner'),('p2','group:room','group','owner');
      INSERT INTO conversations VALUES ('c1','p1','group:room','owner'),
        ('c-peer','p1','group:room','peer'),('c-other-room','p1','private:room','owner'),
        ('c-other-project','p2','group:room','owner');
      INSERT INTO messages VALUES (17,'sql-message','p1','group:room','original-feishu','c1','owner','actor','${privateText}'),
        (18,'foreign-peer','p1','group:room','peer-source','c-peer','peer','actor','${privateText}'),
        (19,'foreign-room','p1','private:room','original-feishu','c-other-room','owner','actor','${privateText}'),
        (20,'foreign-project','p2','group:room','original-feishu','c-other-project','owner','actor','${privateText}');
      INSERT INTO tasks VALUES ('sql-task','sql-message','completed'),('foreign-task','foreign-peer','uncertain');
    `);
    if (managed) {
      const endpoint = { endpointId: "endpoint", appId: "app", brand: "feishu", ownerId: "actor" };
      const target = {
        version: 1, ...scope, conversationId: "c1", ...endpoint,
        actorId: "actor", sourceKey: rawSource.messageId, authorizationVersion: 1,
        approvalId: "approval", approvalRevision: 1, externalChatId: "room",
        chatType: "group", targetId: "owner", bindingRevision: 1,
      };
      const encoded = JSON.stringify(target);
      const targetDigest = digest(encoded);
      db.exec(`
        INSERT INTO managed_enrollments VALUES ('enroll','c1','approval','runtime',1,'/synthetic','profile',1);
        INSERT INTO managed_launches VALUES ('launch','enroll','runtime','/synthetic','stopped',NULL,'stop');
        INSERT INTO owned_sessions VALUES ('session','c1','codex','provider-session','capability',1,'contract',
          'runtime',2,'creation','new-owned','read-only','group','released','contract-receipt','stop',17,17);
        INSERT INTO managed_dispatches VALUES ('dispatch','enroll','sql-task','sql-message','original-feishu','{}','launch','session',1,1,NULL);
        INSERT INTO managed_dispatch_targets VALUES ('dispatch','{"ownerId":"actor","endpointId":"endpoint"}');
        INSERT INTO managed_turns VALUES ('turn','c1','session',1,1,'sql-task','sql-message','{}',17,'completed',0,
          'submission','provider-turn','accepted','completed',NULL);
        INSERT INTO managed_receipts VALUES ('session','accepted','turn','accepted','hash'),
          ('session','completed','turn','completed','hash'),
          ('session','contract-receipt','session','contract','hash'),
          ('session','stop','session','physical-stop','hash');
        INSERT INTO managed_results VALUES ('turn','${privateText}');
        INSERT INTO managed_outbox VALUES (1,'outbox','managed-turn:turn:final','turn','c1','{"projectId":"p1","channelId":"group:room","agentId":"owner","conversationId":"c1"}','pending');
      `);
      db.prepare("INSERT INTO managed_send_targets VALUES (?,?,?)").run("dispatch", encoded, targetDigest);
      db.prepare("INSERT INTO managed_deliveries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        "outbox", "managed-turn:turn:final", "runtime", "dispatch", targetDigest, "endpoint",
        "sent", "attempt", 123, "response", "receipt",
        JSON.stringify({ attemptId: "attempt", targetDigest, externalMessageId: "response", receiptId: "receipt" }), null,
      );
      core.managedRuntimeRoutes = { version: 1, activations: [{
        scope, endpoint, activationId: "activation", enrollmentId: "enroll",
        approvalId: "approval", approvalRevision: 1, bindingRevision: 1, actorId: "actor",
        targetId: "owner", profileId: "profile", sourceAudience: { externalChatId: "room", chatType: "group" },
        state: "enabled", sources: [{
          sourceKey: rawSource.messageId, eventId: "event-1", route: "managed",
          state: "admitted", dispatchId: "dispatch",
        }],
      }] };
    } else {
      const target = { id: "owner" };
      core.messages.push(
        { id: "core-message", projectId: "p1", direction: "inbound", kind: "message", status: "received",
          source: { ...rawSource, text: privateText }, target, text: privateText },
        { id: "foreign-core", projectId: "p1", direction: "inbound", kind: "message", status: "received",
          source: { ...rawSource, messageId: "peer-source" }, target: { id: "peer" } },
        { id: "outbound", projectId: "p1", direction: "outbound", status: "sent",
          replyTo: "core-delivery", chatId: "room", target, externalId: "legacy-reply" },
      );
      core.deliveries.push({ id: "core-delivery", projectId: "p1", kind: "message",
        source: rawSource, target, status: "turn_started" });
      core.events.push({ id: "p1:message:original-feishu", projectId: "p1" });
    }
  } finally {
    db.close();
  }
  const save = () => writeFileSync(corePath, JSON.stringify(core));
  save();
  const sql = (statement) => {
    const conn = new DatabaseSync(sqlitePath, { enableForeignKeyConstraints: false });
    try { conn.exec(statement); } finally { conn.close(); }
  };
  return { dir, core, corePath, sqlitePath, save, sql, input: { corePath, sqlitePath, scope, maxRows: 64 } };
}

const load = async () => {
  try {
    return (await import("../src/managed-migration-preflight.mjs")).readManagedMigrationPreflight;
  } catch (error) {
    if (error.code === "ERR_MODULE_NOT_FOUND") assert.fail("read-only preflight entry point is missing");
    throw error;
  }
};

test("reads original source lineage twice with bounded metadata and unchanged read-only copies", async (t) => {
  const f = setup(t, { managed: true });
  for (const file of [f.corePath, f.sqlitePath]) chmodSync(file, 0o444);
  const before = [f.corePath, f.sqlitePath].map((p) => digest(readFileSync(p)));
  const inspect = await load();
  const first = inspect(f.input);
  assert.equal(first.sqlite.version, 5);
  assert.equal(first.sqlite.integrity, "ok");
  assert.equal(first.sqlite.foreignKeys, "ok");
  assert.deepEqual(first.issues, []);
  assert.equal(first.activationAllowed, undefined);
  assert.equal(first.liveAuthority, "unverified");
  assert.equal(first.externalWriter, "unverified");
  assert.equal(first.sources.length, 1);
  assert.deepEqual(first.sources[0], {
    sourceKey: "original-feishu", seq: 17, messageId: "sql-message", taskId: "sql-task",
    eventId: "event-1", activationId: "activation", dispatchId: "dispatch",
    coreMessageId: null, coreDeliveryId: null,
  });
  assert.deepEqual(first.receipts.map(({ outboxId, attemptId, externalMessageId, receiptId }) =>
    [outboxId, attemptId, externalMessageId, receiptId]), [["outbox", "attempt", "response", "receipt"]]);
  assert.doesNotMatch(JSON.stringify(first), /SYNTHETIC_BODY|foreign-|\/synthetic|snapshot\.sqlite/);
  assert.deepEqual(inspect(f.input), first);
  assert.deepEqual([f.corePath, f.sqlitePath].map((p) => digest(readFileSync(p))), before);
  assert.deepEqual(readdirSync(f.dir).sort(), ["snapshot.json", "snapshot.sqlite"]);
});

test("maps legacy Core message and delivery by original typed room, actor and source key", async (t) => {
  const f = setup(t);
  const result = (await load())(f.input);
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].coreMessageId, "core-message");
  assert.equal(result.sources[0].coreDeliveryId, "core-delivery");
  assert.equal(result.sources[0].messageId, "sql-message");
  assert.doesNotMatch(JSON.stringify(result), /foreign-/);
});

test("a missing or conflicting original join and unresolved records stay visible", async (t) => {
  const f = setup(t, { managed: true });
  f.core.managedRuntimeRoutes.activations[0].sources[0].dispatchId = "foreign-dispatch";
  f.core.managedRuntimeRoutes.activations[0].state = "activation_unknown";
  f.save();
  f.sql(`
    UPDATE tasks SET status='uncertain' WHERE id='sql-task';
    UPDATE managed_turns SET status='uncertain' WHERE id='turn';
    UPDATE managed_deliveries SET state='uncertain',receipt_id=NULL,receipt_json=NULL,external_message_id=NULL;
    INSERT INTO managed_delivery_capacity VALUES (1,'outbox',8192);
  `);
  const result = (await load())(f.input);
  for (const code of ["source_join_conflict", "activation_unresolved", "task_unresolved", "turn_unresolved", "delivery_unresolved"])
    assert.ok(result.issues.some((entry) => entry.code === code), code);
  assert.equal(result.preflight, "blocked");
  assert.deepEqual(result.tasks, [{ taskId: "sql-task", messageId: "sql-message", state: "uncertain" }]);
  assert.equal(result.receipts[0].state, "uncertain");
  assert.equal(result.receipts[0].externalMessageId, null);
  assert.doesNotMatch(JSON.stringify(result), /foreign-dispatch/);
});

test("missing IDs and foreign-scope rows never fabricate a join", async (t) => {
  const f = setup(t);
  delete f.core.deliveries[0].id;
  f.core.messages[0].source = { ...rawSource, messageId: "missing-source" };
  f.save();
  const inspect = await load();
  const result = inspect(f.input);
  assert.ok(result.issues.some((entry) => entry.code === "missing_original_id"));
  assert.ok(result.issues.some((entry) => entry.code === "source_mapping_missing"));
  assert.equal(result.preflight, "blocked");
  const foreign = inspect({ ...f.input, scope: { ...scope, agentId: "unregistered" } });
  assert.equal(foreign.sources.length, 0);
  assert.ok(foreign.issues.some((entry) => entry.code === "scope_missing"));
});

test("rejects absent, truncated, symlinked and non-v5 inputs without creating files", async (t) => {
  const f = setup(t);
  const inspect = await load();
  const missing = join(f.dir, "missing.sqlite");
  assert.throws(() => inspect({ ...f.input, sqlitePath: missing }), { code: "snapshot_unavailable" });
  const linked = join(f.dir, "symlink.json");
  symlinkSync(f.corePath, linked);
  assert.throws(() => inspect({ ...f.input, corePath: linked }), { code: "snapshot_unavailable" });
  f.sql("PRAGMA user_version=4");
  assert.throws(() => inspect(f.input), { code: "sqlite_version_unsupported" });
  writeFileSync(f.corePath, '{ "version":1');
  assert.throws(() => inspect(f.input), { code: "core_snapshot_invalid" });
  f.save();
  writeFileSync(f.sqlitePath, "SQLite format 3\0");
  assert.throws(() => inspect(f.input), { code: "sqlite_snapshot_invalid" });
  assert.ok(!readdirSync(f.dir).includes("missing.sqlite"));
});

test("limits input files, global SQL rows and caller scope options", async (t) => {
  const f = setup(t);
  const inspect = await load();
  assert.throws(() => inspect({ ...f.input, maxRows: 1 }), { code: "row_budget_exceeded" });
  assert.throws(() => inspect({ ...f.input, scope: { ...scope, includePeers: true } }), { code: "invalid_preflight_input" });
  writeFileSync(f.corePath, Buffer.alloc(16 * 1024 * 1024 + 1));
  assert.throws(() => inspect(f.input), { code: "file_budget_exceeded" });
  f.save();
  writeFileSync(f.sqlitePath, Buffer.alloc(16 * 1024 * 1024 + 1));
  assert.throws(() => inspect(f.input), { code: "file_budget_exceeded" });
});

test("sees foreign key violations without disclosing the offending foreign row", async (t) => {
  const f = setup(t);
  f.sql("INSERT INTO tasks VALUES ('broken-foreign-key','foreign-secret-target','queued')");
  const result = (await load())(f.input);
  assert.equal(result.sqlite.foreignKeys, "violations");
  assert.equal(result.preflight, "blocked");
  assert.doesNotMatch(JSON.stringify(result), /foreign-secret-target|broken-foreign-key/);
});

test("a read-only connection denies mutations independently of the SQL allowlist", async (t) => {
  const f = setup(t);
  const inspect = await load();
  const prototype = DatabaseSync.prototype;
  const setAuthorizer = prototype.setAuthorizer;
  const exec = prototype.exec;
  let exercised = false;
  t.mock.method(prototype, "setAuthorizer", function (callback) {
    // Observe the actual connection before its statement allowlist is installed.
    assert.throws(() => exec.call(this, "UPDATE tasks SET status='queued'"), /readonly/i);
    exercised = true;
    return setAuthorizer.call(this, callback);
  });
  inspect(f.input);
  assert.equal(exercised, true);
});

test("refuses either copy changing during the read", async (t) => {
  const f = setup(t);
  const inspect = await load();
  for (const path of [f.corePath, f.sqlitePath]) {
    const bytes = readFileSync(path);
    const prototype = DatabaseSync.prototype;
    const prepare = prototype.prepare;
    const instrument = t.mock.method(prototype, "prepare", function (statement) {
      if (statement === "PRAGMA user_version") writeFileSync(path, bytes);
      return prepare.call(this, statement);
    });
    try {
      assert.throws(() => inspect(f.input), { code: "snapshot_changed" });
    } finally {
      instrument.mock.restore();
    }
  }
});

test("refuses a sidecar, a nonregular path and a page-aligned truncated copy", async (t) => {
  const f = setup(t);
  const inspect = await load();
  assert.throws(() => inspect({ ...f.input, corePath: f.dir }), { code: "snapshot_unavailable" });
  writeFileSync(f.sqlitePath + "-wal", "");
  assert.throws(() => inspect(f.input), { code: "sqlite_snapshot_has_sidecars" });
  rmSync(f.sqlitePath + "-wal");
  const image = readFileSync(f.sqlitePath);
  writeFileSync(f.sqlitePath, image.subarray(0, -image.readUInt16BE(16)));
  assert.throws(() => inspect(f.input), { code: "sqlite_snapshot_invalid" });
});

test("keeps same-source cross-room or cross-Agent turn joins out of the report", async (t) => {
  const f = setup(t, { managed: true });
  f.sql("UPDATE managed_turns SET conversation='c-peer', provider_turn='foreign-turn' WHERE id='turn'");
  const result = (await load())(f.input);
  assert.ok(result.issues.some((entry) => entry.code === "turn_join_conflict"));
  assert.equal(result.receipts.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /foreign-turn/);
});

test("rejects excessive serialized scope findings without partial output", async (t) => {
  const f = setup(t);
  const db = new DatabaseSync(f.sqlitePath);
  const id = "x".repeat(490);
  try {
    db.exec("BEGIN");
    const addMessage = db.prepare("INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)");
    const addTask = db.prepare("INSERT INTO tasks VALUES (?,?,'completed')");
    for (let n = 1; n <= 800; n++) {
      addMessage.run(100 + n, id + n, "p1", "group:room", "source-" + id + n, "c1", "owner", "actor", privateText);
      addTask.run("task-" + id + n, id + n);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  const inspect = await load();
  assert.throws(() => inspect({ ...f.input, maxRows: 4096 }), { code: "output_budget_exceeded" });
});

test("version 5 alone cannot stand in for the canonical tables and constraints", async (t) => {
  const f = setup(t);
  f.sql("DROP TRIGGER managed_delivery_origin_immutable");
  const inspect = await load();
  assert.throws(() => inspect(f.input), { code: "sqlite_schema_invalid" });
});

test("canonical v6 migration retains possible historical login without issuing a new slot", async (t) => {
  const { ConversationStore } = await import("../src/conversation-store.mjs");
  const f = setup(t, { managed: true });
  new ConversationStore(f.sqlitePath).close();
  const inspect = await load();
  const report = inspect(f.input);
  assert.equal(report.sqlite.version, 6);
  assert.equal(report.sqlite.counts.managed_restricted_logins, 1);
  const db = new DatabaseSync(f.sqlitePath, { readOnly: true });
  try {
    assert.deepEqual(
      {
        ...db
          .prepare("SELECT enrollment,launch FROM managed_restricted_logins")
          .get(),
      },
      { enrollment: "enroll", launch: null },
    );
  } finally {
    db.close();
  }
  f.sql("DROP TABLE managed_restricted_logins");
  assert.throws(() => new ConversationStore(f.sqlitePath), {
    code: "schema_conflict",
  });
  assert.throws(() => inspect(f.input), { code: "sqlite_schema_invalid" });
});

test("owner command distinguishes a matching offline binding from permission to migrate or roll back", async (t) => {
  const f = setup(t, { managed: true });
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const command = fileURLToPath(new URL("../scripts/preflight-owner-session.mjs", import.meta.url));
  function check(channel = scope.channelId) {
    const result = spawnSync(process.execPath, [command, f.corePath, f.sqlitePath, "p1", channel], { encoding: "utf8" });
    assert.equal(result.status, 2, result.stderr);
    assert.doesNotMatch(result.stdout, /SYNTHETIC_BODY|secret-thread|private-path/);
    return JSON.parse(result.stdout);
  }
  const p = f.core.projects[0];
  const anchor = { version: 1, providerKey: "session_id", providerId: "secret-thread", harness: "codex",
    worktreeId: "wt", workspacePath: "/private-path", transcriptPath: "/private-path/thread.jsonl" };
  Object.assign(p, { harness: "codex", terminalHandle: "old", worktreeId: "wt", workspacePath: "/private-path",
    nativeSessions: { owner: { terminalHandle: "old", anchor } } });
  f.save();
  const before = [f.corePath, f.sqlitePath].map(path => digest(readFileSync(path)));
  const r = check();
  assert.equal(r.scopeKind, "original_owner");
  assert.match(r.ownerBindingDigest, /^[0-9a-f]{64}$/);
  assert.equal(r.ledger, "no_observed_blockers");
  assert.equal(r.takeover, "blocked");
  assert.equal(r.rollback, "preserve_existing_binding");
  assert.deepEqual(before, [f.corePath, f.sqlitePath].map(path => digest(readFileSync(path))));
  p.bindingRevision = 2;
  f.save();
  assert.notEqual(check().ownerBindingDigest, r.ownerBindingDigest);
  for (const [phase, disposition] of [
    ["prepared", "retain_prepared_and_reconcile"],
    ["active", "require_successor_drain_before_original_resume"],
    ["unexpected", "reconcile_checkpoint"],
  ]) {
    p.ownerTerminalHandoff = { phase };
    f.save();
    assert.equal(check().rollback, disposition);
  }
  p.nativeSessions.owner.terminalHandle = "other";
  f.save();
  assert.equal(check().ownerBindingDigest, null);
  const { ownerPilotChannelId } = await import("../src/managed-owner-pilot-contract.mjs");
  assert.equal(check(ownerPilotChannelId).scopeKind, "independent_pilot");
});

test("已发送的协调通知行在 owner 频道 scope 下不得报 core_scope_unattributed", async (t) => {
  const { ownerPilotApprovalId } = await import("../src/managed-owner-pilot-contract.mjs");
  const { coordinatorNotifyId } = await import("../src/coordinator-notify.mjs");
  const f = setup(t);
  // 协调通知行：owner 私聊、无 delivery 来源（replyTo/chatId 缺省）、已发送。
  f.core.messages.push({
    id: coordinatorNotifyId("p1", "coord-1"),
    projectId: "p1", ownerId: "ou_o", direction: "outbound",
    kind: "coordinator-notify", target: { id: "owner" },
    purpose: "progress", urgency: "normal", text: "进展\n\n【执行中】",
    status: "sent", createdAt: 1, externalId: "om-1",
    coordinatorNotify: { notificationId: "coord-1", status: "executing", text: "进展" },
  });
  f.save();
  // owner 频道 scope（试点频道）被预检接受；协调行没有 delivery 归属，
  // 若去掉 outbound 循环里的种类排除，此行会被误报 core_scope_unattributed
  // 并把预检挡成 blocked（并入后任何发过协调通知的项目都过不了预检）。
  const channelId = "owner-pilot:" + ownerPilotApprovalId;
  f.sql(`INSERT INTO channels VALUES ('p1','${channelId}','private','owner');`);
  const result = (await load())({
    ...f.input,
    scope: { projectId: "p1", channelId, agentId: "owner" },
  });
  assert.equal(result.preflight, "no_observed_blockers");
  assert.deepEqual(result.issues, []);
});

test("status-notice outbound rows follow the ordinary receipt rule", async (t) => {
  const f = setup(t);
  const base = {
    projectId: "p1", direction: "outbound", kind: "status-notice",
    purpose: "progress", replyTo: "core-delivery", chatId: "room",
    target: { id: "owner" }, text: "【执行中】",
  };
  f.core.messages.push(
    { id: "sn-queued", ...base, status: "queued", createdAt: 1 },
    { id: "sn-sent", ...base, status: "sent", externalId: "sn-receipt", createdAt: 2 },
    { id: "sn-cancelled", ...base, status: "cancelled", text: "【阻塞】", createdAt: 3 },
  );
  f.save();
  const result = (await load())(f.input);
  assert.deepEqual(
    result.core.outbound
      .filter((row) => row.id.startsWith("sn-"))
      .map(({ id, state, externalMessageId, coreDeliveryId }) =>
        [id, state, externalMessageId, coreDeliveryId]),
    [
      ["sn-queued", "queued", null, "core-delivery"],
      ["sn-sent", "sent", "sn-receipt", "core-delivery"],
      ["sn-cancelled", "cancelled", null, "core-delivery"],
    ],
  );
  assert.deepEqual(
    result.issues.filter((entry) => entry.code === "core_receipt_unresolved"),
    [{ code: "core_receipt_unresolved", originalId: "sn-queued" }],
  );
});
