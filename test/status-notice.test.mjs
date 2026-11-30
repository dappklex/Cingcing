import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import {
  STATUS_NOTICE_KIND,
  STATUS_NOTICE_LIMITS,
  STATUS_NOTICE_TAGS,
  stamp,
  statusNoticeText,
} from "../src/status-notice.mjs";

async function fixture(t, { sendStatus = "input_accepted" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-status-notice-"));
  execFileSync("git", ["init", "--quiet", dir]);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "state.json"));
  await store.load();
  const secrets = new Map();
  const sent = [];
  const prompts = [];
  const transport = {
    connect: async () => {},
    close: async () => {},
    sendText: async (data) => {
      sent.push(data);
      return { messageId: "om-" + sent.length };
    },
    sendCard: async (data) => {
      sent.push(data);
      return { messageId: "om-" + sent.length };
    },
    updateCard: async () => {},
  };
  let now = Date.UTC(2026, 10, 9, 4);
  const runtime = new Runtime({
    store,
    secrets: {
      get: async (k) => secrets.get(k),
      set: async (k, v) => secrets.set(k, v),
    },
    orca: {
      send: async (p, text) => {
        prompts.push({ p, text });
        return { status: sendStatus };
      },
    },
    connectionFactory: () => transport,
    clock: () => now,
    cliPath: "/app/cli.mjs",
  });
  runtime.endpoint = "http://127.0.0.1:12345";
  await runtime.bind({
    id: "p1",
    name: "项目一",
    workspacePath: dir,
    worktreeId: "r::" + dir,
    terminalHandle: "term1",
    harness: "codex",
    appId: "cli_1",
    appSecret: "secret",
    ownerId: "ou_owner",
    profile: "standard",
  });
  // Tests observe activity after the automatic initial greeting.
  sent.length = 0;
  return {
    runtime,
    store,
    dir,
    sent,
    prompts,
    secrets,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

const sessionAnchor = (dir, overrides = {}) => ({
  version: 1,
  worktreeId: "r::" + dir,
  workspacePath: dir,
  harness: "codex",
  providerId: "provider1",
  providerKey: "session_id",
  transcriptPath: join(dir, "session.jsonl"),
  ...overrides,
});

const turnEvidence = (text, overrides = {}) => ({
  userRowId: "u1",
  userText: text,
  userTimestamp: null,
  tailRows: 1,
  lastRowId: "a2",
  lastRowTimestamp: null,
  agentState: "working",
  agentUpdatedAt: 1794237005000,
  interrupted: false,
  stable: true,
  cursor: "cursor-1",
  ...overrides,
});

const nativeSnapshot = (dir, { turn, stable = true, ...extra } = {}) => ({
  identity: "term1:pty1:provider1",
  complete: true,
  stable,
  pending: [],
  completions: [],
  sessionAnchor: sessionAnchor(dir),
  ...(turn ? { currentTurn: { ...turn, stable } } : {}),
  ...extra,
});

// A delivery awaiting its result: the first sync establishes the verified
// native session, the incoming Feishu input then claims against that proof.
async function awaitingFixture(t, { text = "帮我看看状态", sendStatus } = {}) {
  const f = await fixture(t, { sendStatus });
  f.runtime.native = { read: async () => nativeSnapshot(f.dir) };
  await f.runtime.syncNative();
  await f.runtime.incoming("p1", {
    eventId: "e1",
    messageId: "m1",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "dm",
    text,
  });
  const d = f.store.snapshot().deliveries.at(-1);
  return { ...f, d, prompt: d.text };
}

const statusRow = (f, overrides = {}) => ({
  id: "status-row-1",
  projectId: "p1",
  direction: "outbound",
  kind: "status-notice",
  purpose: "progress",
  replyTo: f.d.id,
  chatId: "dm",
  status: "queued",
  text: "已开始处理这条消息，有结果会在这里回复。观测于 11/09 12:00（UTC）。\n\n【执行中】",
  urgency: "normal",
  createdAt: f.now(),
  ...overrides,
});

test("a turn_started receipt records the observed start with its boot", async (t) => {
  const f = await fixture(t, { sendStatus: "turn_started" });
  f.runtime.orca.send = async (p, text) => {
    f.advance(5000);
    return { status: "turn_started" };
  };
  await f.runtime.incoming("p1", {
    eventId: "e1",
    messageId: "m1",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "dm",
    text: "开始任务",
  });
  const d = f.store.snapshot().deliveries.at(-1);
  assert.equal(d.status, "turn_started");
  assert.equal(d.startedAt, f.now() - 5000);
  assert.equal(d.updatedAt, f.now());
  assert.equal(d.turnStartedObservedAt, f.now());
  assert.equal(d.turnStartSource, "receipt");
  assert.equal(d.turnStartBoot, f.runtime.statusBoot);
});

test("an input_accepted receipt records no start evidence", async (t) => {
  const f = await fixture(t);
  await f.runtime.incoming("p1", {
    eventId: "e1",
    messageId: "m1",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "dm",
    text: "开始任务",
  });
  const d = f.store.snapshot().deliveries.at(-1);
  assert.equal(d.status, "input_accepted");
  assert.equal(d.turnStartedObservedAt, undefined);
  assert.equal(d.turnStartSource, undefined);
  assert.equal(d.turnStartBoot, undefined);
});

test("a stable read with a working agent records start evidence and upgrades the delivery", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(d.status, "turn_started");
  assert.equal(d.turnStartedObservedAt, f.now());
  assert.equal(d.turnStartSource, "read");
  assert.equal(d.startedAt, f.now());
  assert.equal(d.updatedAt, f.now());
});

test("a matching turn whose agent is done records no start evidence even with tail rows", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(f.prompt, { agentState: "done", tailRows: 2 }),
      }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(d.turnStartedObservedAt, undefined);
  assert.equal(d.status, "input_accepted");
});

test("a done agent with an empty tail records no start evidence", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(f.prompt, { agentState: "done", tailRows: 0 }),
      }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(d.turnStartedObservedAt, undefined);
  assert.equal(d.status, "input_accepted");
});

test("matching text outside the claim window records no start evidence", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(f.prompt, { userTimestamp: f.now() - 5000 }),
      }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(d.turnStartedObservedAt, undefined);
});

test("two deliveries with the same text and window suppress the ambiguous match", async (t) => {
  const f = await awaitingFixture(t);
  await f.store.transact((s) => {
    for (const id of ["dup-1", "dup-2"])
      s.deliveries.push({
        id,
        projectId: "p1",
        kind: "message",
        status: "input_accepted",
        text: f.prompt,
        startedAt: f.now(),
        updatedAt: f.now(),
        sessionAnchor: sessionAnchor(f.dir),
      });
  });
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  await f.runtime.syncNative();
  const state = f.store.snapshot();
  for (const id of [f.d.id, "dup-1", "dup-2"])
    assert.equal(
      state.deliveries.find((d) => d.id === id).turnStartedObservedAt,
      undefined,
      id,
    );
});

test("an unstable snapshot records no start evidence", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt), stable: false }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(d.turnStartedObservedAt, undefined);
  assert.equal(d.status, "input_accepted");
});

test("an interrupted turn records no start evidence", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(f.prompt, { interrupted: true }),
      }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(d.turnStartedObservedAt, undefined);
  assert.equal(d.status, "input_accepted");
});

test("an incomplete snapshot records no start evidence", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt), complete: false }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(d.turnStartedObservedAt, undefined);
  assert.equal(d.status, "input_accepted");
});

test("an anchor mismatch records no start evidence", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(f.prompt),
        sessionAnchor: sessionAnchor(f.dir, { providerId: "provider2" }),
      }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(d.turnStartedObservedAt, undefined);
  assert.equal(d.status, "input_accepted");
});

test("line endings and padding around the recorded input still match canonically", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(
          f.prompt.replace("\n交付", "\r\n交付") + "  ",
          { userTimestamp: f.now() },
        ),
      }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(d.turnStartSource, "read");
});

test("a later working read confirms a receipt-start and keeps the earlier timestamp", async (t) => {
  const f = await fixture(t, { sendStatus: "turn_started" });
  f.runtime.orca.send = async (p, text) => {
    f.advance(5000);
    return { status: "turn_started" };
  };
  f.runtime.native = { read: async () => nativeSnapshot(f.dir) };
  await f.runtime.syncNative();
  await f.runtime.incoming("p1", {
    eventId: "e1",
    messageId: "m1",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "dm",
    text: "开始任务",
  });
  const before = f.store.snapshot().deliveries.at(-1);
  assert.equal(before.turnStartSource, "receipt");
  f.advance(60000);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(before.text) }),
  };
  await f.runtime.syncNative();
  const after = f.store.snapshot().deliveries.find((x) => x.id === before.id);
  assert.equal(after.turnStartedObservedAt, before.turnStartedObservedAt);
  assert.equal(after.turnStartSource, "read");
  assert.equal(after.status, "turn_started");
});

test("a re-read after restart does not overwrite observed start evidence", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  await f.runtime.syncNative();
  const before = f.store
    .snapshot()
    .deliveries.find((x) => x.id === f.d.id);
  assert.equal(before.turnStartSource, "read");
  const restored = new Store(join(f.dir, "state.json"));
  await restored.load();
  f.runtime.store = restored;
  await f.runtime.recover();
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(f.prompt, { cursor: "cursor-2", agentUpdatedAt: 2 }),
      }),
  };
  await f.runtime.syncNative();
  const after = f.store
    .snapshot()
    .deliveries.find((x) => x.id === f.d.id);
  assert.equal(after.turnStartedObservedAt, before.turnStartedObservedAt);
  assert.equal(after.turnStartSource, "read");
});

test("a queued status notice row does not make the delivery non-awaiting", async (t) => {
  const f = await awaitingFixture(t);
  await f.store.transact((s) => s.messages.push(statusRow(f)));
  const p = f.runtime.project("p1");
  const anchor = f.runtime.sessionProof(p);
  assert.ok(anchor);
  const awaiting = f.runtime.nativeAwaiting(f.store.snapshot(), p, anchor);
  assert.equal(awaiting.some((d) => d.id === f.d.id), true);
});

test("a queued status notice row does not suppress a matching native completion reply", async (t) => {
  const f = await awaitingFixture(t);
  await f.store.transact((s) => s.messages.push(statusRow(f)));
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        completions: [{ id: "answer-1", text: "完成了", userText: f.prompt }],
      }),
  };
  await f.runtime.syncNative();
  // 合并（0332a14 + 6760af3）后普通出站在 wire 上补真实状态标签（P0
  // 状态标签线）：正文不变、行不被压制、仍回原私聊 dm。父线（6760af3）
  // 无标签机，钉的是裸正文——并入后按合并真值重钉。
  const reply = f.sent.find((m) => (m.text ?? "").startsWith("完成了"));
  assert.ok(reply, "完成回复已出站");
  assert.equal(reply.receiveId, "dm");
  assert.equal(reply.receiveIdType, "chat_id");
  assert.equal(reply.text, "完成了\n\n【IDLE】");
  assert.match(reply.uuid, /^[0-9a-f-]{36}$/);
});

// ---- Notice lifecycle (commit 3): enqueue, hold, cancel, merge, sequence.

const idleSnapshot = (dir) => nativeSnapshot(dir, { currentTurn: null });

const noticeRows = (f) =>
  f.store.snapshot().messages.filter((m) => m.kind === STATUS_NOTICE_KIND);

const queuedNotices = (f) => noticeRows(f).filter((m) => m.status === "queued");

// Receipt-start delivery: the native session is proven first so the incoming
// input claims against it and carries the session anchor.
async function receiptFixture(t, { text = "开始任务" } = {}) {
  const f = await fixture(t, { sendStatus: "turn_started" });
  f.runtime.orca.send = async (p, prompt) => {
    f.advance(5000);
    return { status: "turn_started" };
  };
  f.runtime.native = { read: async () => nativeSnapshot(f.dir) };
  await f.runtime.syncNative();
  await f.runtime.incoming("p1", {
    eventId: "e1",
    messageId: "m1",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "dm",
    text,
  });
  const d = f.store.snapshot().deliveries.at(-1);
  return { ...f, d };
}

// Read-start delivery: a stable working turn whose text claims the input.
async function readStartFixture(t) {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(d.turnStartSource, "read");
  return f;
}

test("a stable start enqueues exactly one 执行中 notice with the pinned row shape", async (t) => {
  const f = await receiptFixture(t);
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.id, `status-start-${f.d.id}-1`);
  assert.equal(row.direction, "outbound");
  assert.equal(row.purpose, "progress");
  assert.equal(row.replyTo, f.d.id);
  assert.equal(row.chatId, "dm");
  assert.equal(row.ownerId, "ou_owner");
  assert.equal(row.urgency, "normal");
  assert.equal(row.status, "sent");
  assert.equal(row.createdAt, row.statusNotice.observedAt);
  assert.equal(row.expiresAt, row.createdAt + STATUS_NOTICE_LIMITS.startTtlMs);
  assert.equal(row.statusNotice.kind, "start");
  assert.equal(row.statusNotice.deliveryId, f.d.id);
  assert.equal(row.statusNotice.boot, f.runtime.statusBoot);
  assert.equal(row.statusNotice.source, "receipt");
  assert.equal(row.statusNotice.turn, null);
  assert.equal(row.statusNotice.activityCursor, "");
  assert.ok(row.text.includes("观测于"));
  assert.ok(row.text.includes(STATUS_NOTICE_TAGS.executing));
  assert.equal(
    f.sent.some((m) => m.text === row.text),
    true,
  );
});

test("no 执行中 notice before the start is stable for twenty seconds", async (t) => {
  const f = await receiptFixture(t);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  f.advance(19999);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
  f.advance(1);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
});

// F5: a receipt-only start counts on its own for the whole 50 s grace window
// (ages are measured from the recorded observation; the send advances 5 s).
test("a receipt-only start reports inside the grace window and goes silent after it", async (t) => {
  // Age 36 s: stable and inside the window → exactly one notice.
  const f = await receiptFixture(t);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  f.advance(41000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  assert.equal(noticeRows(f)[0].statusNotice.source, "receipt");
  // Age 49 s: still inside the window — still exactly one.
  f.advance(13000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  // Age 51 s: the window passed without a read confirmation → silence.
  const f2 = await receiptFixture(t);
  f2.runtime.native = { read: async () => idleSnapshot(f2.dir) };
  f2.advance(56000);
  await f2.runtime.syncNative();
  assert.equal(noticeRows(f2).length, 0);
  assert.equal(f2.sent.length, 0);
});

// N2 (H4): creation pin for the grace window's tail — the first observation
// at 49 s must itself create exactly one queued start row, independent of
// the 36 s survival pin above.
test("a first observation at 49 seconds creates exactly one queued start row", async (t) => {
  const f = await receiptFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  f.advance(49000); // age 49 s from the recorded observation
  await f.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].statusNotice.kind, "start");
  assert.equal(rows[0].statusNotice.source, "receipt");
  assert.equal(rows[0].status, "queued");
});

// F1 (PR-B): a start claim must be vetoed when the latest complete read
// explicitly matches the delivery and contradicts it (no longer working, or
// interrupted) — even inside the settle window after the evidence was recorded.
test("a contradicting latest read vetoes the start notice at report time", async (t) => {
  for (const variant of [
    { label: "interrupted", over: { interrupted: true } },
    { label: "done", over: { agentState: "done", cursor: "c-done" } },
  ]) {
    const f = await readStartFixture(t);
    f.advance(20000);
    f.runtime.native = {
      read: async () =>
        nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt, variant.over) }),
    };
    await f.runtime.syncNative();
    const latest = f.runtime.statusLatest.get("p1:owner");
    assert.equal(latest.currentTurn.matchedId, f.d.id);
    assert.equal(noticeRows(f).length, 0, variant.label);
    assert.equal(f.sent.length, 0, variant.label);
  }
});

// F1 (PR-K): receipt-only start with a contradicting read inside the grace
// window — the read matched this delivery and shows interrupted, so silence.
test("a receipt-only start is vetoed when the read shows the turn interrupted", async (t) => {
  const f = await receiptFixture(t);
  f.advance(20000);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, { turn: turnEvidence(f.d.text, { interrupted: true }) }),
  };
  await f.runtime.syncNative();
  const latest = f.runtime.statusLatest.get("p1:owner");
  assert.equal(latest.currentTurn.matchedId, f.d.id);
  assert.equal(latest.currentTurn.interrupted, true);
  assert.equal(noticeRows(f).length, 0);
  assert.equal(f.sent.length, 0);
});

test("a read-confirmed start reports through the whole window and then cancels", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  assert.equal(noticeRows(f)[0].statusNotice.source, "read");
  assert.equal(noticeRows(f)[0].status, "queued");
  f.advance(STATUS_NOTICE_LIMITS.startMaxAgeMs);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f)[0].status, "cancelled");
  assert.equal(queuedNotices(f).length, 0);
});

test("consecutive inputs share one start notice per merge window", async (t) => {
  const f = await receiptFixture(t);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  f.advance(20000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  f.advance(5000);
  await f.runtime.incoming("p1", {
    eventId: "e2",
    messageId: "m2",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "dm",
    text: "第二条",
  });
  f.advance(20000);
  await f.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].replyTo, f.d.id);
});

test("a queued-behind input does not report unknown-start while the session is busy", async (t) => {
  const f = await receiptFixture(t);
  const receiptSend = f.runtime.orca.send;
  f.runtime.orca.send = async (p, prompt) => ({ status: "input_accepted" });
  await f.runtime.incoming("p1", {
    eventId: "e2",
    messageId: "m2",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "dm",
    text: "第二条",
  });
  f.runtime.orca.send = receiptSend;
  const behind = f.store.snapshot().deliveries.at(-1);
  assert.equal(behind.status, "input_accepted");
  // Past the read window the working turn still belongs to the earlier input,
  // so the queued-behind input stays in a known waiting state, not unknown.
  f.advance(STATUS_NOTICE_LIMITS.startMaxAgeMs + 5000);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.d.text) }),
  };
  await f.runtime.syncNative();
  const latest = f.runtime.statusLatest.get("p1:owner");
  assert.equal(latest.currentTurn.matchedId, f.d.id);
  assert.equal(latest.currentTurn.agentState, "working");
  assert.equal(noticeRows(f).length, 0);
});

test("a group delivery records no start notice even when it is awaiting", async (t) => {
  const f = await fixture(t);
  f.runtime.native = { read: async () => nativeSnapshot(f.dir) };
  await f.runtime.syncNative();
  await f.store.transact((s) => {
    s.projects.find((x) => x.id === "p1").allowedChatIds = ["g1"];
    const root = s.projects.find((x) => x.id === "p1");
    s.deliveries.push({
      id: "gd1",
      projectId: "p1",
      kind: "message",
      status: "input_accepted",
      text: "群里的任务",
      startedAt: f.now(),
      updatedAt: f.now(),
      source: { chatType: "group", chatId: "g1", actorId: "ou_owner" },
      target: f.runtime.pinTarget(root),
      sessionAnchor: sessionAnchor(f.dir),
    });
  });
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, { turn: turnEvidence("群里的任务") }),
  };
  await f.runtime.syncNative();
  const d = f.store.snapshot().deliveries.find((x) => x.id === "gd1");
  assert.equal(d.turnStartSource, "read");
  f.advance(20000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
});

// F4 (PR-F): unknown-start and unknown-stale are p2p-only like start — a
// group delivery stays silent through both windows.
test("an allowed group delivery stays silent for unknown-start", async (t) => {
  const f = await fixture(t);
  f.runtime.native = { read: async () => nativeSnapshot(f.dir, { turn: null }) };
  await f.runtime.syncNative();
  await f.store.transact((s) => {
    s.projects.find((x) => x.id === "p1").allowedChatIds = ["g1"];
    const root = s.projects.find((x) => x.id === "p1");
    s.deliveries.push({
      id: "gd1",
      projectId: "p1",
      kind: "message",
      status: "input_accepted",
      text: "群里的任务",
      startedAt: f.now(),
      updatedAt: f.now(),
      source: { source: "feishu", chatType: "group", chatId: "g1", actorId: "ou_owner" },
      target: f.runtime.pinTarget(root),
      sessionAnchor: sessionAnchor(f.dir),
    });
  });
  const idleHost = () =>
    nativeSnapshot(f.dir, {
      turn: turnEvidence("更早的任务", { agentState: "done" }),
    });
  f.runtime.native = { read: idleHost };
  f.advance(119000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
  f.advance(2000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
  assert.equal(f.sent.length, 0);
});

test("an allowed group delivery stays silent for unknown-stale", async (t) => {
  const f = await fixture(t);
  f.runtime.native = { read: async () => nativeSnapshot(f.dir, { turn: null }) };
  await f.runtime.syncNative();
  await f.store.transact((s) => {
    s.projects.find((x) => x.id === "p1").allowedChatIds = ["g1"];
    const root = s.projects.find((x) => x.id === "p1");
    s.deliveries.push({
      id: "gd1",
      projectId: "p1",
      kind: "message",
      status: "input_accepted",
      text: "群里的任务",
      startedAt: f.now(),
      updatedAt: f.now(),
      source: { source: "feishu", chatType: "group", chatId: "g1", actorId: "ou_owner" },
      target: f.runtime.pinTarget(root),
      sessionAnchor: sessionAnchor(f.dir),
    });
  });
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence("群里的任务") }),
  };
  await f.runtime.syncNative();
  f.advance(20000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0, "start is p2p-only");
  f.advance(30 * 60_000);
  await f.runtime.syncNative();
  assert.equal(
    noticeRows(f).some((m) => m.statusNotice.kind === "unknown-stale"),
    false,
  );
  assert.equal(f.sent.length, 0);
});

// F4: a delivery whose chat type is neither p2p nor group gets nothing.
test("a delivery with an unknown chat type stays silent for unknown-start", async (t) => {
  const f = await fixture(t);
  f.runtime.native = { read: async () => nativeSnapshot(f.dir, { turn: null }) };
  await f.runtime.syncNative();
  await f.store.transact((s) => {
    const root = s.projects.find((x) => x.id === "p1");
    s.deliveries.push({
      id: "ud1",
      projectId: "p1",
      kind: "message",
      status: "input_accepted",
      text: "未知来源的任务",
      startedAt: f.now(),
      updatedAt: f.now(),
      source: { chatId: "u9", actorId: "ou_owner" },
      target: f.runtime.pinTarget(root),
      sessionAnchor: sessionAnchor(f.dir),
    });
  });
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence("更早的任务", { agentState: "done" }),
      }),
  };
  f.advance(121000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
  assert.equal(f.sent.length, 0);
});

test("a pending decision silences and cancels the start notice", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  await f.store.transact((s) =>
    s.decisions.push({ id: "dc1", projectId: "p1", status: "pending" }),
  );
  await f.runtime.syncNative();
  assert.equal(noticeRows(f)[0].status, "cancelled");
  assert.equal(queuedNotices(f).length, 0);
});

test("a provider-error alert silences and cancels the start notice", async (t) => {
  const f = await receiptFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  await f.store.transact((s) =>
    s.messages.push({
      id: "na1",
      projectId: "p1",
      direction: "outbound",
      kind: "native-alert",
      replyTo: f.d.id,
      status: "queued",
      nativeAlert: { category: "provider_error" },
      text: "告警",
      createdAt: f.now(),
    }),
  );
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).find((m) => m.id.startsWith("status-start-")).status,
    "cancelled");
  assert.equal(queuedNotices(f).length, 0);
});

test("a start older than the reportable window is never enqueued", async (t) => {
  const f = await readStartFixture(t);
  f.advance(STATUS_NOTICE_LIMITS.startMaxAgeMs + 1);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
});

test("an accepted input with no start evidence reports unknown-start after two minutes", async (t) => {
  const f = await awaitingFixture(t);
  // The host is idle on an earlier finished input: no evidence for d, no busy
  // turn, and no matched-id exclusion — this is exactly the unknown to report.
  const nobody = () =>
    nativeSnapshot(f.dir, {
      turn: turnEvidence("别的会话正在执行的内容", { agentState: "done" }),
    });
  f.runtime.native = { read: nobody };
  f.advance(119000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
  f.advance(2000);
  await f.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.id, `status-unknown-start-${f.d.id}-1`);
  assert.equal(row.statusNotice.kind, "unknown-start");
  assert.equal(row.urgency, "urgent");
  assert.equal(row.statusNotice.turn, null);
  assert.equal(row.statusNotice.source, null);
  assert.equal(row.expiresAt, row.createdAt + STATUS_NOTICE_LIMITS.unknownTtlMs);
  assert.ok(row.text.includes("没有观察到开始执行的记录"));
  assert.ok(row.text.includes(STATUS_NOTICE_TAGS.blocked));
  assert.equal(row.status, "sent");
  assert.equal(
    f.sent.some((m) => m.text === row.text),
    true,
  );
});

// F2 (PR-A): the host is busy working a turn that is not this delivery (typed
// directly in the terminal) — the input is queued behind it, a known state.
test("a busy unmatched working turn keeps a queued input out of unknown-start", async (t) => {
  const f = await awaitingFixture(t);
  const busy = () =>
    nativeSnapshot(f.dir, { turn: turnEvidence("终端里直接敲的输入") });
  f.runtime.native = { read: busy };
  f.advance(119000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
  f.advance(2000);
  await f.runtime.syncNative();
  const latest = f.runtime.statusLatest.get("p1:owner");
  assert.equal(latest.currentTurn.matchedId, null);
  assert.equal(latest.currentTurn.agentState, "working");
  assert.equal(noticeRows(f).length, 0);
  assert.equal(f.sent.length, 0);
});

// F2 (S8/PR-E): the turn matches d but the agent is already done — no start
// evidence was ever recorded, and this is precisely the stall to report after
// two minutes, not a permanent silence.
test("a matched turn whose agent already stopped reports unknown-start", async (t) => {
  const f = await awaitingFixture(t);
  const stopped = () =>
    nativeSnapshot(f.dir, {
      turn: turnEvidence(f.prompt, { agentState: "done", tailRows: 3 }),
    });
  f.runtime.native = { read: stopped };
  f.advance(121000);
  await f.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].statusNotice.kind, "unknown-start");
  // The turn matched d, so the row pins the matched turn's identity.
  assert.deepEqual(rows[0].statusNotice.turn, {
    userRowId: "u1",
    cursor: "cursor-1",
  });
  assert.equal(rows[0].status, "sent");
});

// F2 (PR-M): a host vocabulary other than "working" is not busy — the notice
// fires instead of staying silent for the whole turn.
test("a matched turn in a foreign agent vocabulary reports unknown-start", async (t) => {
  const f = await awaitingFixture(t);
  const running = () =>
    nativeSnapshot(f.dir, {
      turn: turnEvidence(f.prompt, { agentState: "running" }),
    });
  f.runtime.native = { read: running };
  f.advance(121000);
  await f.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].statusNotice.kind, "unknown-start");
});

// N1 (H3): the interrupted exception — a matched turn that still reads
// working but carries interrupted is not a known waiting state, so the
// unknown-start fires instead of staying silent for the whole turn.
test("a matched turn working but interrupted reports unknown-start", async (t) => {
  const f = await awaitingFixture(t);
  const interrupted = () =>
    nativeSnapshot(f.dir, {
      turn: turnEvidence(f.prompt, { interrupted: true }),
    });
  f.runtime.native = { read: interrupted };
  f.advance(121000);
  await f.runtime.syncNative();
  const latest = f.runtime.statusLatest.get("p1:owner");
  assert.equal(latest.currentTurn.matchedId, f.d.id);
  assert.equal(latest.currentTurn.agentState, "working");
  assert.equal(latest.currentTurn.interrupted, true);
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].statusNotice.kind, "unknown-start");
});

test("an idle native session does not report unknown-start", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  f.advance(121000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
});

test("an unstable observation does not report unknown-start", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence("别的会话正在执行的内容"),
        stable: false,
      }),
  };
  f.advance(121000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
});

test("an incomplete observation does not report unknown-start", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence("别的会话正在执行的内容"),
        complete: false,
      }),
  };
  f.advance(121000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 0);
});

test("an expired unknown notice cancels and re-notifies with the next sequence", async (t) => {
  const f = await awaitingFixture(t);
  const nobody = () =>
    nativeSnapshot(f.dir, {
      turn: turnEvidence("别的会话正在执行的内容", { agentState: "done" }),
    });
  f.runtime.native = { read: nobody };
  f.runtime.unreadyProjects.add("p1");
  f.advance(121000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  assert.equal(noticeRows(f)[0].status, "queued");
  f.advance(STATUS_NOTICE_LIMITS.unknownTtlMs + 1000);
  await f.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, "cancelled");
  assert.equal(rows[1].id, `status-unknown-start-${f.d.id}-2`);
  assert.equal(rows[1].status, "queued");
  assert.equal(rows[1].expiresAt, rows[1].createdAt + STATUS_NOTICE_LIMITS.unknownTtlMs);
});

// F8: connection-flap containment — a new row of one delivery and kind waits
// at least rowMinIntervalMs after the previous row of any status.
test("a re-created notice of one kind waits rowMinIntervalMs after the previous row", async (t) => {
  const f = await awaitingFixture(t);
  const nobody = () =>
    nativeSnapshot(f.dir, {
      turn: turnEvidence("别的会话正在执行的内容", { agentState: "done" }),
    });
  f.runtime.native = { read: nobody };
  f.runtime.unreadyProjects.add("p1");
  f.advance(121000);
  await f.runtime.syncNative();
  const first = noticeRows(f)[0];
  assert.equal(first.status, "queued");
  // Cancel the row and re-establish the conditions inside the interval:
  // no second row appears.
  await f.store.transact((s) => {
    s.messages.find((m) => m.id === first.id).status = "cancelled";
  });
  f.advance(60_000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  // Past the interval the re-create is allowed again.
  f.advance(STATUS_NOTICE_LIMITS.rowMinIntervalMs - 60_000 + 1000);
  await f.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].id, `status-unknown-start-${f.d.id}-2`);
  assert.equal(rows[1].status, "queued");
});

test("a matched turn without cursor movement for thirty minutes reports unknown-stale", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  f.advance(20000);
  await f.runtime.syncNative();
  const start = noticeRows(f).find((m) => m.statusNotice.kind === "start");
  assert.equal(start.status, "sent");
  f.advance(30 * 60_000);
  await f.runtime.syncNative();
  assert.equal(start.status, "sent");
  const rows = noticeRows(f);
  assert.equal(rows.length, 2);
  const stale = rows[1];
  assert.equal(stale.id, `status-unknown-stale-${f.d.id}-1`);
  assert.equal(stale.statusNotice.kind, "unknown-stale");
  assert.equal(stale.urgency, "normal");
  assert.deepEqual(stale.statusNotice.turn, {
    userRowId: "u1",
    cursor: "cursor-1",
  });
  assert.equal(stale.statusNotice.activityCursor, "cursor-1");
  assert.ok(stale.text.includes("已 30 分钟没有新的活动记录"));
  assert.ok(stale.text.includes(STATUS_NOTICE_TAGS.blocked));
  assert.equal(stale.status, "sent");
});

test("cursor movement resets the stale clock", async (t) => {
  const f = await readStartFixture(t);
  let k = 1;
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(f.prompt, { cursor: `cursor-${k}` }),
      }),
  };
  f.advance(20000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  for (k = 2; k <= 4; k += 1) {
    f.advance(10 * 60_000);
    await f.runtime.syncNative();
    assert.equal(
      noticeRows(f).some((m) => m.statusNotice.kind === "unknown-stale"),
      false,
      `cursor-${k}`,
    );
  }
});

// F3: an untrustworthy latest observation (unstable or incomplete) cannot
// support the stale claim even when the activity clock has run out.
test("an unstable latest observation does not report unknown-stale", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  f.advance(20000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  f.advance(30 * 60_000);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(f.prompt),
        stable: false,
      }),
  };
  await f.runtime.syncNative();
  const latest = f.runtime.statusLatest.get("p1:owner");
  assert.equal(latest.complete, true);
  assert.equal(latest.stable, false);
  assert.equal(
    noticeRows(f).some((m) => m.statusNotice.kind === "unknown-stale"),
    false,
  );
  assert.equal(f.sent.length, 1, "only the start notice went out");
});

test("an incomplete latest observation does not report unknown-stale", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  f.advance(20000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  f.advance(30 * 60_000);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(f.prompt),
        complete: false,
      }),
  };
  await f.runtime.syncNative();
  assert.equal(
    noticeRows(f).some((m) => m.statusNotice.kind === "unknown-stale"),
    false,
  );
});

// F3 (PR-C): the agent reached done two minutes after the start and the cursor
// has not moved for thirty minutes — the notice fires although the agent is no
// longer working. This is an intentional deviation from B5's working ∧
// ¬interrupted requirement: the copy honestly says it cannot tell running from
// stopped, and adding the condition would silence this stall forever.
test("a thirty-minute silent cursor reports unknown-stale even with the agent done", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  f.advance(20000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  f.advance(120_000);
  f.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence(f.prompt, { agentState: "done", cursor: "c-done" }),
      }),
  };
  await f.runtime.syncNative();
  assert.equal(
    noticeRows(f).some((m) => m.statusNotice.kind === "unknown-stale"),
    false,
    "the fresh cursor restarts the stale clock",
  );
  f.advance(29 * 60_000);
  await f.runtime.syncNative();
  assert.equal(
    noticeRows(f).some((m) => m.statusNotice.kind === "unknown-stale"),
    false,
  );
  f.advance(2 * 60_000);
  await f.runtime.syncNative();
  const stale = noticeRows(f).find(
    (m) => m.statusNotice.kind === "unknown-stale",
  );
  assert.ok(stale);
  assert.equal(stale.status, "sent");
  assert.ok(stale.text.includes("没有新的活动记录"));
});

test("cursor movement cancels a queued stale notice and later silence re-notifies", async (t) => {
  const f = await readStartFixture(t);
  const working = (cursor) =>
    nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt, { cursor }) });
  const staleRows = () =>
    noticeRows(f).filter((m) => m.statusNotice.kind === "unknown-stale");
  f.runtime.native = { read: async () => working("cursor-1") };
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  await f.runtime.syncNative();
  f.advance(30 * 60_000);
  await f.runtime.syncNative();
  assert.equal(staleRows().length, 1);
  assert.equal(staleRows()[0].id, `status-unknown-stale-${f.d.id}-1`);
  assert.equal(staleRows()[0].status, "queued");
  f.advance(10 * 60_000);
  f.runtime.native = { read: async () => working("cursor-2") };
  await f.runtime.syncNative();
  assert.equal(staleRows()[0].status, "cancelled");
  assert.equal(queuedNotices(f).length, 0);
  f.advance(30 * 60_000);
  await f.runtime.syncNative();
  assert.equal(staleRows().length, 2);
  const again = staleRows().at(-1);
  assert.equal(again.id, `status-unknown-stale-${f.d.id}-2`);
  assert.equal(again.status, "queued");
  assert.ok(again.text.includes("已 30 分钟没有新的活动记录"));
});

test("a sent start notice does not move lastContactAt and stays out of prompt context", async (t) => {
  const f = await receiptFixture(t);
  const before = f.runtime.project("p1").lastContactAt;
  assert.ok(Number.isFinite(before));
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const row = noticeRows(f)[0];
  assert.equal(row.status, "sent");
  assert.equal(f.runtime.project("p1").lastContactAt, before);
  await f.runtime.incoming("p1", {
    eventId: "e2",
    messageId: "m2",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "dm",
    text: "下一条",
  });
  const next = f.store.snapshot().deliveries.at(-1);
  // Ordinary turns no longer re-inject the untrusted history window (prompt
  // recovery): the earlier input stays in the ledger for the on-demand
  // history read, and the status notice stays out of the prompt either way.
  assert.ok(next.text.includes("下一条"), "this turn's content is delivered");
  assert.equal(next.text.includes("已开始处理这条消息"), false);
  assert.ok(
    f.store
      .snapshot()
      .messages.some(
        (m) => m.direction === "inbound" && m.text.includes("开始任务"),
      ),
    "the earlier input is retained in the ledger",
  );
  assert.ok(
    f.store
      .snapshot()
      .messages.some((m) => m.id === row.id && m.status === "sent"),
    "the sent notice row is retained in history",
  );
});

// F6: when the project moves to managed routing, the flush precheck cancels
// the queued status row before any claim or HTTP work. Ordinary rows keep
// their baseline outcome.
test("a queued status notice cancels at flush when the project moves to managed routing", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const row = noticeRows(f)[0];
  assert.equal(row.status, "queued");
  await f.store.transact((s) =>
    s.messages.push({
      id: "plain-1",
      projectId: "p1",
      direction: "outbound",
      kind: "text",
      purpose: "reply",
      replyTo: f.d.id,
      chatId: "dm",
      ownerId: "ou_owner",
      text: "普通回复",
      status: "queued",
      createdAt: f.now(),
    }),
  );
  await f.store.transact((s) => {
    s.managedAuthorityFence = { blockedProjectIds: ["p1"], allBlocked: false };
  });
  await f.runtime.flushMessagesNow({ projectId: "p1" });
  const after = noticeRows(f).find((m) => m.id === row.id);
  assert.equal(after.status, "cancelled");
  assert.equal(after.statusNotice.cancelReason, "managed");
  const plain = f.store.snapshot().messages.find((m) => m.id === "plain-1");
  assert.equal(plain.status, "queued", "ordinary rows are untouched");
  assert.equal(f.sent.length, 0);
});

// H2 (review R2): a hand-made / corrupted status-notice row that carries no
// statusNotice must not crash the global flush under the managed fence — the
// row still cancels and later outbound rows of other projects are processed.
test("a status row without statusNotice cancels at the managed fence without stalling the flush", async (t) => {
  const f = await awaitingFixture(t);
  // A second, non-fenced project with an ordinary outbound row behind the
  // hand-made row.
  await f.runtime.bind({
    id: "p2",
    name: "项目二",
    workspacePath: f.dir,
    worktreeId: "r::" + join(f.dir, "p2"),
    terminalHandle: "term2",
    harness: "codex",
    appId: "cli_2",
    appSecret: "secret-2",
    ownerId: "ou_owner",
    profile: "standard",
  });
  await f.store.transact((s) => s.messages.push(statusRow(f)));
  const baseline = f.sent.length;
  await f.store.transact((s) =>
    s.messages.push({
      id: "plain-p2",
      projectId: "p2",
      direction: "outbound",
      kind: "text",
      purpose: "reply",
      replyTo: f.d.id,
      chatId: "dm",
      ownerId: "ou_owner",
      text: "另一项目的普通出站行",
      status: "queued",
      ownerChat: true,
      createdAt: f.now(),
    }),
  );
  await f.store.transact((s) => {
    s.managedAuthorityFence = { blockedProjectIds: ["p1"], allBlocked: false };
  });
  // Production flushes globally; on the unfixed tree this throws TypeError.
  await f.runtime.flushMessagesNow();
  const hand = f.store.snapshot().messages.find((m) => m.id === "status-row-1");
  assert.equal(hand.status, "cancelled");
  const plainP2 = f.store.snapshot().messages.find((m) => m.id === "plain-p2");
  assert.equal(plainP2.status, "sent", "the later row is not stuck behind the fence");
  assert.ok(f.sent.length > baseline, "the later row reached the transport");
});

// F7: every cancel site labels the row with a reason from the fixed
// vocabulary (replied / expired / anchor / boot / condition / managed).
test("cancelled status notices carry a reason from the fixed vocabulary", async (t) => {
  // expired — the row outlived its TTL and the sync trip cancelled it.
  {
    const f = await readStartFixture(t);
    f.runtime.unreadyProjects.add("p1");
    f.advance(20000);
    f.runtime.native = { read: async () => idleSnapshot(f.dir) };
    await f.runtime.syncNative();
    f.advance(STATUS_NOTICE_LIMITS.startTtlMs + 1000);
    await f.runtime.syncNative();
    assert.equal(noticeRows(f)[0].status, "cancelled");
    assert.equal(noticeRows(f)[0].statusNotice.cancelReason, "expired");
  }
  // anchor — the row's recorded anchor no longer matches the proven session.
  {
    const f = await readStartFixture(t);
    f.runtime.unreadyProjects.add("p1");
    f.advance(20000);
    f.runtime.native = { read: async () => idleSnapshot(f.dir) };
    await f.runtime.syncNative();
    const row = noticeRows(f)[0];
    await f.store.transact((s) => {
      const notice = s.messages.find((m) => m.id === row.id).statusNotice;
      notice.sessionAnchor = {
        ...notice.sessionAnchor,
        transcriptPath: join(f.dir, "other.jsonl"),
      };
    });
    await f.runtime.syncNative();
    assert.equal(noticeRows(f)[0].status, "cancelled");
    assert.equal(noticeRows(f)[0].statusNotice.cancelReason, "anchor");
  }
  // replied — the delivery concluded, so it is no longer awaiting.
  {
    const f = await readStartFixture(t);
    f.runtime.unreadyProjects.add("p1");
    f.advance(20000);
    f.runtime.native = { read: async () => idleSnapshot(f.dir) };
    await f.runtime.syncNative();
    await f.store.transact((s) => {
      s.deliveries.find((x) => x.id === f.d.id).status = "completed";
    });
    await f.runtime.syncNative();
    assert.equal(noticeRows(f)[0].status, "cancelled");
    assert.equal(noticeRows(f)[0].statusNotice.cancelReason, "replied");
  }
  // condition — the native read went unavailable.
  {
    const f = await readStartFixture(t);
    f.runtime.unreadyProjects.add("p1");
    f.advance(20000);
    f.runtime.native = { read: async () => idleSnapshot(f.dir) };
    await f.runtime.syncNative();
    const row = noticeRows(f)[0];
    f.runtime.native = {
      read: async () => {
        throw new Error("原生读取失败");
      },
    };
    await f.runtime.syncNative();
    const after = noticeRows(f).find((m) => m.id === row.id);
    assert.equal(after.status, "cancelled");
    assert.equal(after.statusNotice.cancelReason, "condition");
  }
});

test("a row cancelled by a newer boot is labelled boot", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const first = noticeRows(f)[0];
  assert.equal(first.status, "queued");
  const r2 = await restartRuntime(f);
  f.store = r2.store; // reads must go through the new boot's store
  r2.runtime.unreadyProjects.add("p1");
  r2.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await r2.runtime.syncNative();
  const cancelled = noticeRows(f).find((m) => m.id === first.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.statusNotice.cancelReason, "boot");
});

// F9(b): a held row carries exactly the eight enqueue keys — extra
// bookkeeping that rides along on the persisted notice stops it holding.
test("a status-notice row stops holding when it carries extra bookkeeping keys", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const row = noticeRows(f)[0];
  assert.equal(row.status, "queued");
  await f.store.transact((s) => {
    s.messages.find((m) => m.id === row.id).statusNotice.traceId = "ride-along";
  });
  await f.runtime.syncNative();
  const after = noticeRows(f).find((m) => m.id === row.id);
  assert.equal(after.status, "cancelled");
  assert.equal(after.statusNotice.cancelReason, "condition");
});

// QB1: the flush precheck refuses a row whose recorded anchor was replaced
// wholesale with another valid-shaped anchor — the hold compares the row's
// anchor structurally against the currently proven session.
test("a queued notice whose recorded anchor was replaced cancels at flush", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const row = noticeRows(f)[0];
  assert.equal(row.status, "queued");
  await f.store.transact((s) => {
    s.messages.find((m) => m.id === row.id).statusNotice.sessionAnchor =
      sessionAnchor(f.dir, { worktreeId: "r::" + join(f.dir, "elsewhere") });
  });
  await f.runtime.flushMessagesNow({ projectId: "p1" });
  const after = noticeRows(f).find((m) => m.id === row.id);
  assert.equal(after.status, "cancelled");
  assert.equal(after.statusNotice.cancelReason, "anchor");
  assert.equal(f.sent.length, 0);
});

// QB2: the row's chatId must still equal its delivery's source chat.
test("a queued notice whose chatId no longer matches its delivery cancels at flush", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const row = noticeRows(f)[0];
  assert.equal(row.status, "queued");
  await f.store.transact((s) => {
    s.messages.find((m) => m.id === row.id).chatId = "another-chat";
  });
  await f.runtime.flushMessagesNow({ projectId: "p1" });
  const after = noticeRows(f).find((m) => m.id === row.id);
  assert.equal(after.status, "cancelled");
  assert.equal(after.statusNotice.cancelReason, "condition");
  assert.equal(f.sent.length, 0);
});

// PR-H: the per-(project, target, chat) start merge window is an upper
// bound — a second input inside 120 s shares the first notice; at exactly
// 120 s the window releases and the second input reports on its own.
test("a second input's start notice is merged inside the window and fires at its upper bound", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  await f.runtime.syncNative();
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  const firstCreated = rows[0].createdAt;
  await f.store.transact((s) => {
    const root = s.projects.find((x) => x.id === "p1");
    s.deliveries.push({
      id: "second-1",
      projectId: "p1",
      kind: "message",
      status: "input_accepted",
      text: "第二条",
      startedAt: f.now(),
      updatedAt: f.now(),
      source: { source: "feishu", chatType: "p2p", chatId: "dm", actorId: "ou_owner" },
      target: f.runtime.pinTarget(root),
      sessionAnchor: sessionAnchor(f.dir),
    });
  });
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence("第二条") }),
  };
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1, "no row before the start settles");
  f.advance(
    STATUS_NOTICE_LIMITS.startMergeMs - 1 - (f.now() - firstCreated),
  );
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1, "still merged inside the window");
  f.advance(1);
  await f.runtime.syncNative();
  const after = noticeRows(f);
  assert.equal(after.length, 2, "the window releases at its upper bound");
  assert.equal(after[1].statusNotice.deliveryId, "second-1");
  assert.equal(after[1].chatId, "dm");
});

// QC: the connected-gate is per project — one non-connected nativeStatus cancels
// every queued notice row of every delivery of that project at flush.
test("the connected nativeStatus gate cancels queued notices of every delivery of the project", async (t) => {
  const f = await awaitingFixture(t);
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  await f.runtime.syncNative();
  await f.store.transact((s) => {
    const root = s.projects.find((x) => x.id === "p1");
    s.deliveries.push({
      id: "second-1",
      projectId: "p1",
      kind: "message",
      status: "input_accepted",
      text: "第二条",
      startedAt: f.now(),
      updatedAt: f.now(),
      source: { source: "feishu", chatType: "p2p", chatId: "dm2", actorId: "ou_owner" },
      target: f.runtime.pinTarget(root),
      sessionAnchor: sessionAnchor(f.dir),
    });
  });
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence("第二条") }),
  };
  await f.runtime.syncNative();
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const rows = queuedNotices(f);
  assert.equal(rows.length, 2, "one start row per delivery, distinct chats");
  await f.store.transact((s) => {
    s.projects.find((x) => x.id === "p1").nativeStatus = "unavailable";
  });
  await f.runtime.flushMessagesNow({ projectId: "p1" });
  for (const row of noticeRows(f)) {
    assert.equal(row.status, "cancelled");
    assert.equal(row.statusNotice.cancelReason, "condition");
  }
  assert.equal(f.sent.length, 0);
});

// M21: a receipt is weaker evidence than a read — re-sending the delivery
// must not overwrite the recorded observation or demote its source.
test("a re-issued turn_started receipt never overwrites read evidence", async (t) => {
  const f = await readStartFixture(t);
  const before = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(before.turnStartSource, "read");
  const observedAt = before.turnStartedObservedAt;
  await f.store.transact((s) => {
    s.deliveries.find((x) => x.id === f.d.id).status = "queued";
  });
  f.runtime.orca.send = async () => {
    f.advance(5000);
    return { status: "turn_started" };
  };
  await f.runtime.flushNow({ projectId: "p1" });
  const after = f.store.snapshot().deliveries.find((x) => x.id === f.d.id);
  assert.equal(after.status, "turn_started");
  assert.equal(after.turnStartSource, "read");
  assert.equal(after.turnStartedObservedAt, observedAt);
  assert.equal(after.turnStartBoot, before.turnStartBoot);
});

test("currentTurn evidence shape is pinned", async (t) => {
  const f = await fixture(t);
  const base = { identity: "x", complete: true, pending: [], completions: [] };
  assert.equal(f.runtime.validateNative(base), base);
  assert.equal(f.runtime.validateNative({ ...base, currentTurn: null }).currentTurn, null);
  assert.equal(
    f.runtime.validateNative({ ...base, currentTurn: turnEvidence("t") })
      .currentTurn.userRowId,
    "u1",
  );
  assert.throws(
    () =>
      f.runtime.validateNative({
        ...base,
        currentTurn: { ...turnEvidence("t"), extra: 1 },
      }),
    /原生回合证据不可用/,
  );
  assert.throws(
    () =>
      f.runtime.validateNative({
        ...base,
        currentTurn: { ...turnEvidence("t"), cursor: undefined },
      }),
    /原生回合证据不可用/,
  );
  assert.throws(
    () => f.runtime.validateNative({ ...base, currentTurn: "working" }),
    /原生回合证据不可用/,
  );
});

// ---- Restart and composition (commit 4): the same store under a new boot.

// A second Runtime over the persisted store: fresh boot id, fresh
// statusLatest/statusActivity, its own Feishu transport, the shared clock.
async function restartRuntime(f) {
  const store = new Store(join(f.dir, "state.json"));
  await store.load();
  const sent = [];
  const prompts = [];
  const transport = {
    connect: async () => {},
    close: async () => {},
    sendText: async (data) => {
      sent.push(data);
      return { messageId: "om2-" + sent.length };
    },
    sendCard: async (data) => {
      sent.push(data);
      return { messageId: "om2-" + sent.length };
    },
    updateCard: async () => {},
  };
  const secrets = f.secrets;
  const runtime = new Runtime({
    store,
    secrets: {
      get: async (k) => secrets.get(k),
      set: async (k, v) => secrets.set(k, v),
    },
    orca: {
      send: async (p, text) => {
        prompts.push({ p, text });
        return { status: "input_accepted" };
      },
    },
    connectionFactory: () => transport,
    clock: f.now,
    cliPath: "/app/cli.mjs",
  });
  runtime.endpoint = "http://127.0.0.1:12345";
  // Startup order: load, then recover. No re-bind — the project already exists.
  await runtime.recover();
  return { runtime, store, sent, prompts };
}

// H1 structural pin: for the start kind a cancelled row can only be
// re-created inside the age window, so the row interval must stay below
// startMaxAgeMs − startStableMs or the re-create becomes unreachable.
test("start re-creation stays reachable: rowMinIntervalMs < startMaxAgeMs − startStableMs", () => {
  assert.ok(
    STATUS_NOTICE_LIMITS.rowMinIntervalMs <
      STATUS_NOTICE_LIMITS.startMaxAgeMs - STATUS_NOTICE_LIMITS.startStableMs,
  );
});

// H1 (a): a boot-cancelled start row re-fires exactly once once the row
// interval has passed, the read re-confirms the delivery, and the recorded
// evidence is still inside the age window; with the connection available the
// new row is actually sent.
test("a boot-cancelled start notice re-fires once inside the age window when the read re-confirms", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const first = noticeRows(f)[0];
  assert.equal(first.status, "queued");
  const r2 = await restartRuntime(f);
  f.store = r2.store; // reads must go through the new boot's store
  r2.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  f.advance(STATUS_NOTICE_LIMITS.rowMinIntervalMs);
  await r2.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].id, `status-start-${f.d.id}-2`);
  assert.equal(rows[1].statusNotice.kind, "start");
  assert.equal(rows[1].statusNotice.boot, r2.runtime.statusBoot);
  // The row joins after the flush pass snapshot; the next trip sends it —
  // recover() opens no connection, so give boot2 the fixture transport.
  r2.runtime.connections.set("p1", r2.runtime.connectionFactory());
  await r2.runtime.syncNative();
  const sent = noticeRows(f).find((m) => m.id === rows[1].id);
  assert.equal(sent.status, "sent");
  assert.equal(
    r2.sent.some((m) => m.text === sent.text),
    true,
    "the re-created notice is sent when the connection is available",
  );
  assert.equal(
    r2.sent.some((m) => m.text === first.text),
    false,
    "the cancelled first row is never re-sent",
  );
});

// H1 (b): inside the row interval the boot-cancelled start row stays silent.
test("a boot-cancelled start notice stays silent inside the row interval", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const first = noticeRows(f)[0];
  assert.equal(first.status, "queued");
  const r2 = await restartRuntime(f);
  f.store = r2.store;
  r2.runtime.unreadyProjects.add("p1");
  r2.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  f.advance(STATUS_NOTICE_LIMITS.rowMinIntervalMs - 1000);
  await r2.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, first.id);
  assert.equal(
    r2.sent.some((m) => m.statusNotice?.kind === "start"),
    false,
  );
});

// H1 (c): past the age window the boot-cancelled start row stays silent —
// the failure shape is silence, never a misreport.
test("a boot-cancelled start notice stays silent past the start age window", async (t) => {
  const f = await readStartFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const first = noticeRows(f)[0];
  assert.equal(first.status, "queued");
  const r2 = await restartRuntime(f);
  f.store = r2.store;
  r2.runtime.unreadyProjects.add("p1");
  r2.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  f.advance(STATUS_NOTICE_LIMITS.startMaxAgeMs + 1000);
  await r2.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, first.id);
  assert.equal(
    r2.sent.some((m) => m.text?.includes(STATUS_NOTICE_TAGS.executing)),
    false,
    "no start notice is misreported outside the age window",
  );
});

// H1 (d): a start row that was already sent is never re-created, at any
// interval — the permanent duplicate guard is the non-cancelled status, not
// the interval.
test("a sent start notice is never re-created regardless of the row interval", async (t) => {
  const f = await readStartFixture(t);
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const first = noticeRows(f)[0];
  assert.equal(first.status, "sent");
  f.runtime.native = {
    read: async () => nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) }),
  };
  f.advance(STATUS_NOTICE_LIMITS.rowMinIntervalMs);
  await f.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, first.id);
  assert.equal(
    f.sent.filter((m) => m.text?.includes(STATUS_NOTICE_TAGS.executing)).length,
    1,
    "the delivered notice is never duplicated",
  );
});

test("a receipt-only start stays silent across a restart", async (t) => {
  const f = await receiptFixture(t);
  f.runtime.unreadyProjects.add("p1");
  f.advance(20000);
  f.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await f.runtime.syncNative();
  const first = noticeRows(f)[0];
  assert.equal(first.status, "queued");
  const r2 = await restartRuntime(f);
  f.store = r2.store; // reads must go through the new boot's store
  r2.runtime.native = { read: async () => idleSnapshot(f.dir) };
  await r2.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "cancelled");
  assert.equal(
    r2.sent.some((m) => m.text === first.text),
    false,
    "a receipt from a dead boot never re-fires",
  );
});

test("a sent unknown-start notice is not re-created while conditions still hold", async (t) => {
  const f = await awaitingFixture(t);
  const nobody = () =>
    nativeSnapshot(f.dir, {
      turn: turnEvidence("别的会话正在执行的内容", { agentState: "done" }),
    });
  f.runtime.native = { read: nobody };
  f.advance(121000);
  await f.runtime.syncNative();
  const first = noticeRows(f)[0];
  assert.equal(first.status, "sent");
  const r2 = await restartRuntime(f);
  f.store = r2.store; // reads must go through the new boot's store
  r2.runtime.native = { read: nobody };
  await r2.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, first.id);
  assert.equal(rows[0].status, "sent");
  assert.equal(
    r2.sent.some((m) => m.text === first.text),
    false,
    "the delivered notice is never duplicated",
  );
});

test("the stale clock restarts with the boot and re-counts from the first re-read", async (t) => {
  const f = await readStartFixture(t);
  const working = () =>
    nativeSnapshot(f.dir, { turn: turnEvidence(f.prompt) });
  f.runtime.native = { read: working };
  f.advance(20000);
  await f.runtime.syncNative();
  f.advance(30 * 60_000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 2);
  const r2 = await restartRuntime(f);
  f.store = r2.store; // reads must go through the new boot's store
  r2.runtime.native = { read: working };
  await r2.runtime.syncNative();
  const activity = r2.runtime.statusActivity.get("p1:owner");
  assert.deepEqual(activity, { cursor: "cursor-1", changedAt: f.now() });
  r2.runtime.unreadyProjects.add("p1");
  f.advance(29 * 60_000);
  await r2.runtime.syncNative();
  assert.equal(
    noticeRows(f).filter((m) => m.statusNotice.kind === "unknown-stale").length,
    1,
    "no second stale notice within the fresh 30-minute count",
  );
  f.advance(60_000);
  await r2.runtime.syncNative();
  assert.equal(
    noticeRows(f).filter((m) => m.statusNotice.kind === "unknown-stale").length,
    1,
    "the delivered stale row still pins re-creation after the fresh count elapses",
  );
  assert.equal(
    r2.sent.some((m) => m.text.includes("没有新的活动记录")),
    false,
  );
});

test("a queued unknown-start notice cancels across boots and re-fires with the next sequence", async (t) => {
  const f = await awaitingFixture(t);
  const nobody = () =>
    nativeSnapshot(f.dir, {
      turn: turnEvidence("别的会话正在执行的内容", { agentState: "done" }),
    });
  f.runtime.native = { read: nobody };
  f.runtime.unreadyProjects.add("p1");
  f.advance(121000);
  await f.runtime.syncNative();
  const first = noticeRows(f)[0];
  assert.equal(first.status, "queued");
  // F8 re-pin: the re-create respects the rowMinIntervalMs interval, so the
  // restart lands past it and the next sequence still fires.
  f.advance(STATUS_NOTICE_LIMITS.rowMinIntervalMs);
  const r2 = await restartRuntime(f);
  f.store = r2.store; // reads must go through the new boot's store
  r2.runtime.unreadyProjects.add("p1");
  r2.runtime.native = { read: nobody };
  await r2.runtime.syncNative();
  const rows = noticeRows(f);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, "cancelled");
  assert.equal(rows[1].id, `status-unknown-start-${f.d.id}-2`);
  assert.equal(rows[1].status, "queued");
  assert.equal(rows[1].statusNotice.boot, r2.runtime.statusBoot);
  assert.equal(r2.sent.some((m) => m.text === first.text), false);
});

test("an unavailable native read after a restart cancels the boot's queued rows", async (t) => {
  const f = await awaitingFixture(t);
  // F8 re-pin: the cross-boot re-create needs the rowMinIntervalMs interval
  // to have elapsed, so the pre-restart clock advances past it. (Start rows
  // also re-create across boots once the interval has passed, but only inside
  // their age window — this test pins the unknown-start kind.)
  const nobody = () =>
    nativeSnapshot(f.dir, {
      turn: turnEvidence("别的会话正在执行的内容", { agentState: "done" }),
    });
  f.runtime.native = { read: nobody };
  f.runtime.unreadyProjects.add("p1");
  f.advance(121000);
  await f.runtime.syncNative();
  assert.equal(noticeRows(f).length, 1);
  f.advance(STATUS_NOTICE_LIMITS.rowMinIntervalMs);
  const r2 = await restartRuntime(f);
  f.store = r2.store; // reads must go through the new boot's store
  r2.runtime.unreadyProjects.add("p1");
  r2.runtime.native = {
    read: async () =>
      nativeSnapshot(f.dir, {
        turn: turnEvidence("别的会话正在执行的内容", { agentState: "done" }),
      }),
  };
  await r2.runtime.syncNative();
  const row = noticeRows(f).at(-1);
  assert.equal(row.statusNotice.boot, r2.runtime.statusBoot);
  assert.equal(row.status, "queued");
  r2.runtime.native = {
    read: async () => {
      throw new Error("原生读取失败");
    },
  };
  await r2.runtime.syncNative();
  assert.equal(
    f.store.snapshot().projects.find((x) => x.id === "p1").nativeStatus,
    "unavailable",
  );
  // snapshot() clones; re-read the row's status from the current store.
  const after = noticeRows(f).find((m) => m.id === row.id);
  assert.equal(after.status, "cancelled");
  assert.equal(
    r2.sent.some((m) => m.text === row.text),
    false,
    "the queued row cancels in silence",
  );
});

test("status notice copy is fixed, tagged and bounded", () => {
  const at = Date.UTC(2026, 10, 9, 12);
  assert.equal(stamp(at, "UTC"), "11/09 12:00");
  assert.equal(stamp(at, "Asia/Shanghai"), "11/09 20:00");
  const start = statusNoticeText("start", { observedAt: at, timezone: "UTC" });
  const unknownStart = statusNoticeText("unknown-start", {
    observedAt: at,
    timezone: "UTC",
  });
  const stale = statusNoticeText("unknown-stale", {
    observedAt: at,
    timezone: "UTC",
    minutes: 30,
  });
  assert.ok(start.includes("观测于 11/09 12:00 UTC"));
  assert.ok(start.includes(STATUS_NOTICE_TAGS.executing));
  assert.ok(unknownStart.includes("不会自动重发原问题"));
  assert.ok(unknownStart.includes(STATUS_NOTICE_TAGS.blocked));
  assert.ok(stale.includes("已 30 分钟没有新的活动记录"));
  assert.ok(stale.includes(STATUS_NOTICE_TAGS.blocked));
  for (const text of [start, unknownStart, stale])
    assert.ok(text.length <= STATUS_NOTICE_LIMITS.maxTextLength);
  assert.equal(STATUS_NOTICE_KIND, "status-notice");
});
