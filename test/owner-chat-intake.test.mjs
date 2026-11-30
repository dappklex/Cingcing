import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, createProject } from "../src/core.mjs";
import { createAuthorityTracker } from "../src/authority-tracker.mjs";
import { createOwnerChatIntake } from "../src/owner-chat-intake.mjs";

async function fixture(t, mode = "accepted") {
  const dir = await mkdtemp(join(tmpdir(), "owner-chat-intake-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "s.json"));
  await store.load();
  const project = createProject({
    id: "p",
    name: "project",
    ownerId: "owner",
    appId: "app",
    harness: "codex",
    workspacePath: dir,
    worktreeId: "repo::" + dir,
    terminalHandle: "old",
  });
  const anchor = {
    version: 1,
    harness: "codex",
    providerKey: "session_id",
    providerId: "thread",
    worktreeId: project.worktreeId,
    workspacePath: dir,
    transcriptPath: join(dir, "thread.jsonl"),
  };
  project.nativeSessions = { owner: { terminalHandle: "old", anchor } };
  const target = {
    id: "owner",
    terminalHandle: "old",
    harness: "codex",
    workspacePath: dir,
    worktreeId: project.worktreeId,
  };
  const fresh = () => ({
    id: randomUUID(),
    projectId: "p",
    kind: "message",
    target,
    sessionAnchor: anchor,
    source: {
      source: "feishu",
      actorId: "owner",
      chatId: "chat",
      chatType: "p2p",
      senderType: "user",
      messageId: randomUUID(),
      eventId: randomUUID(),
      text: "hello",
      messageType: "text",
      parts: [{ type: "text", text: "hello" }],
      mentions: [],
      mentionedBot: false,
    },
    text: "current input",
    status: "queued",
    createdAt: 1,
  });
  const old = fresh();
  await store.transact((s) => {
    s.projects.push(project);
    s.deliveries.push(old);
  });
  const tracker = createAuthorityTracker(store);
  t.after(() => tracker.close());
  const h = {
    fence: 4,
    thread: "thread",
    posts: 0,
    rows: [],
    sessionId: "chat-session",
    extra: false,
  };
  const read = async (method, params) => {
    await h.onRead?.(method);
    let result;
    if (method === "terminal.show")
      result = {
        terminal: {
          handle: "old",
          incarnationId: "inc-1",
          tabId: "t",
          leafId: "l",
          orphaned: true,
          writable: !!h.oldWritable,
          connected: false,
          executionHostId: "local",
          worktreeId: project.worktreeId,
          worktreePath: project.workspacePath,
        },
      };
    else if (method === "session.tabs.list")
      result = {
        worktree: project.worktreeId,
        tabs: [
          { type: "agent-session", sessionId: h.sessionId, agent: "codex" },
          ...(h.extra
            ? [{ type: "agent-session", sessionId: "second", agent: "codex" }]
            : []),
        ],
        retiredTerminalSurfaces: [
          {
            terminal: "old",
            incarnationId: "inc-1",
            parentTabId: "t",
            leafId: "l",
          },
        ],
      };
    else if (method === "agent.show")
      result = {
        kind: "chat",
        orcaSessionId: h.sessionId,
        places: [
          {
            orcaSessionId: h.sessionId,
            kind: "chat",
            agent: "codex",
            paneKey: "pane",
            worktreeId: project.worktreeId,
            hostId: "local",
          },
        ],
      };
    else if (method === "agentSession.history")
      result = {
        ok: true,
        providerSession: { key: "session_id", id: h.thread },
        page: { sessionId: h.sessionId, fence: h.fence, submissions: h.rows },
      };
    else throw Error("unexpected read");
    return { ok: true, _meta: { runtimeId: "host" }, result };
  };
  const post = (packet) => {
    h.posts++;
    if (mode === "hung") {
      h.onPost?.();
      return new Promise((r) => (h.finish = r));
    }
    h.packet = packet;
    const p = {
      clientMessageId: packet.envelope.clientOperationId,
      payloadFingerprint: packet.envelope.payloadFingerprint,
      fence: h.fence,
      dispatchState: mode,
      providerItemId: mode === "accepted" ? "item" : null,
      handoverRecorded: true,
      ...(mode === "accepted" ? { handedOverAt: 20, resolvedAt: 22 } : {}),
    };
    if (mode !== "lost") h.rows = [p];
    return mode === "lost"
      ? Promise.reject(Error("response lost"))
      : Promise.resolve({ recorded: true });
  };
  const options = {
    store,
    tracker,
    projectId: "p",
    sessionId: h.sessionId,
    read,
  };
  const adapter = await createOwnerChatIntake({
    ...options,
    ...(mode === "noport" ? {} : { fixturePost: post }),
  });
  async function stage(row) {
    let ticket;
    await store.transact((s) => {
      ticket = adapter.stageNew(s, row);
    });
    return ticket;
  }
  return { store, old, fresh, stage, h, adapter, options };
}
test("one committed new delivery, one post, exact accepted history and historical queue intact", async (t) => {
  const f = await fixture(t),
    row = f.fresh(),
    ticket = await f.stage(row);
  assert.deepEqual(
    await Promise.all([f.adapter.submit(ticket), f.adapter.submit(ticket)]),
    ["input_accepted", "input_accepted"],
  );
  assert.equal(f.h.posts, 1);
  // Independent pinned 1.4.267 canonical text-body fingerprint.
  assert.equal(
    f.h.packet.envelope.payloadFingerprint,
    "04c130fbc532130d88fe25918add889f850ab77b4bb1d44a9708bd7d0f18303a",
  );
  assert.deepEqual(f.store.snapshot().deliveries[0], f.old);
  await assert.rejects(f.stage(f.old));
  await assert.rejects(f.stage({ ...row, id: randomUUID() }));
});
test("pending recorded in host queue stays distinct; only read-only exact settlement can upgrade", async (t) => {
  const f = await fixture(t, "pending"),
    row = f.fresh(),
    ticket = await f.stage(row);
  assert.equal(await f.adapter.submit(ticket), "host_queued");
  assert.equal(f.h.posts, 1);
  Object.assign(f.h.rows[0], {
    dispatchState: "accepted",
    providerItemId: "provider-1",
    handedOverAt: 2,
    resolvedAt: 3,
  });
  assert.equal(await f.adapter.reconcile(ticket), "input_accepted");
  assert.equal(f.h.posts, 1);
  assert.equal(
    f.store.snapshot().deliveries.at(-1).structuredReceipt.providerItemId,
    "provider-1",
  );
});
test("lost response remains uncertain across duplicate, new adapter and reopen", async (t) => {
  const f = await fixture(t, "lost"),
    row = f.fresh(),
    ticket = await f.stage(row);
  assert.equal(await f.adapter.submit(ticket), "uncertain");
  assert.equal(await f.adapter.submit(ticket), "uncertain");
  assert.equal(await f.adapter.reconcile(ticket), "uncertain");
  assert.equal(f.h.posts, 1);
  const reopened = new Store(f.store.file);
  await reopened.load();
  assert.equal(reopened.snapshot().deliveries.at(-1).status, "uncertain");
  const next = await createOwnerChatIntake({
    ...f.options,
    fixturePost: () => assert.fail("duplicate"),
  });
  await assert.rejects(f.store.transact((s) => next.stageNew(s, row)));
  assert.throws(() => next.submit(ticket));
  assert.deepEqual(f.store.snapshot().deliveries[0], f.old);
});
for (const change of ["fence", "thread", "ambiguity", "ownerABA", "close"])
  test("denies before handoff after " + change, async (t) => {
    const f = await fixture(t),
      ticket = await f.stage(f.fresh());
    if (change === "ownerABA")
      f.h.onRead = async (method) => {
        if (method === "agentSession.history") {
          delete f.h.onRead;
          for (const id of ["foreign", "owner"])
            await f.store.transact((s) => {
              s.projects[0].ownerId = id;
            });
        }
      };
    else if (change === "fence") f.h.fence++;
    else if (change === "thread") f.h.thread = "changed";
    else if (change === "ambiguity") f.h.extra = true;
    else f.adapter.close();
    assert.equal(await f.adapter.submit(ticket), "blocked");
    assert.equal(f.h.posts, 0);
  });
test("missing supported writer refuses before staging any work; foreign Store rejected", async (t) => {
  const f = await fixture(t, "noport"),
    snapshot = f.store.snapshot();
  await assert.rejects(
    f.stage(f.fresh()),
    (e) => e.code === "owner_chat_writer_unavailable",
  );
  assert.deepEqual(f.store.snapshot(), snapshot);
  const other = new Store(f.store.file);
  await other.load();
  await assert.rejects(createOwnerChatIntake({ ...f.options, store: other }));
});
for (const change of [
  "body",
  "fence",
  "op",
  "duplicate",
  "bool",
  "absent",
  "unhanded",
  "unknown",
])
  test("history evidence " + change + " cannot prove submission", async (t) => {
    const f = await fixture(t, "pending"),
      ticket = await f.stage(f.fresh());
    assert.equal(await f.adapter.submit(ticket), "host_queued");
    const s = f.h.rows[0];
    Object.assign(s, {
      dispatchState: "accepted",
      providerItemId: "item",
      handedOverAt: 1,
      resolvedAt: 2,
    });
    if (change === "body") s.payloadFingerprint = "wrong";
    if (change === "fence") s.fence++;
    if (change === "op") s.clientMessageId = "other";
    if (change === "duplicate") f.h.rows.push({ ...s });
    if (change === "bool") f.h.rows = [{ recorded: true }];
    if (change === "absent") f.h.rows = [];
    if (change === "unhanded") delete s.handedOverAt;
    if (change === "unknown") s.dispatchState = "unknown";
    assert.equal(await f.adapter.reconcile(ticket), "uncertain");
    assert.equal(f.h.posts, 1);
  });
test("a retained draft cannot retarget a staged packet", async (t) => {
  const f = await fixture(t);
  let ticket;
  await f.store.transact((s) => {
    ticket = f.adapter.stageNew(s, f.fresh());
    s.deliveries.at(-1).structuredAttempt.sessionId = "foreign";
  });
  await assert.rejects(f.adapter.submit(ticket));
  assert.equal(f.h.posts, 0);
});
test("rollback and a copied ticket cannot enter the writer", async (t) => {
  const f = await fixture(t);
  let ticket;
  await assert.rejects(
    f.store.transact((s) => {
      ticket = f.adapter.stageNew(s, f.fresh());
      throw Error("abort");
    }),
  );
  await assert.rejects(f.adapter.submit(ticket));
  assert.throws(() => f.adapter.submit({ ...ticket }));
  assert.equal(f.h.posts, 0);
});
test("foreign scope and a persisted managed activation refuse staging", async (t) => {
  const f = await fixture(t);
  const d = f.fresh();
  d.source.actorId = "foreign";
  await assert.rejects(f.stage(d));
  const group = f.fresh();
  group.source.chatType = "group";
  await assert.rejects(f.stage(group));
  const other = f.fresh();
  other.target = { ...other.target, id: "other" };
  await assert.rejects(f.stage(other));
  const a = {
    activationId: "a",
    approvalId: "app",
    approvalRevision: 1,
    scope: { projectId: "p", agentId: "owner", channelId: "private:chat" },
    sourceAudience: { externalChatId: "chat", chatType: "p2p" },
    actorId: "owner",
    endpoint: {
      endpointId: "end",
      appId: "app",
      brand: "feishu",
      ownerId: "owner",
    },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: d.target.workspacePath,
    profileId: "profile",
    profileRevision: 1,
    contractVersion: "contract",
    costApprovalId: "cost",
    state: "activating",
    code: "activation_pending",
    enrollmentId: null,
    sources: [],
  };
  await f.store.transact((s) => {
    s.managedRuntimeRoutes = { version: 1, activations: [a] };
  });
  await assert.rejects(
    f.stage(f.fresh()),
    (e) => e.code === "owner_chat_unverified",
  );
  assert.equal(f.h.posts, 0);
});
test("default writerless adapter can independently inspect an original operation after reopening the Store", async (t) => {
  const f = await fixture(t, "lost"),
    row = f.fresh(),
    tkt = await f.stage(row);
  assert.equal(await f.adapter.submit(tkt), "uncertain");
  const op = f.h.packet.envelope;
  f.h.rows = [
    {
      clientMessageId: op.clientOperationId,
      fence: op.expectedRuntimeFence,
      payloadFingerprint: op.payloadFingerprint,
      dispatchState: "accepted",
      providerItemId: "confirmed",
      handoverRecorded: true,
      handedOverAt: 4,
      resolvedAt: 5,
    },
  ];
  const reopened = new Store(f.store.file);
  await reopened.load();
  const tracker = createAuthorityTracker(reopened);
  t.after(() => tracker.close());
  const a = await createOwnerChatIntake({
    ...f.options,
    store: reopened,
    tracker,
  });
  const prior = reopened.snapshot();
  assert.equal((await a.readReceipt(row.id)).phase, "input_accepted");
  await assert.rejects(a.readReceipt(f.old.id));
  assert.deepEqual(reopened.snapshot(), prior);
  assert.equal(f.h.posts, 1);
});
test("old terminal writable again blocks handoff even if the last tabs snapshot still says retired", async (t) => {
  const f = await fixture(t);
  const ticket = await f.stage(f.fresh());
  f.h.oldWritable = true;
  assert.equal(await f.adapter.submit(ticket), "blocked");
  assert.equal(f.h.posts, 0);
});
test("a transport that never resolves yields uncertain once and its eventual completion cannot resubmit", async (t) => {
  const f = await fixture(t, "hung");
  const ticket = await f.stage(f.fresh());
  const called = Promise.withResolvers();
  f.h.onPost = () => called.resolve();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const decision = f.adapter.submit(ticket);
  await called.promise;
  t.mock.timers.tick(10000);
  assert.equal(await decision, "uncertain");
  assert.equal(await f.adapter.submit(ticket), "uncertain");
  f.h.finish();
  assert.equal(f.h.posts, 1);
});
test("a replaced tracker method cannot hide revocation by the original Store", async (t) => {
  const f = await fixture(t);
  const ticket = await f.stage(f.fresh());
  const saved = f.store.snapshot().projects[0];
  f.options.tracker.assertCurrent = () => saved;
  for (const ownerId of ["another", "owner"])
    await f.store.transact((s) => {
      s.projects[0].ownerId = ownerId;
    });
  assert.equal(await f.adapter.submit(ticket), "blocked");
  assert.equal(f.h.posts, 0);
});
test("close during decision timer installation prevents actual handoff", async (t) => {
  const f = await fixture(t);
  const ticket = await f.stage(f.fresh());
  const set = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => {
    if (args[1] === 10000) f.adapter.close();
    return set(...args);
  });
  assert.equal(await f.adapter.submit(ticket), "blocked");
  assert.equal(f.h.posts, 0);
});
