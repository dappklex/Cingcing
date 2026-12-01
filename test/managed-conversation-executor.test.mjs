import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  outboundOperationDigest,
  validateOutboundReply,
} from "../src/managed-outbound-protocol.mjs";
import * as executorModule from "../src/managed-conversation-executor.mjs";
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
  let resolve, reject;
  const promise = new Promise((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
};
async function fixture(t, { clock = Date.now } = {}) {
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
  const service = await createContextService({ store, clock }),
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
    control.children ??= [];
    control.children.push(child);
    await control.onOpen?.();
    return {
      capabilities: control.capabilities ?? {
        providerVersion: "0.167.0",
        ownedThread: true,
        tools: true,
        images: false,
        resume: false,
      },
      readTurn: () => {
        control.onRead?.();
        return structuredClone(control.snapshot ?? state);
      },
      subscribe(fn) {
        control.onSubscribe?.();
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
        control.rejectSubmission = (e) => pending.shift()?.reject(e);
        control.onSubmit?.();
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
    clock,
  };
  let ctl = createManagedConversationExecutor(options);
  const extras = [];
  t.after(async () => {
    for (const c of extras) await c.close().catch(() => {});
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
    controller(overrides = {}) {
      const c = createManagedConversationExecutor({ ...options, ...overrides });
      extras.push(c);
      return c;
    },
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
test("a real launch reservation storage error stays store_unavailable before provider open", async (t) => {
  const f = await fixture(t), e = await f.enroll();
  f.sql.exec(
    "CREATE TRIGGER reserve_fault BEFORE INSERT ON managed_launches BEGIN SELECT RAISE(ABORT,'fixture reservation fault'); END",
  );
  const d = await f.ctl.dispatch(f.input(e.enrollmentId));
  assert.deepEqual(await f.ctl.wait({ dispatchId: d.dispatchId }), {
    state: "blocked", code: "store_unavailable",
  });
  assert.equal(f.admin.getDispatch({ dispatchId: d.dispatchId }).code, "store_unavailable");
  assert.equal(f.control.opens.length, 0);
  assert.equal(f.control.submits.length, 0);
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM managed_launches").get().n, 0);
});
test("a version error after submission permission still leaves the outcome uncertain", async (t) => {
  const f = await fixture(t), e = await f.enroll(), wait = f.nextSubmit();
  const input = f.input(e.enrollmentId);
  const d = await f.ctl.dispatch(input);
  await wait;
  f.control.rejectSubmission(Object.assign(Error("late version failure"), {
    code: "unsupported_version", outcome: "not_submitted",
  }));
  const status = await f.ctl.wait({ dispatchId: d.dispatchId });
  assert.equal(status.state, "uncertain");
  assert.equal(status.code, "provider_unavailable");
  assert.equal(status.outcome, undefined);
  assert.equal((await f.ctl.dispatch(input)).state, "duplicate");
  assert.equal(f.control.submits.length, 1);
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

// All faults below cross real SQLite transactions; only the port response is
// replaced for the deliberately lost commit reply case.
function ledgerPort(f, mutate) {
  return {
    ...f.options.store,
    managedExecutorState: f.store.managedExecutorState.bind(f.store),
    message: f.store.message.bind(f.store),
    ownedSessions(identity) {
      const real = f.store.ownedSessions(identity);
      return new Proxy(real, {
        get(target, key) {
          const value = target[key];
          if (typeof value !== "function") return value;
          return (...args) =>
            mutate(key, () => value.apply(target, args), args);
        },
      });
    },
  };
}
for (const phase of ["before", "after"])
  test(`Task5 submit permission ${phase} commit fault never authorizes a call`, async (t) => {
    const f = await fixture(t),
      ctl = f.controller({
        store: ledgerPort(f, (key, call) => {
          if (key !== "markSubmitting") return call();
          if (phase === "after") call();
          throw Error("PRIVATE_SQL_FAULT");
        }),
      }),
      e = await ctl.enroll(f.enrollment),
      input = f.input(e.enrollmentId),
      d = await ctl.dispatch(input);
    await tick();
    await tick();
    assert.equal(f.control.submits.length, 0);
    if (phase === "after")
      assert.equal(
        f.sql.prepare("SELECT status FROM managed_turns").get().status,
        "submitting",
      );
    await ctl.dispatch(input);
    await ctl.reconcile({ dispatchId: d.dispatchId });
    assert.equal(f.control.submits.length, 0);
    const restarted = f.controller();
    await restarted.dispatch(input);
    assert.equal(f.control.opens.length, 1);
  });
for (const boundary of ["accept", "subscribe", "read-before", "read-after"])
  test(`Task5 ${boundary} fault cannot fabricate accepted or completed`, async (t) => {
    const f = await fixture(t),
      e = await f.enroll();
    if (boundary === "accept")
      f.sql.exec(
        "CREATE TRIGGER accept_fault BEFORE UPDATE OF accepted_cursor ON owned_sessions BEGIN SELECT RAISE(ABORT,'PRIVATE'); END",
      );
    if (boundary === "subscribe")
      f.control.onSubscribe = () => {
        throw Error("PRIVATE");
      };
    if (boundary === "read-before")
      f.control.onRead = () => {
        throw Error("PRIVATE");
      };
    const wait = ["accept", "read-after"].includes(boundary)
        ? f.nextSubmit()
        : null,
      d = await f.ctl.dispatch(f.input(e.enrollmentId));
    if (wait) {
      await wait;
      if (boundary === "accept")
        assert.throws(() => f.emit({ status: "accepted", turnId: "real" }));
      else {
        f.control.onRead = () => {
          throw Error("PRIVATE");
        };
        await f.ctl.reconcile({ dispatchId: d.dispatchId });
      }
    } else {
      await tick();
      await tick();
      assert.equal(f.control.submits.length, 0);
    }
    assert.equal(f.ledger.sessions(f.scope)[0]?.acceptedCursor ?? 0, 0);
    assert.equal(
      f.sql.prepare("SELECT count(*) n FROM managed_outbox").get().n,
      0,
    );
    if (boundary === "accept") f.sql.exec("DROP TRIGGER accept_fault");
  });
for (const failure of ["disconnect", "reject", "no-id"])
  test(`Task5 post-accept ${failure} retains the original writer without replay`, async (t) => {
    const f = await fixture(t),
      e = await f.enroll(),
      wait = f.nextSubmit(),
      input = f.input(e.enrollmentId),
      d = await f.ctl.dispatch(input);
    await wait;
    f.emit({ status: "accepted", turnId: "real" });
    if (failure === "reject") f.control.rejectSubmission(Error("PRIVATE"));
    else
      f.emit({
        status: failure === "disconnect" ? "unavailable" : "outcome_unknown",
        code: "PRIVATE",
      });
    await tick();
    assert.equal(f.ctl.status({ dispatchId: d.dispatchId }).state, "uncertain");
    assert.equal(
      f.sql.prepare("SELECT writer_held FROM managed_turns").get().writer_held,
      1,
    );
    await f.ctl.dispatch(input);
    await f.ctl.reconcile({ dispatchId: d.dispatchId });
    assert.equal(f.control.submits.length, 1);
    assert.equal(
      f.sql.prepare("SELECT provider_turn FROM managed_turns").get()
        .provider_turn,
      "real",
    );
  });
for (const table of ["managed_results", "managed_outbox", "tasks"])
  test(`Task5 terminal transaction ${table} fault rolls back all completion projections`, async (t) => {
    const f = await fixture(t),
      e = await f.enroll(),
      wait = f.nextSubmit(),
      d = await f.ctl.dispatch(f.input(e.enrollmentId));
    await wait;
    f.emit({ status: "accepted", turnId: "real" });
    const event = table === "tasks" ? "UPDATE OF status" : "INSERT",
      when = table === "tasks" ? "WHEN NEW.status='completed'" : "";
    f.sql.exec(
      `CREATE TRIGGER completion_fault BEFORE ${event} ON ${table} ${when} BEGIN SELECT RAISE(ABORT,'PRIVATE'); END`,
    );
    try {
      assert.throws(() =>
        f.emit({ status: "completed", turnId: "real", text: "result" }),
      );
    } finally {
      f.sql.exec("DROP TRIGGER completion_fault");
    }
    assert.notEqual(
      f.ctl.status({ dispatchId: d.dispatchId }).state,
      "completed",
    );
    for (const name of ["managed_results", "managed_outbox"])
      assert.equal(f.sql.prepare(`SELECT count(*) n FROM ${name}`).get().n, 0);
    assert.equal(
      f.sql.prepare("SELECT writer_held FROM managed_turns").get().writer_held,
      1,
    );
    assert.equal(f.control.submits.length, 1);
  });
test("Task5 duplicate terminal events and promise completion create one result; conflict never overwrites", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit(),
    d = await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  f.emit({ status: "accepted", turnId: "real" });
  f.emit({ status: "completed", turnId: "real", text: "one" });
  f.emit({ status: "completed", turnId: "real", text: "one" });
  assert.throws(() =>
    f.emit({ status: "completed", turnId: "real", text: "conflict" }),
  );
  await tick();
  assert.equal(
    f.sql.prepare("SELECT text FROM managed_results").get().text,
    "one",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_outbox").get().n,
    1,
  );
  assert.equal(f.ctl.status({ dispatchId: d.dispatchId }).state, "completed");
});
for (const boundary of ["create", "confirm"])
  for (const unconfirmed of [false, true])
    test(`Task5 ${boundary} session fault, physical stop ${unconfirmed ? "unknown" : "confirmed"}`, async (t) => {
      const f = await fixture(t);
      f.control.unconfirmed = unconfirmed;
      const table =
          boundary === "create" ? "owned_sessions" : "managed_receipts",
        when = boundary === "confirm" ? "WHEN NEW.kind='contract'" : "";
      f.sql.exec(
        `CREATE TRIGGER session_fault BEFORE INSERT ON ${table} ${when} BEGIN SELECT RAISE(ABORT,'PRIVATE'); END`,
      );
      const e = await f.enroll(),
        d = await f.ctl.dispatch(f.input(e.enrollmentId));
      await tick();
      await tick();
      f.sql.exec("DROP TRIGGER session_fault");
      assert.equal(f.control.submits.length, 0);
      assert.ok(f.control.closed > 0);
      assert.equal(
        f.sql
          .prepare("SELECT count(*) n FROM managed_workspace_reservations")
          .get().n,
        unconfirmed ? 1 : 0,
      );
      assert.equal(f.ctl.status({ dispatchId: d.dispatchId }).state, "blocked");
    });

for (const size of [100, 1000])
  test(`Task5 ${size} historical queued tasks remain inert after new controller boot`, async (t) => {
    const f = await fixture(t);
    for (let n = 0; n < size; n++)
      f.store.append(
        { ...f.scope, channelId: "history" },
        {
          sourceKey: "old-" + n,
          actorId: "human",
          body: "old",
          targetAgentId: "owner",
        },
      );
    const ctl = f.controller();
    await tick();
    assert.equal(f.control.opens.length, 0);
    assert.equal(f.control.submits.length, 0);
    await ctl.close();
  });
test("Task5 two SQLite controllers admit once and cannot start a duplicate workspace process", async (t) => {
  const f = await fixture(t),
    other = new ConversationStore(f.file);
  t.after(() => other.close());
  const ctl = f.controller({ store: other }),
    e = await f.enroll(),
    input = f.input(e.enrollmentId),
    wait = f.nextSubmit();
  const [a, b] = await Promise.all([
    f.ctl.dispatch(input),
    ctl.dispatch(input),
  ]);
  await wait;
  assert.equal(a.dispatchId, b.dispatchId);
  assert.equal(f.control.submits.length, 1);
  assert.equal(f.control.opens.length, 1);
  await ctl.dispatch({ ...input, sourceKey: "competing" });
  await tick();
  await tick();
  assert.equal(f.control.opens.length, 1);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  await ctl.close();
});
for (const code of ["grant", "inventory", "expiry-open", "expiry-reuse"])
  test(`Task5 ${code} failure cannot silently rotate token or submit`, async (t) => {
    let now = Date.now();
    const f = await fixture(t, { clock: () => now }),
      e = await f.enroll();
    if (code === "grant")
      f.options.contextService.grant = () => {
        throw Error("PRIVATE");
      };
    if (code === "inventory")
      f.control.onOpen = () => {
        throw Error("PRIVATE_INVENTORY");
      };
    if (code === "expiry-open")
      f.control.onOpen = () => {
        now += 900001;
      };
    if (code === "expiry-reuse") {
      const wait = f.nextSubmit();
      await f.ctl.dispatch(f.input(e.enrollmentId));
      await wait;
      f.emit({ status: "accepted", turnId: "real" });
      f.emit({ status: "completed", turnId: "real", text: "done" });
      await tick();
      now += 900001;
    }
    const d = await f.ctl.dispatch({
      ...f.input(e.enrollmentId),
      sourceKey: "new-failure",
    });
    await tick();
    await tick();
    assert.equal(f.control.submits.length, code === "expiry-reuse" ? 1 : 0);
    assert.equal(f.control.opens.length, code === "grant" ? 0 : 1);
    assert.equal(f.tokens.length, code === "grant" ? 0 : 1);
    assert.equal(f.ctl.status({ dispatchId: d.dispatchId }).state, "blocked");
    if (code !== "grant") assert.equal(f.revoked.length, 1);
  });
for (const boundary of ["queue", "submit-before", "accepted"])
  test(`Task5 revocation at ${boundary} never reauthorizes queued input`, async (t) => {
    const f = await fixture(t),
      e = await f.enroll(),
      input = f.input(e.enrollmentId);
    if (boundary === "submit-before")
      f.control.onSubscribe = () => {
        f.control.authorized = false;
      };
    if (boundary === "queue" || boundary === "accepted") {
      const wait = f.nextSubmit();
      await f.ctl.dispatch(input);
      await wait;
      f.emit({ status: "accepted", turnId: "real" });
      if (boundary === "queue") {
        await f.ctl.dispatch({ ...input, sourceKey: "queued" });
        f.control.authorized = false;
        f.emit({ status: "completed", turnId: "real", text: "fact" });
        await tick();
        await tick();
      } else {
        f.control.authorized = false;
        await f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "revoked" });
      }
    } else {
      await f.ctl.dispatch(input);
      await tick();
      await tick();
    }
    assert.equal(
      f.control.submits.length,
      boundary === "submit-before" ? 0 : 1,
    );
    assert.ok(f.revoked.length >= 1);
  });
test("Task5 retired epoch callbacks cannot mutate a replacement session", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit();
  await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  const old = [...f.control.listeners][0];
  await f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "disabled" });
  const newer = f.ledger.createSession(f.scope, {
    provider: "codex",
    providerSessionId: "new-generation",
    capabilityVersion: "v1",
    contractVersion: "v1",
    creationReceiptId: "new-created",
    origin: "new-owned",
    accessMode: "read-only",
  });
  old({ status: "accepted", threadId: "fixture-thread", turnId: "old" });
  old({
    status: "completed",
    threadId: "fixture-thread",
    turnId: "old",
    text: "stale",
  });
  assert.equal(
    f.ledger.sessions(f.scope).find((s) => s.id === newer.id).acceptedCursor,
    0,
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_results").get().n,
    0,
  );
});
test("Task5 kill acknowledgement and expired grant cannot release an unconfirmed child", async (t) => {
  let now = Date.now();
  const f = await fixture(t, { clock: () => now }),
    e = await f.enroll(),
    wait = f.nextSubmit();
  await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  f.control.unconfirmed = true;
  assert.equal(f.control.children[0].kill("SIGTERM"), true);
  now += 900001;
  assert.equal(
    (await f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "revoked" }))
      .state,
    "orphaned",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  assert.equal(
    f.sql.prepare("SELECT writer_held FROM managed_turns").get().writer_held,
    1,
  );
});

for (const stage of ["prepared", "submitting", "accepted", "uncertain"])
  test(`Task5 restart preserves ${stage} snapshot and never schedules its old dispatch`, async (t) => {
    const f = await fixture(t),
      e = await f.enroll(),
      input = f.input(e.enrollmentId),
      d = f.admin.admit(input),
      launchId = "lost-launch";
    f.admin.reserveLaunch({ enrollmentId: e.enrollmentId, launchId });
    const s = f.ledger.createSession(f.scope, {
        provider: "codex",
        providerSessionId: "lost-thread",
        capabilityVersion: "v1",
        contractVersion: "v1",
        creationReceiptId: "created",
        origin: "new-owned",
        accessMode: "read-only",
      }),
      proof = {
        sessionId: s.id,
        generation: s.generation,
        ownershipEpoch: s.ownershipEpoch,
      };
    f.ledger.confirmContract(f.scope, proof, {
      contractVersion: "v1",
      receiptId: "contract",
    });
    f.admin.bindSession({ dispatchId: d.dispatchId, launchId, ...proof });
    const { turn } = f.ledger.prepareTurn(f.scope, proof, {
      taskId: d.taskId,
      messageId: d.messageId,
      references: [],
    });
    if (stage !== "prepared")
      f.ledger.markSubmitting(f.scope, proof, {
        turnId: turn.id,
        submissionId: "submitted",
      });
    if (["accepted", "uncertain"].includes(stage))
      f.ledger.acceptTurn(f.scope, proof, {
        turnId: turn.id,
        submissionId: "submitted",
        providerTurnId: "real",
        receiptId: "accepted",
      });
    if (stage === "uncertain")
      f.ledger.markUncertain(f.scope, proof, {
        turnId: turn.id,
        reason: "connection_lost",
      });
    const peer = new ConversationStore(f.file);
    t.after(() => peer.close());
    const ctl = f.controller({ store: peer });
    assert.equal(ctl.status({ dispatchId: d.dispatchId }).state, stage);
    assert.equal((await ctl.dispatch(input)).state, "duplicate");
    await ctl.reconcile({ dispatchId: d.dispatchId });
    assert.equal(f.control.opens.length, 0);
    assert.equal(f.control.submits.length, 0);
    assert.equal(
      f.sql
        .prepare("SELECT count(*) n FROM managed_workspace_reservations")
        .get().n,
      1,
    );
    assert.equal(
      (await ctl.stop({ enrollmentId: e.enrollmentId, reason: "shutdown" }))
        .state,
      "orphaned",
    );
    await ctl.close();
  });
test("Task5 actual token expiry timer cannot infer a physical stop from kill acknowledgement", async (t) => {
  const f = await fixture(t),
    e = await f.enroll();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.control.unconfirmed = true;
  const wait = f.nextSubmit();
  await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  assert.equal(f.control.children[0].kill("SIGTERM"), true);
  t.mock.timers.tick(900001);
  await tick();
  await tick();
  t.mock.timers.reset();
  assert.equal(
    f.admin.getEnrollment({ enrollmentId: e.enrollmentId }).state,
    "revoked",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  assert.equal(
    f.sql.prepare("SELECT writer_held FROM managed_turns").get().writer_held,
    1,
  );
});

test("Task5 active-session CAS conflict never closes or adopts the competing session", async (t) => {
  const f = await fixture(t),
    e = await f.enroll();
  let existing;
  f.control.onOpen = () => {
    existing = f.ledger.createSession(f.scope, {
      provider: "codex",
      providerSessionId: "competing",
      capabilityVersion: "v1",
      contractVersion: "v1",
      creationReceiptId: "competing-created",
      origin: "new-owned",
      accessMode: "read-only",
    });
  };
  const d = await f.ctl.dispatch(f.input(e.enrollmentId));
  await tick();
  await tick();
  assert.equal(f.control.submits.length, 0);
  assert.ok(f.control.closed > 0);
  assert.equal(
    f.ledger.sessions(f.scope).find((s) => s.id === existing.id).state,
    "active",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  assert.equal(f.ctl.status({ dispatchId: d.dispatchId }).state, "blocked");
});
test("Task5 release DB failure retains the confirmed physical receipt for explicit retry", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit();
  await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  f.sql.exec(
    "CREATE TRIGGER release_fault BEFORE UPDATE OF state ON managed_launches WHEN NEW.state='stopped' BEGIN SELECT RAISE(ABORT,'PRIVATE'); END",
  );
  const result = await f.ctl.stop({
    enrollmentId: e.enrollmentId,
    reason: "disabled",
  });
  f.sql.exec("DROP TRIGGER release_fault");
  assert.equal(result.state, "orphaned");
  const before = f.ledger.sessions(f.scope)[0];
  assert.equal(before.state, "released");
  assert.ok(before.stopReceiptId);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  assert.equal(
    (await f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "disabled" }))
      .state,
    "stopped",
  );
  assert.equal(
    f.ledger.sessions(f.scope)[0].stopReceiptId,
    before.stopReceiptId,
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    0,
  );
});
test("Task5 failed context revocation is retained for retry instead of silently forgotten", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit();
  await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  const revoke = f.options.contextService.revoke;
  let attempts = 0;
  f.options.contextService.revoke = (token) => {
    if (++attempts <= 2) throw Error("PRIVATE");
    revoke(token);
  };
  const first = await f.ctl.stop({
    enrollmentId: e.enrollmentId,
    reason: "disabled",
  });
  assert.equal(first.state, "orphaned");
  assert.equal(f.revoked.length, 0);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  assert.equal(
    (await f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "disabled" }))
      .state,
    "stopped",
  );
  assert.equal(f.revoked.length, 1);
});

test("Task5 readTurn failure after acceptance retains its actual accepted identity", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    wait = f.nextSubmit(),
    d = await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  f.emit({ status: "accepted", turnId: "real" });
  const cursor = f.ledger.sessions(f.scope)[0].acceptedCursor;
  f.control.onRead = () => {
    throw Error("PRIVATE");
  };
  await f.ctl.reconcile({ dispatchId: d.dispatchId });
  assert.equal(f.ctl.status({ dispatchId: d.dispatchId }).state, "uncertain");
  assert.equal(
    f.ctl.status({ dispatchId: d.dispatchId }).providerTurnId,
    "real",
  );
  assert.equal(f.ledger.sessions(f.scope)[0].acceptedCursor, cursor);
  assert.equal(
    f.sql.prepare("SELECT writer_held FROM managed_turns").get().writer_held,
    1,
  );
  assert.equal(f.control.submits.length, 1);
});

test("Task5 unproven MCP inventory capability closes the fixture without a turn", async (t) => {
  const f = await fixture(t),
    e = await f.enroll();
  f.control.capabilities = {
    providerVersion: "0.167.0",
    ownedThread: true,
    tools: false,
    images: false,
    resume: false,
  };
  const d = await f.ctl.dispatch(f.input(e.enrollmentId));
  await tick();
  await tick();
  assert.equal(f.control.submits.length, 0);
  assert.equal(f.control.closed, 1);
  assert.equal(f.revoked.length, 1);
  assert.equal(
    f.ctl.status({ dispatchId: d.dispatchId }).code,
    "capability_unavailable",
  );
});

test("fixed grant deadline includes slow open time and stops at the original expiry", async (t) => {
  let now = Date.now();
  const f = await fixture(t, { clock: () => now }),
    e = await f.enroll();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.control.onOpen = () => {
    now += 600000;
    t.mock.timers.tick(600000);
  };
  const wait = f.nextSubmit();
  await f.ctl.dispatch(f.input(e.enrollmentId));
  await wait;
  now += 300001;
  t.mock.timers.tick(300001);
  await tick();
  await tick();
  t.mock.timers.reset();
  assert.equal(
    f.admin.getEnrollment({ enrollmentId: e.enrollmentId }).state,
    "revoked",
  );
  assert.equal(f.control.closed, 1);
  assert.equal(f.revoked.length, 1);
});
test("grant expiry immediately before the factory microtask prevents any provider open", async (t) => {
  let now = Date.now();
  const f = await fixture(t, { clock: () => now }),
    e = await f.enroll();
  const grant = f.options.contextService.grant;
  f.options.contextService.grant = (...args) => {
    const token = grant(...args);
    queueMicrotask(() => {
      now += 900001;
    });
    return token;
  };
  await f.ctl.dispatch(f.input(e.enrollmentId));
  await tick();
  await tick();
  assert.equal(f.control.opens.length, 0);
  assert.equal(f.control.submits.length, 0);
  assert.equal(f.revoked.length, 1);
});
for (const terminal of ["completed", "failed", "interrupted"])
  test(`proven ${terminal} fact survives authorization and context-revoke failure`, async (t) => {
    const f = await fixture(t),
      e = await f.enroll(),
      wait = f.nextSubmit(),
      d = await f.ctl.dispatch(f.input(e.enrollmentId));
    await wait;
    f.emit({ status: "accepted", turnId: "real" });
    f.control.authorized = false;
    const revoke = f.options.contextService.revoke;
    f.options.contextService.revoke = () => {
      throw Error("PRIVATE_REVOKE");
    };
    try {
      assert.doesNotThrow(() =>
        f.emit({
          status: terminal,
          turnId: "real",
          text: "Proven executed fact",
        }),
      );
      await tick();
      assert.equal(f.ctl.status({ dispatchId: d.dispatchId }).state, terminal);
      assert.equal(
        f.ctl.status({ dispatchId: d.dispatchId }).code,
        "authorization_revoked",
      );
      assert.equal(
        f.sql.prepare("SELECT count(*) n FROM managed_results").get().n,
        terminal === "completed" ? 1 : 0,
      );
      assert.equal(f.revoked.length, 0);
      assert.equal(
        f.sql
          .prepare("SELECT count(*) n FROM managed_workspace_reservations")
          .get().n,
        1,
      );
    } finally {
      f.options.contextService.revoke = revoke;
    }
    assert.equal(
      (await f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "revoked" }))
        .state,
      "stopped",
    );
    assert.equal(f.revoked.length, 1);
    assert.equal(f.control.submits.length, 1);
  });

test("expiry fences a never-settling open and shutdown retains unconfirmed ownership", async (t) => {
  let now = Date.now();
  const f = await fixture(t, { clock: () => now }),
    e = await f.enroll(),
    started = deferred(),
    gate = deferred();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.control.onOpen = () => {
    started.resolve();
    return gate.promise;
  };
  await f.ctl.dispatch(f.input(e.enrollmentId));
  await started.promise;
  now += 900001;
  t.mock.timers.tick(900001);
  await tick();
  const closing = f.ctl.close();
  const result = await Promise.race([
    closing,
    tick().then(() => ({ state: "pending" })),
  ]);
  try {
    assert.equal(result.state, "orphaned");
    assert.equal(
      f.admin.getEnrollment({ enrollmentId: e.enrollmentId }).state,
      "revoked",
    );
    assert.equal(f.revoked.length, 1);
    assert.equal(f.control.submits.length, 0);
    assert.equal(
      f.sql
        .prepare("SELECT count(*) n FROM managed_workspace_reservations")
        .get().n,
      1,
    );
  } finally {
    gate.resolve();
    t.mock.timers.reset();
    await closing;
    await tick();
  }
  assert.equal(f.control.submits.length, 0);
  assert.ok(f.control.closed >= 1);
});

test("an open that never resolves remains orphaned without blocking expiry shutdown", async (t) => {
  let now = Date.now();
  const f = await fixture(t, { clock: () => now }),
    e = await f.enroll(),
    started = deferred();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.control.onOpen = () => {
    started.resolve();
    return new Promise(() => {});
  };
  await f.ctl.dispatch(f.input(e.enrollmentId));
  await started.promise;
  now += 900001;
  t.mock.timers.tick(900001);
  await tick();
  const result = await Promise.race([
    f.ctl.close(),
    tick().then(() => ({ state: "blocked-by-open" })),
  ]);
  t.mock.timers.reset();
  assert.equal(result.state, "orphaned");
  assert.equal(
    f.admin.getEnrollment({ enrollmentId: e.enrollmentId }).state,
    "revoked",
  );
  assert.equal(f.revoked.length, 1);
  assert.equal(f.control.closed, 0);
  assert.equal(f.control.submits.length, 0);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_workspace_reservations").get()
      .n,
    1,
  );
  assert.equal(
    f.sql.prepare("SELECT exit_receipt FROM managed_processes").get()
      .exit_receipt,
    null,
  );
});
test("controller forwards the complete C1 sendTarget unchanged into atomic admission", async (t) => {
  const f = await fixture(t),
    e = await f.enroll(),
    waiting = f.nextSubmit();
  const sendTarget = {
    approvalId: "approval",
    approvalRevision: 1,
    appId: "app",
    brand: "feishu",
    externalChatId: "chat",
    chatType: "group",
    targetId: "owner",
    bindingRevision: 0,
  };
  const d = await f.ctl.dispatch({ ...f.input(e.enrollmentId), sendTarget });
  await waiting;
  assert.deepEqual(
    f.admin.getDispatch({ dispatchId: d.dispatchId }).sendTarget,
    sendTarget,
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_send_targets").get().n,
    1,
  );
  f.emit({ status: "accepted", turnId: "fixture-turn" });
  f.emit({
    status: "completed",
    turnId: "fixture-turn",
    text: "fixture result",
  });
});

// Private controller producer tests: real temporary SQLite + existing controlled
// provider fixture only. These checks never qualify live auth or physical exit.
function privatePilot(f, controller = f.ctl, check = () => {}) {
  const scope = { projectId: "p", channelId: "group:pilot", agentId: "owner" };
  f.store.registerChannel({ ...scope, kind: "group", mainAgentId: "owner" });
  const request = {
    activationId: "activation",
    scope,
    workspacePath: f.dir,
    approvalId: "approval",
    approvalRevision: 1,
    authorizationVersion: 1,
    providerProfileId: "fixture",
    actorId: "human",
    target: { ownerId: "human", endpointId: "endpoint" },
    sendTarget: {
      approvalId: "approval",
      approvalRevision: 1,
      appId: "app",
      brand: "feishu",
      externalChatId: "pilot",
      chatType: "group",
      targetId: "owner",
      bindingRevision: 0,
    },
  };
  const port = executorModule.claimManagedPilotController(controller);
  const observed = port.inspect(request, check);
  const input = (enrollmentId, sourceKey = "source") => ({
    ...f.input(enrollmentId),
    sourceKey,
    sendTarget: { ...request.sendTarget },
  });
  return { scope, request, port, observed, input };
}
test("private pilot controller claim rejects facades foreign modules and preserves ordinary public surface", async (t) => {
  const f = await fixture(t);
  assert.equal(typeof executorModule.claimManagedPilotController, "function");
  const port = executorModule.claimManagedPilotController(f.ctl);
  assert.ok(Object.isFrozen(port));
  for (const method of Object.values(port)) assert.ok(Object.isFrozen(method));
  assert.equal(f.ctl.inspect, undefined);
  assert.equal(f.ctl.enrollFresh, undefined);
  assert.equal(f.ctl.dispatchPilot, undefined);
  for (const forged of [{}, { ...f.ctl }, Object.create(f.ctl)])
    assert.throws(
      () => executorModule.claimManagedPilotController(forged),
      (e) => e.code === "capability_unavailable",
    );
  const foreign = await import(
    "../src/managed-conversation-executor.mjs?private-pilot-foreign"
  );
  assert.throws(
    () => foreign.claimManagedPilotController(f.ctl),
    (e) => e.code === "capability_unavailable",
  );
});
test("private pilot association belongs to original actual controller and is not copied or restored", async (t) => {
  const f = await fixture(t),
    p = privatePilot(f),
    other = f.controller(),
    otherPort = executorModule.claimManagedPilotController(other);
  for (const association of [
    {},
    { ...p.observed.association },
    JSON.parse(JSON.stringify(p.observed.association)),
  ])
    assert.throws(
      () => p.port.enrollFresh(association),
      (e) => e.code === "activation_unconfirmed",
    );
  assert.throws(
    () => otherPort.enrollFresh(p.observed.association),
    (e) => e.code === "activation_unconfirmed",
  );
  const e = p.port.enrollFresh(p.observed.association);
  assert.ok(e.enrollmentId);
  assert.throws(
    () => p.port.enrollFresh(p.observed.association),
    (e) => e.code === "activation_unconfirmed",
  );
  await assert.rejects(
    f.ctl.enroll({ ...f.enrollment, scope: p.scope }),
    (e) => e.code === "activation_claimed",
  );
  await assert.rejects(
    f.ctl.dispatch(p.input(e.enrollmentId)),
    (e) => e.code === "activation_claimed",
  );
});
test("private pilot two committed unique inputs reuse one thread and contract without duplicate or third submit", async (t) => {
  const f = await fixture(t),
    p = privatePilot(f),
    e = p.port.enrollFresh(p.observed.association);
  let wait = f.nextSubmit();
  const a = p.port.dispatchPilot(
    p.observed.association,
    p.input(e.enrollmentId),
  );
  await wait;
  assert.equal(
    p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId)).state,
    "duplicate",
  );
  f.emit({ status: "accepted", turnId: "pilot-one" });
  f.emit({ status: "completed", turnId: "pilot-one", text: "one" });
  await tick();
  wait = f.nextSubmit();
  const second = {
    ...p.input(e.enrollmentId, "second"),
    body: " second exact ",
    references: [
      {
        messageId: a.messageId,
        version: 1,
        authorizationId: "reference",
        authorizationVersion: 1,
      },
    ],
  };
  const b = p.port.dispatchPilot(p.observed.association, second);
  await wait;
  assert.throws(
    () =>
      p.port.dispatchPilot(
        p.observed.association,
        p.input(e.enrollmentId, "third"),
      ),
    (e) => e.code === "dispatch_budget",
  );
  f.emit({ status: "accepted", turnId: "pilot-two" });
  f.emit({ status: "completed", turnId: "pilot-two", text: "two" });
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
    " second exact ",
  );
  assert.equal(f.ctl.status({ dispatchId: b.dispatchId }).state, "completed");
  assert.deepEqual(
    f.admin.getDispatch({ dispatchId: a.dispatchId }).sendTarget,
    p.request.sendTarget,
  );
});
test("private pilot cannot enroll with absent policy even though its identity port can be claimed", async (t) => {
  const f = await fixture(t),
    c = f.controller({ policy: undefined }),
    p = privatePilot(f, c);
  assert.throws(
    () => p.port.enrollFresh(p.observed.association),
    (e) => e.code === "policy_unavailable",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  assert.equal(f.control.opens.length, 0);
});
test("private pilot final enrollment detects original guard retirement during trusted policy callback", async (t) => {
  const f = await fixture(t);
  let active = true;
  const c = f.controller({
      policy: {
        check() {
          active = false;
        },
      },
    }),
    p = privatePilot(f, c, () => {
      if (!active)
        throw Object.assign(Error("retired"), {
          code: "authorization_revoked",
        });
    });
  assert.throws(
    () => p.port.enrollFresh(p.observed.association),
    (e) => e.code === "authorization_revoked",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  assert.throws(
    () => p.port.enrollFresh(p.observed.association, () => {}),
    (e) => e.code === "activation_unconfirmed",
  );
});
test("private pilot rejects controller close reentry before enrollment can return permission", async (t) => {
  const f = await fixture(t);
  let c;
  c = f.controller({
    policy: {
      check() {
        void c.close().catch(() => {});
      },
    },
  });
  const p = privatePilot(f, c);
  assert.throws(
    () => p.port.enrollFresh(p.observed.association),
    (e) => e.code === "enrollment_disabled",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});
test("private pilot final dispatch rechecks original guard after policy and never admits on retirement", async (t) => {
  const f = await fixture(t);
  let active = true,
    retire = false;
  const c = f.controller({
      policy: {
        check() {
          if (retire) active = false;
        },
      },
    }),
    p = privatePilot(f, c, () => {
      if (!active)
        throw Object.assign(Error("retired"), {
          code: "authorization_revoked",
        });
    }),
    e = p.port.enrollFresh(p.observed.association);
  retire = true;
  assert.throws(
    () => p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId)),
    (e) => e.code === "authorization_revoked",
  );
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
  assert.equal(f.control.submits.length, 0);
});
test("private pilot dispatch captures complete original input before original guard callback mutates caller", async (t) => {
  const f = await fixture(t);
  let mutate = () => {};
  const p = privatePilot(f, f.ctl, () => mutate()),
    e = p.port.enrollFresh(p.observed.association),
    input = p.input(e.enrollmentId),
    wait = f.nextSubmit();
  mutate = () => {
    input.body = "changed";
    input.sendTarget.appId = "foreign";
    input.target.ownerId = "foreign";
    input.references.push({});
    input.sourceKey = "changed";
  };
  const d = p.port.dispatchPilot(p.observed.association, input);
  await wait;
  assert.equal(
    f.admin.getDispatch({ dispatchId: d.dispatchId }).body,
    "Current synthetic input",
  );
  assert.deepEqual(
    f.admin.getDispatch({ dispatchId: d.dispatchId }).sendTarget,
    p.request.sendTarget,
  );
  assert.equal(
    f.admin.getDispatch({ dispatchId: d.dispatchId }).sourceKey,
    "source",
  );
  f.emit({ status: "accepted", turnId: "capture" });
  f.emit({ status: "completed", turnId: "capture", text: "done" });
});
test("private pilot enrollment policy executes inside canonical transaction", async (t) => {
  const f = await fixture(t);
  let phase = "enroll";
  const c = f.controller({
      policy: {
        check() {
          // This write must roll back with the enclosing canonical admission, not
          // survive a policy callback invoked before the transaction.
          f.store.registerAgent({ projectId: "policy-write", agentId: phase });
          throw Object.assign(Error("fixture"), {
            code: "authorization_changed",
          });
        },
      },
    }),
    p = privatePilot(f, c);
  assert.throws(
    () => p.port.enrollFresh(p.observed.association),
    (e) => e.code === "authorization_changed",
  );
  assert.equal(
    f.sql
      .prepare("SELECT count(*) n FROM agents WHERE project='policy-write'")
      .get().n,
    0,
  );
});
test("private pilot policy async return is unavailable and native rejection is consumed", async (t) => {
  const f = await fixture(t),
    unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const c = f.controller({
      policy: {
        check() {
          return Promise.reject(Error("fixture"));
        },
      },
    }),
    p = privatePilot(f, c);
  assert.throws(
    () => p.port.enrollFresh(p.observed.association),
    (e) => e.code === "policy_unavailable",
  );
  await tick();
  assert.deepEqual(unhandled, []);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});
test("private pilot canonical target commit failure leaves no half admission or queued provider work", async (t) => {
  const f = await fixture(t),
    p = privatePilot(f),
    e = p.port.enrollFresh(p.observed.association);
  f.sql.exec(
    "CREATE TRIGGER fail_pilot_target BEFORE INSERT ON managed_send_targets BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  assert.throws(
    () => p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId)),
    (e) => e.code === "store_unavailable",
  );
  await tick();
  for (const table of [
    "messages",
    "tasks",
    "managed_dispatches",
    "managed_dispatch_targets",
    "managed_send_targets",
  ])
    assert.equal(f.sql.prepare("SELECT count(*) n FROM " + table).get().n, 0);
  assert.equal(f.control.opens.length, 0);
  assert.equal(f.control.submits.length, 0);
});
test("private pilot dispatch policy mutation rolls back inside the same canonical transaction", async (t) => {
  const f = await fixture(t);
  let fail = false;
  const c = f.controller({
      policy: {
        check() {
          if (fail) {
            f.store.registerAgent({
              projectId: "dispatch-policy",
              agentId: "new",
            });
            throw Object.assign(Error("fixture"), {
              code: "authorization_changed",
            });
          }
        },
      },
    }),
    p = privatePilot(f, c),
    e = p.port.enrollFresh(p.observed.association);
  fail = true;
  assert.throws(
    () => p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId)),
    (e) => e.code === "authorization_changed",
  );
  assert.equal(
    f.sql
      .prepare("SELECT count(*) n FROM agents WHERE project='dispatch-policy'")
      .get().n,
    0,
  );
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
});
test("private pilot rejects getter-bearing input before the original guard and never invokes unknown metadata", async (t) => {
  const f = await fixture(t);
  let checks = 0,
    getters = 0;
  const p = privatePilot(f, f.ctl, () => {
      checks++;
    }),
    e = p.port.enrollFresh(p.observed.association),
    input = p.input(e.enrollmentId),
    before = checks;
  Object.defineProperty(input.sendTarget, "appId", {
    enumerable: true,
    get() {
      getters++;
      throw Error("private");
    },
  });
  assert.throws(
    () => p.port.dispatchPilot(p.observed.association, input),
    (e) => e.code === "invalid_arguments",
  );
  assert.equal(getters, 0);
  assert.equal(checks, before);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
});
test("private pilot rejects unsupported original guard Promise and consumes rejection without replacing it", async (t) => {
  const f = await fixture(t);
  let asyncGuard = false;
  const unhandled = [],
    listener = (e) => unhandled.push(e);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  const p = privatePilot(f, f.ctl, () =>
    asyncGuard ? Promise.reject(Error("fixture")) : undefined,
  );
  asyncGuard = true;
  assert.throws(
    () => p.port.enrollFresh(p.observed.association, () => {}),
    (e) => e.code === "activation_unconfirmed",
  );
  await tick();
  assert.deepEqual(unhandled, []);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});
test("private pilot policy then getter is never read and thenable is never assimilated", async (t) => {
  const f = await fixture(t);
  let getters = 0;
  const c = f.controller({
      policy: {
        check() {
          return Object.defineProperty({}, "then", {
            get() {
              getters++;
              throw Error("private");
            },
          });
        },
      },
    }),
    p = privatePilot(f, c);
  assert.throws(
    () => p.port.enrollFresh(p.observed.association),
    (e) => e.code === "policy_unavailable",
  );
  assert.equal(getters, 0);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});
test("private pilot retains finite inspection history and refuses the 65th association before new storage claim", async (t) => {
  const f = await fixture(t),
    port = executorModule.claimManagedPilotController(f.ctl);
  for (let i = 0; i < 64; i++) {
    const scope = {
      projectId: "p",
      channelId: "group:capacity" + i,
      agentId: "owner",
    };
    f.store.registerChannel({ ...scope, kind: "group", mainAgentId: "owner" });
    const request = {
      activationId: "a" + i,
      scope,
      workspacePath: f.dir,
      approvalId: "a" + i,
      approvalRevision: 1,
      authorizationVersion: 1,
      providerProfileId: "fixture",
      actorId: "human",
      target: { ownerId: "human", endpointId: "endpoint" },
      sendTarget: {
        approvalId: "a" + i,
        approvalRevision: 1,
        appId: "app",
        brand: "feishu",
        externalChatId: "capacity" + i,
        chatType: "group",
        targetId: "owner",
        bindingRevision: 0,
      },
    };
    assert.equal(port.inspect(request, () => {}).snapshot.counts.messages, 0);
  }
  assert.throws(
    () =>
      port.inspect({}, () => {
        throw Error("must not run");
      }),
    (e) => e.code === "activation_unconfirmed",
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  assert.equal(f.control.opens.length, 0);
});
test("private pilot original guard exception is fixed-code sanitized before any inspection write", async (t) => {
  const f = await fixture(t),
    port = executorModule.claimManagedPilotController(f.ctl);
  assert.throws(
    () =>
      port.inspect({}, () => {
        throw Error("PRIVATE_GUARD_VALUE");
      }),
    (e) =>
      e.code === "activation_unconfirmed" &&
      !e.message.includes("PRIVATE_GUARD_VALUE"),
  );
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});
test("private pilot descriptor capture refuses sparse arrays with out-of-range numeric fields", async (t) => {
  const f = await fixture(t),
    p = privatePilot(f),
    e = p.port.enrollFresh(p.observed.association),
    input = p.input(e.enrollmentId);
  input.references = new Array(1);
  input.references["4294967295"] = null;
  assert.throws(
    () => p.port.dispatchPilot(p.observed.association, input),
    (e) => e.code === "invalid_arguments",
  );
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
});
test("private pilot retains original activation scope approval and profile when caller DTO changes after inspection", async (t) => {
  const f = await fixture(t),
    p = privatePilot(f);
  p.request.scope.channelId = "group:foreign";
  p.request.approvalId = "foreign";
  p.request.approvalRevision = 9;
  p.request.providerProfileId = "foreign";
  p.request.workspacePath = "/unconfigured";
  p.request.sendTarget.appId = "foreign";
  const e = p.port.enrollFresh(p.observed.association),
    stored = f.admin.getEnrollment({ enrollmentId: e.enrollmentId });
  assert.deepEqual(stored.scope, {
    projectId: "p",
    channelId: "group:pilot",
    agentId: "owner",
  });
  assert.equal(stored.approvalId, "approval");
  assert.equal(stored.providerProfileId, "fixture");
  assert.equal(stored.workspacePath, f.dir);
  assert.throws(
    () => p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId)),
    (e) => e.code === "target_denied",
  );
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
});
test("private pilot policy keeps captured activation authority even if durable enrollment scope is corrupted", async (t) => {
  const f = await fixture(t),
    seen = [],
    c = f.controller({
      policy: {
        check(input) {
          seen.push(structuredClone(input.scope));
        },
      },
    }),
    p = privatePilot(f, c),
    e = p.port.enrollFresh(p.observed.association);
  f.store.registerChannel({
    projectId: "p",
    channelId: "group:foreign",
    kind: "group",
    mainAgentId: "owner",
  });
  // Controlled direct-SQL corruption, not an admission or authority port.
  f.sql
    .prepare("UPDATE conversations SET channel=? WHERE id=?")
    .run("group:foreign", e.conversationId);
  assert.throws(
    () => p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId)),
    (e) => e.code === "target_denied",
  );
  assert.deepEqual(seen.at(-1), {
    projectId: "p",
    channelId: "group:pilot",
    agentId: "owner",
  });
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
});
test("private pilot readonly lookup returns only original three IDs and never queues a provider again", async (t) => {
  const f = await fixture(t),
    p = privatePilot(f),
    e = p.port.enrollFresh(p.observed.association),
    waiting = f.nextSubmit(),
    d = p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId));
  await waiting;
  assert.equal(typeof p.port.lookupPilotDispatch, "function");
  assert.deepEqual(
    p.port.lookupPilotDispatch(p.observed.association, "source"),
    { dispatchId: d.dispatchId, messageId: d.messageId, taskId: d.taskId },
  );
  assert.equal(f.control.submits.length, 1);
  assert.throws(
    () => p.port.lookupPilotDispatch(p.observed.association, "unretained"),
    (e) => e.code === "activation_unconfirmed",
  );
  assert.throws(
    () => p.port.lookupPilotDispatch({}, "source"),
    (e) => e.code === "activation_unconfirmed",
  );
  const other = executorModule.claimManagedPilotController(f.controller());
  assert.throws(
    () => other.lookupPilotDispatch(p.observed.association, "source"),
    (e) => e.code === "activation_unconfirmed",
  );
  f.emit({ status: "accepted", turnId: "lookup" });
  f.emit({ status: "completed", turnId: "lookup", text: "done" });
  await tick();
  assert.deepEqual(
    p.port.lookupPilotDispatch(p.observed.association, "source"),
    { dispatchId: d.dispatchId, messageId: d.messageId, taskId: d.taskId },
  );
  assert.equal(f.control.submits.length, 1);
  await f.ctl.stop({ enrollmentId: e.enrollmentId, reason: "revoked" });
  assert.throws(
    () => p.port.lookupPilotDispatch(p.observed.association, "source"),
    (e) => ["authorization_revoked", "enrollment_disabled"].includes(e.code),
  );
});
test("private pilot readonly lookup null after rollback does not readmit or restore original source budget", async (t) => {
  const f = await fixture(t),
    p = privatePilot(f),
    e = p.port.enrollFresh(p.observed.association);
  f.sql.exec(
    "CREATE TRIGGER fail_lookup_controller BEFORE INSERT ON managed_send_targets BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  assert.throws(
    () => p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId)),
    (e) => e.code === "store_unavailable",
  );
  f.sql.exec("DROP TRIGGER fail_lookup_controller");
  assert.equal(
    p.port.lookupPilotDispatch(p.observed.association, "source"),
    null,
  );
  await tick();
  assert.equal(f.control.opens.length, 0);
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    0,
  );
});
test("private pilot readonly lookup rechecks original authority after policy callback reentry", async (t) => {
  const f = await fixture(t);
  let active = true,
    retire = false;
  const c = f.controller({
      policy: {
        check() {
          if (retire) active = false;
        },
      },
    }),
    p = privatePilot(f, c, () => {
      if (!active)
        throw Object.assign(Error("retired"), {
          code: "authorization_revoked",
        });
    }),
    e = p.port.enrollFresh(p.observed.association),
    waiting = f.nextSubmit();
  p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId));
  await waiting;
  f.emit({ status: "accepted", turnId: "lookup-current" });
  f.emit({ status: "completed", turnId: "lookup-current", text: "done" });
  await tick();
  retire = true;
  assert.throws(
    () => p.port.lookupPilotDispatch(p.observed.association, "source"),
    (e) => e.code === "authorization_revoked",
  );
  assert.equal(f.control.submits.length, 1);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM messages").get().n, 1);
});

test("original outbound lineage reads only its actual canonical outbox after provider completion and retirement", async (t) => {
  const f = await fixture(t);
  let retired = false;
  const p = privatePilot(f, f.ctl, () => {
    if (retired)
      throw Object.assign(Error("fixture retirement"), {
        code: "authorization_revoked",
      });
  });
  const enrollment = p.port.enrollFresh(p.observed.association);
  const args = {
    controller: f.ctl,
    association: p.observed.association,
    sourceKey: " " + "界".repeat(170) + " ",
  };
  assert.equal(
    typeof executorModule.claimManagedPilotOutboundSource,
    "function",
  );
  assert.throws(() => executorModule.claimManagedPilotOutboundSource(args));
  const waiting = f.nextSubmit();
  const admitted = p.port.dispatchPilot(
    p.observed.association,
    p.input(enrollment.enrollmentId, args.sourceKey),
  );
  const source = executorModule.claimManagedPilotOutboundSource(args);
  assert.deepEqual(Object.keys(source), []);
  const read = () =>
    executorModule.readManagedPilotOutboundSource({
      controller: f.ctl,
      source,
    });
  assert.equal(read().admission.dispatchId, admitted.dispatchId);
  assert.equal(read().outbox, null);
  assert.equal(read().sourceKey, args.sourceKey);
  for (const invalid of [
    args.sourceKey.trim(),
    "",
    " ",
    "\tkey",
    "key\u0085",
    "\uD800",
    "界".repeat(171),
  ])
    assert.throws(
      () =>
        executorModule.claimManagedPilotOutboundSource({
          ...args,
          sourceKey: invalid,
        }),
      { code: "activation_unconfirmed" },
    );

  assert.throws(() =>
    executorModule.claimManagedPilotOutboundSource({
      ...args,
      association: {},
    }),
  );
  assert.throws(() =>
    executorModule.claimManagedPilotOutboundSource({
      ...args,
      controller: f.controller(),
    }),
  );
  assert.throws(() =>
    executorModule.readManagedPilotOutboundSource({
      controller: f.ctl,
      source,
      outboxId: "forged",
    }),
  );
  assert.throws(() =>
    executorModule.readManagedPilotOutboundSource({
      controller: { ...f.ctl },
      source,
    }),
  );
  await waiting;
  f.emit({ status: "accepted", turnId: "original-turn" });
  f.emit({
    status: "completed",
    turnId: "original-turn",
    text: "Canonical outbound result",
  });
  await tick();
  const canonical = read().outbox;
  const foreign = await import(
    "../src/managed-conversation-executor.mjs?outbound-source-foreign"
  );
  assert.throws(() => foreign.claimManagedPilotOutboundSource(args));
  assert.throws(() =>
    foreign.readManagedPilotOutboundSource({ controller: f.ctl, source }),
  );
  assert.equal(canonical.state, "pending");
  assert.equal(canonical.target.sourceKey, args.sourceKey);
  assert.equal(canonical.result.text, "Canonical outbound result");
  retired = true;
  assert.throws(() => executorModule.claimManagedPilotOutboundSource(args), {
    code: "authorization_revoked",
  });
  assert.deepEqual(read().outbox, canonical);
});

test("original outbound lineage fails closed when a canonical admission response is lost after commit", async (t) => {
  const f = await fixture(t),
    p = privatePilot(f);
  const e = p.port.enrollFresh(p.observed.association);
  const args = {
    controller: f.ctl,
    association: p.observed.association,
    sourceKey: "source",
  };
  assert.equal(
    typeof executorModule.claimManagedPilotOutboundSource,
    "function",
  );
  const exec = DatabaseSync.prototype.exec;
  const mock = t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (sql === "COMMIT") throw Error("PRIVATE synthetic lost commit response");
    return result;
  });
  try {
    assert.throws(() =>
      p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId)),
    );
  } finally {
    mock.mock.restore();
  }
  assert.equal(
    f.sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
  assert.throws(() => executorModule.claimManagedPilotOutboundSource(args), {
    outcome: "outcome_unknown",
  });
  assert.equal(
    p.port.dispatchPilot(p.observed.association, p.input(e.enrollmentId)).state,
    "duplicate",
  );
  assert.throws(() => executorModule.claimManagedPilotOutboundSource(args), {
    outcome: "outcome_unknown",
  });
  assert.equal(f.control.opens.length, 0);
});

async function outboundKernelFixture(t, text = "exact result") {
  const f = await fixture(t);
  let guard = () => {};
  const p = privatePilot(f, f.ctl, () => guard());
  const enrollment = p.port.enrollFresh(p.observed.association);
  const waiting = f.nextSubmit();
  const admission = p.port.dispatchPilot(
    p.observed.association,
    p.input(enrollment.enrollmentId),
  );
  const source = executorModule.claimManagedPilotOutboundSource({
    controller: f.ctl,
    association: p.observed.association,
    sourceKey: "source",
  });
  assert.equal(
    typeof executorModule.claimManagedPilotOutboundKernel,
    "function",
  );
  const claim = { controller: f.ctl, source };
  const kernel = executorModule.claimManagedPilotOutboundKernel(claim);
  const header = {
    channel: "managed-outbound-v1",
    version: 1,
    bootId: randomUUID(),
    activationId: "activation",
    attachmentId: "attachment",
    claimId: randomUUID(),
  };
  const frame = (action, input) => ({
    ...header,
    nonce: randomUUID(),
    action,
    input,
  });
  const handle = (request) => {
    const result = kernel.handle(request),
      { input, ...correlation } = request;
    validateOutboundReply({ ...correlation, result });
    return result;
  };
  const prepare = () =>
    frame("prepare", { sourceKey: "source", dispatchId: admission.dispatchId });
  assert.deepEqual(handle(prepare()), { state: "not_ready" });
  await waiting;
  f.emit({ status: "accepted", turnId: "outbound-kernel-turn" });
  f.emit({ status: "completed", turnId: "outbound-kernel-turn", text });
  await tick();
  const ready = handle(prepare());
  assert.equal(ready.state, "prepared");
  assert.equal(ready.text, text);
  const attempt = {
    outboxId: ready.outboxId,
    targetDigest: ready.targetDigest,
    attemptId: randomUUID(),
  };
  return {
    f,
    enrollmentId: enrollment.enrollmentId,
    kernel,
    claim,
    frame,
    handle,
    prepare,
    ready,
    attempt,
    begin: frame("begin", { ...attempt, receiptId: randomUUID() }),
    lookup: (operationNonce = null) =>
      frame("lookup", { ...attempt, operationNonce }),
    setGuard(next) {
      guard = next;
    },
  };
}

test("outbound write kernel grants only after C1 commit and accepts exact late metadata after retirement", async (t) => {
  const x = await outboundKernelFixture(t, "\x01".repeat(200000));
  assert.throws(() =>
    executorModule.claimManagedPilotOutboundKernel({ ...x.claim, source: {} }),
  );
  assert.throws(() =>
    executorModule.claimManagedPilotOutboundKernel({
      ...x.claim,
      controller: x.f.controller(),
    }),
  );
  assert.throws(
    () =>
      x.handle({
        ...x.begin,
        input: { ...x.begin.input, outboxId: "foreign" },
      }),
    { code: "outbound_conflict" },
  );
  assert.throws(() => x.handle({ ...x.begin, attachmentId: "foreign" }), {
    code: "outbound_conflict",
  });
  assert.equal(x.handle(x.begin).grant, "send_once");
  assert.equal(
    x.f.sql.prepare("SELECT state FROM managed_deliveries").get().state,
    "sending",
  );
  assert.equal(
    x.f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get().n,
    1,
  );
  assert.equal(x.handle(x.begin).state, "already_begun");
  assert.throws(() => x.handle({ ...x.begin, nonce: randomUUID() }), {
    code: "outbound_conflict",
  });
  assert.deepEqual(x.handle(x.lookup(x.begin.nonce)).operation, {
    nonce: x.begin.nonce,
    payloadDigest: outboundOperationDigest(x.begin),
    state: "completed",
  });
  x.setGuard(() => {
    throw Object.assign(Error("retired"), { code: "authorization_revoked" });
  });
  assert.throws(() => executorModule.claimManagedPilotOutboundKernel(x.claim), {
    code: "authorization_revoked",
  });
  assert.throws(() => x.handle(x.prepare()), { code: "authorization_revoked" });
  await x.f.ctl.stop({ enrollmentId: x.enrollmentId, reason: "revoked" });
  assert.equal(
    x.handle(x.frame("uncertain", { ...x.attempt, code: "TIMEOUT" })).state,
    "uncertain",
  );
  const complete = x.frame("complete", {
    ...x.begin.input,
    externalMessageId: "exact-receipt",
  });
  assert.throws(
    () =>
      x.handle({
        ...complete,
        nonce: randomUUID(),
        input: { ...complete.input, receiptId: randomUUID() },
      }),
    { code: "receipt_conflict" },
  );
  assert.equal(x.handle(complete).state, "sent");
  assert.equal(x.handle(complete).externalMessageId, "exact-receipt");
  assert.throws(
    () =>
      x.handle({
        ...complete,
        input: { ...complete.input, externalMessageId: "contradictory" },
      }),
    { code: "outbound_conflict" },
  );
  const fact = x.handle(x.lookup(complete.nonce));
  assert.equal(fact.receipt.externalMessageId, "exact-receipt");
  assert.deepEqual(fact.operation, {
    nonce: complete.nonce,
    payloadDigest: outboundOperationDigest(complete),
    state: "completed",
  });
  assert.equal(x.handle(x.lookup(randomUUID())).operation, null);
  assert.equal(
    x.f.sql.prepare("SELECT count(*) n FROM managed_delivery_capacity").get().n,
    0,
  );
});

test("outbound write kernel guards reentry and rejects a revoked begin without a durable attempt", async (t) => {
  const x = await outboundKernelFixture(t);
  x.setGuard(() => {
    assert.throws(() => x.handle(x.begin), { code: "outbound_conflict" });
    assert.throws(
      () => executorModule.claimManagedPilotOutboundKernel(x.claim),
      { code: "activation_unconfirmed" },
    );
    throw Object.assign(Error("revoked"), { code: "authorization_revoked" });
  });
  assert.throws(() => x.handle(x.begin), { code: "authorization_revoked" });
  assert.equal(
    x.f.sql.prepare("SELECT state FROM managed_deliveries").get().state,
    "pending",
  );
  const found = x.handle(x.lookup(x.begin.nonce));
  assert.equal(found.state, "pending");
  assert.equal(found.attemptId, null);
  assert.deepEqual(found.operation, {
    nonce: x.begin.nonce,
    payloadDigest: outboundOperationDigest(x.begin),
    state: "completed",
  });
  assert.throws(() => x.handle({ ...x.begin, nonce: randomUUID() }), {
    code: "outbound_conflict",
  });
});

test("outbound write kernel a lost COMMIT return leaves the operation unknown even when readback shows sending", async (t) => {
  const x = await outboundKernelFixture(t);
  const exec = DatabaseSync.prototype.exec;
  const mock = t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (sql === "COMMIT") throw Error("private lost commit return");
    return result;
  });
  try {
    assert.throws(() => x.handle(x.begin), {
      code: "store_unavailable",
      outcome: "outcome_unknown",
    });
  } finally {
    mock.mock.restore();
  }
  const row = x.handle(x.lookup(x.begin.nonce));
  assert.equal(row.state, "sending");
  assert.deepEqual(row.operation, {
    nonce: x.begin.nonce,
    payloadDigest: outboundOperationDigest(x.begin),
    state: "unknown",
  });
  assert.throws(() => x.handle(x.begin), { outcome: "outcome_unknown" });
  assert.throws(() => x.handle({ ...x.begin, nonce: randomUUID() }), {
    code: "outbound_conflict",
  });
  for (let i = 0; i < 8; i++) x.handle(x.lookup());
  assert.throws(() => x.handle(x.lookup()), { code: "capacity_exhausted" });
  assert.equal(
    x.handle(
      x.frame("uncertain", { ...x.attempt, code: "OBSERVER_UNCONFIRMED" }),
    ).state,
    "uncertain",
  );
  assert.equal(x.handle(x.lookup(x.begin.nonce)).operation.state, "unknown");
});

test("outbound write kernel revocation after a known commit suppresses the first send candidate", async (t) => {
  const x = await outboundKernelFixture(t);
  let retired = false;
  x.setGuard(() => {
    if (retired)
      throw Object.assign(Error("retired"), { code: "authorization_revoked" });
  });
  const exec = DatabaseSync.prototype.exec;
  const mock = t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (sql === "COMMIT") retired = true;
    return result;
  });
  try {
    assert.throws(() => x.handle(x.begin), { code: "authorization_revoked" });
  } finally {
    mock.mock.restore();
  }
  assert.equal(x.handle(x.lookup(x.begin.nonce)).state, "sending");
  assert.equal(x.handle(x.lookup(x.begin.nonce)).operation.state, "completed");
  assert.throws(() => x.handle(x.begin), { code: "outbound_conflict" });
});

test("outbound write kernel a lost receipt COMMIT preserves the original operation while exact metadata can be reapplied", async (t) => {
  const x = await outboundKernelFixture(t);
  x.handle(x.begin);
  const receipt = x.frame("complete", {
    ...x.begin.input,
    externalMessageId: "observed-message",
  });
  const exec = DatabaseSync.prototype.exec;
  const mock = t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (sql === "COMMIT") throw Error("private lost receipt commit return");
    return result;
  });
  try {
    assert.throws(() => x.handle(receipt), {
      code: "store_unavailable",
      outcome: "outcome_unknown",
    });
  } finally {
    mock.mock.restore();
  }
  const lookup = x.handle(x.lookup(receipt.nonce));
  assert.equal(lookup.state, "sent");
  assert.equal(lookup.receipt.externalMessageId, "observed-message");
  assert.equal(lookup.operation.state, "unknown");
  assert.throws(() => x.handle(receipt), { outcome: "outcome_unknown" });
  assert.throws(
    () =>
      x.handle({
        ...receipt,
        nonce: randomUUID(),
        input: { ...receipt.input, externalMessageId: "forged" },
      }),
    { code: "receipt_conflict" },
  );
  const reapply = { ...receipt, nonce: randomUUID() };
  assert.equal(x.handle(reapply).state, "sent");
  assert.equal(x.handle(x.lookup(reapply.nonce)).operation.state, "completed");
  assert.equal(x.handle(x.lookup(receipt.nonce)).operation.state, "unknown");
});
