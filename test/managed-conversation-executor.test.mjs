import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationStore } from "../src/conversation-store.mjs";
import { createContextService } from "../src/context-service.mjs";
import { createManagedProviderConfig } from "../src/managed-provider-config.mjs";
import { buildCodexInput } from "../src/codex-managed.mjs";
import { createManagedProcessRegistry } from "../src/managed-process-registry.mjs";
import { createManagedConversationExecutor } from "../src/managed-conversation-executor.mjs";
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
async function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "managed-controller-"))),
    file = join(dir, "state.sqlite"),
    store = new ConversationStore(file),
    sql = new DatabaseSync(file);
  store.registerAgent({ projectId: "p", agentId: "owner" });
  for (const channelId of ["new", "history"])
    store.registerChannel({
      projectId: "p",
      channelId,
      kind: "group",
      mainAgentId: "owner",
    });
  const scope = { projectId: "p", channelId: "new", agentId: "owner" },
    runtimeOwner = "boot",
    admin = store.managedExecutorState({ runtimeOwner }),
    ledger = store.ownedSessions({ runtimeOwner });
  const service = await createContextService({ store }),
    tokens = [],
    revoked = [],
    grants = [];
  const contextService = {
    endpoint: service.endpoint,
    grant(s, o) {
      grants.push([s, o]);
      const token = service.grant(s, o);
      tokens.push(token);
      return token;
    },
    revoke(token) {
      revoked.push(token);
      service.revoke(token);
    },
  };
  const control = {
      authorized: true,
      opens: [],
      submits: [],
      listeners: new Set(),
      closed: 0,
      unconfirmed: false,
    },
    pending = [],
    waiters = [];
  let state = { status: "ready", threadId: "fixture-thread" };
  const providerConfig = createManagedProviderConfig({
    mode: "fixture",
    authorizedWorkspaces: [dir],
    profiles: [
      {
        id: "fixture",
        mode: "fixture",
        executable: "/fixture/codex",
        model: "fixture-model",
        contractVersion: "v1",
        contract: "Short contract once",
      },
    ],
    buildCodexInput,
  });
  const factory = async (options) => {
    control.opens.push(options);
    const child = new ChildProcess();
    child.pid = 123456;
    child.kill = () => true;
    options.processRegistry.track({ role: "app-server", child });
    await control.onOpen?.();
    return {
      capabilities: {
        providerVersion: "0.167.0",
        ownedThread: true,
        tools: true,
        images: false,
        resume: false,
      },
      readTurn: () => structuredClone(control.snapshot ?? state),
      subscribe(fn) {
        control.listeners.add(fn);
        return () => control.listeners.delete(fn);
      },
      submit(items) {
        assert.equal(control.listeners.size, 1);
        assert.equal(
          sql
            .prepare(
              "SELECT status FROM managed_turns ORDER BY rowid DESC LIMIT 1",
            )
            .get().status,
          "submitting",
        );
        const d = deferred();
        control.submits.push(items);
        pending.push(d);
        waiters.shift()?.resolve();
        return d.promise;
      },
      async close() {
        control.closed++;
        await control.onClose?.();
        if (control.unconfirmed)
          throw Object.assign(Error("private"), { code: "close_unconfirmed" });
        child.emit("close", 0, null);
      },
    };
  };
  const policy = {
    check() {
      if (!control.authorized)
        throw Object.assign(Error("PRIVATE_POLICY"), {
          code: "authorization_revoked",
        });
    },
  };
  const options = {
    store,
    contextService,
    providerFactory: factory,
    providerConfig,
    policy,
    processRegistry: createManagedProcessRegistry,
    runtimeOwner,
    clock: Date.now,
  };
  let ctl = createManagedConversationExecutor(options);
  t.after(async () => {
    await ctl.close();
    await service.close();
    sql.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const enrollment = {
    scope,
    approvalId: "approval",
    authorizationVersion: 1,
    workspacePath: dir,
    providerProfileId: "fixture",
    origin: "new-owned",
    accessMode: "read-only",
    audience: "new",
  };
  const enroll = () => ctl.enroll(enrollment);
  const input = (enrollmentId) => ({
    enrollmentId,
    authorizationVersion: 1,
    sourceKey: "source",
    actorId: "human",
    body: "Current synthetic input",
    references: [],
    target: { ownerId: "human", endpointId: "endpoint" },
  });
  const nextSubmit = () => {
    const d = deferred();
    waiters.push(d);
    return d.promise;
  };
  const emit = (s) => {
    state = { ...s, threadId: s.threadId ?? "fixture-thread" };
    for (const fn of [...control.listeners]) fn(structuredClone(state));
    if (
      ["completed", "outcome_unknown", "failed", "interrupted"].includes(
        s.status,
      )
    )
      pending.shift()?.resolve(state);
  };
  return {
    store,
    sql,
    file,
    dir,
    scope,
    ctl,
    admin,
    ledger,
    options,
    control,
    tokens,
    revoked,
    grants,
    enroll,
    enrollment,
    input,
    nextSubmit,
    emit,
  };
}
const tick = () => new Promise((r) => setImmediate(r));
test("durable permission and synchronous subscription precede submit; only actual accepted IDs advance", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    waiting = f.nextSubmit(),
    d = await f.ctl.dispatch(f.input(e.enrollmentId));
  await waiting;
  assert.equal(f.ledger.sessions(f.scope)[0].acceptedCursor, 0);
  f.emit({ status: "running", turnId: "real" });
  assert.equal(f.ledger.sessions(f.scope)[0].acceptedCursor, 0);
  f.emit({ status: "accepted", turnId: "real" });
  assert.equal(
    f.ctl.status({ dispatchId: d.dispatchId }).providerTurnId,
    "real",
  );
  f.emit({ status: "completed", turnId: "real", text: "Local result" });
  await tick();
  const s = f.ctl.status({ dispatchId: d.dispatchId });
  assert.equal(s.state, "completed");
  assert.ok(s.outboxId);
  const record = f.admin.getDispatch({ dispatchId: d.dispatchId });
  const box = f.ledger.outbox(f.scope, record.session, record.turnId);
  assert.equal(box.result.text, "Local result");
  assert.equal(box.status, "pending");
  assert.deepEqual(f.grants[0], [
    { ...f.scope, canReadPeers: false },
    { ttlMs: 900000 },
  ]);
  assert.equal(
    f.control.opens[0].contextMcp.endpoint,
    f.options.contextService.endpoint + "/mcp",
  );
  for (const token of f.tokens) {
    assert.ok(!JSON.stringify(f.control.submits).includes(token));
    assert.ok(!readFileSync(f.file).includes(Buffer.from(token)));
    assert.ok(!JSON.stringify(s).includes(token));
  }
});
test("two current inputs reuse one session and contract; duplicate never resubmits", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    input = f.input(e.enrollmentId);
  let wait = f.nextSubmit();
  const a = await f.ctl.dispatch(input);
  await wait;
  assert.equal((await f.ctl.dispatch(input)).state, "duplicate");
  f.emit({ status: "accepted", turnId: "real-1" });
  f.emit({ status: "completed", turnId: "real-1", text: "one" });
  await tick();
  wait = f.nextSubmit();
  const b = await f.ctl.dispatch({
    ...input,
    sourceKey: "second",
    body: "Second only",
    references: [
      {
        messageId: a.messageId,
        version: 1,
        authorizationId: "reference-approval",
        authorizationVersion: 1,
      },
    ],
  });
  await wait;
  f.emit({ status: "accepted", turnId: "real-2" });
  f.emit({ status: "completed", turnId: "real-2", text: "two" });
  await tick();
  assert.equal(f.control.opens.length, 1);
  assert.equal(f.control.submits.length, 2);
  assert.equal(
    f.sql
      .prepare("SELECT count(*) n FROM managed_receipts WHERE kind='contract'")
      .get().n,
    1,
  );
  assert.equal(
    JSON.parse(f.control.submits[1][0].text).current.body,
    "Second only",
  );
  assert.ok(!f.control.submits[1][0].text.includes("Current synthetic"));
  assert.deepEqual(JSON.parse(f.control.submits[1][0].text).references, [
    {
      messageId: a.messageId,
      version: 1,
      authorizationId: "reference-approval",
      authorizationVersion: 1,
    },
  ]);
  assert.equal((await f.ctl.dispatch(input)).dispatchId, a.dispatchId);
  assert.equal(f.ctl.status({ dispatchId: b.dispatchId }).state, "completed");
});
test("unknown submission retains writer and workspace, revokes token and never replays", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit(),
    input = f.input(e.enrollmentId),
    a = await f.ctl.dispatch(input);
  await wait;
  f.emit({ status: "outcome_unknown", code: "PRIVATE_FAILURE" });
  await tick();
  assert.equal(f.ctl.status({ dispatchId: a.dispatchId }).state, "uncertain");
  assert.equal(
    f.sql.prepare("SELECT writer_held FROM managed_turns").get().writer_held,
    1,
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  await f.ctl.reconcile({ dispatchId: a.dispatchId });
  await f.ctl.dispatch(input);
  assert.equal(f.control.submits.length, 1);
  assert.equal(f.revoked.length, 1);
});
test("revocation during open blocks submit and cleans the confirmed fixture process", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    done = deferred();
  f.control.onOpen = () => {
    f.control.authorized = false;
  };
  f.control.onClose = () => done.resolve();
  const a = await f.ctl.dispatch(f.input(e.enrollmentId));
  await done.promise;
  await tick();
  assert.equal(f.control.submits.length, 0);
  assert.equal(f.revoked.length, 1);
  assert.equal(f.ctl.status({ dispatchId: a.dispatchId }).state, "blocked");
});
test("stop persists tombstone before asynchronous close and unconfirmed stop retains ownership", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit(),
    a = await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  f.control.unconfirmed = true;
  f.control.onClose = () =>
    assert.equal(
      f.admin.getEnrollment({ enrollmentId: e.enrollmentId }).state,
      "revoked",
    );
  assert.equal(
    (await f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "revoked" }))
      .state,
    "orphaned",
  );
  f.emit({ status: "accepted", turnId: "late" });
  assert.equal(f.ledger.sessions(f.scope)[0].acceptedCursor, 0);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  await assert.rejects(
    f.ctl.enroll(f.enrollment),
    (e) => e.code === "authorization_revoked",
  );
  assert.ok(f.ctl.status({ dispatchId: a.dispatchId }));
});
test("construction never scans historical journal tasks or adopts after restart", async (t) => {
  const f = await fixture(t);
  for (let n = 0; n < 100; n++)
    f.store.append(
      { ...f.scope, channelId: "history" },
      {
        sourceKey: "old-" + n,
        actorId: "human",
        body: "old",
        targetAgentId: "owner",
      },
    );
  await tick();
  assert.equal(f.control.opens.length, 0);
  assert.equal(f.control.submits.length, 0);
  const e = await f.enroll(),
    wait = f.nextSubmit(),
    a = await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  const restarted = createManagedConversationExecutor(f.options);
  await restarted.reconcile({ dispatchId: a.dispatchId });
  assert.equal(f.control.opens.length, 1);
  assert.equal(f.control.submits.length, 1);
  await restarted.close();
});

test("terminal without a real accepted receipt cannot create result/outbox", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit(),
    a = await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  assert.throws(() =>
    f.emit({
      status: "completed",
      turnId: "invented",
      text: "must not persist",
    }),
  );
  assert.equal(f.ctl.status({ dispatchId: a.dispatchId }).state, "uncertain");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_results").get().n,
    0,
  );
  assert.equal(f.ledger.sessions(f.scope)[0].acceptedCursor, 0);
});
test("oversized current input is blocked before grant or provider open", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    a = await f.ctl.dispatch({
      ...f.input(e.enrollmentId),
      body: "x".repeat(140000),
    });
  await tick();
  assert.equal(f.ctl.status({ dispatchId: a.dispatchId }).code, "input_budget");
  assert.equal(f.control.opens.length, 0);
  assert.equal(f.tokens.length, 0);
});
test("accepted before actual submit is a callback fault, not a fabricated receipt", async (t) => {
  const f = await fixture(t),
    e = await f.enroll();
  let checks = 0;
  // The markSubmitting permission is already committed at this policy boundary,
  // but provider submit has not been called yet.
  f.options.policy.check = () => {
    if (
      f.sql
        .prepare(
          "SELECT count(*) n FROM managed_turns WHERE status='submitting'",
        )
        .get().n &&
      ++checks === 1
    )
      f.emit({ status: "accepted", turnId: "premature" });
  };
  const a = await f.ctl.dispatch(f.input(e.enrollmentId));
  await tick();
  assert.equal(f.control.submits.length, 0);
  assert.equal(f.ledger.sessions(f.scope)[0].acceptedCursor, 0);
  assert.equal(f.ctl.status({ dispatchId: a.dispatchId }).state, "uncertain");
});
test("disabled enrollment stays disabled after DB reopen and repeated explicit enroll", async (t) => {
  const f = await fixture(t),
    e = await f.enroll();
  await f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "disabled" });
  const other = new ConversationStore(f.file);
  t.after(() => other.close());
  const ctl = createManagedConversationExecutor({ ...f.options, store: other });
  await assert.rejects(
    ctl.enroll(f.enrollment),
    (e) => e.code === "enrollment_disabled",
  );
  await assert.rejects(
    ctl.dispatch(f.input(e.enrollmentId)),
    (e) => e.code === "enrollment_disabled",
  );
  await ctl.close();
  assert.equal(f.control.opens.length, 0);
});

test("accepted execution keeps terminal facts on revocation but revokes context and gates reuse", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit(),
    a = await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  f.emit({ status: "accepted", turnId: "real" });
  f.control.authorized = false;
  f.emit({ status: "completed", turnId: "real", text: "Already executed" });
  await tick();
  assert.equal(f.ctl.status({ dispatchId: a.dispatchId }).state, "completed");
  assert.equal(
    f.ctl.status({ dispatchId: a.dispatchId }).code,
    "authorization_revoked",
  );
  assert.equal(f.revoked.length, 1);
  await assert.rejects(
    f.ctl.dispatch({ ...f.input(e.enrollmentId), sourceKey: "next" }),
    (e) => e.code === "authorization_revoked",
  );
  assert.equal(f.control.submits.length, 1);
});
test("revocation after durable submit permission does not resubmit or release its writer", async (t) => {
  const f = await fixture(t),
    e = await f.enroll();
  f.options.policy.check = () => {
    if (
      f.sql
        .prepare(
          "SELECT count(*) n FROM managed_turns WHERE status='submitting'",
        )
        .get().n
    )
      throw Object.assign(Error("PRIVATE"), { code: "authorization_revoked" });
  };
  const a = await f.ctl.dispatch(f.input(e.enrollmentId));
  await tick();
  assert.equal(f.ctl.status({ dispatchId: a.dispatchId }).state, "uncertain");
  assert.equal(f.control.submits.length, 0);
  assert.equal(
    f.sql.prepare("SELECT writer_held FROM managed_turns").get().writer_held,
    1,
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
});

test("foreign thread accepted cannot advance the persisted cursor", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit(),
    a = await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  assert.throws(
    () =>
      f.emit({
        status: "accepted",
        threadId: "foreign-thread",
        turnId: "foreign-turn",
      }),
    (e) => e.code === "controller_callback_failed",
  );
  assert.equal(f.ledger.sessions(f.scope)[0].acceptedCursor, 0);
  assert.equal(f.ctl.status({ dispatchId: a.dispatchId }).state, "uncertain");
});

test("reconcile during an unfinished open cannot turn missing evidence into a submission", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    opened = deferred(),
    gate = deferred();
  f.control.onOpen = () => {
    opened.resolve();
    return gate.promise;
  };
  const a = await f.ctl.dispatch(f.input(e.enrollmentId));
  await opened.promise;
  await f.ctl.reconcile({ dispatchId: a.dispatchId });
  gate.resolve();
  await tick();
  await tick();
  assert.equal(f.control.submits.length, 0);
});

test("reconcile consumes a same-handle terminal snapshot only after persisted real acceptance", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit(),
    a = await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  f.emit({ status: "accepted", turnId: "real" });
  f.control.snapshot = {
    status: "completed",
    threadId: "fixture-thread",
    turnId: "real",
    text: "Snapshot fact",
  };
  assert.equal(
    (await f.ctl.reconcile({ dispatchId: a.dispatchId })).state,
    "completed",
  );
  assert.equal(f.control.submits.length, 1);
});

test("reconcile preserves accepted work for correlated running state", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit(),
    d = await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  f.emit({ status: "accepted", turnId: "real" });
  f.emit({ status: "running", turnId: "real" });
  assert.equal(
    (await f.ctl.reconcile({ dispatchId: d.dispatchId })).state,
    "accepted",
  );
  assert.equal(f.revoked.length, 0);
  f.emit({ status: "completed", turnId: "real", text: "result" });
  await tick();
  assert.equal(f.ctl.status({ dispatchId: d.dispatchId }).state, "completed");
});
for (const stopped of [true, false])
  test(`rejected open uses ${stopped ? "confirmed" : "unconfirmed"} child stop evidence`, async (t) => {
    const f = await fixture(t);
    let tracked;
    f.control.onOpen = () => {
      throw Error("PRIVATE_OPEN_ERROR");
    };
    const ctl = createManagedConversationExecutor({
      ...f.options,
      providerFactory: async (options) => {
        const registry = options.processRegistry;
        try {
          return await f.options.providerFactory({
            ...options,
            processRegistry: {
              track(info) {
                tracked = info.child;
                registry.track(info);
              },
            },
          });
        } catch (e) {
          if (stopped) tracked.emit("close", 0, null);
          throw e;
        }
      },
    });
    t.after(() => ctl.close());
    const e = await ctl.enroll(f.enrollment),
      d = await ctl.dispatch(f.input(e.enrollmentId));
    await tick();
    await tick();
    assert.equal(ctl.status({ dispatchId: d.dispatchId }).state, "blocked");
    assert.equal(
      f.sql
        .prepare("SELECT count(*) n FROM managed_workspace_reservations")
        .get().n,
      stopped ? 0 : 1,
    );
    assert.equal(
      f.sql.prepare("SELECT state FROM managed_launches").get().state,
      stopped ? "stopped" : "orphaned",
    );
    assert.equal(f.control.submits.length, 0);
    await ctl.close(); // Finish while this fixture still owns its SQLite connection.
  });

test("tombstone failure still fences callbacks, revokes and closes but retains reservation", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit(),
    d = await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  f.sql.exec(
    "CREATE TRIGGER stop_fault BEFORE INSERT ON managed_enrollment_lifecycle BEGIN SELECT RAISE(ABORT,'PRIVATE_DB_ERROR'); END",
  );
  try {
    await assert.rejects(
      f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "revoked" }),
      (e) =>
        e.code === "store_unavailable" &&
        e.outcome === "outcome_unknown" &&
        !e.message.includes("PRIVATE_DB_ERROR"),
    );
  } finally {
    f.sql.exec("DROP TRIGGER stop_fault");
  }
  assert.equal(f.control.closed, 1);
  assert.equal(f.revoked.length, 1);
  f.emit({ status: "accepted", turnId: "late" });
  assert.equal(f.ledger.sessions(f.scope)[0].acceptedCursor, 0);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  assert.equal(f.ctl.status({ dispatchId: d.dispatchId }).state, "uncertain");
  await assert.rejects(
    f.ctl.enroll(f.enrollment),
    (e) => e.code === "enrollment_disabled",
  );
  assert.equal(
    (await f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "revoked" }))
      .state,
    "stopped",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    0,
  );
});

test("close attempts every owned enrollment after DB failures and can retry persistence", async (t) => {
  const f = await fixture(t),
    submitted = deferred(),
    handles = [],
    callbacks = [];
  let count = 0;
  const ctl = createManagedConversationExecutor({
    ...f.options,
    providerFactory: async (options) => {
      const child = new ChildProcess();
      child.pid = 223450 + count;
      child.kill = () => true;
      options.processRegistry.track({ role: "app-server", child });
      const threadId = "multi-" + ++count,
        listeners = new Set();
      const h = {
        capabilities: {
          providerVersion: "0.167.0",
          ownedThread: true,
          tools: true,
          images: false,
          resume: false,
        },
        readTurn: () => ({ status: "ready", threadId }),
        subscribe(fn) {
          listeners.add(fn);
          callbacks.push([threadId, fn]);
          return () => listeners.delete(fn);
        },
        submit() {
          if (count === 2) submitted.resolve();
          return new Promise(() => {});
        },
        async close() {
          h.closed = true;
          child.emit("close", 0, null);
        },
      };
      handles.push(h);
      return h;
    },
  });
  t.after(() => ctl.close().catch(() => {}));
  const one = await ctl.enroll(f.enrollment);
  const workspace = join(f.dir, "two");
  mkdirSync(workspace);
  const two = await ctl.enroll({
    ...f.enrollment,
    scope: { ...f.scope, channelId: "history" },
    approvalId: "approval-two",
    workspacePath: workspace,
  });
  await ctl.dispatch(f.input(one.enrollmentId));
  await ctl.dispatch({ ...f.input(two.enrollmentId), sourceKey: "second" });
  await submitted.promise;
  f.sql.exec(
    "CREATE TRIGGER all_stop_fault BEFORE INSERT ON managed_enrollment_lifecycle BEGIN SELECT RAISE(ABORT,'PRIVATE_DB_ERROR'); END",
  );
  try {
    await assert.rejects(
      ctl.close(),
      (e) => e.code === "store_unavailable" && e.outcome === "outcome_unknown",
    );
  } finally {
    f.sql.exec("DROP TRIGGER all_stop_fault");
  }
  assert.ok(handles.every((h) => h.closed));
  assert.equal(f.revoked.length, 2);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    2,
  );
  for (const [threadId, fn] of callbacks)
    fn({ status: "accepted", threadId, turnId: "late" });
  assert.equal(
    f.sql.prepare("SELECT max(accepted_cursor) n FROM owned_sessions").get().n,
    0,
  );
  assert.equal((await ctl.close()).state, "stopped");
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    0,
  );
});

test("failed stop before launch still refuses new admission in this controller", async (t) => {
  const f = await fixture(t),
    e = await f.enroll();
  f.sql.exec(
    "CREATE TRIGGER empty_stop_fault BEFORE INSERT ON managed_enrollment_lifecycle BEGIN SELECT RAISE(ABORT,'PRIVATE'); END",
  );
  try {
    await assert.rejects(
      f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "disabled" }),
      (e) => e.code === "store_unavailable" && e.outcome === "outcome_unknown",
    );
  } finally {
    f.sql.exec("DROP TRIGGER empty_stop_fault");
  }
  await assert.rejects(
    f.ctl.dispatch(f.input(e.enrollmentId)),
    (e) => e.code === "enrollment_disabled",
  );
  assert.equal(f.control.opens.length, 0);
});

for (const mismatch of ["thread", "turn"])
  test(`running reconciliation rejects foreign ${mismatch} correlation`, async (t) => {
    const f = await fixture(t),
      e = await f.enroll(),
      wait = f.nextSubmit(),
      d = await f.ctl.dispatch(f.input(e.enrollmentId));
    await wait;
    f.emit({ status: "accepted", turnId: "real" });
    f.control.snapshot = {
      status: "running",
      threadId: mismatch === "thread" ? "foreign" : "fixture-thread",
      turnId: mismatch === "turn" ? "foreign" : "real",
    };
    assert.equal(
      (await f.ctl.reconcile({ dispatchId: d.dispatchId })).state,
      "uncertain",
    );
    assert.equal(f.revoked.length, 1);
  });
