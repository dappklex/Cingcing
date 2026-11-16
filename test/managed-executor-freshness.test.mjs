// Offline canonical SQLite producer, not auth/freshness/Runtime permission.
import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationStore } from "../src/conversation-store.mjs";
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "managed-fresh-"))),
    workspace = join(dir, "workspace"),
    file = join(dir, "db");
  mkdirSync(workspace);
  const store = new ConversationStore(file),
    sql = new DatabaseSync(file),
    admin = store.managedExecutorState({ runtimeOwner: "runtime" });
  const scope = { projectId: "p", channelId: "private:chat", agentId: "owner" };
  store.registerAgent({ projectId: "p", agentId: "owner" });
  store.registerChannel({ ...scope, kind: "private", mainAgentId: "owner" });
  t.after(() => {
    sql.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const target = { ownerId: "human", endpointId: "endpoint" },
    sendTarget = {
      approvalId: "approval",
      approvalRevision: 1,
      appId: "app",
      brand: "feishu",
      externalChatId: "chat",
      chatType: "p2p",
      targetId: "owner",
      bindingRevision: 0,
    };
  const request = {
    activationId: "activation",
    scope,
    workspacePath: workspace,
    approvalId: "approval",
    approvalRevision: 1,
    authorizationVersion: 1,
    providerProfileId: "fixture",
    actorId: "human",
    target,
    sendTarget,
  };
  const enrollment = {
    scope,
    workspacePath: workspace,
    approvalId: "approval",
    authorizationVersion: 1,
    providerProfileId: "fixture",
  };
  const input = (enrollmentId, key = "source") => ({
    enrollmentId,
    authorizationVersion: 1,
    sourceKey: key,
    actorId: "human",
    body: " exact current body ",
    references: [],
    target: { ...target },
    sendTarget: { ...sendTarget },
  });
  return {
    dir,
    file,
    workspace,
    store,
    sql,
    admin,
    scope,
    request,
    enrollment,
    input,
  };
}
const code = (c) => (e) => e.code === c;
test("private freshness is a read-only snapshot plus opaque same-instance association", (t) => {
  const f = fixture(t);
  assert.equal(typeof f.admin.inspectManagedAudienceFreshness, "function");
  const before = f.sql.prepare("SELECT count(*) n FROM conversations").get().n;
  const observed = f.admin.inspectManagedAudienceFreshness(f.request);
  assert.equal(observed.snapshot.counts.messages, 0);
  assert.ok(Object.isFrozen(observed.snapshot));
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM conversations").get().n,
    before,
  );
  assert.throws(
    () => f.admin.enrollFresh({ ...observed.association }, () => {}),
    code("activation_unconfirmed"),
  );
  const other = f.store.managedExecutorState({ runtimeOwner: "runtime" });
  assert.throws(
    () => other.enrollFresh(observed.association, () => {}),
    code("activation_unconfirmed"),
  );
  const e = f.admin.enrollFresh(observed.association, () => {});
  assert.ok(e.enrollmentId);
  assert.equal(f.sql.prepare("PRAGMA user_version").get().user_version, 5);
});
test("private freshness claim blocks generic enrollment append and raw admit across connections", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request);
  assert.throws(() => f.admin.enroll(f.enrollment), code("activation_claimed"));
  assert.throws(
    () =>
      f.store.append(f.scope, {
        sourceKey: "old",
        targetAgentId: "owner",
        actorId: "human",
        body: "old",
      }),
    code("activation_claimed"),
  );
  const e = f.admin.enrollFresh(o.association, () => {}),
    other = new ConversationStore(f.file);
  t.after(() => other.close());
  assert.throws(
    () =>
      other
        .managedExecutorState({ runtimeOwner: "runtime" })
        .admit(f.input(e.enrollmentId)),
    code("activation_claimed"),
  );
  assert.throws(
    () =>
      other.append(f.scope, {
        sourceKey: "other",
        targetAgentId: "owner",
        actorId: "human",
        body: "old",
      }),
    code("activation_claimed"),
  );
});
test("private final freshness detects canonical and unrelated-connection ABA before enroll", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request);
  // Direct SQL is a corruption/race fixture, never a production admission port.
  f.sql.exec(
    "INSERT INTO agents VALUES('other','owner'); DELETE FROM agents WHERE project='other'",
  );
  assert.throws(
    () => f.admin.enrollFresh(o.association, () => {}),
    code("activation_unconfirmed"),
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  assert.throws(
    () => f.admin.enrollFresh(o.association, () => {}),
    code("activation_unconfirmed"),
  );
});
test("private freshness refuses old channel sources regardless of target Agent", (t) => {
  const f = fixture(t);
  f.store.registerAgent({ projectId: "p", agentId: "child" });
  f.store.append(f.scope, {
    sourceKey: "old",
    targetAgentId: "child",
    actorId: "human",
    body: "old",
  });
  const o = f.admin.inspectManagedAudienceFreshness(f.request);
  assert.equal(o.snapshot.counts.messages, 1);
  assert.equal(o.snapshot.counts.tasks, 1);
  assert.throws(
    () => f.admin.enrollFresh(o.association, () => {}),
    code("activation_nonfresh"),
  );
});
test("private pilot exact duplicate precedes atomic two-dispatch cap and original target stays exact", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {});
  const first = f.admin.admitPilot(
    f.input(e.enrollmentId, "one"),
    o.association,
    () => {},
  );
  f.admin.admitPilot(f.input(e.enrollmentId, "two"), o.association, () => {});
  assert.equal(
    f.admin.admitPilot(f.input(e.enrollmentId, "one"), o.association, () => {})
      .duplicate,
    true,
  );
  assert.throws(
    () =>
      f.admin.admitPilot(
        f.input(e.enrollmentId, "three"),
        o.association,
        () => {},
      ),
    code("dispatch_budget"),
  );
  assert.throws(
    () =>
      f.admin.admitPilot(
        { ...f.input(e.enrollmentId, "one"), body: "changed" },
        o.association,
        () => {},
      ),
    code("admission_conflict"),
  );
  assert.deepEqual(
    f.admin.getDispatch({ dispatchId: first.dispatchId }).sendTarget,
    f.request.sendTarget,
  );
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 2);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_send_targets").get().n,
    2,
  );
});
test("private pilot checks original binding and in-transaction current callback before any partial record", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {});
  assert.throws(
    () =>
      f.admin.admitPilot(
        {
          ...f.input(e.enrollmentId),
          sendTarget: { ...f.request.sendTarget, appId: "foreign" },
        },
        o.association,
        () => {},
      ),
    code("target_denied"),
  );
  assert.throws(
    () =>
      f.admin.admitPilot(f.input(e.enrollmentId), o.association, () => {
        throw Object.assign(Error("retired"), {
          code: "authorization_changed",
        });
      }),
    code("authorization_changed"),
  );
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
  assert.throws(
    () => f.admin.admitPilot(f.input(e.enrollmentId), {}, () => {}),
    code("activation_unconfirmed"),
  );
});
test("unrelated generic C1 retains three admissions while a pilot scope stays claimed", (t) => {
  const f = fixture(t);
  f.admin.inspectManagedAudienceFreshness(f.request);
  const scope = { ...f.scope, channelId: "private:other" };
  f.store.registerChannel({ ...scope, kind: "private", mainAgentId: "owner" });
  const e = f.admin.enroll({ ...f.enrollment, scope, approvalId: "generic" });
  for (let n = 0; n < 3; n++)
    f.admin.admit({
      ...f.input(e.enrollmentId, "g" + n),
      sendTarget: undefined,
    });
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    3,
  );
});
test("final enrollment guard observes own-connection mutation and cannot revive a consumed association", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request);
  assert.throws(
    () =>
      f.admin.enrollFresh(o.association, () => {
        f.store.registerAgent({ projectId: "p", agentId: "new" });
      }),
    code("activation_unconfirmed"),
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  assert.throws(
    () => f.admin.enrollFresh(o.association, () => {}),
    code("activation_unconfirmed"),
  );
});
test("pilot input is captured before current-check callback can mutate the original arguments", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {}),
    input = f.input(e.enrollmentId);
  const d = f.admin.admitPilot(input, o.association, () => {
    input.body = "changed";
    input.authorizationVersion = 99;
    input.sendTarget.appId = "foreign";
    input.target.ownerId = "foreign";
    input.references.push({});
  });
  const stored = f.admin.getDispatch({ dispatchId: d.dispatchId });
  assert.equal(stored.body, " exact current body ");
  assert.equal(stored.authorizationVersion, 1);
  assert.deepEqual(stored.sendTarget, f.request.sendTarget);
  assert.deepEqual(stored.references, []);
  assert.deepEqual(stored.target, f.request.target);
});
test("unsupported async current checks refuse before enrollment and consume native rejection", async (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    unhandled = [];
  const listener = (e) => unhandled.push(e);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  assert.throws(
    () =>
      f.admin.enrollFresh(o.association, () =>
        Promise.reject(Error("fixture")),
      ),
    code("activation_unconfirmed"),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});
test("readonly pilot lookup returns exact canonical IDs without writes or a third admission", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {}),
    d = f.admin.admitPilot(f.input(e.enrollmentId), o.association, () => {});
  assert.equal(typeof f.admin.lookupPilotDispatch, "function");
  const before = f.sql.prepare("PRAGMA data_version").get().data_version;
  assert.deepEqual(
    f.admin.lookupPilotDispatch(
      { sourceKey: "source" },
      o.association,
      () => {},
    ),
    { dispatchId: d.dispatchId, messageId: d.messageId, taskId: d.taskId },
  );
  assert.equal(f.sql.prepare("PRAGMA data_version").get().data_version, before);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
  assert.throws(
    () =>
      f.admin.lookupPilotDispatch(
        { sourceKey: "unretained" },
        o.association,
        () => {},
      ),
    code("activation_unconfirmed"),
  );
  assert.throws(
    () => f.admin.lookupPilotDispatch({ sourceKey: "source" }, {}, () => {}),
    code("activation_unconfirmed"),
  );
});
test("readonly pilot lookup after canonical rollback returns null and never consumes or restores a grant", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {});
  f.sql.exec(
    "CREATE TRIGGER fail_lookup BEFORE INSERT ON managed_dispatch_targets BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  assert.throws(() =>
    f.admin.admitPilot(f.input(e.enrollmentId), o.association, () => {}),
  );
  f.sql.exec("DROP TRIGGER fail_lookup");
  assert.equal(
    f.admin.lookupPilotDispatch(
      { sourceKey: "source" },
      o.association,
      () => {},
    ),
    null,
  );
  for (const table of [
    "messages",
    "tasks",
    "managed_dispatches",
    "managed_send_targets",
  ])
    assert.equal(f.sql.prepare("SELECT count(*) n FROM " + table).get().n, 0);
});
test("readonly pilot lookup validates original body references actor and router target digest against canonical facts", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {}),
    d = f.admin.admitPilot(f.input(e.enrollmentId), o.association, () => {});
  const original = f.sql
    .prepare("SELECT input_json FROM managed_dispatches WHERE id=?")
    .get(d.dispatchId).input_json;
  for (const patch of [
    { body: "foreign" },
    {
      references: [
        {
          messageId: "foreign",
          version: 1,
          authorizationId: "foreign",
          authorizationVersion: 1,
        },
      ],
    },
    { actorId: "foreign" },
  ]) {
    f.sql
      .prepare("UPDATE managed_dispatches SET input_json=? WHERE id=?")
      .run(JSON.stringify({ ...JSON.parse(original), ...patch }), d.dispatchId);
    assert.throws(
      () =>
        f.admin.lookupPilotDispatch(
          { sourceKey: "source" },
          o.association,
          () => {},
        ),
      code("admission_conflict"),
    );
  }
  f.sql
    .prepare("UPDATE managed_dispatches SET input_json=? WHERE id=?")
    .run(original, d.dispatchId);
  f.sql
    .prepare("UPDATE messages SET body=? WHERE id=?")
    .run("foreign", d.messageId);
  assert.throws(
    () =>
      f.admin.lookupPilotDispatch(
        { sourceKey: "source" },
        o.association,
        () => {},
      ),
    code("admission_conflict"),
  );
  f.sql
    .prepare("UPDATE messages SET body=? WHERE id=?")
    .run(" exact current body ", d.messageId);
  f.sql
    .prepare(
      "UPDATE managed_dispatch_targets SET target_json=? WHERE dispatch=?",
    )
    .run(
      JSON.stringify({ ownerId: "foreign", endpointId: "endpoint" }),
      d.dispatchId,
    );
  assert.throws(
    () =>
      f.admin.lookupPilotDispatch(
        { sourceKey: "source" },
        o.association,
        () => {},
      ),
    code("admission_conflict"),
  );
});
test("readonly pilot lookup refuses currentness loss and copied instance before returning any historical IDs", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {});
  f.admin.admitPilot(f.input(e.enrollmentId), o.association, () => {});
  assert.throws(
    () =>
      f.admin.lookupPilotDispatch(
        { sourceKey: "source" },
        o.association,
        () => {
          throw Object.assign(Error("retired"), {
            code: "authorization_revoked",
          });
        },
      ),
    code("authorization_revoked"),
  );
  assert.throws(
    () =>
      f.store
        .managedExecutorState({ runtimeOwner: "runtime" })
        .lookupPilotDispatch({ sourceKey: "source" }, o.association, () => {}),
    code("activation_unconfirmed"),
  );
  f.admin.disableEnrollment({
    enrollmentId: e.enrollmentId,
    reason: "revoked",
  });
  assert.throws(
    () =>
      f.admin.lookupPilotDispatch(
        { sourceKey: "source" },
        o.association,
        () => {},
      ),
    code("authorization_revoked"),
  );
});

test("readonly pilot lookup refuses a foreign canonical conversation even when denormalized fields match", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {}),
    d = f.admin.admitPilot(f.input(e.enrollmentId), o.association, () => {});
  const other = { ...f.scope, channelId: "private:other" };
  f.store.registerChannel({ ...other, kind: "private", mainAgentId: "owner" });
  const c = f.store.conversation(other);
  f.sql
    .prepare("UPDATE messages SET conversation=? WHERE id=?")
    .run(c.id, d.messageId);
  assert.throws(
    () =>
      f.admin.lookupPilotDispatch(
        { sourceKey: "source" },
        o.association,
        () => {},
      ),
    code("admission_conflict"),
  );
});
test("readonly pilot lookup checks complete original send target and digest under deliberate temporary DB corruption", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {}),
    d = f.admin.admitPilot(f.input(e.enrollmentId), o.association, () => {});
  const trigger = f.sql
    .prepare(
      "SELECT sql FROM sqlite_master WHERE name='managed_send_target_immutable'",
    )
    .get().sql;
  // This trusted corruption fixture bypasses a protective trigger explicitly;
  // normal service callers cannot update this table or select SQL/schema names.
  f.sql.exec("DROP TRIGGER managed_send_target_immutable");
  try {
    const old = f.sql
      .prepare(
        "SELECT target_json,target_digest FROM managed_send_targets WHERE dispatch=?",
      )
      .get(d.dispatchId);
    f.sql
      .prepare(
        "UPDATE managed_send_targets SET target_digest=? WHERE dispatch=?",
      )
      .run("0".repeat(64), d.dispatchId);
    assert.throws(
      () =>
        f.admin.lookupPilotDispatch(
          { sourceKey: "source" },
          o.association,
          () => {},
        ),
      code("admission_conflict"),
    );
    const wrong = JSON.stringify({
        ...JSON.parse(old.target_json),
        appId: "foreign",
      }),
      digest = createHash("sha256").update(wrong).digest("hex");
    f.sql
      .prepare(
        "UPDATE managed_send_targets SET target_json=?,target_digest=? WHERE dispatch=?",
      )
      .run(wrong, digest, d.dispatchId);
    assert.throws(
      () =>
        f.admin.lookupPilotDispatch(
          { sourceKey: "source" },
          o.association,
          () => {},
        ),
      code("admission_conflict"),
    );
    const reordered = JSON.stringify(
      Object.fromEntries(Object.entries(JSON.parse(old.target_json)).reverse()),
    );
    f.sql
      .prepare(
        "UPDATE managed_send_targets SET target_json=?,target_digest=? WHERE dispatch=?",
      )
      .run(
        reordered,
        createHash("sha256").update(reordered).digest("hex"),
        d.dispatchId,
      );
    assert.throws(
      () =>
        f.admin.lookupPilotDispatch(
          { sourceKey: "source" },
          o.association,
          () => {},
        ),
      code("admission_conflict"),
    );
  } finally {
    f.sql.exec(trigger);
  }
});
test("readonly pilot lookup refuses active-transaction reentry even for an earlier committed source", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {});
  const first = f.admin.admitPilot(
    f.input(e.enrollmentId, "first"),
    o.association,
    () => {},
  );
  const second = f.admin.admitPilot(
    f.input(e.enrollmentId, "second"),
    o.association,
    () => {
      assert.throws(
        () =>
          f.admin.lookupPilotDispatch(
            { sourceKey: "first" },
            o.association,
            () => {},
          ),
        code("activation_unconfirmed"),
      );
    },
  );
  assert.equal(
    f.admin.lookupPilotDispatch({ sourceKey: "first" }, o.association, () => {})
      .dispatchId,
    first.dispatchId,
  );
  assert.equal(
    f.admin.lookupPilotDispatch(
      { sourceKey: "second" },
      o.association,
      () => {},
    ).dispatchId,
    second.dispatchId,
  );
});
test("pilot intent retention preserves original admission authorization and enrollment refusal codes", (t) => {
  const f = fixture(t),
    o = f.admin.inspectManagedAudienceFreshness(f.request),
    e = f.admin.enrollFresh(o.association, () => {});
  assert.throws(
    () =>
      f.admin.admitPilot(
        { ...f.input(e.enrollmentId), authorizationVersion: 2 },
        o.association,
        () => {},
      ),
    code("authorization_changed"),
  );
  assert.throws(
    () => f.admin.admitPilot(f.input("unknown"), o.association, () => {}),
    code("enrollment_unknown"),
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    0,
  );
});
