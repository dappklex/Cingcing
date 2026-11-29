import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";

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
  assert.equal(f.sent.some((m) => m.text === "完成了"), true);
});
