import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationStore } from "../src/conversation-store.mjs";
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "executor-store-")));
  const file = join(dir, "state.sqlite"),
    workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const store = new ConversationStore(file),
    sql = new DatabaseSync(file);
  t.after(() => {
    sql.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const agentId of ["owner", "child"])
    store.registerAgent({ projectId: "p", agentId });
  for (const channelId of ["group", "other"])
    store.registerChannel({
      projectId: "p",
      channelId,
      kind: "group",
      mainAgentId: "owner",
    });
  const scope = { projectId: "p", channelId: "group", agentId: "child" };
  const ctl = store.managedExecutorState({ runtimeOwner: "runtime-a" });
  const enrollment = {
    scope,
    approvalId: "approval-1",
    authorizationVersion: 1,
    workspacePath: workspace,
    providerProfileId: "fixture",
  };
  return { dir, file, store, sql, scope, workspace, ctl, enrollment };
}
const input = (enrollmentId) => ({
  enrollmentId,
  authorizationVersion: 1,
  sourceKey: "source-1",
  actorId: "owner-human",
  body: "synthetic message",
  references: [],
  target: { ownerId: "owner-human", endpointId: "endpoint-1" },
});
const typed = (code) => (e) => e.code === code && e.outcome === "not_submitted";

test("new audience enrollment and admission are durable exact duplicates", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment),
    a = f.ctl.admit(input(e.enrollmentId));
  assert.equal(e.enabledAfterSeq, 0);
  assert.equal(a.duplicate, false);
  assert.deepEqual(f.ctl.enroll(f.enrollment), e);
  assert.deepEqual(f.ctl.admit(input(e.enrollmentId)), {
    ...a,
    duplicate: true,
  });
  const d = f.ctl.getDispatch({ dispatchId: a.dispatchId });
  assert.deepEqual(d.scope, f.scope);
  assert.deepEqual(d.target, input(e.enrollmentId).target);
  assert.equal(d.session, null);
  assert.equal(d.launchId, null);
  assert.equal(d.messageId, a.messageId);
  d.target.ownerId = "mutated";
  assert.equal(
    f.ctl.getDispatch({ dispatchId: a.dispatchId }).target.ownerId,
    "owner-human",
  );
  const second = new ConversationStore(f.file);
  t.after(() => second.close());
  assert.deepEqual(
    second
      .managedExecutorState({ runtimeOwner: "runtime-a" })
      .admit(input(e.enrollmentId)),
    { ...a, duplicate: true },
  );
});

test("all admission parameters are immutable including target refs and auth version", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment),
    i = input(e.enrollmentId);
  f.ctl.admit(i);
  for (const patch of [
    { body: "changed" },
    { actorId: "another" },
    { authorizationVersion: 2 },
    { target: { ownerId: "owner-human", endpointId: "other" } },
    {
      references: [
        {
          messageId: "unknown",
          version: 1,
          authorizationId: "a",
          authorizationVersion: 1,
        },
      ],
    },
  ])
    assert.throws(() => f.ctl.admit({ ...i, ...patch }));
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 1);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
});

test("old canonical conversations and old owned sessions cannot enroll", (t) => {
  const f = fixture(t);
  f.store.append(
    { ...f.scope, agentId: "owner" },
    { sourceKey: "old", targetAgentId: "child", actorId: "h", body: "old" },
  );
  assert.throws(
    () => f.ctl.enroll(f.enrollment),
    typed("existing_conversation"),
  );
  const scope = { ...f.scope, channelId: "other" };
  f.store.ownedSessions({ runtimeOwner: "runtime-a" }).createSession(scope, {
    provider: "codex",
    providerSessionId: "old-thread",
    capabilityVersion: "v1",
    contractVersion: "v1",
    creationReceiptId: "creation",
    origin: "new-owned",
    accessMode: "read-only",
  });
  assert.throws(
    () => f.ctl.enroll({ ...f.enrollment, scope }),
    typed("existing_conversation"),
  );
});

test("a journal task arriving after enrollment is never adopted", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment);
  f.store.append(
    { ...f.scope, agentId: "owner" },
    {
      sourceKey: "source-1",
      targetAgentId: "child",
      actorId: "owner-human",
      body: "synthetic message",
    },
  );
  assert.throws(
    () => f.ctl.admit(input(e.enrollmentId)),
    typed("existing_journal_task"),
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    0,
  );
});

for (const table of [
  "messages",
  "tasks",
  "managed_dispatches",
  "managed_dispatch_targets",
])
  test(`fault at ${table} rolls canonical/task/dispatch/target back`, (t) => {
    const f = fixture(t),
      e = f.ctl.enroll(f.enrollment);
    f.sql.exec(
      `CREATE TRIGGER injected BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'injected'); END`,
    );
    assert.throws(() => f.ctl.admit(input(e.enrollmentId)));
    for (const name of [
      "messages",
      "tasks",
      "managed_dispatches",
      "managed_dispatch_targets",
    ])
      assert.equal(f.sql.prepare(`SELECT count(*) n FROM ${name}`).get().n, 0);
    f.sql.exec("DROP TRIGGER injected");
    assert.equal(f.ctl.admit(input(e.enrollmentId)).duplicate, false);
  });

test("references are same-conversation canonical IDs with strict versioned shape", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment),
    first = f.ctl.admit(input(e.enrollmentId));
  const ref = {
    messageId: first.messageId,
    version: 1,
    authorizationId: "nonsecret-record",
    authorizationVersion: 1,
  };
  const second = {
    ...input(e.enrollmentId),
    sourceKey: "source-2",
    references: [ref],
  };
  assert.equal(f.ctl.admit(second).duplicate, false);
  for (const references of [
    [ref, ref],
    new Array(1),
    [{ ...ref, version: 2 }],
    [{ ...ref, authorizationVersion: 0 }],
    [{ ...ref, token: "fake" }],
  ])
    assert.throws(() =>
      f.ctl.admit({ ...second, sourceKey: "bad", references }),
    );
  f.store.append(
    { ...f.scope, channelId: "other", agentId: "owner" },
    { sourceKey: "peer", actorId: "h", targetAgentId: "child", body: "peer" },
  );
  const other = f.sql
    .prepare("SELECT id FROM messages WHERE source_key='peer'")
    .get().id;
  assert.throws(
    () =>
      f.ctl.admit({
        ...second,
        sourceKey: "cross",
        references: [{ ...ref, messageId: other }],
      }),
    typed("reference_denied"),
  );
});

test("strict schema and runtime owner fence trusted methods without authenticating callers", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment);
  for (const patch of [
    { scope: { ...f.scope, token: "fake" } },
    { authorizationVersion: 0 },
    { token: "fake" },
  ])
    assert.throws(() => f.ctl.enroll({ ...f.enrollment, ...patch }));
  for (const patch of [
    { scope: f.scope },
    { target: { ...input(e.enrollmentId).target, channelId: "elsewhere" } },
    { body: "\ud800" },
    { references: new Array(33) },
  ])
    assert.throws(() => f.ctl.admit({ ...input(e.enrollmentId), ...patch }));
  const b = f.store.managedExecutorState({ runtimeOwner: "runtime-b" });
  assert.throws(() => b.admit(input(e.enrollmentId)), typed("owner_conflict"));
  assert.throws(() => b.enroll(f.enrollment), typed("owner_conflict"));
});

test("same physical workspace serializes launches across conversations and connections", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment);
  symlinkSync(f.workspace, join(f.dir, "alias"));
  const other = f.ctl.enroll({
    ...f.enrollment,
    scope: { ...f.scope, channelId: "other" },
    approvalId: "approval-2",
    workspacePath: join(f.dir, "alias"),
  });
  const s = new ConversationStore(f.file);
  t.after(() => s.close());
  const b = s.managedExecutorState({ runtimeOwner: "runtime-a" });
  assert.deepEqual(
    f.ctl.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "launch-1" }),
    { launchId: "launch-1", workspacePath: f.workspace },
  );
  assert.throws(
    () =>
      b.reserveLaunch({
        enrollmentId: other.enrollmentId,
        launchId: "launch-2",
      }),
    typed("workspace_busy"),
  );
  f.ctl.markOrphan({ launchId: "launch-1", code: "close_unconfirmed" });
  assert.throws(
    () =>
      b.reserveLaunch({
        enrollmentId: other.enrollmentId,
        launchId: "launch-2",
      }),
    typed("workspace_busy"),
  );
  assert.throws(() =>
    b.releaseLaunch({ launchId: "launch-1", receiptId: "stop", ttlMs: 1 }),
  );
  assert.equal(
    f.sql.prepare("SELECT state FROM managed_launches").get().state,
    "orphaned",
  );
});

test("launch intent survives restart and is not reassigned to a new owner", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment);
  f.ctl.reserveLaunch({
    enrollmentId: e.enrollmentId,
    launchId: "pending-spawn",
  });
  const s = new ConversationStore(f.file);
  t.after(() => s.close());
  const b = s.managedExecutorState({ runtimeOwner: "runtime-b" });
  assert.throws(
    () =>
      b.releaseLaunch({
        launchId: "pending-spawn",
        receiptId: "time-is-not-stop",
      }),
    typed("owner_conflict"),
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  assert.throws(
    () =>
      f.ctl.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "next" }),
    typed("workspace_busy"),
  );
});

test("recorded process exits and explicit release are immutable controller assertions", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment),
    l = { enrollmentId: e.enrollmentId, launchId: "launch" };
  f.ctl.reserveLaunch(l);
  const p = {
    launchId: "launch",
    processKey: "process",
    role: "app-server",
    pid: 12345,
  };
  f.ctl.recordProcess(p);
  f.ctl.recordProcess(p);
  assert.throws(() => f.ctl.recordProcess({ ...p, pid: 12346 }));
  assert.throws(
    () => f.ctl.releaseLaunch({ launchId: "launch", receiptId: "stop" }),
    typed("process_unsettled"),
  );
  f.ctl.recordExit({
    launchId: "launch",
    processKey: "process",
    receiptId: "exit",
  });
  assert.throws(() =>
    f.ctl.recordExit({
      launchId: "launch",
      processKey: "process",
      receiptId: "different",
    }),
  );
  f.ctl.releaseLaunch({ launchId: "launch", receiptId: "stop" });
  f.ctl.releaseLaunch({ launchId: "launch", receiptId: "stop" });
  assert.throws(() =>
    f.ctl.releaseLaunch({ launchId: "launch", receiptId: "different" }),
  );
  assert.throws(() => f.ctl.reserveLaunch(l));
  assert.equal(
    f.ctl.reserveLaunch({ ...l, launchId: "fresh" }).launchId,
    "fresh",
  );
});

test("bind session validates actual ledger audience owner generation and active launch", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment),
    a = f.ctl.admit(input(e.enrollmentId));
  f.ctl.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "launch" });
  const session = f.store
    .ownedSessions({ runtimeOwner: "runtime-a" })
    .createSession(f.scope, {
      provider: "codex",
      providerSessionId: "thread",
      capabilityVersion: "v1",
      contractVersion: "v1",
      creationReceiptId: "creation",
      origin: "new-owned",
      accessMode: "read-only",
    });
  const binding = {
    dispatchId: a.dispatchId,
    launchId: "launch",
    sessionId: session.id,
    generation: 1,
    ownershipEpoch: 1,
  };
  assert.throws(() => f.ctl.bindSession({ ...binding, ownershipEpoch: 2 }));
  f.ctl.bindSession(binding);
  f.ctl.bindSession(binding);
  assert.equal(
    f.ctl.getDispatch({ dispatchId: a.dispatchId }).session.sessionId,
    session.id,
  );
  assert.throws(
    () => f.ctl.releaseLaunch({ launchId: "launch", receiptId: "stop" }),
    typed("session_unsettled"),
  );
  f.ctl.blockDispatch({ dispatchId: a.dispatchId, code: "store_unavailable" });
  assert.equal(
    f.ctl.getDispatch({ dispatchId: a.dispatchId }).code,
    "store_unavailable",
  );
});

test("failed v2 to v3 migration rolls back DDL and user version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "executor-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "v2.sqlite");
  // Obtain a real v2 schema from an ordinary store, then remove only v3 tables.
  const s = new ConversationStore(file);
  s.registerAgent({ projectId: "old", agentId: "owner" });
  s.registerChannel({
    projectId: "old",
    channelId: "old",
    kind: "private",
    mainAgentId: "owner",
  });
  s.append(
    { projectId: "old", channelId: "old", agentId: "owner" },
    {
      sourceKey: "preserved",
      actorId: "human",
      targetAgentId: "owner",
      body: "preserved v2 data",
    },
  );
  s.close();
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec(
    "PRAGMA foreign_keys=OFF; DROP TABLE IF EXISTS managed_restricted_logins; DROP TABLE managed_delivery_capacity; DROP TABLE managed_deliveries; DROP TABLE managed_send_targets; DROP TABLE managed_dispatch_targets; DROP TABLE managed_dispatches; DROP TABLE managed_processes; DROP TABLE managed_workspace_reservations; DROP TABLE managed_launches; DROP TABLE managed_enrollments; DROP TABLE managed_enrollment_lifecycle; PRAGMA user_version=2; CREATE VIEW managed_dispatches AS SELECT 1;",
  );
  assert.throws(() => new ConversationStore(file));
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM sqlite_master WHERE name='managed_enrollments'",
      )
      .get().n,
    0,
  );
  assert.equal(
    db.prepare("SELECT body FROM messages WHERE source_key='preserved'").get()
      .body,
    "preserved v2 data",
  );
  db.exec("DROP VIEW managed_dispatches");
  const reopened = new ConversationStore(file);
  reopened.close();
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 6);
});

test("an unbound active owned session also prevents releasing its launch", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment);
  f.ctl.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "unbound" });
  f.store.ownedSessions({ runtimeOwner: "runtime-a" }).createSession(f.scope, {
    provider: "codex",
    providerSessionId: "unbound-thread",
    capabilityVersion: "v1",
    contractVersion: "v1",
    creationReceiptId: "unbound-creation",
    origin: "new-owned",
    accessMode: "read-only",
  });
  assert.throws(
    () => f.ctl.releaseLaunch({ launchId: "unbound", receiptId: "stop" }),
    typed("session_unsettled"),
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
});

test("reservation insertion and release failures leave no partially changed launch", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment);
  f.sql.exec(
    "CREATE TRIGGER reserve_fault BEFORE INSERT ON managed_workspace_reservations BEGIN SELECT RAISE(ABORT,'injected'); END",
  );
  assert.throws(() =>
    f.ctl.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "launch" }),
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_launches").get().n,
    0,
  );
  f.sql.exec("DROP TRIGGER reserve_fault");
  f.ctl.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "launch" });
  f.sql.exec(
    "CREATE TRIGGER release_fault BEFORE DELETE ON managed_workspace_reservations BEGIN SELECT RAISE(ABORT,'injected'); END",
  );
  assert.throws(() =>
    f.ctl.releaseLaunch({ launchId: "launch", receiptId: "stop" }),
  );
  assert.equal(
    f.sql.prepare("SELECT state FROM managed_launches").get().state,
    "active",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
});

test("approval identity parameters and global enable watermark are fixed", (t) => {
  const f = fixture(t);
  f.store.append(
    { ...f.scope, channelId: "other", agentId: "owner" },
    {
      sourceKey: "before-enable",
      targetAgentId: "child",
      actorId: "h",
      body: "earlier",
    },
  );
  const e = f.ctl.enroll(f.enrollment);
  assert.equal(e.enabledAfterSeq, 1);
  for (const patch of [
    { authorizationVersion: 2 },
    { providerProfileId: "other" },
    { approvalId: "other" },
    { scope: { ...f.scope, channelId: "other" } },
  ])
    assert.throws(() => f.ctl.enroll({ ...f.enrollment, ...patch }));
  const a = f.ctl.admit(input(e.enrollmentId));
  assert.ok(
    f.sql.prepare("SELECT seq FROM messages WHERE id=?").get(a.messageId).seq >
      e.enabledAfterSeq,
  );
});

test("same-channel source cannot be rebound to another enrollment", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment);
  f.ctl.admit(input(e.enrollmentId));
  const other = f.ctl.enroll({
    ...f.enrollment,
    approvalId: "approval-owner",
    scope: { ...f.scope, agentId: "owner" },
  });
  assert.throws(
    () => f.ctl.admit(input(other.enrollmentId)),
    typed("existing_journal_task"),
  );
});

test("stopped session release fences late binding before a fresh launch", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment),
    a = f.ctl.admit(input(e.enrollmentId));
  f.ctl.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "launch" });
  const ledger = f.store.ownedSessions({ runtimeOwner: "runtime-a" });
  const s = ledger.createSession(f.scope, {
    provider: "codex",
    providerSessionId: "physical-thread",
    capabilityVersion: "v1",
    contractVersion: "v1",
    creationReceiptId: "creation",
    origin: "new-owned",
    accessMode: "read-only",
  });
  const proof = { sessionId: s.id, generation: 1, ownershipEpoch: 1 };
  const binding = { dispatchId: a.dispatchId, launchId: "launch", ...proof };
  f.ctl.bindSession(binding);
  ledger.confirmStopped(f.scope, proof, {
    providerSessionId: s.providerSessionId,
    receiptId: "physical-stop",
    kind: "physical-process-stopped",
  });
  f.ctl.releaseLaunch({ launchId: "launch", receiptId: "physical-stop" });
  assert.throws(() => f.ctl.bindSession(binding));
  assert.equal(
    f.ctl.reserveLaunch({
      enrollmentId: e.enrollmentId,
      launchId: "new-launch",
    }).launchId,
    "new-launch",
  );
});

test("v4 tombstone is durable, absorbing and visible to another connection without blocking cleanup", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment),
    a = f.ctl.admit(input(e.enrollmentId));
  f.ctl.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "cleanup" });
  const other = new ConversationStore(f.file);
  t.after(() => other.close());
  const peer = other.managedExecutorState({ runtimeOwner: "runtime-a" });
  const original = f.sql.prepare("SELECT * FROM managed_enrollments").get();
  assert.equal(
    f.ctl.getEnrollment({ enrollmentId: e.enrollmentId }).state,
    "enabled",
  );
  f.ctl.disableEnrollment({ enrollmentId: e.enrollmentId, reason: "disabled" });
  assert.equal(
    peer.getEnrollment({ enrollmentId: e.enrollmentId }).state,
    "disabled",
  );
  assert.throws(
    () => peer.admit(input(e.enrollmentId)),
    typed("enrollment_disabled"),
  );
  assert.throws(() => peer.enroll(f.enrollment), typed("enrollment_disabled"));
  assert.throws(
    () => peer.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "new" }),
    typed("enrollment_disabled"),
  );
  f.ctl.disableEnrollment({ enrollmentId: e.enrollmentId, reason: "revoked" });
  f.ctl.disableEnrollment({ enrollmentId: e.enrollmentId, reason: "shutdown" });
  assert.equal(
    peer.getEnrollment({ enrollmentId: e.enrollmentId }).state,
    "revoked",
  );
  assert.throws(
    () => peer.admit(input(e.enrollmentId)),
    typed("authorization_revoked"),
  );
  assert.deepEqual(
    f.sql.prepare("SELECT * FROM managed_enrollments").get(),
    original,
  );
  assert.equal(peer.getDispatch({ dispatchId: a.dispatchId }).taskId, a.taskId);
  peer.releaseLaunch({ launchId: "cleanup", receiptId: "confirmed" });
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    0,
  );
  assert.throws(
    () => peer.getEnrollment({ enrollmentId: e.enrollmentId, extra: true }),
    typed("invalid_arguments"),
  );
});

test("v3 migration preserves immutable rows, rolls back failure and reopens current schema", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment);
  f.ctl.admit(input(e.enrollmentId));
  const rows = f.sql.prepare("SELECT * FROM managed_enrollments").all(),
    dispatches = f.sql.prepare("SELECT * FROM managed_dispatches").all();
  f.sql.exec(
    "DROP TABLE IF EXISTS managed_restricted_logins; DROP TABLE managed_delivery_capacity; DROP TABLE managed_deliveries; DROP TABLE managed_send_targets; DROP TABLE IF EXISTS managed_enrollment_lifecycle; PRAGMA user_version=3; CREATE VIEW managed_enrollment_lifecycle AS SELECT 1",
  );
  assert.throws(() => new ConversationStore(f.file));
  assert.equal(f.sql.prepare("PRAGMA user_version").get().user_version, 3);
  assert.deepEqual(
    f.sql.prepare("SELECT * FROM managed_enrollments").all(),
    rows,
  );
  f.sql.exec("DROP VIEW managed_enrollment_lifecycle");
  const migrated = new ConversationStore(f.file);
  migrated.close();
  assert.equal(f.sql.prepare("PRAGMA user_version").get().user_version, 6);
  assert.deepEqual(
    f.sql.prepare("SELECT * FROM managed_dispatches").all(),
    dispatches,
  );
  const reopened = new ConversationStore(f.file);
  reopened.close();
  f.sql.exec("PRAGMA user_version=99");
  assert.throws(() => new ConversationStore(f.file), /Unsupported/);
  f.sql.exec("PRAGMA user_version=5");
});

test("dispatch audit exposes its persisted local turn without adopting unrelated tasks", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment),
    a = f.ctl.admit(input(e.enrollmentId));
  const ledger = f.store.ownedSessions({ runtimeOwner: "runtime-a" });
  const session = ledger.createSession(f.scope, {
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
  ledger.confirmContract(f.scope, proof, {
    contractVersion: "v1",
    receiptId: "contract",
  });
  const { turn } = ledger.prepareTurn(f.scope, proof, {
    taskId: a.taskId,
    messageId: a.messageId,
    references: [],
  });
  assert.equal(f.ctl.getDispatch({ dispatchId: a.dispatchId }).turnId, turn.id);
});

test("enrollment audit exposes retained launch without granting stop evidence", (t) => {
  const f = fixture(t),
    e = f.ctl.enroll(f.enrollment);
  assert.equal(
    f.ctl.getEnrollment({ enrollmentId: e.enrollmentId }).launch,
    null,
  );
  f.ctl.reserveLaunch({ enrollmentId: e.enrollmentId, launchId: "lost" });
  assert.deepEqual(
    f.ctl.getEnrollment({ enrollmentId: e.enrollmentId }).launch,
    { launchId: "lost", state: "active" },
  );
  f.ctl.markOrphan({ launchId: "lost", code: "close_unconfirmed" });
  f.ctl.disableEnrollment({ enrollmentId: e.enrollmentId, reason: "disabled" });
  assert.deepEqual(
    f.ctl.getEnrollment({ enrollmentId: e.enrollmentId }).launch,
    { launchId: "lost", state: "orphaned" },
  );
});

test("restricted login slot survives duplicate, stop and reopen for this enrollment", (t) => {
  const f = fixture(t),
    { enrollmentId } = f.ctl.enroll(f.enrollment);
  const launchId = "restricted-original";
  f.ctl.reserveLaunch({ enrollmentId, launchId });
  f.ctl.recordProcess({
    launchId,
    role: "app-server",
    processKey: "child",
    pid: 123,
  });
  f.ctl.reserveRestrictedLogin({ launchId, enrollmentId });
  assert.throws(
    () => f.ctl.reserveRestrictedLogin({ launchId, enrollmentId }),
    typed("login_budget"),
  );
  f.ctl.recordExit({ launchId, processKey: "child", receiptId: "exited" });
  f.ctl.releaseLaunch({ launchId, receiptId: "stopped" });
  f.store.close();
  const reopened = new ConversationStore(f.file);
  t.after(() => reopened.close());
  const ctl = reopened.managedExecutorState({ runtimeOwner: "runtime-a" });
  const next = { enrollmentId, launchId: "replacement" };
  ctl.reserveLaunch(next);
  ctl.recordProcess({
    launchId: next.launchId,
    role: "app-server",
    processKey: "child-2",
    pid: 124,
  });
  assert.throws(() => ctl.reserveRestrictedLogin(next), typed("login_budget"));
});

test("lost login COMMIT acknowledgment does not renew its slot", (t) => {
  const f = fixture(t),
    { enrollmentId } = f.ctl.enroll(f.enrollment);
  const args = { enrollmentId, launchId: "consumed" };
  f.ctl.reserveLaunch(args);
  f.ctl.recordProcess({
    launchId: args.launchId,
    role: "app-server",
    processKey: "child",
    pid: 123,
  });
  const original = DatabaseSync.prototype.exec;
  let committed = false;
  try {
    DatabaseSync.prototype.exec = function (sql) {
      const result = Reflect.apply(original, this, [sql]);
      if (sql === "COMMIT") {
        committed = true;
        throw Error("synthetic lost COMMIT acknowledgment");
      }
      return result;
    };
    assert.throws(() => f.ctl.reserveRestrictedLogin(args));
  } finally {
    DatabaseSync.prototype.exec = original;
  }
  assert.equal(committed, true);
  const peer = new ConversationStore(f.file);
  try {
    assert.throws(
      () =>
        peer
          .managedExecutorState({ runtimeOwner: "runtime-a" })
          .reserveRestrictedLogin(args),
      typed("login_budget"),
    );
  } finally {
    peer.close();
  }
});

test("two openers crossing the v5 migration retain one historical budget", (t) => {
  const f = fixture(t);
  const { enrollmentId } = f.ctl.enroll(f.enrollment);
  f.ctl.reserveLaunch({ enrollmentId, launchId: "prior" });
  f.store.close();
  f.sql.exec("DROP TABLE managed_restricted_logins; PRAGMA user_version=5");
  const original = DatabaseSync.prototype.exec;
  let crossed = false;
  t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    if (!crossed && sql === "BEGIN IMMEDIATE") {
      crossed = true;
      new ConversationStore(f.file).close();
    }
    return Reflect.apply(original, this, [sql]);
  });
  new ConversationStore(f.file).close();
  assert.equal(crossed, true);
  assert.deepEqual(
    { ...f.sql.prepare("SELECT * FROM managed_restricted_logins").get() },
    { enrollment: enrollmentId, launch: null },
  );
});
