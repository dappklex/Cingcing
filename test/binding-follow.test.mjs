import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { OrcaAdapter } from "../src/orca.mjs";
import { parseFeishuWsControl } from "../src/feishu-ws-control.mjs";
import {
  BINDING_FOLLOW_LIMITS,
  BINDING_FOLLOW_ORDER,
  BINDING_FOLLOW_PREFERRED_ORDER,
  bindingFollowStableMs,
  debounceRecord,
  debounceReady,
  bindingFollowToken,
  bindingFollowNativeBinding,
  observeBinding,
  ownerLane,
  preSendBlock,
  forwardable,
  FORWARD_PREFIX,
  bindingFollowOptionId,
} from "../src/binding-follow.mjs";

const WORKSPACE = "/ws/core";
const WORKTREE_ID = "repo::/ws/core";

const project = (over = {}) => ({
  id: "p1",
  name: "项目一",
  workspacePath: WORKSPACE,
  worktreeId: WORKTREE_ID,
  terminalHandle: "term1",
  harness: "codex",
  bindingRevision: 3,
  ...over,
});

const terminal = (over = {}) => ({
  handle: "term2",
  worktreeId: WORKTREE_ID,
  worktreePath: WORKSPACE,
  agentIdentity: "codex",
  connected: true,
  writable: true,
  orphaned: false,
  executionHostId: "local",
  ptyId: "pty-2",
  incarnationId: "inc-2",
  title: "另一个",
  ...over,
});

const current = (over = {}) =>
  terminal({ handle: "term1", ptyId: "pty-1", incarnationId: "inc-1", ...over });

const observe = (p, rows, workerTerminals, options = {}) =>
  observeBinding(p, rows, workerTerminals ?? new Set(), options);

test("limits are the exact bounded constant object", () => {
  assert.deepEqual(BINDING_FOLLOW_LIMITS, {
    minObservations: 2,
    debounceMs: 10000,
    autoSameStableMs: 120000,
    minIntervalMs: 60000,
    maxAutoPerDay: 3,
    noticeIntervalMs: 86400000,
    cardExpiresHours: 24,
    unreachableAfterMs: 1800000,
    lineageMax: 5,
  });
  assert.equal(bindingFollowStableMs("auto-same"), 120000);
  assert.equal(bindingFollowStableMs("auto-inplace"), 10000);
  assert.equal(bindingFollowStableMs("card"), 10000);
  assert.equal(bindingFollowStableMs("none"), 10000);
});

test("T8 live binding stays healthy and never flips to another online agent", () => {
  const p = project();
  assert.deepEqual(observe(p, [current()], new Set()), { state: "healthy" });
  // Another candidate in the workspace never overrides a live owner.
  assert.deepEqual(
    observe(p, [current(), terminal({ handle: "term9" })], new Set()),
    { state: "healthy" },
  );
  // A flapping connection (connected:false) or an orphaned owner is not stale.
  assert.deepEqual(observe(p, [current({ connected: false })], new Set()), {
    state: "healthy",
  });
  assert.deepEqual(observe(p, [current({ orphaned: true })], new Set()), {
    state: "healthy",
  });
});

test("observation classifies S1 gone, S2 identity and session-unverified", () => {
  const p = project();
  // S1: the handle is gone entirely.
  const gone = observe(p, [terminal({ handle: "term2" })], new Set());
  assert.equal(gone.state, "stale");
  assert.equal(gone.kind, "S1");
  // S2: the handle is back but the identity changed.
  const flipped = observe(
    p,
    [current({ agentIdentity: "claude" })],
    new Set(),
  );
  assert.equal(flipped.state, "stale");
  assert.equal(flipped.kind, "S2");
  // Neither S1 nor S2: handle present, same identity, but not this workspace.
  assert.deepEqual(
    observe(p, [current({ worktreeId: "other" })], new Set()),
    { state: "session-unverified" },
  );
});

test("T11 candidate filter demands the whole predicate", () => {
  const p = project();
  for (const over of [
    { connected: false },
    { writable: false },
    { orphaned: true },
    { executionHostId: "remote-host" },
    { worktreePath: "/ws/other" },
    { worktreeId: "repo::/ws/other" },
    { agentIdentity: "pi" },
    { agentIdentity: "gemini" },
  ]) {
    const view = observe(p, [terminal(over)], new Set());
    assert.equal(view.state, "stale");
    assert.equal(view.mode, "none", `excluded: ${JSON.stringify(over)}`);
    assert.deepEqual(view.candidates, []);
  }
});

test("samePath compares after realpath normalization and falls back to strings", () => {
  const p = project();
  // Alias normalization: both paths resolve to the same real path.
  const realpath = (path) =>
    path === "/ws/core" || path === "/alias/core" ? "/real/core" : path;
  assert.equal(
    observe(
      p,
      [terminal({ worktreePath: "/alias/core" })],
      new Set(),
      { realpath },
    ).mode,
    "auto-same",
  );
  // Both sides failing realpath falls back to the literal comparison.
  const failing = () => {
    throw new Error("boom");
  };
  assert.equal(
    observe(p, [terminal({ worktreePath: "/ws/core" })], new Set(), {
      realpath: failing,
    }).mode,
    "auto-same",
  );
  assert.equal(
    observe(p, [terminal({ worktreePath: "/ws/other" })], new Set(), {
      realpath: failing,
    }).mode,
    "none",
  );
});

test("S2 with the flipped row fully qualified follows in place", () => {
  const p = project();
  const flipped = current({ agentIdentity: "claude" });
  const other = terminal({ handle: "term9", agentIdentity: "codex" });
  const view = observe(p, [flipped, other], new Set());
  assert.equal(view.kind, "S2");
  assert.equal(view.mode, "auto-inplace");
  assert.deepEqual(view.candidates, [
    {
      handle: "term1",
      agentIdentity: "claude",
      ptyId: "pty-1",
      incarnationId: "inc-1",
    },
  ]);
});

test("T2b S2 back to shell never falls through to auto-same", () => {
  const p = project();
  // The old handle returned as a plain shell; one unrelated codex exists.
  const shell = current({ agentIdentity: undefined });
  const other = terminal({ handle: "term9", agentIdentity: "codex" });
  const view = observe(p, [shell, other], new Set());
  assert.equal(view.kind, "S2");
  assert.equal(view.mode, "card");
  // The shell row is not an Agent session, so it is never a candidate.
  assert.deepEqual(
    view.candidates.map((t) => t.handle),
    ["term9"],
  );
});

test("S1 with exactly one same-kind candidate and no cross candidate is auto-same", () => {
  const p = project();
  const view = observe(p, [terminal({ handle: "term2" })], new Set());
  assert.equal(view.kind, "S1");
  assert.equal(view.mode, "auto-same");
  assert.deepEqual(view.candidates, [
    {
      handle: "term2",
      agentIdentity: "codex",
      ptyId: "pty-2",
      incarnationId: "inc-2",
    },
  ]);
});

test("S1 with a cross-kind candidate auto-follows it (auto-cross)", () => {
  const p = project();
  const view = observe(
    p,
    [terminal({ handle: "term3", agentIdentity: "claude" })],
    new Set(),
  );
  assert.equal(view.kind, "S1");
  assert.equal(view.mode, "auto-cross");
  assert.deepEqual(view.candidates.map((t) => t.handle), ["term3"]);
});

test("S1 with mixed candidates becomes auto-multi, master rows first then handle asc", () => {
  const p = project();
  const rows = [
    terminal({ handle: "term3", agentIdentity: "claude" }),
    terminal({ handle: "term2", agentIdentity: "codex" }),
  ];
  const view = observe(p, rows, new Set());
  assert.equal(view.kind, "S1");
  assert.equal(view.mode, "auto-multi");
  assert.deepEqual(view.candidates.map((t) => t.handle), ["term2", "term3"]);
});

test("T12 predicate part: orchestration workers are excluded and counted", () => {
  const p = project();
  const worker = terminal({ handle: "term2" });
  const view = observe(p, [worker], new Set(["term2"]));
  assert.equal(view.mode, "none");
  assert.equal(view.orchestrationOnly, 1);
  // A finished worker (not in the live set) is an ordinary candidate again.
  assert.equal(observe(p, [worker], new Set()).mode, "auto-same");
  // Two workers, both excluded.
  const two = [
    terminal({ handle: "term2" }),
    terminal({ handle: "term3", agentIdentity: "claude" }),
  ];
  const both = observe(p, two, new Set(["term2", "term3"]));
  assert.equal(both.mode, "none");
  assert.equal(both.orchestrationOnly, 2);
});

test("unavailable worker pages downgrade auto modes to a card of all candidates", () => {
  const p = project();
  const same = terminal({ handle: "term2" });
  const cross = terminal({ handle: "term3", agentIdentity: "claude" });
  const downgraded = observe(p, [same, cross], new Set(), {
    autoAllowed: false,
  });
  assert.equal(downgraded.mode, "card");
  assert.deepEqual(downgraded.candidates.map((t) => t.handle), [
    "term2",
    "term3",
  ]);
  const inplace = observe(
    p,
    [current({ agentIdentity: "claude" }), terminal({ handle: "term9" })],
    new Set(),
    { autoAllowed: false },
  );
  assert.equal(inplace.mode, "card");
  // "none" stays "none" under a degraded worker page.
  assert.equal(
    observe(p, [], new Set(), { autoAllowed: false }).mode,
    "none",
  );
});

test("T13 pure part: a legacy project without bindingRevision observes as revision 0", () => {
  const legacy = project({ bindingRevision: undefined });
  const explicit = project({ bindingRevision: 0 });
  const rows = [terminal({ handle: "term2" })];
  const a = observe(legacy, rows, new Set());
  const b = observe(explicit, rows, new Set());
  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(a.binding, b.binding);
  assert.equal(
    bindingFollowNativeBinding(legacy),
    bindingFollowNativeBinding(explicit),
  );
});

test("binding and fingerprint strings match the runtime serialization", () => {
  const p = project({ resetTargets: { owner: 42 } });
  const view = observe(p, [terminal({ handle: "term2" })], new Set());
  assert.equal(
    view.binding,
    JSON.stringify([
      "p1",
      WORKSPACE,
      WORKTREE_ID,
      "term1",
      "codex",
      3,
      42,
      null,
    ]),
  );
  assert.equal(
    view.fingerprint,
    JSON.stringify([
      [WORKSPACE, WORKTREE_ID, "term1", "codex"],
      3,
      "S1",
      "auto-same",
      [
        {
          handle: "term2",
          agentIdentity: "codex",
          ptyId: "pty-2",
          incarnationId: "inc-2",
        },
      ],
    ]),
  );
});

test("T7 pure part: debounce needs two same-fingerprint observations inside the window", () => {
  let entry = null;
  const fingerprint = "fp";
  entry = debounceRecord(entry, fingerprint, "auto-inplace", 0);
  assert.equal(debounceReady(entry, 0), false);
  assert.equal(debounceReady(entry, 9999), false);
  entry = debounceRecord(entry, fingerprint, "auto-inplace", 10000);
  assert.equal(entry.count, 2);
  assert.equal(entry.firstAt, 0);
  assert.equal(debounceReady(entry, 10000), true);
  assert.equal(debounceReady(entry, 9999), false);
  // A fingerprint change resets the count.
  entry = debounceRecord(entry, "fp2", "auto-inplace", 10001);
  assert.equal(entry.count, 1);
  assert.equal(debounceReady(entry, 100000), false);
});

test("T7 pure part: auto-same requires the long stable window", () => {
  let entry = null;
  entry = debounceRecord(entry, "fp", "auto-same", 0);
  entry = debounceRecord(entry, "fp", "auto-same", 10000);
  assert.equal(debounceReady(entry, 10000), false);
  assert.equal(debounceReady(entry, 119999), false);
  assert.equal(debounceReady(entry, 120000), true);
});

const ownerTarget = (over = {}) => ({
  id: "owner",
  label: "核心负责人",
  workspacePath: WORKSPACE,
  worktreeId: WORKTREE_ID,
  terminalHandle: "term1",
  harness: "codex",
  ...over,
});

const OLD = {
  terminalHandle: "term1",
  workspacePath: WORKSPACE,
  worktreeId: WORKTREE_ID,
  harness: "codex",
};

const delivery = (over = {}) => ({
  id: "d1",
  projectId: "p1",
  kind: "message",
  text: "内容",
  status: "queued",
  ...over,
});

test("T16 predicate part: submitted, revoked, reset and foreign-lane rows are never forwardable", () => {
  assert.equal(ownerLane(delivery(), OLD), true);
  assert.equal(ownerLane(delivery({ target: ownerTarget() }), OLD), true);
  assert.equal(
    ownerLane(
      delivery({ target: ownerTarget({ terminalHandle: "termX" }) }),
      OLD,
    ),
    false,
  );
  assert.equal(
    ownerLane(
      delivery({ target: { id: "t9", ...ownerTarget({ terminalHandle: "term9" }) } }),
      OLD,
    ),
    false,
  );
  assert.equal(forwardable(delivery(), OLD), true);

  const notForwardable = (over, why) =>
    assert.equal(forwardable(delivery(over), OLD), false, why);
  notForwardable({ status: "sending" }, "sending");
  notForwardable({ status: "input_accepted" }, "input_accepted");
  notForwardable({ status: "turn_started" }, "turn_started");
  notForwardable({ status: "uncertain" }, "uncertain");
  notForwardable({ requestId: "req-1" }, "requestId present");
  notForwardable(
    { status: "blocked", requestId: "req-2" },
    "blocked with receipt",
  );
  notForwardable(
    { status: "blocked", error: "agent_prompt_blocked" },
    "agent_prompt_blocked",
  );
  notForwardable(
    { status: "blocked", error: "terminal_handle_stale" },
    "terminal_handle_stale",
  );
  notForwardable(
    { status: "blocked", errorCode: "group_authorization_revoked" },
    "group_authorization_revoked",
  );
  notForwardable(
    { status: "blocked", contextReset: true },
    "contextReset",
  );
  notForwardable({ status: "blocked" }, "blocked without a pre-send proof");
  notForwardable(
    { status: "cancelled" },
    "cancelled",
  );
  notForwardable({ kind: "native-answer" }, "native-answer");
  notForwardable({ kind: "command" }, "command");
  notForwardable({ kind: "bootstrap" }, "bootstrap");
  notForwardable(
    { kind: "followup", reportDueAt: 123 },
    "scheduled report",
  );
  notForwardable({ reportFault: { code: "x" } }, "report fault");
});

test("T16b predicate part: pre-send blocks carry the submission proof and forward", () => {
  const forward = (over, why) =>
    assert.equal(forwardable(delivery(over), OLD), true, why);
  forward(
    {
      status: "blocked",
      errorCode: "terminal_binding_missing",
      startedAt: 12345,
    },
    "claimed-then-missing table",
  );
  forward(
    {
      kind: "decision",
      status: "blocked",
      errorCode: "terminal_binding_missing",
      startedAt: 12345,
    },
    "decision with startedAt",
  );
  forward(
    { status: "blocked", errorCode: "provider_session_changed" },
    "provider session changed before claim",
  );
  forward(
    { status: "blocked", error: "原始负责人会话已变化；未改发新会话。" },
    "owner lane moved, claimed-free",
  );
  forward(
    { status: "blocked", error: "无法确认负责人会话，未发送。" },
    "table or screen probe failed",
  );
  assert.equal(
    preSendBlock({ errorCode: "terminal_binding_missing" }),
    true,
  );
  assert.equal(preSendBlock({ error: "无法确认负责人会话，未发送。" }), true);
  assert.equal(
    preSendBlock({ errorCode: "x", error: "无法确认负责人会话，未发送。" }),
    false,
  );
});

test("forwardable keeps byte-exact spot checks for the pinned wire rows", () => {
  // An accepted:false blocked row carries a requestId and never forwards.
  assert.equal(
    forwardable(
      delivery({ status: "blocked", requestId: "req", errorCode: undefined }),
      OLD,
    ),
    false,
  );
  // A queued message without a target (owner lane default) forwards.
  assert.equal(forwardable(delivery({ target: undefined }), OLD), true);
});

// ---------------------------------------------------------------------------
// C2: runtime wiring — triggers, the follow transaction, notices, bootstrap.
// ---------------------------------------------------------------------------

async function bfFixture(t, { claudeRouting } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "bf-rt-"));
  execFileSync("git", ["init", "--quiet", dir]);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "state.json"));
  await store.load();
  const secrets = new Map();
  const sent = [];
  const calls = [];
  const prompts = [];
  const orca = {
    rows: [],
    workers: new Set(),
    autoAllowed: true,
    hook: null,
    // The hook inside the lane's own terminals() fetch — the I/O window
    // between the entry checks and the commit transaction.
    termHook: null,
    terminalsFail: false,
    // master-owner-follow: the project-authorized main workspace (null =
    // the adapter refuses to name one) and its terminal rows.
    mainWs: null,
    mainRows: [],
  };
  const transport = {
    connect: async () => {},
    close: async () => {},
    sendText: async (data) => {
      sent.push(data);
      return { messageId: "om-" + sent.length };
    },
    sendCard: async (data) => {
      sent.push(data);
      // The real Feishu create receipt names the chat the card landed in
      // (data.chat_id) alongside message_id — the decision records it.
      return { messageId: "om-" + sent.length, chatId: "oc-dm-owner" };
    },
    updateCard: async () => {},
  };
  let now = Date.UTC(2026, 10, 9, 4);
  let sendMode = "ok";
  const runtime = new Runtime({
    store,
    claudeRouting,
    secrets: {
      get: async (k) => secrets.get(k),
      set: async (k, v) => secrets.set(k, v),
    },
    orca: {
      send: async (p, text) => {
        calls.push("send");
        prompts.push(text);
        return sendMode === "ok"
          ? { status: "input_accepted" }
          : sendMode === "uncertain"
            ? { status: "uncertain", error: "无法确认消息是否提交。" }
            : {
                status: "blocked",
                errorCode: "terminal_binding_missing",
                error: "test missing",
              };
      },
      command: async () => {
        calls.push("command");
        return { status: "input_accepted" };
      },
      terminals: async (p) => {
        calls.push("terminals");
        if (orca.termHook) await orca.termHook("terminals");
        if (orca.terminalsFail) throw new Error("orca down");
        // The Master seat's rows are served for the main workspace only.
        if (orca.mainWs && p?.worktreeId === orca.mainWs.worktreeId)
          return orca.mainRows;
        return orca.rows;
      },
      authorizedMainWorkspace: async () => orca.mainWs,
      listWorkerTerminals: async () => {
        if (orca.hook) {
          const result = await orca.hook();
          calls.push("workers");
          return result;
        }
        calls.push("workers");
        return { workerTerminals: orca.workers, autoAllowed: orca.autoAllowed };
      },
    },
    connectionFactory: () => transport,
    clock: () => now,
    cliPath: "/app/cli.mjs",
    native: {
      read: async () => ({
        identity: "term1:pty1:provider1",
        complete: true,
        pending: [],
        completions: [],
      }),
    },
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
  sent.length = 0;
  calls.length = 0;
  return {
    runtime,
    store,
    dir,
    sent,
    calls,
    prompts,
    orca,
    advance: (ms) => {
      now += ms;
    },
    clock: () => now,
    setSendMode: (m) => {
      sendMode = m;
    },
  };
}

const rtRow = (f, handle, over = {}) => ({
  handle,
  worktreeId: "r::" + f.dir,
  worktreePath: f.dir,
  agentIdentity: "codex",
  connected: true,
  writable: true,
  orphaned: false,
  executionHostId: "local",
  ptyId: "pty-" + handle,
  incarnationId: "inc-" + handle,
  title: "候选 " + handle,
  ...over,
});
// master-owner-follow: a qualified business agent row in the project's
// authorized MAIN workspace (a different worktree than the bound one).
const rtMainRow = (f, handle, over = {}) =>
  rtRow(f, handle, {
    worktreeId: "r::" + f.dir + "-main",
    worktreePath: f.dir + "-main",
    title: "主工作区 " + handle,
    ...over,
  });
const rtMainWs = (f) => ({
  worktreeId: "r::" + f.dir + "-main",
  workspacePath: f.dir + "-main",
});
const rtOwner = (f, over = {}) => rtRow(f, "term1", { title: "核心", ...over });
const bfChatEvent = (messageId, text) => ({
  actorId: "ou_owner",
  messageId,
  chatId: "dm",
  chatType: "p2p",
  text,
});
const seedDeliveries = async (f, rows) =>
  f.store.transact((s) => {
    for (const row of rows)
      s.deliveries.push({ projectId: "p1", kind: "message", ...row });
  });
const project0 = (f) => f.store.snapshot().projects.find((x) => x.id === "p1");
const followedEvent = (f) =>
  f.store
    .snapshot()
    .events.filter((e) => e.kind === "binding-followed")
    .at(-1);

async function driveAutoFollow(f, { stableMs = 120_000, rows } = {}) {
  f.orca.rows = rows ?? [rtRow(f, "term2")];
  await f.runtime.syncNative();
  f.advance(stableMs);
  await f.runtime.syncNative();
}

const OLD_BINDING = (f) => ({
  terminalHandle: "term1",
  workspacePath: f.dir,
  worktreeId: "r::" + f.dir,
  harness: "codex",
});

test("C2 T1 trigger A blocked delivery leads the auto follow (S1 auto-same)", async (t) => {
  const f = await bfFixture(t);
  f.setSendMode("blocked");
  const id = await f.runtime.enqueue("p1", "你好", "message");
  await f.runtime.flushNow();
  const blocked = f.store
    .snapshot()
    .deliveries.find((d) => d.id === id);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.errorCode, "terminal_binding_missing");

  f.setSendMode("ok");
  f.orca.rows = [rtRow(f, "term2")];
  await f.runtime.syncNative();
  // A single observation never moves the binding.
  assert.equal(project0(f).terminalHandle, "term1");
  assert.deepEqual(f.calls, ["send", "terminals"]);
  f.advance(120_000);
  await f.runtime.syncNative();
  // The ready observation re-fetches terminals in its own lane before the
  // worker pages (spec §3.3/R2-05), so the wire order is t, t, t, workers.
  assert.deepEqual(f.calls.slice(1, 5), [
    "terminals",
    "terminals",
    "terminals",
    "workers",
  ]);

  const p = project0(f);
  assert.equal(p.terminalHandle, "term2");
  assert.equal(p.harness, "codex");
  assert.equal(p.bindingRevision, 1);
  assert.equal(typeof p.bindingChangedAt, "number");
  assert.deepEqual(p.bindingFollow.token, {
    handle: "term2",
    agentIdentity: "codex",
    ptyId: "pty-term2",
    incarnationId: "inc-term2",
  });
  assert.equal(p.bindingFollow.trigger, "auto");
  assert.equal(p.bindingFollow.mode, "auto-same");
  assert.deepEqual(p.bindingLineage, [
    {
      terminalHandle: "term1",
      workspacePath: f.dir,
      worktreeId: "r::" + f.dir,
      harness: "codex",
      revision: 0,
      followedAt: p.bindingChangedAt,
    },
  ]);

  const saved = f.store.snapshot();
  const event = followedEvent(f);
  assert.equal(event.from.terminalHandle, "term1");
  assert.equal(event.to.terminalHandle, "term2");
  assert.equal(event.reason, "S1");
  assert.equal(event.mode, "auto-same");
  assert.equal(event.trigger, "auto");
  assert.equal(event.automatic, true);
  assert.equal(event.changed, true);
  assert.equal(event.forwarded, 1);
  assert.deepEqual(event.held, { submitted: 0, revoked: 0, reset: 0, other: 0 });
  assert.equal(event.bootstrap, "queued");

  const forward = saved.deliveries.find((d) => d.id === id);
  // The commit's own flush delivers the forward in this fixture (send ok).
  assert.equal(forward.status, "input_accepted");
  assert.equal(forward.errorCode, undefined);
  assert.equal(forward.error, undefined);
  assert.ok(forward.text.startsWith(FORWARD_PREFIX));
  assert.deepEqual(forward.followedFrom, {
    terminalHandle: "term1",
    harness: "codex",
    bindingRevision: 0,
    at: p.bindingChangedAt,
    eventId: event.id,
  });
  const bootstrap = saved.deliveries.find((d) => d.kind === "bootstrap");
  assert.ok(
    saved.deliveries.indexOf(bootstrap) < saved.deliveries.indexOf(forward),
  );
  // The commit's own flush settled the bootstrap already, so the settle
  // marker is consumed (T22 pins the pre-flush marker shape).
  assert.equal(p.bootstrapStatus, "delivered");
  assert.equal(p.bindingFollowBootstrap, undefined);

  // The bootstrap reached the terminal before the forwarded message
  // (prompts[0] is the earlier blocked attempt of the seeded row).
  const bootstrapAt = f.prompts.findIndex((t) =>
    t.includes("你已成为项目负责人"),
  );
  const forwardAt = f.prompts.findIndex((t) => t.startsWith(FORWARD_PREFIX));
  assert.ok(bootstrapAt >= 0 && forwardAt > bootstrapAt);

  assert.equal(f.sent.length, 1);
  assert.equal(
    f.sent[0].text,
    "负责人会话已更换，已自动接上新的 Codex 会话。" +
      "已转交 1 条此前未提交的消息。" +
      "已请新负责人汇报现状（已排队）。" +
      "如非你本意：回复 /rebind 或在插件面板改回。\n\n【执行中】",
  );
});

test("C2 T2 S2 flip follows in place and /clear reaches the new harness", async (t) => {
  const f = await bfFixture(t);
  const commands = [];
  f.runtime.orca.command = async (p, text) => {
    commands.push({ harness: p.harness, text });
    return { status: "input_accepted" };
  };
  await driveAutoFollow(f, {
    stableMs: 10_000,
    rows: [
      rtOwner(f, {
        agentIdentity: "claude",
        ptyId: "pty-1",
        incarnationId: "inc-9",
        title: "现在是 Claude",
      }),
    ],
  });
  const p = project0(f);
  assert.equal(p.terminalHandle, "term1");
  assert.equal(p.harness, "claude");
  assert.equal(p.bindingRevision, 1);
  const event = followedEvent(f);
  assert.equal(event.reason, "S2");
  assert.equal(event.mode, "auto-inplace");
  assert.equal(event.to.terminalHandle, "term1");
  assert.equal(event.to.harness, "claude");

  const reply = await f.runtime.incoming(
    "p1",
    { ...bfChatEvent("cmd-1", "/clear"), mentionedBot: true },
  );
  assert.equal(reply.status, "received");
  assert.deepEqual(commands, [{ harness: "claude", text: "/clear" }]);
});

test("C2 T2b S2 back to shell opens a card, never auto-same", async (t) => {
  const f = await bfFixture(t);
  await driveAutoFollow(f, {
    stableMs: 10_000,
    rows: [rtOwner(f, { agentIdentity: undefined, title: "shell" }), rtRow(f, "term9")],
  });
  const p = project0(f);
  assert.equal(p.terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  const decision = f.store
    .snapshot()
    .decisions.find((d) => d.kind === "binding-follow");
  assert.equal(decision.status, "pending");
  assert.equal(decision.title, "选择新的负责人");
  assert.deepEqual(decision.candidates, [
    {
      handle: "term9",
      agentIdentity: "codex",
      ptyId: "pty-term9",
      incarnationId: "inc-term9",
    },
  ]);
  assert.equal(
    decision.context,
    "项目一 原负责人会话（Codex）已失效。工作区里有 1 个在线 Agent，" +
      "请选择接手的那一个；选择前不会切换，发给项目的消息会保留。",
  );
  assert.deepEqual(
    decision.options.map((o) => [o.id, o.label]),
    [
      [bindingFollowOptionId("term9"), "Codex · 候选 term9"],
      ["none", "都不是，先不切换"],
    ],
  );
  assert.ok(f.sent.some((entry) => entry.card));
});

test("C2 T5 trigger B eligibility works off nativeStatus unavailable alone", async (t) => {
  const f = await bfFixture(t);
  await f.store.transact((s) => {
    s.projects[0].nativeStatus = "unavailable";
  });
  await driveAutoFollow(f);
  assert.equal(project0(f).terminalHandle, "term2");
  assert.equal(project0(f).bindingRevision, 1);
});

test("C2 T6 owner recovery clears the observation and restarts the count", async (t) => {
  const f = await bfFixture(t);
  f.orca.rows = [rtRow(f, "term2")];
  await f.runtime.syncNative();
  f.orca.rows = [rtOwner(f)];
  f.advance(10_000);
  await f.runtime.syncNative();
  assert.equal(project0(f).terminalHandle, "term1");
  assert.deepEqual(f.sent, []);
  assert.equal(followedEvent(f), undefined);
  // The count restarted: one more stale observation is not enough.
  f.orca.rows = [rtRow(f, "term2")];
  await f.runtime.syncNative();
  f.advance(120_000);
  assert.equal(project0(f).terminalHandle, "term1");
  await f.runtime.syncNative();
  assert.equal(project0(f).terminalHandle, "term2");
});

test("C2 T12a orchestration-only workspace: sentence, fetch order, dedup", async (t) => {
  const f = await bfFixture(t);
  f.orca.rows = [rtRow(f, "term2")];
  f.orca.workers = new Set(["term2"]);
  await f.runtime.syncNative();
  // The observe phase saw an auto-same candidate, so §3.3 demands the
  // auto-same stability window before the lane may run.
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.equal(followedEvent(f), undefined);
  assert.deepEqual(f.calls.slice(0, 4), [
    "terminals",
    "terminals",
    "terminals",
    "workers",
  ]);
  assert.equal(f.sent.length, 1);
  assert.equal(
    f.sent[0].text,
    "项目一 的负责人会话已失效（原 Codex 会话不在了），工作区里没有其它可用的 Agent。" +
      "任选其一：① 在这个工作区启动一个 Agent，启动后它会自动接上（同类）或给你一张确认卡片（跨类）" +
      "——命令：`orca agent launch --agent claude --worktree path:" +
      f.dir +
      " --surface terminal`；" +
      "② 在 Orca 的 Cingcing 插件面板里重新绑定。" +
      "在此期间发给项目的消息会保留，不会提交给别的会话。" +
      "工作区里现有的 Agent 终端都属于编排任务，不作为负责人候选。\n\n【等待决策】",
  );
  assert.equal(project0(f).bindingFollowNoticeAt.none, f.clock());
  // The notice is deduped for a day.
  f.advance(3600_000);
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
});

test("C2 T12b worker pages unavailable or failing downgrade auto modes to a card", async (t) => {
  {
    const f = await bfFixture(t);
    f.orca.rows = [rtRow(f, "term2")];
    f.orca.autoAllowed = false;
    await f.runtime.syncNative();
    f.advance(120_000);
    await f.runtime.syncNative();
    assert.equal(followedEvent(f), undefined);
    const decision = f.store
      .snapshot()
      .decisions.find((d) => d.kind === "binding-follow");
    assert.equal(decision.status, "pending");
    assert.deepEqual(
      decision.candidates.map((c) => c.handle),
      ["term2"],
    );
  }
  {
    const f = await bfFixture(t);
    f.orca.rows = [rtRow(f, "term2")];
    f.orca.hook = async () => {
      throw new Error("worker pages down");
    };
    await f.runtime.syncNative();
    f.advance(120_000);
    await f.runtime.syncNative();
    assert.equal(followedEvent(f), undefined);
    const decision = f.store
      .snapshot()
      .decisions.find((d) => d.kind === "binding-follow");
    assert.equal(decision.status, "pending");
  }
});

test("C2 T12c worker pages are fetched fresh every round, never cached", async (t) => {
  const f = await bfFixture(t);
  f.orca.rows = [rtRow(f, "term2")];
  f.orca.workers = new Set(["term2"]);
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  // Round 1: the only terminal is an orchestration worker → the none
  // notice, no follow.
  assert.equal(followedEvent(f), undefined);
  assert.equal(f.sent.length, 1);
  // Round 2: term2 has left the orchestration list. R2-05 demands the
  // worker page be refetched in-lane, so term2 is now a lone same-kind
  // candidate and the auto-same follow commits.
  f.orca.workers = new Set();
  f.advance(120_000);
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.notEqual(followedEvent(f), undefined);
});

test("C2 T12d the real worker-list contract: an orchestration terminal on page 2 never follows", async (t) => {
  const f = await bfFixture(t);
  // The actual OrcaAdapter.listWorkerTerminals with only the CLI layer
  // faked: page 1 (scope all) carries no live workers and hands the
  // nextCursor to page 2, where the lone same-kind candidate sits as a
  // real-shaped orchestration worker row.
  const seen = [];
  const adapter = new OrcaAdapter({
    run: async (_exe, args) => {
      seen.push(args);
      return {
        stdout: JSON.stringify(
          args.includes("--cursor")
            ? {
                ok: true,
                result: {
                  workers: [
                    {
                      dispatchId: "ctx_w",
                      taskId: "task_w",
                      state: "ready",
                      outcome: null,
                      liveness: "live",
                      agent: "codex",
                      terminal: "term2",
                      terminalState: "retained",
                      workspace: { path: f.dir },
                      host: "local",
                    },
                  ],
                  scope: { source: "all" },
                  nextCursor: null,
                  warnings: [],
                },
              }
            : {
                ok: true,
                result: {
                  workers: [],
                  scope: { source: "all" },
                  nextCursor: "page-2",
                  warnings: ["Showing 100 of 101 Dispatches, newest first"],
                },
              },
        ),
      };
    },
  });
  f.runtime.orca.listWorkerTerminals = adapter.listWorkerTerminals.bind(adapter);
  f.orca.rows = [rtRow(f, "term2")]; // S1: owner term1 gone; lone same-kind = the worker on page 2
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  // The lane's own fetch (R2-05) walked both pages of the real shape.
  assert.equal(seen.length, 2);
  assert.ok(seen[0].includes("worker-list"));
  assert.deepEqual(
    seen[1].slice(seen[1].indexOf("--cursor"), seen[1].indexOf("--cursor") + 2),
    ["--cursor", "page-2"],
  );
  // I11: the orchestration worker is never auto-followed as the owner.
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  // No successor bootstrap was ever queued: the only bootstrap delivery is
  // the one bind() itself sent to the original owner (term1).
  assert.equal(
    f.store.snapshot().deliveries.filter((d) => d.kind === "bootstrap").length,
    1,
  );
  // The owner gets the truthful none notice instead (all scope → the
  // orchestration sentence; auto modes still allowed).
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0].text.includes("都属于编排任务，不作为负责人候选。"));
  assert.ok(f.sent[0].text.endsWith("\n\n【等待决策】"));
});

test("C2 T13 a legacy project without bindingRevision follows with revision 1", async (t) => {
  const f = await bfFixture(t);
  await f.store.transact((s) => {
    delete s.projects[0].bindingRevision;
  });
  await driveAutoFollow(f);
  const p = project0(f);
  assert.equal(p.terminalHandle, "term2");
  assert.equal(p.bindingRevision, 1);
});

async function driveCardFixture(t) {
  const f = await bfFixture(t);
  // These tests pin the CARD flows. Since master-owner-follow a live pool of
  // qualified candidates auto-follows (auto-multi), so the card path here is
  // driven through the declared degradation: an unprovable worker scope
  // (autoAllowed=false) downgrades every auto mode to a card of all
  // candidates — the historical semantic these tests were written against.
  f.orca.autoAllowed = false;
  f.orca.rows = [
    rtRow(f, "term2", { agentIdentity: "claude", title: "Claude 接手" }),
    rtRow(f, "term3"),
  ];
  await f.runtime.syncNative();
  // The sweep's optimistic observation (no worker pages) reads this pool as
  // auto-multi, so the entry earns the 120 s auto window before the lane's
  // degraded card may fire (the same shape T12b pins for auto-same).
  f.advance(120_000);
  await f.runtime.syncNative();
  const decision = f.store
    .snapshot()
    .decisions.find((d) => d.kind === "binding-follow");
  return { f, decision };
}

test("C2 T10 a card click commits the follow", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  const result = await f.runtime.card("p1", {
    eventId: "card-callback",
    actorId: "ou_owner",
    chatId: "oc-dm-owner",
    messageId: decision.messageId,
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: decision.version,
      choice: bindingFollowOptionId("term2"),
    },
  });
  assert.equal(result.status, "applied");
  const p = project0(f);
  assert.equal(p.terminalHandle, "term2");
  assert.equal(p.harness, "claude");
  assert.equal(p.bindingRevision, 1);
  const saved = f.store.snapshot();
  const resolved = saved.decisions.find((d) => d.id === decision.id);
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.choice, bindingFollowOptionId("term2"));
  assert.equal(resolved.resolvedBy, "ou_owner");
  assert.equal(resolved.resolvedAt, f.clock());
  const event = followedEvent(f);
  assert.equal(event.trigger, "card");
  assert.equal(event.automatic, false);
  assert.equal(event.mode, "card");
  assert.equal(event.forwarded, 0);
  assert.deepEqual(event.held, { submitted: 0, revoked: 0, reset: 0, other: 0 });
  assert.ok(f.prompts[0].includes("你已成为项目负责人"));
  // The card message plus the follow notice rode the wire.
  assert.equal(f.sent.length, 2);
  assert.ok(f.sent.at(-1).text.includes("已跟随交接"));
  assert.ok(f.sent.at(-1).text.endsWith("\n\n【执行中】"));
});

test("C2 T10b 「都不是」 cancels the card and sends the none notice", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  const result = await f.runtime.card("p1", {
    eventId: "card-none",
    actorId: "ou_owner",
    chatId: "oc-dm-owner",
    messageId: decision.messageId,
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: decision.version,
      choice: "none",
    },
  });
  assert.equal(result.status, "cancelled");
  const saved = f.store.snapshot();
  assert.equal(
    saved.decisions.find((d) => d.id === decision.id).status,
    "cancelled",
  );
  assert.equal(followedEvent(f), undefined);
  assert.equal(project0(f).bindingFollowNoticeAt.none, f.clock());
  // The card message plus the none notice rode the wire.
  assert.equal(f.sent.length, 2);
  assert.ok(f.sent.at(-1).text.includes("工作区里没有其它可用的 Agent"));
  assert.ok(f.sent.at(-1).text.endsWith("\n\n【等待决策】"));
});

// R3 (integrated-candidate ruling): a 「都不是」 click on a RETIRED copy is
// verified inside the write transaction against the clicked card's own
// pending state and identity — it must refuse zero-write: the newer pending
// card stays operable, no none-notice fires, and the reporter answers the
// stale click with the invalidated copy. A click on the still-pending card
// keeps working (that card cancelled + notice).
test("R3 a retired copy's 「都不是」 refuses zero-write and never touches a newer card", async (t) => {
  const { f, decision: first } = await driveCardFixture(t);
  // The observed set changes entirely: the first card's premise (term2/term3)
  // is gone, so the sweep retires it and the lane issues a fresh card (term4)
  // once the new observation's stability window elapses (the sweep reads the
  // lone pool optimistically as auto-cross → 120 s).
  f.orca.rows = [
    rtRow(f, "term4", { agentIdentity: "claude", title: "Claude 接手" }),
  ];
  f.advance(120_000);
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const saved = f.store.snapshot();
  const second = saved.decisions.find(
    (d) => d.kind === "binding-follow" && d.status === "pending",
  );
  assert.ok(second, "a fresh pending card was issued");
  assert.notEqual(second.id, first.id);
  assert.equal(
    saved.decisions.find((d) => d.id === first.id).status,
    "cancelled",
  );
  f.sent.length = 0;
  const before = structuredClone(saved.projects);
  // 「都不是」 clicked on the RETIRED copy.
  const result = await bfClick(f, first, "none");
  assert.equal(result.status, "superseded");
  assert.equal(result.reason, "card");
  const after = f.store.snapshot();
  // The newer card stays operable; only business-neutral state moved.
  assert.equal(
    after.decisions.find((d) => d.id === second.id).status,
    "pending",
  );
  assert.deepEqual(after.projects, before);
  // No none-notice, no business writes.
  assert.equal(project0(f).bindingFollowNoticeAt?.none, undefined);
  assert.equal(followedEvent(f), undefined);
  // The reporter answers the stale click with the invalidated copy alone.
  assert.equal(f.sent.length, 1);
  assert.equal(
    f.sent[0].text,
    "这张卡片已失效，本次点击未执行。请以项目中的最新记录为准。\n\n【IDLE】",
  );
  // A 「都不是」 on the still-pending card keeps working.
  const valid = await bfClick(f, second, "none");
  assert.equal(valid.status, "cancelled");
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === second.id).status,
    "cancelled",
  );
  assert.equal(project0(f).bindingFollowNoticeAt.none, f.clock());
});

test("C2 T14 a card click after owner recovery is superseded with the recovery sentence", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  f.orca.rows = [rtOwner(f)];
  const result = await f.runtime.card("p1", {
    eventId: "card-late",
    actorId: "ou_owner",
    chatId: "oc-dm-owner",
    messageId: decision.messageId,
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: decision.version,
      choice: bindingFollowOptionId("term2"),
    },
  });
  assert.equal(result.status, "superseded");
  assert.equal(followedEvent(f), undefined);
  assert.equal(project0(f).terminalHandle, "term1");
  const saved = f.store.snapshot();
  assert.notEqual(
    saved.decisions.find((d) => d.id === decision.id).status,
    "pending",
  );
  assert.ok(
    f.sent.some((entry) =>
      (entry.text ?? "").includes("原负责人会话已恢复，未切换。【IDLE】"),
    ),
  );
});

test("C2 T15 the none notice has exact copy and is deduped for a day", async (t) => {
  {
    const f = await bfFixture(t);
    f.orca.rows = [];
    await f.runtime.syncNative();
    f.advance(10_000);
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    assert.equal(
      f.sent[0].text,
      "项目一 的负责人会话已失效（原 Codex 会话不在了），工作区里没有其它可用的 Agent。" +
        "任选其一：① 在这个工作区启动一个 Agent，启动后它会自动接上（同类）或给你一张确认卡片（跨类）" +
        "——命令：`orca agent launch --agent claude --worktree path:" +
        f.dir +
        " --surface terminal`；" +
        "② 在 Orca 的 Cingcing 插件面板里重新绑定。" +
        "在此期间发给项目的消息会保留，不会提交给别的会话。\n\n【等待决策】",
    );
    f.advance(3600_000);
    await f.runtime.syncNative();
    f.advance(10_000);
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
  }
  {
    const f = await bfFixture(t);
    f.orca.rows = [rtOwner(f, { agentIdentity: undefined, title: "shell" })];
    await f.runtime.syncNative();
    f.advance(10_000);
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    assert.ok(
      f.sent[0].text.includes("（终端还在，但已不是 Agent 会话），"),
    );
  }
});

const BACKLOG_ROWS = (over = {}) => [
  { id: "q1", text: "排队一条", status: "queued", ...over },
  {
    id: "b1",
    text: "收到过提示",
    status: "blocked",
    errorCode: "terminal_binding_missing",
    failureNoticeSent: true,
  },
  { id: "s1", text: "提交中", status: "sending" },
  { id: "c1", text: "已取消", status: "cancelled" },
  { id: "r1", text: "重置过", status: "blocked", contextReset: true },
  { id: "o1", text: "其它", status: "blocked", error: "agent_prompt_blocked" },
];

test("C2 T16 forwarded rows are re-pinned and held rows stay byte-identical", async (t) => {
  const f = await bfFixture(t);
  await seedDeliveries(f, [
    ...BACKLOG_ROWS(),
    {
      id: "f1",
      text: "别人的",
      status: "queued",
      target: {
        id: "t9",
        label: "别人",
        workspacePath: f.dir,
        worktreeId: "r::" + f.dir,
        terminalHandle: "term9",
        harness: "codex",
      },
    },
  ]);
  const before = structuredClone(f.store.snapshot().deliveries);
  // Inspect the committed re-pin shape, not the follow-up delivery.
  f.runtime.flushNow = async () => {};
  await driveAutoFollow(f);
  const saved = f.store.snapshot();
  const event = followedEvent(f);
  assert.equal(event.forwarded, 2);
  assert.deepEqual(event.held, { submitted: 1, revoked: 1, reset: 1, other: 1 });
  const forward = saved.deliveries.find((d) => d.id === "q1");
  assert.equal(forward.text, FORWARD_PREFIX + "排队一条");
  assert.deepEqual(forward.target, {
    id: "owner",
    label: "核心负责人",
    workspacePath: f.dir,
    worktreeId: "r::" + f.dir,
    terminalHandle: "term2",
    harness: "codex",
  });
  for (const key of [
    "sessionAnchor",
    "error",
    "errorCode",
    "failureNoticeSent",
    "startedAt",
  ])
    assert.equal(forward[key], undefined, key);
  const proof = saved.deliveries.find((d) => d.id === "b1");
  assert.equal(proof.status, "queued");
  assert.equal(proof.text, FORWARD_PREFIX + "收到过提示");
  assert.equal(proof.failureNoticeSent, undefined);
  for (const id of ["s1", "c1", "r1", "o1", "f1"]) {
    assert.deepEqual(
      saved.deliveries.find((d) => d.id === id),
      before.find((d) => d.id === id),
      id,
    );
  }
  delete f.runtime.flushNow;
  await f.runtime.flushNow();
});

test("C2 T16b blocked rows with pre-send proof forward through the commit", async (t) => {
  const f = await bfFixture(t);
  await seedDeliveries(f, [
    {
      id: "m1",
      text: "查表失败",
      status: "blocked",
      errorCode: "terminal_binding_missing",
      startedAt: 12345,
    },
    {
      id: "m2",
      text: "provider",
      status: "blocked",
      errorCode: "provider_session_changed",
    },
    {
      id: "m3",
      text: "车道变话",
      status: "blocked",
      error: "原始负责人会话已变化；未改发新会话。",
    },
  ]);
  // Inspect the committed re-pin shape, not the follow-up delivery.
  f.runtime.flushNow = async () => {};
  await driveAutoFollow(f);
  const saved = f.store.snapshot();
  assert.equal(followedEvent(f).forwarded, 3);
  for (const id of ["m1", "m2", "m3"]) {
    const row = saved.deliveries.find((d) => d.id === id);
    assert.equal(row.status, "queued", id);
    assert.ok(row.text.startsWith(FORWARD_PREFIX), id);
  }
  delete f.runtime.flushNow;
  await f.runtime.flushNow();
});

test("C2 T16c a row claimed mid-flight is not forwarded", async (t) => {
  const f = await bfFixture(t);
  await seedDeliveries(f, BACKLOG_ROWS());
  let claimed;
  f.orca.hook = async () => {
    await f.store.transact((s) => {
      s.deliveries.find((d) => d.id === "q1").status = "sending";
    });
    claimed = structuredClone(f.store.snapshot().deliveries.find((d) => d.id === "q1"));
    return { workerTerminals: new Set(), autoAllowed: true };
  };
  await driveAutoFollow(f);
  const saved = f.store.snapshot();
  const event = followedEvent(f);
  assert.equal(event.forwarded, 1); // only the pre-send proof row b1
  assert.equal(event.held.submitted, 2); // q1 claimed mid-flight + s1
  const row = saved.deliveries.find((d) => d.id === "q1");
  assert.deepEqual(row, claimed);
  assert.ok(
    f.sent[0].text.includes("另有 2 条已提交或结果不明，未转交，如需处理请重发。"),
  );
});

test("C2 T18a the 60s interval refuses any entry with zero writes", async (t) => {
  const f = await bfFixture(t);
  await driveAutoFollow(f);
  f.orca.rows = [rtRow(f, "term3")];
  f.advance(1000);
  const before = structuredClone(f.store.snapshot());
  const refused = await f.runtime.resolveBindingFollow("p1", {
    trigger: "command",
  });
  assert.deepEqual(refused, { status: "refused", code: "interval" });
  assert.deepEqual(f.store.snapshot(), before);
  assert.equal(f.sent.length, 1); // only the first follow's notice
  f.advance(60_000);
  const ok = await f.runtime.resolveBindingFollow("p1", {
    trigger: "command",
  });
  assert.equal(ok.status, "followed");
  assert.equal(project0(f).terminalHandle, "term3");
  assert.equal(project0(f).bindingRevision, 2);
  assert.equal(project0(f).bindingLineage.length, 2);
});

test("C2 T18b quota stops automatic follows after three events and notices once", async (t) => {
  const f = await bfFixture(t);
  await f.store.transact((s) => {
    for (let i = 0; i < 3; i++)
      s.events.push({
        id: "qf" + i,
        projectId: "p1",
        kind: "binding-followed",
        automatic: true,
        createdAt: f.clock() - 3600_000,
      });
  });
  await driveAutoFollow(f);
  assert.equal(project0(f).terminalHandle, "term1");
  // The seeded qf0..qf2 rows are themselves binding-followed events; the
  // refusal must not have added a fourth.
  assert.equal(
    f.store.snapshot().events.filter((e) => e.kind === "binding-followed")
      .length,
    3,
  );
  assert.equal(f.sent.length, 1);
  assert.equal(
    f.sent[0].text,
    "负责人会话 24 小时内已自动跟随 3 次，已停止自动跟随。" +
      "请回复 /rebind 或在插件面板选择接手的会话；" +
      "在此之前发给项目的消息会保留，不会提交给别的会话。\n\n【等待决策】",
  );
  assert.equal(project0(f).bindingFollowNoticeAt.quota, f.clock());
  f.advance(120_000);
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
});

test("C2 T19 binding drift mid-lane is a zero-write superseded (CAS)", async (t) => {
  const f = await bfFixture(t);
  f.orca.rows = [rtRow(f, "term2")];
  await f.runtime.syncNative();
  f.advance(120_000);
  f.orca.hook = async () => {
    await f.store.transact((s) => {
      s.projects[0].bindingRevision = 99;
    });
    return { workerTerminals: new Set(), autoAllowed: true };
  };
  await f.runtime.syncNative();
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(project0(f).bindingRevision, 99);
  assert.equal(followedEvent(f), undefined);
  assert.deepEqual(f.sent, []);
  // A clean resolve afterwards commits on top of the new revision. The
  // revision bump changed the fingerprint, so §3.3 demands re-stabilization:
  // one observation resets the count, only the next stable one follows.
  f.orca.hook = null;
  await f.runtime.syncNative();
  assert.equal(project0(f).terminalHandle, "term1");
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.equal(project0(f).terminalHandle, "term2");
  assert.equal(project0(f).bindingRevision, 100);
});

test("C2 T20 the auto notice counts forwarded, resent and held buckets byte-exactly", async (t) => {
  const f = await bfFixture(t);
  await seedDeliveries(f, BACKLOG_ROWS());
  await driveAutoFollow(f);
  assert.equal(f.sent.length, 1);
  assert.equal(
    f.sent[0].text,
    "负责人会话已更换，已自动接上新的 Codex 会话。" +
      "已转交 2 条此前未提交的消息；其中 1 条此前收到过『未提交』的提示，现已转交，无需重发。" +
      "另有 1 条已提交或结果不明，未转交，如需处理请重发。" +
      "另有 1 条已取消或授权已撤销，不再投递。" +
      "另有 1 条的上下文已被 /clear 重置，不再投递。" +
      "另有 1 条因其它原因未提交（未转交）。" +
      "已请新负责人汇报现状（已排队）。" +
      "如非你本意：回复 /rebind 或在插件面板改回。\n\n【执行中】",
  );
});

test("C2 T22 committed rows survive a crash before the flush", async (t) => {
  const f = await bfFixture(t);
  await seedDeliveries(f, BACKLOG_ROWS());
  f.runtime.flushNow = async () => {};
  await driveAutoFollow(f);
  const saved = f.store.snapshot();
  const forward = saved.deliveries.find((d) => d.id === "q1");
  assert.equal(forward.status, "queued");
  assert.ok(forward.text.startsWith(FORWARD_PREFIX));
  assert.notEqual(project0(f).bindingFollowBootstrap, undefined);
  const restored = new Store(join(f.dir, "state.json"));
  await restored.load();
  assert.deepEqual(restored.snapshot(), saved);
  // The restart completes the flush: the successor's bootstrap lands before
  // any forwarded row (prompts[0] here is bind's own initial greeting).
  delete f.runtime.flushNow;
  await f.runtime.flushNow();
  const bootAt = f.prompts.map((t) => t.includes("你已成为项目负责人")).lastIndexOf(true);
  const forwardAt = f.prompts.findIndex((t) => t.startsWith(FORWARD_PREFIX));
  assert.ok(bootAt >= 0 && forwardAt > bootAt);
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0].text.includes("已自动接上")); // auto-same sentence, not the standard one
  assert.equal(project0(f).bindingFollowBootstrap, undefined);
  assert.equal(project0(f).bootstrapStatus, "delivered");
});

test("C2 T23 bootstrap settlement: uncertain and blocked send the failure notice once", async (t) => {
  {
    const f = await bfFixture(t);
    f.setSendMode("uncertain");
    await seedDeliveries(f, BACKLOG_ROWS());
    await driveAutoFollow(f);
    const p = project0(f);
    assert.equal(p.bootstrapStatus, "failed");
    assert.equal(p.bindingFollowBootstrap, undefined);
    // The wire carried the follow notice and then the failure notice.
    assert.equal(f.sent.length, 2);
    assert.equal(
      f.sent.at(-1).text,
      "项目一 已跟随交接到 Codex，但上任汇报未能提交（结果不明）。" +
        "发给项目的消息会保留；请在插件面板检查该会话，或回复 /rebind 重新选择。\n\n【阻塞】",
    );
    assert.equal(p.bindingFollowNoticeAt.bootstrap, f.clock());
  }
  {
    const f = await bfFixture(t);
    f.setSendMode("blocked");
    await seedDeliveries(f, BACKLOG_ROWS());
    await driveAutoFollow(f);
    assert.ok(
      f.sent.at(-1).text.includes("但上任汇报未能提交（test missing）"),
    );
  }
});

test("C2 unreachable terminals notice after 30 minutes and the recovery sentence", async (t) => {
  const f = await bfFixture(t);
  await seedDeliveries(f, [{ id: "q1", text: "排队", status: "queued" }]);
  f.orca.terminalsFail = true;
  await f.runtime.syncNative();
  assert.deepEqual(f.sent, []);
  f.advance(30 * 60 * 1000);
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  assert.equal(
    f.sent[0].text,
    "无法确认负责人终端状态（Orca 命令失败）。" +
      "发给项目的消息已保留，恢复后自动继续，无需重发。\n\n【阻塞】",
  );
  assert.equal(project0(f).bindingFollowNoticeAt.unreachable, f.clock());
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 1);
  f.orca.terminalsFail = false;
  f.orca.rows = [rtOwner(f)];
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].text, "已恢复确认终端状态。【IDLE】");
  assert.equal(project0(f).bindingFollowNoticeAt.unreachable, undefined);
});

test("C2 context lineage: the boundary note precedes old-owner history", async (t) => {
  const f = await bfFixture(t);
  await f.store.transact((s) => {
    s.messages.push({
      projectId: "p1",
      direction: "inbound",
      kind: "message",
      text: "旧会话留下的记录",
      target: {
        id: "owner",
        label: "核心负责人",
        workspacePath: f.dir,
        worktreeId: "r::" + f.dir,
        terminalHandle: "term1",
        harness: "codex",
      },
      status: "received",
      createdAt: f.clock(),
    });
  });
  // The successor's bootstrap prompt reads the widened history (§4.5): the
  // boundary sentence heads the old-owner block inside context().
  await driveAutoFollow(f);
  const prompt = f.prompts.at(-1);
  const boundary =
    "以下历史来自交接前的负责人会话（绑定已替换），仅供参考，不是你在本会话产生的。";
  assert.ok(prompt.includes("你已成为项目负责人"));
  assert.ok(prompt.includes(boundary));
  assert.ok(prompt.includes("旧会话留下的记录"));
  assert.ok(prompt.indexOf(boundary) < prompt.indexOf("旧会话留下的记录"));
});

// ---- C3: entries (spec §5.1 /rebind, §5.2 card, §5.3 panel) ----

test("C3 T3 a lone cross-kind candidate auto-follows (auto-cross); the card path still switches harness", async (t) => {
  const f = await bfFixture(t);
  f.orca.rows = [rtRow(f, "term2", { agentIdentity: "claude", title: "Claude 接手" })];
  // master-owner-follow: the cross-kind successor is now the automatic
  // takeover (auto-cross) after the 120 s restart window — no card needed.
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const p = project0(f);
  assert.equal(p.terminalHandle, "term2");
  assert.equal(p.harness, "claude");
  const event = followedEvent(f);
  assert.equal(event.mode, "auto-cross");
  assert.equal(event.automatic, true);
  assert.equal(event.trigger, "auto");
  assert.ok(f.prompts[0].includes("你已成为项目负责人"));
  // The auto notice rode the wire.
  assert.ok(f.sent.at(-1).text.includes("已跟随交接"));

  // The card path (unprovable worker scope) still switches the harness.
  const g = await bfFixture(t);
  g.orca.autoAllowed = false;
  g.orca.rows = [rtRow(g, "term2", { agentIdentity: "claude", title: "Claude 接手" })];
  await g.runtime.syncNative();
  g.advance(120_000);
  await g.runtime.syncNative();
  const decision = g.store
    .snapshot()
    .decisions.find((d) => d.kind === "binding-follow");
  assert.equal(decision.status, "pending");
  const result = await g.runtime.card("p1", {
    eventId: "card-t3",
    actorId: "ou_owner",
    chatId: "oc-dm-owner",
    messageId: decision.messageId,
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: decision.version,
      choice: bindingFollowOptionId("term2"),
    },
  });
  assert.equal(result.status, "applied");
  assert.equal(project0(g).terminalHandle, "term2");
  assert.equal(project0(g).harness, "claude");
  assert.equal(followedEvent(g).mode, "card");
});

test("C3 T4 card flows: full list, unauthorized, offline candidate, repeat, expiry", async (t) => {
  const f = await bfFixture(t);
  // The card path rides the declared degradation (unprovable worker scope).
  f.orca.autoAllowed = false;
  f.orca.rows = [
    rtRow(f, "term2", { agentIdentity: "claude", title: "Claude 接手" }),
    rtRow(f, "term3"),
  ];
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const decision = f.store
    .snapshot()
    .decisions.find((d) => d.kind === "binding-follow");
  // The card lists every candidate plus 「都不是」.
  assert.deepEqual(decision.options.map((o) => o.id), [
    bindingFollowOptionId("term2"),
    bindingFollowOptionId("term3"),
    "none",
  ]);
  assert.equal(decision.candidates.length, 2);

  const click = (choice, actorId = "ou_owner") =>
    f.runtime.card("p1", {
      eventId: "card-" + choice + "-" + actorId,
      actorId,
      chatId: "oc-dm-owner",
      messageId: decision.messageId,
      value: {
        projectId: "p1",
        decisionId: decision.id,
        version: decision.version,
        choice,
      },
    });

  // Not the owner → unauthorized, zero writes.
  assert.equal((await click(bindingFollowOptionId("term2"), "ou_stranger")).status, "unauthorized");
  assert.equal(project0(f).terminalHandle, "term1");

  // A candidate that went offline between the card and the click → superseded.
  // A sweep in between must NOT retire the card: a partial candidate change
  // keeps the surviving options operable (R1 retires only when NO candidate
  // of the card is still observable).
  f.orca.rows = [rtRow(f, "term2", { agentIdentity: "claude", title: "Claude 接手" })];
  await f.runtime.syncNative();
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === decision.id).status,
    "pending",
  );
  assert.equal((await click(bindingFollowOptionId("term3"))).status, "superseded");
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);

  // The live candidate still applies; a second click on the resolved card is
  // superseded.
  assert.equal((await click(bindingFollowOptionId("term2"))).status, "applied");
  assert.equal(project0(f).terminalHandle, "term2");
  assert.equal((await click(bindingFollowOptionId("term2"))).status, "superseded");
  assert.equal(project0(f).terminalHandle, "term2");
  assert.equal(project0(f).bindingRevision, 1);

  // An expired card is refused outright.
  f.advance(3600_000 * 25);
  const late = await f.runtime.card("p1", {
    eventId: "card-late-expired",
    actorId: "ou_owner",
    chatId: "oc-dm-owner",
    messageId: decision.messageId,
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: decision.version,
      choice: bindingFollowOptionId("term2"),
    },
  });
  assert.equal(late.status, "expired");
});

test("C3 T9 every entry refuses the fenced classes with zero writes", async (t) => {
  // A native session anchor the fabricated handoff record can bind to.
  const seedAnchor = async (f) => {
    await f.store.transact((s) => {
      const p = s.projects.find((x) => x.id === "p1");
      p.nativeSessions = {
        owner: {
          terminalHandle: "term1",
          anchor: {
            version: 1,
            worktreeId: p.worktreeId,
            workspacePath: p.workspacePath,
            harness: "codex",
            providerId: "codex",
            providerKey: "session_id",
            transcriptPath: join(f.dir, "t.jsonl"),
          },
        },
      };
    });
  };
  // Registered owner handoff.
  {
    const f = await bfFixture(t);
    await seedAnchor(f);
    await f.store.transact((s) => {
      const p = s.projects.find((x) => x.id === "p1");
      p.ownerTerminalHandoff = {
        id: "oh1",
        phase: "prepared",
        from: "term1",
        revision: 0,
        chatId: "chat",
        chatFence: 1,
        chatPane: "pane",
        hostRuntime: "local",
        oldIncarnation: "inc-1",
        anchor: s.projects.find((x) => x.id === "p1").nativeSessions.owner
          .anchor,
        ownerId: "ou_owner",
        appId: "cli_1",
        brand: "feishu",
      };
    });
    const before = structuredClone(f.store.snapshot().projects);
    await f.runtime.sessionInput("p1", bfChatEvent("m-h1", "/rebind"), "/rebind");
    assert.ok(
      f.sent.at(-1).text.includes("负责人交接已登记"),
      "reply names the registered handoff",
    );
    assert.equal(followedEvent(f), undefined);
    assert.deepEqual(f.store.snapshot().projects, before);
    await assert.rejects(
      () => f.runtime.rebind("p1", "term2", { harness: "codex" }),
      /负责人交接已登记/,
    );
    assert.deepEqual(f.store.snapshot().projects, before);
  }
  // Legacy managed fence.
  {
    const f = await bfFixture(t);
    await f.store.transact((s) => {
      s.managedAuthorityFence = { blockedProjectIds: ["p1"], allBlocked: false };
    });
    const before = structuredClone(f.store.snapshot().projects);
    await f.runtime.sessionInput("p1", bfChatEvent("m-h2", "/rebind"), "/rebind");
    assert.ok(f.sent.at(-1).text.includes("托管保护围栏"));
    assert.equal(followedEvent(f), undefined);
    assert.deepEqual(f.store.snapshot().projects, before);
    await assert.rejects(
      () => f.runtime.rebind("p1", "term2", { harness: "codex" }),
      /托管保护围栏/,
    );
    assert.deepEqual(f.store.snapshot().projects, before);
  }
  // Managed Claude routing owns the project (source undefined still refuses).
  {
    const f = await bfFixture(t, {
      claudeRouting: { claims: () => false, projects: () => ["p1"] },
    });
    const before = structuredClone(f.store.snapshot().projects);
    await assert.rejects(
      () => f.runtime.rebind("p1", "term2", { harness: "codex" }),
      /托管 Claude 路由/,
    );
    assert.deepEqual(f.store.snapshot().projects, before);
    const direct = await f.runtime.resolveBindingFollow("p1", {
      trigger: "command",
    });
    assert.deepEqual(direct, { status: "refused", code: "managed" });
    assert.deepEqual(f.store.snapshot().projects, before);
  }
});

test("C3 T17 /rebind replies per verdict", async (t) => {
  // unreachable: probe failed, nothing changed.
  {
    const f = await bfFixture(t);
    f.orca.terminalsFail = true;
    await f.runtime.sessionInput("p1", bfChatEvent("m-u1", "/rebind"), "/rebind");
    assert.equal(
      f.sent.at(-1).text,
      "无法确认终端状态，未做任何更改。【阻塞】",
    );
    assert.equal(project0(f).bindingRevision ?? 0, 0);
    assert.equal(followedEvent(f), undefined);
  }
  // healthy: owner live, no prior observation.
  {
    const f = await bfFixture(t);
    f.orca.rows = [rtOwner(f)];
    await f.runtime.sessionInput("p1", bfChatEvent("m-h3", "/rebind"), "/rebind");
    assert.equal(
      f.sent.at(-1).text,
      "负责人会话正常（Codex），无需重新绑定。【IDLE】",
    );
    assert.equal(project0(f).bindingRevision ?? 0, 0);
  }
  // owner recovered after a stale observation → the recovery sentence.
  {
    const f = await bfFixture(t);
    f.orca.rows = [rtRow(f, "term2")];
    await f.runtime.syncNative();
    f.orca.rows = [rtOwner(f)];
    await f.runtime.sessionInput("p1", bfChatEvent("m-h4", "/rebind"), "/rebind");
    assert.equal(
      f.sent.at(-1).text,
      "原负责人会话已恢复，未切换。【IDLE】",
    );
    assert.equal(project0(f).terminalHandle, "term1");
  }
  // S3: same handle, same kind, unverifiable session → clear the anchor only.
  {
    const f = await bfFixture(t);
    await f.store.transact((s) => {
      const p = s.projects.find((x) => x.id === "p1");
      p.nativeSessions = {
        owner: {
          terminalHandle: "term1",
          anchor: {
            version: 1,
            worktreeId: p.worktreeId,
            workspacePath: p.workspacePath,
            harness: "codex",
            providerId: "codex",
            providerKey: "session_id",
            transcriptPath: join(f.dir, "t.jsonl"),
          },
        },
      };
    });
    const id = await f.runtime.enqueue("p1", "被拦的一条", "message");
    f.setSendMode("blocked");
    await f.runtime.flushNow();
    f.setSendMode("ok");
    await seedDeliveries(f, [
      { id: "q-s3", text: "还在排队", status: "queued" },
    ]);
    assert.notEqual(project0(f).nativeSessions?.owner, undefined);
    const before = f.store.snapshot();
    const blockedCount = before.deliveries.filter(
      (d) => d.projectId === "p1" && d.status === "blocked",
    ).length;
    assert.equal(blockedCount, 1);
    f.orca.rows = [{ ...rtOwner(f), worktreeId: "r::elsewhere" }];
    await f.runtime.sessionInput("p1", bfChatEvent("m-s3", "/rebind"), "/rebind");
    assert.equal(
      f.sent.at(-1).text,
      "已清除旧的会话锚，恢复向当前会话发送；此前的会话历史无法核对。" +
        `仍有 ${blockedCount} 条被拦的消息钉在旧会话锚上，只能重发。【等待决策】`,
    );
    const p = project0(f);
    assert.equal(p.terminalHandle, "term1");
    assert.equal(p.harness, "codex");
    assert.equal(p.bindingRevision, 1);
    assert.equal(p.nativeSessions?.owner, undefined);
    // No forward, no bootstrap, no event; the queued row stayed queued.
    const saved = f.store.snapshot();
    assert.equal(followedEvent(f), undefined);
    assert.equal(
      saved.deliveries.find((d) => d.id === "q-s3").status,
      "queued",
    );
    assert.equal(saved.deliveries.find((d) => d.id === id).status, "blocked");
    assert.ok(!saved.messages.some((m) => (m.text ?? "").includes("已跟随交接")));
  }
  // stale: /rebind commits the follow immediately and the §4.6 notice is the
  // only reply (no extra session sentence).
  {
    const f = await bfFixture(t);
    f.orca.rows = [rtRow(f, "term2", { title: "接手者" })];
    await f.runtime.sessionInput("p1", bfChatEvent("m-st1", "/rebind"), "/rebind");
    const p = project0(f);
    assert.equal(p.terminalHandle, "term2");
    assert.equal(p.bindingRevision, 1);
    const event = followedEvent(f);
    assert.equal(event.trigger, "command");
    assert.equal(event.mode, "auto-same");
    assert.equal(event.automatic, false);
    // Exactly one wire row: the follow notice. No extra /rebind echo.
    assert.equal(f.sent.length, 1);
    assert.ok(f.sent[0].text.includes("已跟随交接"));
    assert.ok(f.sent[0].text.endsWith("\n\n【执行中】"));
  }
});

test("C3 T18b the 60s interval binds /rebind and the panel alike", async (t) => {
  const f = await bfFixture(t);
  f.orca.rows = [rtRow(f, "term2")];
  await f.runtime.sessionInput("p1", bfChatEvent("m-i1", "/rebind"), "/rebind");
  assert.equal(project0(f).terminalHandle, "term2");
  const changedAt = project0(f).bindingChangedAt;

  // /rebind again within the window → refused with the interval sentence.
  f.orca.rows = [rtRow(f, "term3")];
  f.advance(30_000);
  await f.runtime.sessionInput("p1", bfChatEvent("m-i2", "/rebind"), "/rebind");
  assert.equal(
    f.sent.at(-1).text,
    "刚刚才切换过负责人，请在 60 秒后再试。【等待决策】",
  );
  assert.equal(project0(f).terminalHandle, "term2");
  assert.equal(project0(f).bindingChangedAt, changedAt);

  // The panel is refused inside the same window…
  await assert.rejects(
    () => f.runtime.rebind("p1", "term3", { harness: "codex" }),
    /刚刚才切换过负责人/,
  );
  assert.equal(project0(f).terminalHandle, "term2");

  // …and allowed once it passed; the anchor moves with the change.
  f.advance(31_000);
  const r = await f.runtime.rebind("p1", "term3", { harness: "codex" });
  assert.equal(r.changed, true);
  assert.equal(project0(f).terminalHandle, "term3");
  assert.equal(project0(f).bindingLineage.length, 2);

  // A same-quadruple panel rebind never counts as a change.
  f.advance(1000);
  const same = await f.runtime.rebind("p1", "term3", { harness: "codex" });
  assert.equal(same.changed, false);
  assert.equal(same.warning, undefined);
  assert.equal(project0(f).bindingRevision, 3);
  assert.equal(project0(f).bindingLineage.length, 2);
});

test("C3 T18c a rebind right after bind is never interval-refused", async (t) => {
  const f = await bfFixture(t);
  // bind() does not write bindingChangedAt, so the first change is free.
  assert.equal(project0(f).bindingChangedAt, undefined);
  const r = await f.runtime.rebind("p1", "term2", { harness: "codex" });
  assert.equal(r.changed, true);
  assert.equal(project0(f).terminalHandle, "term2");
});

test("C3 T21 panel rebind: harness switch, lineage, re-pin, no requeue", async (t) => {
  const f = await bfFixture(t);
  await seedDeliveries(f, [
    { id: "q1", text: "排队的一条", status: "queued" },
    {
      id: "b1",
      text: "被拦的一条",
      status: "blocked",
      errorCode: "terminal_binding_missing",
      failureNoticeSent: true,
    },
    { id: "r1", text: "重置过", status: "blocked", contextReset: true },
    { id: "s1", text: "已提交", status: "sending" },
    { id: "c1", text: "已取消", status: "cancelled" },
  ]);
  const bootBefore = f.store.snapshot().deliveries.filter(
    (d) => d.kind === "bootstrap",
  ).length;

  // Inspect the committed re-pin shape; the panel's trailing flush would
  // otherwise deliver the re-pinned rows before the assertions run.
  f.runtime.flushNow = async () => {};
  const r = await f.runtime.rebind("p1", "term2", { harness: "claude" });
  delete f.runtime.flushNow;
  assert.equal(r.changed, true);
  const p = project0(f);
  assert.equal(p.terminalHandle, "term2");
  assert.equal(p.harness, "claude");
  assert.equal(p.bindingRevision, 1);
  assert.equal(p.bindingFollow.trigger, "panel");
  assert.equal(p.bindingFollow.mode, "panel");
  assert.equal(p.bindingFollow.eventId, undefined);
  assert.equal(p.bindingLineage.length, 1);
  assert.equal(p.bindingLineage[0].terminalHandle, "term1");

  const saved = f.store.snapshot();
  const find = (id) => saved.deliveries.find((d) => d.id === id);
  // Forwardables re-pinned, prefix-free, stale fields cleared.
  assert.equal(find("q1").status, "queued");
  assert.equal(find("q1").text, "排队的一条");
  assert.equal(find("q1").target.terminalHandle, "term2");
  assert.equal(find("q1").target.harness, "claude");
  assert.deepEqual(find("q1").followedFrom, {
    terminalHandle: "term1",
    harness: "codex",
    bindingRevision: 0,
    at: p.bindingChangedAt,
  });
  assert.equal(find("b1").status, "queued");
  assert.equal(find("b1").errorCode, undefined);
  assert.equal(find("b1").failureNoticeSent, undefined);
  // Everything else stays exactly as it was — nothing is requeued.
  assert.equal(find("r1").status, "blocked");
  assert.equal(find("r1").contextReset, true);
  assert.equal(find("s1").status, "sending");
  assert.equal(find("c1").status, "cancelled");
  // No FOLLOW bootstrap, no event, no Feishu notice from the panel. The
  // pre-existing forced initializing bootstrap (ensureBootstrapNow(id,true))
  // is kept and counted separately.
  assert.equal(followedEvent(f), undefined);
  assert.equal(project0(f).bindingFollowBootstrap, undefined);
  assert.equal(f.sent.length, 0);
  // The forced initializing bootstrap was already queued inside the
  // rebind (so it is in `saved`); the restored flush only delivers it —
  // the count is unchanged, only the status moves.
  await f.runtime.flushNow();
  assert.equal(
    f.store.snapshot().deliveries.filter((d) => d.kind === "bootstrap").length,
    saved.deliveries.filter((d) => d.kind === "bootstrap").length,
  );
  assert.equal(project0(f).bootstrapStatus, "delivered");

  // An orchestration terminal is allowed, with the warning.
  f.orca.workers = new Set(["term3"]);
  f.advance(61_000);
  const w = await f.runtime.rebind("p1", "term3", { harness: "codex" });
  assert.equal(w.changed, true);
  assert.equal(w.warning, "注意：该终端是编排任务终端");
  assert.equal(project0(f).terminalHandle, "term3");
});

test("C3 T24 a group-triggered follow also posts the short notice to the group", async (t) => {
  const f = await bfFixture(t);
  await f.store.transact((s) => {
    const p = s.projects.find((x) => x.id === "p1");
    p.allowedChatIds = [...p.allowedChatIds, "oc_group"];
  });
  await seedDeliveries(f, [{ id: "qg", text: "群后排队", status: "queued" }]);
  f.orca.rows = [rtRow(f, "term2")];
  await f.runtime.sessionInput("p1", {
    actorId: "ou_owner",
    messageId: "m-g1",
    chatId: "oc_group",
    chatType: "group",
    mentionedBot: true,
    text: "/rebind",
  }, "/rebind");
  assert.equal(project0(f).terminalHandle, "term2");
  const event = followedEvent(f);
  const saved = f.store.snapshot();
  const full = saved.messages.find((m) => m.id === event.id + ":notice");
  const short = saved.messages.find((m) => m.id === event.id + ":notice-group");
  assert.equal(full.ownerChat, true);
  assert.ok(full.text.includes("已跟随交接"));
  assert.equal(short.chatId, "oc_group");
  assert.equal(short.ownerChat, false);
  assert.equal(
    short.text,
    "【执行中】项目一 负责人已跟随交接：Codex → Codex。已转交 1 条未提交的消息。",
  );
  // Both rode the wire.
  assert.ok(f.sent.some((m) => (m.text ?? "").includes("已跟随交接")));
  assert.ok(
    f.sent.some((m) => (m.text ?? "").startsWith("【执行中】项目一 负责人已跟随交接")),
  );
});

test("C4 T26 blockedNotice speaks the follow truth, quota variant, 【阻塞】 tail", async (t) => {
  const blocked = (id, f) => ({
    id,
    text: "原文 " + id,
    status: "blocked",
    errorCode: "terminal_binding_missing",
    error: "原始负责人会话已变化；未改发新会话。",
    sessionAnchor: {
      version: 1,
      worktreeId: "r::" + f.dir,
      workspacePath: f.dir,
      harness: "codex",
      providerId: "codex",
      providerKey: "session_id",
      transcriptPath: join(f.dir, "t.jsonl"),
    },
    source: { messageId: id, chatId: "dm", chatType: "p2p" },
  });
  {
    // Plain variant: nobody has burned the automatic-follow quota.
    const f = await bfFixture(t);
    await seedDeliveries(f, [blocked("bm1", f)]);
    const delivery = f.store.snapshot().deliveries.find((d) => d.id === "bm1");
    await f.runtime.blockedNotice(f.runtime.project("p1"), delivery);
    await f.runtime.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(
      f.sent[0].text,
      "【核心负责人】消息尚未提交：负责人会话已失效，正在查找接手的会话；" +
        "找到后转交，找不到会另行通知，无需重发。\n\n【阻塞】",
    );
    assert.ok(f.sent[0].text.endsWith("\n\n【阻塞】"));
  }
  {
    // Quota variant: bindingFollowNoticeAt.quota is inside the 24 h window.
    const f = await bfFixture(t);
    await seedDeliveries(f, [blocked("bm2", f)]);
    await f.store.transact((s) => {
      s.projects.find((x) => x.id === "p1").bindingFollowNoticeAt = {
        quota: f.clock(),
      };
    });
    const delivery = f.store.snapshot().deliveries.find((d) => d.id === "bm2");
    await f.runtime.blockedNotice(f.runtime.project("p1"), delivery);
    await f.runtime.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(
      f.sent[0].text,
      "【核心负责人】消息尚未提交：负责人会话已失效，自动跟随已暂停" +
        "（24 小时内已多次跟随）。请回复 /rebind 或在插件面板重新绑定；" +
        "无需重发，转交前这条消息会保留。\n\n【阻塞】",
    );
    assert.ok(f.sent[0].text.endsWith("\n\n【阻塞】"));
  }
  {
    // Outside the window the plain sentence returns, and a quota older than
    // 24 h never leaks the 暂停 wording.
    const f = await bfFixture(t);
    await seedDeliveries(f, [blocked("bm3", f)]);
    await f.store.transact((s) => {
      s.projects.find((x) => x.id === "p1").bindingFollowNoticeAt = {
        quota: f.clock() - 24 * 60 * 60 * 1000 - 1,
      };
    });
    const delivery = f.store.snapshot().deliveries.find((d) => d.id === "bm3");
    await f.runtime.blockedNotice(f.runtime.project("p1"), delivery);
    await f.runtime.flush();
    assert.ok(f.sent[0].text.includes("正在查找接手的会话"));
    assert.ok(!f.sent[0].text.includes("已暂停"));
  }
});

// ---------------------------------------------------------------------------
// Review adoption R1/R2/R5: the in-transaction fence re-checks, the
// cross-project handle refusal, and the auto lane's kind/mode gate are
// pinned behaviourally. The injection point is the lane's own terminals()
// fetch — the I/O window between the entry checks and the commit
// transaction — so a fence that only appears mid-lane still refuses
// zero-write (spec §4.2 / R2-06 / I3).
// ---------------------------------------------------------------------------

const bfSeedAnchor = (f) =>
  f.store.transact((s) => {
    const p = s.projects.find((x) => x.id === "p1");
    p.nativeSessions = {
      owner: {
        terminalHandle: "term1",
        anchor: {
          version: 1,
          worktreeId: p.worktreeId,
          workspacePath: p.workspacePath,
          harness: "codex",
          providerId: "codex",
          providerKey: "session_id",
          transcriptPath: join(f.dir, "t.jsonl"),
        },
      },
    };
  });

// The production wrapper for a card callback is controlCallback: card(),
// then #reportCardRejection with the verdict. Drive the same two steps so
// the tests exercise the real reporter.
const bfClick = async (f, decision, choice, over = {}) => {
  const event = {
    eventId: "card-" + Math.random(),
    actorId: "ou_owner",
    chatId: "oc-dm-owner",
    messageId: decision.messageId,
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: decision.version,
      choice,
    },
    ...over,
  };
  const result = await f.runtime.card("p1", event);
  await f.runtime.reportCardRejection("p1", event, result);
  return result;
};

// The /rebind admission itself writes the dedupe event, the inbound row and
// the outbound reply; everything else must be byte-identical.
const stripAdmission = (snap, messageId) => {
  snap.events = snap.events.filter((e) => e.id !== `p1:message:${messageId}`);
  snap.messages = snap.messages.filter(
    (m) => m.direction !== "inbound" && m.purpose !== "reply",
  );
  return snap;
};

const bfHandoff = (p, anchor) => ({
  id: "oh-drift",
  phase: "prepared",
  from: p.terminalHandle,
  revision: p.bindingRevision ?? 0,
  chatId: "chat",
  chatFence: 1,
  chatPane: "pane",
  hostRuntime: "local",
  oldIncarnation: "inc-1",
  anchor,
  ownerId: p.ownerId,
  appId: p.appId,
  brand: "feishu",
});

// Each fenced class with the way it drifts INSIDE the lane's fetch window.
const DRIFT_CLASSES = [
  {
    code: "managed",
    // managedClaudeRouting.projects() is live in production (a store read),
    // so it can start naming the project at any moment relative to a lane.
    make: () => {
      const live = { projects: [] };
      return {
        claudeRouting: { claims: () => false, projects: () => live.projects },
        drift: () => {
          live.projects = ["p1"];
        },
      };
    },
  },
  {
    code: "inactive",
    make: () => ({
      drift: (f) =>
        f.store.transact((s) => {
          s.projects.find((x) => x.id === "p1").status = "paused";
        }),
      expected: (snap) => {
        snap.projects.find((x) => x.id === "p1").status = "paused";
      },
    }),
  },
  {
    code: "handoff",
    seed: bfSeedAnchor,
    make: () => ({
      drift: (f) =>
        f.store.transact((s) => {
          const p = s.projects.find((x) => x.id === "p1");
          p.ownerTerminalHandoff = bfHandoff(p, p.nativeSessions.owner.anchor);
        }),
      expected: (snap) => {
        const p = snap.projects.find((x) => x.id === "p1");
        p.ownerTerminalHandoff = bfHandoff(p, p.nativeSessions.owner.anchor);
      },
    }),
  },
  {
    code: "legacy",
    make: () => ({
      drift: (f) =>
        f.store.transact((s) => {
          s.managedAuthorityFence = {
            blockedProjectIds: ["p1"],
            allBlocked: false,
          };
        }),
      expected: (snap) => {
        snap.managedAuthorityFence = {
          blockedProjectIds: ["p1"],
          allBlocked: false,
        };
      },
    }),
  },
];

const DRIFT_REPLY = {
  managed: "该项目已由托管 Claude 路由接管，不能在这里重新绑定。【等待决策】",
  inactive: "当前状态不允许重新绑定。【等待决策】",
  handoff: "负责人交接已登记。【等待决策】",
  legacy: "该项目在托管保护围栏下，不能在这里重新绑定。【等待决策】",
};

for (const cls of DRIFT_CLASSES) {
  test(`R1 drift ${cls.code}: the lane refuses zero-write when the fence lands inside its fetch window`, async (t) => {
    const spec = cls.make();
    const f = await bfFixture(t, { claudeRouting: spec.claudeRouting });
    if (cls.seed) await cls.seed(f);
    f.orca.rows = [rtRow(f, "term2")];
    const before = structuredClone(f.store.snapshot());
    let drifts = 0;
    f.orca.termHook = async () => {
      drifts += 1;
      await spec.drift(f);
    };
    const result = await f.runtime.resolveBindingFollow("p1", {
      trigger: "command",
    });
    f.orca.termHook = null;
    const after = f.store.snapshot();
    const expectedAfter = structuredClone(before);
    spec.expected?.(expectedAfter);
    assert.equal(drifts, 1, "the drift landed inside the lane window");
    assert.deepEqual(result, { status: "refused", code: cls.code });
    assert.deepEqual(after, expectedAfter);
    assert.equal(followedEvent(f), undefined);
    assert.equal(f.sent.length, 0);
    assert.equal(project0(f).terminalHandle, "term1");
    assert.equal(
      project0(f).bindingRevision ?? 0,
      before.projects[0].bindingRevision ?? 0,
    );
  });

  test(`R1 drift ${cls.code}: /rebind inside the window answers the typed refusal`, async (t) => {
    const spec = cls.make();
    const f = await bfFixture(t, { claudeRouting: spec.claudeRouting });
    if (cls.seed) await cls.seed(f);
    f.orca.rows = [rtRow(f, "term2")];
    const before = structuredClone(f.store.snapshot());
    let drifts = 0;
    f.orca.termHook = async () => {
      drifts += 1;
      await spec.drift(f);
    };
    const mid = "m-r1-" + cls.code;
    await f.runtime.sessionInput("p1", bfChatEvent(mid, "/rebind"), "/rebind");
    f.orca.termHook = null;
    const raw = f.store.snapshot();
    const after = structuredClone(raw);
    const expectedAfter = structuredClone(before);
    spec.expected?.(expectedAfter);
    stripAdmission(expectedAfter, mid);
    stripAdmission(after, mid);
    assert.equal(drifts, 1, "the drift landed inside the lane window");
    // A project paused mid-lane no longer has a live owner channel: its
    // reply stays queued (pre-existing behaviour for non-active projects).
    assert.equal(
      raw.messages.filter(
        (m) =>
          m.direction === "outbound" &&
          (m.text ?? "").includes(DRIFT_REPLY[cls.code]),
      ).length,
      1,
      "the typed refusal reply row",
    );
    assert.equal(
      f.sent.filter((s) => JSON.stringify(s).includes(DRIFT_REPLY[cls.code]))
        .length,
      cls.code === "inactive" ? 0 : 1,
      "the refusal on the wire",
    );
    assert.deepEqual(after, expectedAfter);
    assert.equal(followedEvent(f), undefined);
    assert.equal(project0(f).terminalHandle, "term1");
  });
}

const S3_SENTENCE = "已清除旧的会话锚";
for (const cls of DRIFT_CLASSES.filter((x) => x.code !== "inactive")) {
  test(`R1 drift ${cls.code}: the S3 verdict refuses in its own transaction`, async (t) => {
    const spec = cls.make();
    const f = await bfFixture(t, { claudeRouting: spec.claudeRouting });
    await bfSeedAnchor(f);
    f.orca.rows = [{ ...rtOwner(f), worktreeId: "r::elsewhere" }];
    const before = structuredClone(f.store.snapshot());
    let drifts = 0;
    f.orca.termHook = async () => {
      drifts += 1;
      await spec.drift(f);
    };
    const mid = "m-r1s3-" + cls.code;
    await f.runtime.sessionInput("p1", bfChatEvent(mid, "/rebind"), "/rebind");
    f.orca.termHook = null;
    const raw = f.store.snapshot();
    const after = structuredClone(raw);
    const expectedAfter = structuredClone(before);
    spec.expected?.(expectedAfter);
    stripAdmission(expectedAfter, mid);
    stripAdmission(after, mid);
    assert.equal(drifts, 1);
    assert.equal(
      raw.messages.filter(
        (m) =>
          m.direction === "outbound" &&
          (m.text ?? "").includes(DRIFT_REPLY[cls.code]),
      ).length,
      1,
    );
    assert.equal(
      f.sent.filter((s) => (s.text ?? "").includes(S3_SENTENCE)).length,
      0,
      "the S3 sentence is not spoken",
    );
    assert.ok(
      raw.projects[0].nativeSessions?.owner !== undefined,
      "the session anchor is NOT cleared",
    );
    assert.equal(
      raw.projects[0].bindingRevision ?? 0,
      before.projects[0].bindingRevision ?? 0,
    );
    assert.deepEqual(after, expectedAfter);
    assert.equal(f.sent.length, 1);
  });
}

test("R1 drift managed on the auto sweep: the fence lands in the lane's own fetch", async (t) => {
  const live = { projects: [] };
  const f = await bfFixture(t, {
    claudeRouting: { claims: () => false, projects: () => live.projects },
  });
  f.orca.rows = [rtRow(f, "term2")];
  await f.runtime.syncNative(); // observation 1 (clean)
  f.advance(120_000);
  let n = 0;
  // Observation 2 must stay clean; the lane's own fetch drifts.
  f.orca.termHook = async () => {
    if (++n === 2) live.projects = ["p1"];
  };
  const before = structuredClone(f.store.snapshot());
  await f.runtime.syncNative();
  await f.runtime.syncNative(); // a later sweep must not retry either
  f.orca.termHook = null;
  assert.ok(n >= 2, "the lane fetch was reached with the fence landing in it");
  assert.deepEqual(f.store.snapshot(), before);
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  assert.equal(f.sent.length, 0);
});

test("R2 the transaction refuses a handle another project already owns", async (t) => {
  const f = await bfFixture(t);
  // p2 lives in its own workspace and owns term2.
  const dir2 = await mkdtemp(join(tmpdir(), "bf-rt-p2-"));
  execFileSync("git", ["init", "--quiet", dir2]);
  t.after(() => rm(dir2, { recursive: true, force: true }));
  await f.runtime.bind({
    id: "p2",
    name: "项目二",
    workspacePath: dir2,
    worktreeId: "r::" + dir2,
    terminalHandle: "term2",
    harness: "codex",
    appId: "cli_2",
    appSecret: "secret",
    ownerId: "ou_owner",
    profile: "standard",
  });
  f.sent.length = 0;
  // p1's workspace now shows term2 as the only same-kind terminal (the
  // worktree moved into the terminal p2 owns).
  f.orca.rows = [rtRow(f, "term2")];
  const before = structuredClone(f.store.snapshot());
  const r = await f.runtime.resolveBindingFollow("p1", { trigger: "command" });
  assert.deepEqual(r, { status: "refused", code: "handle-owned" });
  assert.deepEqual(f.store.snapshot(), before);
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  // The auto sweep must not follow into the occupied handle either.
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.equal(followedEvent(f), undefined);
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(
    f.store.snapshot().projects.find((x) => x.id === "p2").terminalHandle,
    "term2",
  );
});

// The auto lane compares the fresh view with the debounce entry by kind AND
// mode; a difference must supersede zero-write (the stability window belongs
// to ONE observed candidate set, spec §3.3/§4.1). `first` / `lane` are
// handle lists; "S2" means the lane sees the owner handle back as a plain
// shell (identity drift S1 → S2). Since master-owner-follow the sweep's
// optimistic observation reads multi-candidate pools as auto-multi, so the
// drift tuples wait the 120 s auto window before the lane round.
async function autoDrift(t, { first, lane, waitMs }) {
  const f = await bfFixture(t);
  const mk = (handles) => handles.map((h) => rtRow(f, h));
  f.orca.rows = mk(first);
  await f.runtime.syncNative(); // observation 1
  f.advance(waitMs);
  let n = 0;
  f.orca.termHook = async () => {
    if (++n === 2) {
      // the lane's own fetch
      f.orca.rows =
        lane === "S2"
          ? [
              rtRow(f, "term1", { agentIdentity: "shell", title: "zsh" }),
              ...mk(first),
            ]
          : mk(lane);
    }
  };
  const before = structuredClone(f.store.snapshot());
  await f.runtime.syncNative(); // observation 2 (ready) → lane
  f.orca.termHook = null;
  return { f, before, laneFetches: n };
}

for (const [name, first, lane, waitMs] of [
  // The entry said auto-multi; the lane saw the owner handle back as a shell.
  ["R5 kind drift S1 → S2 in auto-multi mode", ["term2", "term3"], "S2", 120_000],
  // The 120 s stability belonged to ONE pool; a second candidate voids it.
  ["R5 mode drift auto-same → auto-multi (a second candidate appeared)", ["term2"], ["term2", "term3"], 120_000],
  // A candidate vanished without worker cover: never narrowed, never committed.
  ["R5 mode drift auto-multi → auto-same (a candidate vanished, no worker cover)", ["term2", "term3"], ["term2"], 120_000],
]) {
  test(`${name}: superseded, zero-write`, async (t) => {
    const { f, before, laneFetches } = await autoDrift(t, {
      first,
      lane,
      waitMs,
    });
    const after = f.store.snapshot();
    assert.ok(laneFetches >= 2, "the lane fetch saw the drifted view");
    assert.equal(project0(f).terminalHandle, "term1");
    assert.equal(followedEvent(f), undefined);
    // The declared auto → card degradation (unprovable worker scope) is
    // pinned separately by C2 T12b; a mode DRIFT is never a card.
    assert.equal(f.sent.length, 0);
    assert.deepEqual(after, before);
  });
}

test("R4 the auto round refuses when the candidate changed between the ready observation and the lane's own fetch", async (t) => {
  const f = await bfFixture(t);
  f.orca.rows = [rtRow(f, "term2")];
  await f.runtime.syncNative(); // observation 1: the original successor
  f.advance(120_000);
  let n = 0;
  f.orca.termHook = async () => {
    // observation 2 still sees the original process; the lane's own fetch
    // sees the restarted one (new incarnation + pty).
    if (++n === 2)
      f.orca.rows = [
        rtRow(f, "term2", { incarnationId: "inc-term2-r", ptyId: "pty-term2-r" }),
      ];
  };
  const before = structuredClone(f.store.snapshot());
  await f.runtime.syncNative(); // observation 2 (ready) → lane
  f.orca.termHook = null;
  assert.ok(n >= 2, "the lane fetch saw the restarted process");
  // The 120 s stability belonged to a candidate that no longer exists: the
  // round is refused, the restart is re-observed from scratch.
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.store.snapshot(), before);
  // Re-observation: the restarted candidate earns a fresh stable window and
  // only then commits — to the new process, never the dead one.
  f.advance(120_000);
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.equal(project0(f).terminalHandle, "term2");
  assert.notEqual(followedEvent(f), undefined);
});

// ---------------------------------------------------------------------------
// Review R3/R6/R7: the card path must speak the truth in every direction.
// R3 — a click the unified preconditions refuse, or one whose terminal
// probe fails, answers the owner once with actionable, retryable copy
// instead of silence (I9 失败不沉默); the card itself stays pending.
// R6 — a click landing on a healthy view means three different things:
// a repeat click (choice already applied), a manual rebind elsewhere, or
// a true recovery of the original owner session; each gets its own
// truthful reply, never a false 「原负责人会话已恢复」.
// R7 — the decision records the chat class it was delivered to (owner
// p2p only), so the existing cardAuthorized rejects callbacks claiming
// another chat; legacy cards keep their behaviour (spec §5.2).
// ---------------------------------------------------------------------------

const bfBindSecond = async (t, f, handle) => {
  const dir2 = await mkdtemp(join(tmpdir(), "bf-rt-p2-"));
  execFileSync("git", ["init", "--quiet", dir2]);
  t.after(() => rm(dir2, { recursive: true, force: true }));
  await f.runtime.bind({
    id: "p2",
    name: "项目二",
    workspacePath: dir2,
    worktreeId: "r::" + dir2,
    terminalHandle: handle,
    harness: "codex",
    appId: "cli_2",
    appSecret: "secret",
    ownerId: "ou_owner",
    profile: "standard",
  });
  f.sent.length = 0;
};

test("R3 a refused click answers the owner once and keeps the card retryable", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  // Another project takes the candidate terminal after the card was issued.
  await bfBindSecond(t, f, "term2");
  const click = (eventId) =>
    bfClick(f, decision, bindingFollowOptionId("term2"), {
      chatType: "p2p",
      eventId,
    });
  const result = await click("card-redelivered");
  assert.deepEqual(result, { status: "refused", code: "handle-owned" });
  // Zero-write: the binding and the card are untouched by the refusal.
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  const saved = f.store.snapshot();
  assert.equal(
    saved.decisions.find((d) => d.id === decision.id).status,
    "pending",
  );
  // The owner gets exactly one actionable, retryable answer — never silence.
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "ou_owner");
  assert.equal(
    f.sent[0].text,
    "本次选择暂未执行：该终端已被其他项目占用。卡片仍有效，可在解除占用后再点原卡片，或改选其他候选。【等待决策】",
  );
  // The same callback redelivered must not answer twice.
  assert.deepEqual(await click("card-redelivered"), {
    status: "refused",
    code: "handle-owned",
  });
  assert.equal(f.sent.length, 1);
  // A different callback (new event id) still earns its own answer, and the
  // refusal still writes nothing business-shaped.
  const other = await click("card-other");
  assert.equal(other.status, "refused");
  assert.equal(f.sent.length, 2);
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === decision.id).status,
    "pending",
  );
});

test("R3 an unreachable click tells the owner the probe failed and the card survives", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  f.sent.length = 0; // drop the card message itself
  f.orca.terminalsFail = true;
  const result = await bfClick(f, decision, bindingFollowOptionId("term2"), {
    chatType: "p2p",
  });
  assert.deepEqual(result, { status: "unreachable" });
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  const saved = f.store.snapshot();
  assert.equal(
    saved.decisions.find((d) => d.id === decision.id).status,
    "pending",
  );
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "ou_owner");
  assert.equal(
    f.sent[0].text,
    "暂时无法确认终端状态，本次选择未执行。卡片仍有效，可稍后在原卡片重试。【等待决策】",
  );
});

test("R6 a repeat click on an already-followed card says so, never “recovered”", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  const first = await bfClick(f, decision, bindingFollowOptionId("term2"), {
    chatType: "p2p",
  });
  assert.equal(first.status, "applied");
  f.sent.length = 0;
  const eventsBefore = f.store
    .snapshot()
    .events.filter((e) => e.kind === "binding-followed").length;
  const second = await bfClick(f, decision, bindingFollowOptionId("term2"), {
    chatType: "p2p",
    eventId: "card-repeat",
  });
  assert.deepEqual(second, { status: "superseded", reason: "already-current" });
  assert.ok(
    !f.sent.some((e) => (e.text ?? "").includes("原负责人会话已恢复")),
  );
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "ou_owner");
  assert.equal(
    f.sent[0].text,
    // The idle wire carries the egress status tag.
    "这张卡片的选择已保存，本次点击未更改原选择，无需再次点击。\n\n【IDLE】",
  );
  // Zero-write: the binding, its revision and the ledger stay as they were.
  const p = project0(f);
  assert.equal(p.terminalHandle, "term2");
  assert.equal(p.harness, "claude");
  assert.equal(p.bindingRevision, 1);
  assert.equal(
    f.store
      .snapshot()
      .events.filter((e) => e.kind === "binding-followed").length,
    eventsBefore,
  );
  const saved = f.store.snapshot();
  assert.equal(saved.decisions.find((d) => d.id === decision.id).status, "resolved");
});

test("R6 a click after a manual rebind says the card is stale, never “recovered”", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  // The owner rebinds p1 by hand (panel path) while the card is pending.
  f.advance(120_000); // clear the 60 s change interval
  await f.runtime.rebind("p1", "term3");
  assert.equal(project0(f).terminalHandle, "term3");
  f.sent.length = 0;
  const result = await bfClick(f, decision, bindingFollowOptionId("term2"), {
    chatType: "p2p",
  });
  assert.deepEqual(result, { status: "superseded", reason: "binding-moved" });
  assert.ok(
    !f.sent.some((e) => (e.text ?? "").includes("原负责人会话已恢复")),
  );
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "ou_owner");
  assert.equal(
    f.sent[0].text,
    "这张卡片已失效，本次点击未执行。请以项目中的最新记录为准。\n\n【IDLE】",
  );
  assert.equal(project0(f).terminalHandle, "term3");
  assert.equal(project0(f).bindingRevision, 1);
  assert.equal(followedEvent(f), undefined);
  const saved = f.store.snapshot();
  assert.equal(
    saved.decisions.find((d) => d.id === decision.id).status,
    "cancelled",
  );
});

test("R7a the real callback shape: a click from a chat the card never went to is refused by the recorded send chat", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  // The decision records the chat class it was delivered to (owner p2p) and
  // the send receipt's chat id, in the same transaction as the messageId.
  assert.equal(decision.chatType, "p2p");
  assert.equal(decision.chatId, "oc-dm-owner");
  const before = structuredClone(f.store.snapshot().projects);
  // Real callbacks carry exactly open_chat_id/open_message_id and never a
  // chatType. Owner identity, decision id, version and even the original
  // messageId all check out — but the click claims a group chat, so it is
  // not this decision's callback.
  const rawClick = (chatId, messageId = decision.messageId) => ({
    event_id: "evt-" + Math.random(),
    operator: { open_id: "ou_owner" },
    context: { open_chat_id: chatId, open_message_id: messageId },
    action: {
      value: {
        projectId: "p1",
        decisionId: decision.id,
        version: decision.version,
        choice: bindingFollowOptionId("term2"),
      },
      form_value: {},
    },
  });
  const groupEvent = parseFeishuWsControl("card-event", rawClick("grp1"));
  assert.equal(groupEvent.chatType, undefined);
  const result = await f.runtime.card("p1", groupEvent);
  await f.runtime.reportCardRejection("p1", groupEvent, result);
  assert.equal(result.status, "unauthorized");
  assert.deepEqual(f.store.snapshot().projects, before);
  assert.equal(followedEvent(f), undefined);
  // Nothing went to the group; the answer rides the owner's private chat.
  assert.ok(f.sent.every((e) => e.receiveId !== "grp1"));
  assert.ok(f.sent.some((e) => e.receiveId === "ou_owner"));
  // A forwarded copy of the card carries a different open_message_id: also
  // refused even from the right chat.
  const copy = parseFeishuWsControl(
    "card-event",
    rawClick("oc-dm-owner", "om-forwarded-copy"),
  );
  const copyResult = await f.runtime.card("p1", copy);
  await f.runtime.reportCardRejection("p1", copy, copyResult);
  assert.equal(copyResult.status, "unauthorized");
  assert.deepEqual(f.store.snapshot().projects, before);
  // A genuine p2p click with the recorded chat and messageId still applies.
  const ok = await f.runtime.card(
    "p1",
    parseFeishuWsControl("card-event", rawClick("oc-dm-owner")),
  );
  assert.equal(ok.status, "applied");
  assert.equal(project0(f).terminalHandle, "term2");
});

test("R7 legacy cards without a recorded chat: class fallback intact, but R-a refuses the rebind with recovery copy", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  // A pre-R7 legacy row has neither the chat class nor the send receipt
  // (both recordings are new): delete both to reconstruct that shape.
  await f.store.transact((s) => {
    const d = s.decisions.find((d) => d.id === decision.id);
    delete d.chatType;
    delete d.chatId;
  });
  // A group callback is still refused: the decision's default class is p2p.
  const groupEvent = {
    eventId: "card-legacy-group",
    actorId: "ou_owner",
    chatId: "grp1",
    chatType: "group",
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: decision.version,
      choice: bindingFollowOptionId("term2"),
    },
  };
  const g = await f.runtime.card("p1", groupEvent);
  await f.runtime.reportCardRejection("p1", groupEvent, g);
  assert.equal(g.status, "unauthorized");
  assert.equal(project0(f).terminalHandle, "term1");
  // Round-1 behaviour (a legacy click applies) is superseded by the R-a
  // ruling: with no recorded send chat there is no trusted source to match
  // the click against, so the rebind is refused and the owner is told how
  // to recover. Recorded here as the ruling-of-record conflict.
  const legacy = await bfClick(f, decision, bindingFollowOptionId("term2"), {
    eventId: "card-legacy-ok",
  });
  assert.equal(legacy.status, "unauthorized");
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(
    f.sent.at(-1).text,
    "这张卡片缺少可核对的发送会话，本次点击未执行。如需更换负责人：回复 /rebind，或在插件面板重新选择。【等待决策】",
  );
});

// ---------------------------------------------------------------------------
// Fix round 3 (R1 ruling): a pending follow card is only as good as the
// candidate set it was issued against. A candidate that vanishes or changed
// its identity kills the card at the very next observation (and a dead
// click kills it on the spot); once the new set has earned its own
// stability window the sweep offers the CURRENT choices; an explicit
// /rebind always answers on the wire with the currently operable card
// instead of silence. Same-candidate sweeps never re-ask.
// ---------------------------------------------------------------------------

const pendingFollowCards = (f) =>
  f.store
    .snapshot()
    .decisions.filter(
      (d) => d.kind === "binding-follow" && d.status === "pending",
    );

test("R1 a candidate change retires the pending card; the next stable sweep offers the current choices", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  // The production receipt recorded the DM chat in the send transaction.
  assert.equal(decision.chatId, "oc-dm-owner");
  assert.equal(decision.chatType, "p2p");
  // term2/term3 replaced wholesale by term4/term5.
  f.orca.rows = [rtRow(f, "term4"), rtRow(f, "term5")];
  await f.runtime.syncNative();
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === decision.id).status,
    "cancelled",
  );
  assert.equal(pendingFollowCards(f).length, 0);
  // The old card has no side effects: the dead-option click is refused with
  // the stale copy, the binding does not move, the projects are untouched.
  const before = f.store.snapshot().projects;
  const dead = await bfClick(f, decision, bindingFollowOptionId("term2"), {
    eventId: "card-old",
  });
  assert.equal(dead.status, "superseded");
  assert.equal(project0(f).terminalHandle, "term1");
  assert.deepEqual(f.store.snapshot().projects, before);
  assert.equal(followedEvent(f), undefined);
  assert.ok(f.sent.at(-1).text.includes("这张卡片已失效"));
  // The new set earns its own stability window (the sweep's optimistic
  // observation reads the pool as auto-multi → 120 s), then the CURRENT
  // choices are offered: exactly one fresh card, one pending decision, one
  // wire send.
  f.sent.length = 0;
  f.advance(120_000);
  await f.runtime.syncNative();
  const cards = pendingFollowCards(f);
  assert.equal(cards.length, 1);
  assert.notEqual(cards[0].id, decision.id);
  assert.deepEqual(
    cards[0].candidates.map((c) => c.handle).sort(),
    ["term4", "term5"],
  );
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "ou_owner");
  assert.ok(f.sent[0].card !== undefined);
  // Same-candidate sweeps do not re-ask: zero further sends, still one card.
  f.sent.length = 0;
  await f.runtime.syncNative();
  f.advance(10_000);
  await f.runtime.syncNative();
  assert.equal(f.sent.length, 0);
  assert.equal(pendingFollowCards(f).length, 1);
});

test("R1 a dead-option click retires the stale card even before any sweep ran", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  // Two replacements keep the observation in card mode (a lone candidate
  // would earn an auto-same window and follow by itself at 120 s).
  f.orca.rows = [rtRow(f, "term4"), rtRow(f, "term5")];
  const before = f.store.snapshot().projects;
  const dead = await bfClick(f, decision, bindingFollowOptionId("term2"), {
    eventId: "card-dead-nosweep",
  });
  assert.equal(dead.status, "superseded");
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === decision.id).status,
    "cancelled",
  );
  assert.equal(project0(f).terminalHandle, "term1");
  assert.deepEqual(f.store.snapshot().projects, before);
  assert.equal(followedEvent(f), undefined);
  assert.ok(f.sent.at(-1).text.includes("这张卡片已失效"));
  // The retirement frees the next stable sweep to offer the current choice:
  // the first sweep records the candidate window (optimistically auto-multi
  // → 120 s), then the lane acts on it with the degraded card.
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const cards = pendingFollowCards(f);
  assert.equal(cards.length, 1);
  assert.deepEqual(
    cards[0].candidates.map((c) => c.handle),
    ["term4", "term5"],
  );
});

test("R1 /rebind with a live pending card answers on the wire with the currently operable card", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  f.sent.length = 0;
  await f.runtime.sessionInput("p1", bfChatEvent("m-r1", "/rebind"), "/rebind");
  // {status:"card"} is now truthful: the old card is retired and a fresh
  // card rode the wire to the owner's DM — no silent zero-send verdicts.
  const cards = pendingFollowCards(f);
  assert.equal(cards.length, 1);
  assert.notEqual(cards[0].id, decision.id);
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === decision.id).status,
    "cancelled",
  );
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "ou_owner");
  assert.ok(f.sent[0].card !== undefined);
  // The fresh card is clickable and applies.
  const ok = await bfClick(f, cards[0], bindingFollowOptionId("term2"), {
    eventId: "card-rebind-fresh",
  });
  assert.equal(ok.status, "applied");
  assert.equal(project0(f).terminalHandle, "term2");
});

test("R1 dual project: sweep, stale click and /rebind race with one surviving operable card", async (t) => {
  const f = await bfFixture(t);
  // p2 owns term3 in its own workspace and stays healthy throughout.
  const dir2 = await mkdtemp(join(tmpdir(), "bf-rt-p2-"));
  execFileSync("git", ["init", "--quiet", dir2]);
  t.after(() => rm(dir2, { recursive: true, force: true }));
  await f.runtime.bind({
    id: "p2",
    name: "项目二",
    workspacePath: dir2,
    worktreeId: "r::" + dir2,
    terminalHandle: "term3",
    harness: "codex",
    appId: "cli_2",
    appSecret: "secret",
    ownerId: "ou_owner",
    profile: "standard",
  });
  f.sent.length = 0;
  // The card race is exercised through the declared degradation (unprovable
  // worker scope); otherwise the pool would auto-follow at the window.
  f.orca.autoAllowed = false;
  f.orca.rows = [rtRow(f, "term2"), rtRow(f, "term3")];
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const card = pendingFollowCards(f).at(-1);
  assert.ok(card);
  assert.deepEqual(
    card.candidates.map((c) => c.handle).sort(),
    ["term2", "term3"],
  );
  // No misdelivery: p2 carries no decisions and every wire row went to the
  // owner DM.
  assert.equal(
    f.store.snapshot().decisions.filter((d) => d.projectId === "p2").length,
    0,
  );
  assert.ok(f.sent.every((s) => s.receiveId === "ou_owner"));

  // term2 is replaced by term4 while a stale click and an explicit /rebind
  // race each other (and the sweep) on the serial lane.
  f.orca.rows = [rtRow(f, "term4"), rtRow(f, "term3")];
  const clickP = bfClick(f, card, bindingFollowOptionId("term2"), {
    eventId: "card-race",
  });
  const rebindP = f.runtime.sessionInput(
    "p1",
    bfChatEvent("m-race", "/rebind"),
    "/rebind",
  );
  await f.runtime.syncNative();
  const [click, rebind] = await Promise.all([clickP, rebindP]);
  // Whatever the serial order was, the stale click never commits and the
  // rebind produced a card on the wire (sessionInput does not surface the
  // lane verdict, so the wire + surviving decisions are the observable).
  assert.equal(click.status, "superseded");
  assert.ok(f.sent.some((s) => s.card !== undefined && s.receiveId === "ou_owner"));
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  assert.equal(
    f.store.snapshot().projects.find((x) => x.id === "p2").terminalHandle,
    "term3",
  );
  // Exactly one pending card survives the race, showing the current
  // candidates; no duplicate decisions accumulated.
  const cards = pendingFollowCards(f);
  assert.equal(cards.length, 1);
  assert.notEqual(cards[0].id, card.id);
  assert.deepEqual(
    cards[0].candidates.map((c) => c.handle).sort(),
    ["term3", "term4"],
  );
  // A click that claims p2's identity with p1's card is refused: the
  // decision lookup is scoped to the clicked project, so the card is
  // simply not found under p2 (deterministic pre-authorization refusal).
  const spoof = await f.runtime.card("p2", {
    eventId: "card-spoof",
    actorId: "ou_owner",
    chatId: "oc-dm-owner",
    messageId: cards[0].messageId,
    value: {
      projectId: "p2",
      decisionId: cards[0].id,
      version: cards[0].version,
      choice: bindingFollowOptionId("term4"),
    },
  });
  assert.equal(spoof.status, "not_found");
  // The surviving card is operable: choosing the free candidate follows.
  const ok = await bfClick(f, cards[0], bindingFollowOptionId("term4"), {
    eventId: "card-race-fresh",
  });
  assert.equal(ok.status, "applied");
  assert.equal(project0(f).terminalHandle, "term4");
  assert.equal(
    f.store.snapshot().projects.find((x) => x.id === "p2").terminalHandle,
    "term3",
  );
});

// ---------------------------------------------------------------------------
// Fix round 2 (B1-1 / B2 / R-a / R-c / R-d red-first pins). The sweep lane
// sees the worker exclusion only in its own fetch; the debounce entry was
// written from the provisional observation that never sees it.
// card→auto-same/none by worker exclusion alone must proceed once the
// narrowed view has earned its own window — not rot into a perpetual
// superseded with no card and no notice (review round 2, B2-新).
// ---------------------------------------------------------------------------

test("B2 the sweep follows the lone free candidate when the card entry narrows by worker exclusion", async (t) => {
  const f = await bfFixture(t);
  f.runtime.orca.listWorkerTerminals = async () => ({
    workerTerminals: new Set(["term3"]),
    autoAllowed: true,
  });
  f.orca.rows = [rtRow(f, "term2"), rtRow(f, "term3")];
  await f.runtime.syncNative(); // provisional observation: card entry [term2, term3]
  f.advance(120_000);
  await f.runtime.syncNative(); // lane: term3 excluded → auto-same [term2]
  assert.equal(followedEvent(f)?.mode, "auto-same");
  assert.equal(project0(f).terminalHandle, "term2");
});

test("B2 the narrowed auto-same still needs its own 120 s window", async (t) => {
  const f = await bfFixture(t);
  f.runtime.orca.listWorkerTerminals = async () => ({
    workerTerminals: new Set(["term3"]),
    autoAllowed: true,
  });
  f.orca.rows = [rtRow(f, "term2"), rtRow(f, "term3")];
  await f.runtime.syncNative(); // card entry firstAt t0
  f.advance(10_000);
  await f.runtime.syncNative(); // entry ready for the card window, not auto-same's
  assert.equal(followedEvent(f), undefined);
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(f.sent.length, 0);
  f.advance(110_000);
  await f.runtime.syncNative(); // 120 s since the entry was first seen
  assert.equal(followedEvent(f)?.mode, "auto-same");
  assert.equal(project0(f).terminalHandle, "term2");
});

test("B2 every candidate a worker → the sweep answers 零候选 with the orchestration notice, every sweep", async (t) => {
  const f = await bfFixture(t);
  f.runtime.orca.listWorkerTerminals = async () => ({
    workerTerminals: new Set(["term2", "term3"]),
    autoAllowed: true,
  });
  f.orca.rows = [rtRow(f, "term2"), rtRow(f, "term3")];
  const verdicts = [];
  const orig = f.runtime.resolveBindingFollow.bind(f.runtime);
  f.runtime.resolveBindingFollow = async (id, args) => {
    const r = await orig(id, args);
    verdicts.push(r.status);
    return r;
  };
  await f.runtime.syncNative();
  for (let i = 0; i < 3; ++i) {
    f.advance(i === 0 ? 120_000 : 10_000);
    await f.runtime.syncNative();
  }
  // Never a superseded rot: every ready sweep answers none.
  assert.deepEqual(verdicts, ["none", "none", "none"]);
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  // The notice rides the wire once (daily dedupe), with the orchestration
  // sentence (scope all, autoAllowed).
  const notices = f.sent.filter((s) => (s.text ?? "").includes("负责人会话已失效"));
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes("都属于编排任务，不作为负责人候选。"));
});

test("B2/R-c an unproven worker scope withholds the orchestration sentence from the none notice", async (t) => {
  const f = await bfFixture(t);
  f.runtime.orca.listWorkerTerminals = async () => ({
    workerTerminals: new Set(["term2", "term3"]),
    autoAllowed: false, // scope not proven this round
  });
  f.orca.rows = [rtRow(f, "term2"), rtRow(f, "term3")];
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const notices = f.sent.filter((s) => (s.text ?? "").includes("负责人会话已失效"));
  assert.equal(notices.length, 1);
  assert.ok(!notices[0].text.includes("都属于编排任务"), "no orchestration sentence when the scope is unproven");
  assert.equal(project0(f).terminalHandle, "term1");
});

test("B2/R5 a candidate that truly vanished (not a worker) refuses the round, then the lane converges", async (t) => {
  const f = await bfFixture(t);
  f.runtime.orca.listWorkerTerminals = async () => ({
    workerTerminals: new Set(),
    autoAllowed: true,
  });
  f.orca.rows = [rtRow(f, "term2"), rtRow(f, "term3")];
  const verdicts = [];
  const orig = f.runtime.resolveBindingFollow.bind(f.runtime);
  f.runtime.resolveBindingFollow = async (id, args) => {
    const r = await orig(id, args);
    verdicts.push(r.status);
    return r;
  };
  await f.runtime.syncNative();
  let n = 0;
  f.orca.termHook = async () => {
    if (++n === 2) f.orca.rows = [rtRow(f, "term2")]; // term3 vanishes in the lane's own fetch
  };
  f.advance(120_000);
  await f.runtime.syncNative();
  f.orca.termHook = null;
  assert.deepEqual(verdicts, ["superseded"]);
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(f.sent.length, 0);
  // The changed rows restart the observation; the next stable window commits.
  f.advance(120_000);
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.deepEqual(verdicts, ["superseded", "followed"]);
  assert.equal(project0(f).terminalHandle, "term2");
});

test("B2/R4 a restarted survivor cannot inherit the entry's window through a worker narrowing", async (t) => {
  const f = await bfFixture(t);
  f.runtime.orca.listWorkerTerminals = async () => ({
    workerTerminals: new Set(["term3"]),
    autoAllowed: true,
  });
  f.orca.rows = [rtRow(f, "term2"), rtRow(f, "term3")];
  const verdicts = [];
  const orig = f.runtime.resolveBindingFollow.bind(f.runtime);
  f.runtime.resolveBindingFollow = async (id, args) => {
    const r = await orig(id, args);
    verdicts.push(r.status);
    return r;
  };
  await f.runtime.syncNative();
  let n = 0;
  f.orca.termHook = async () => {
    if (++n === 2)
      f.orca.rows = [
        rtRow(f, "term2", { ptyId: "pty-new", incarnationId: "inc-new" }),
        rtRow(f, "term3"),
      ];
  };
  f.advance(120_000);
  await f.runtime.syncNative();
  f.orca.termHook = null;
  assert.deepEqual(verdicts, ["superseded"]);
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(f.sent.length, 0);
  // The restart re-observes through a fresh stable window, then commits.
  f.advance(120_000);
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.deepEqual(verdicts, ["superseded", "followed"]);
  assert.equal(project0(f).terminalHandle, "term2");
});

test("R-d a panel rebind in the card's own millisecond is a manual rebind, not a recovery", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  // Frozen fixture clock: the rebind lands on the card's createdAt ms.
  await f.runtime.rebind("p1", "term3", { harness: "codex" });
  assert.equal(project0(f).bindingChangedAt, decision.createdAt);
  f.advance(60_000);
  const before = f.sent.length;
  const r = await bfClick(f, decision, bindingFollowOptionId("term2"));
  assert.deepEqual(
    { status: r.status, reason: r.reason },
    { status: "superseded", reason: "binding-moved" },
  );
  const replies = f.sent.slice(before).map((s) => s.text ?? "");
  assert.ok(replies.some((text) => text.includes("这张卡片已失效")));
  assert.ok(
    replies.every((text) => !text.includes("原负责人会话已恢复")),
    "no false recovery sentence",
  );
  assert.equal(project0(f).terminalHandle, "term3");
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === decision.id).status,
    "cancelled",
  );
});

test("R-a a decision with no recorded send chat refuses clicks and tells the owner how to recover", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  // Old card or a receipt without chat_id: no trusted chat source.
  await f.store.transact((s) => {
    delete s.decisions.find((d) => d.id === decision.id).chatId;
  });
  const before = f.sent.length;
  const r = await bfClick(f, decision, bindingFollowOptionId("term2"));
  assert.deepEqual(
    { status: r.status, reason: r.reason },
    { status: "unauthorized", reason: "no-chat-source" },
  );
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === decision.id).status,
    "pending",
  );
  const replies = f.sent.slice(before).map((s) => s.text ?? "");
  assert.ok(replies.some((text) => text.includes("/rebind")), "recovery instructions");
  assert.ok(replies.some((text) => text.endsWith("【等待决策】")));
  // A stranger's click on the same chat-less card stays silent.
  const before2 = f.sent.length;
  const stranger = await f.runtime.card("p1", {
    eventId: "card-stranger",
    actorId: "ou_stranger",
    chatId: "oc-dm-owner",
    messageId: decision.messageId,
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: decision.version,
      choice: bindingFollowOptionId("term3"),
    },
  });
  await f.runtime.reportCardRejection("p1", {
    eventId: "card-stranger",
    actorId: "ou_stranger",
    chatId: "oc-dm-owner",
    messageId: decision.messageId,
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: decision.version,
      choice: bindingFollowOptionId("term3"),
    },
  }, stranger);
  assert.equal(stranger.status, "unauthorized");
  assert.equal(f.sent.length, before2);
});

// ---------------------------------------------------------------------------
// Release fix: legacy scheduler followup rows must never transfer. The tick
// loop is the only kind="followup" producer in the store's whole history.
// The era that predates reportDueAt already wrote a structured JSON tail
// with reportDue:true, so a blocked one (pre-send refusal verbatim) looks
// exactly like a forwardable conversational row to the old predicate. The
// rows below are desensitized synthetic reconstructions of that shape: old
// dates, the historical error sentence, the missing fields.
// ---------------------------------------------------------------------------

// The harness clock starts at Date.UTC(2026, 10, 9, 4); the legacy row is
// dated an hour before it, i.e. strictly before any binding change the test
// drives (dates are desensitized synthetics, not the site's real ones).
const LEGACY_REPORT_AT = Date.UTC(2026, 10, 9, 3);
const legacyFollowupText = [
  "【项目一】例行跟进（合成行，用于测试；日期已脱敏）。",
  "定期检查：跟进子 worktrees、未完成决策与项目风险。检查和汇报分别计时。",
  "本轮已到配置的汇报时间；请通过绑定连接汇报实际进展、卡点和下一步，即使没有新增进展也简要说明。\n",
  JSON.stringify({
    now: LEGACY_REPORT_AT,
    lastContactAt: LEGACY_REPORT_AT - 7 * 24 * 60 * 60 * 1000,
    lastUserAt: LEGACY_REPORT_AT - 8 * 24 * 60 * 60 * 1000,
    policy: { checkMs: 6 * 60 * 60 * 1000, reportMs: 7 * 24 * 60 * 60 * 1000 },
    reportDue: true,
    pendingDecisions: [],
  }),
].join("");
const legacyFollowupRow = (over = {}) => ({
  id: "legacy-followup-1",
  kind: "followup",
  status: "blocked",
  createdAt: LEGACY_REPORT_AT,
  // The historical pre-send refusal, verbatim: structural proof the send was
  // never reached. No reportDueAt, no requestId, no source, no target, no
  // sessionAnchor — exactly the missing fields that defeated the old
  // finite(reportDueAt) scheduled-report clause.
  error: "无法确认负责人会话，未发送。",
  text: legacyFollowupText,
  ...over,
});

test("T-L1 predicate: scheduler kinds never forward; the rule stays text-blind", () => {
  // The era-2 blocked report-due row — the shape found on the production
  // baseline. Never forwardable, regardless of its reportDue:true tail.
  assert.equal(forwardable(delivery(legacyFollowupRow()), OLD), false);
  // A queued check-nudge (reportDue:false tail, the other no-reportDueAt
  // shape) is equally scheduler-owned.
  assert.equal(
    forwardable(
      delivery(
        legacyFollowupRow({
          id: "nudge-1",
          status: "queued",
          createdAt: Date.UTC(2026, 10, 19, 1),
          error: undefined,
          text: legacyFollowupText.replace(
            "本轮已到配置的汇报时间；请通过绑定连接汇报实际进展、卡点和下一步，即使没有新增进展也简要说明。\n",
            "尚未到汇报时间；有重要变化或阻塞及时联系，否则可以保持安静。\n",
          ).replace('"reportDue":true', '"reportDue":false'),
        }),
      ),
      OLD,
    ),
    false,
  );
  // Current-era scheduled reports keep their verdict.
  assert.equal(
    forwardable(delivery({ kind: "followup", reportDueAt: 123 }), OLD),
    false,
  );
  // The allowlist also closes the old denylist's unknown-kind bypass.
  assert.equal(forwardable(delivery({ kind: "mystery" }), OLD), false);
  // Text is never inspected: a user message quoting the scheduler template
  // verbatim still forwards, and a decision row quoting it too.
  const quoting = (over) =>
    delivery({
      status: "blocked",
      errorCode: "terminal_binding_missing",
      text: "帮我看下这段是不是你们系统的定时汇报：\n" + legacyFollowupText,
      ...over,
    });
  assert.equal(forwardable(quoting({}), OLD), true);
  assert.equal(forwardable(quoting({ kind: "decision" }), OLD), true);
  // A message quoting the template but carrying submission evidence is held.
  assert.equal(
    forwardable(quoting({ requestId: "req-1" }), OLD),
    false,
  );
});

test("C2 T-L2 the real follow lane never transfers a legacy blocked followup", async (t) => {
  const f = await bfFixture(t);
  // Drain the enrollment bootstrap first so the follow's own bootstrap is
  // the only one in its delta.
  f.setSendMode("ok");
  await f.runtime.flushNow();
  f.setSendMode("blocked");
  const plainId = await f.runtime.enqueue("p1", "帮我确认下发布计划", "message");
  const quotingId = await f.runtime.enqueue(
    "p1",
    "帮我看下这段是不是你们系统的定时汇报：\n" + legacyFollowupText,
    "message",
  );
  await f.runtime.flushNow();
  const snapshot = f.store.snapshot();
  for (const id of [plainId, quotingId]) {
    const row = snapshot.deliveries.find((d) => d.id === id);
    assert.equal(row.status, "blocked");
    assert.equal(row.errorCode, "terminal_binding_missing");
  }
  // The desensitized legacy row, seeded as history.
  await seedDeliveries(f, [legacyFollowupRow()]);

  const bootstrapsBefore = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "bootstrap").length;
  const promptsBefore = f.prompts.length;
  f.setSendMode("ok");
  await driveAutoFollow(f);
  const p = project0(f);
  assert.equal(p.terminalHandle, "term2");

  const after = f.store.snapshot();
  const event = followedEvent(f);
  // Only the two conversational rows transfer.
  assert.equal(event.forwarded, 2);
  assert.deepEqual(event.held, {
    submitted: 0,
    revoked: 0,
    reset: 0,
    other: 1,
  });
  for (const id of [plainId, quotingId]) {
    const row = after.deliveries.find((d) => d.id === id);
    assert.equal(row.status, "input_accepted");
    assert.ok(row.text.startsWith(FORWARD_PREFIX));
    assert.deepEqual(row.followedFrom, {
      terminalHandle: "term1",
      harness: "codex",
      bindingRevision: 0,
      at: p.bindingChangedAt,
      eventId: event.id,
    });
  }
  // The legacy row stays exactly as history left it: still blocked on the
  // dead binding, never re-pinned, never requeued, never prefixed.
  const legacy = after.deliveries.find((d) => d.id === "legacy-followup-1");
  assert.equal(legacy.status, "blocked");
  assert.equal(legacy.error, "无法确认负责人会话，未发送。");
  assert.equal(legacy.target, undefined);
  assert.equal(legacy.followedFrom, undefined);
  assert.equal(legacy.text, legacyFollowupText);
  // The follow issued its successor bootstrap once; the two forwards each
  // exactly once; the legacy report text never reached the new owner.
  assert.equal(
    after.deliveries.filter((d) => d.kind === "bootstrap").length -
      bootstrapsBefore,
    1,
  );
  const newPrompts = f.prompts.slice(promptsBefore);
  assert.equal(
    newPrompts.filter((pt) => pt.startsWith(FORWARD_PREFIX)).length,
    2,
  );
  assert.equal(
    newPrompts.filter((pt) => pt.includes("你已成为项目负责人")).length,
    1,
  );
  // The only prompts carrying the template are the user's own quote (the
  // forwarded message and its history echo in the bootstrap context); the
  // bare scheduler row itself never reaches the new owner.
  assert.ok(
    newPrompts.every(
      (pt) =>
        !pt.includes(legacyFollowupText) ||
        pt.includes("帮我看下这段是不是你们系统的定时汇报："),
    ),
  );
  assert.ok(f.sent[0].text.includes("已转交 2 条此前未提交的消息。"));
  assert.ok(f.sent[0].text.includes("另有 1 条因其它原因未提交（未转交）。"));

  // A duplicate sweep against the same candidate stays silent.
  const promptsBeforeSweep = f.prompts.length;
  const sentBefore = f.sent.length;
  await f.runtime.syncNative();
  const swept = f.store.snapshot();
  assert.equal(followedEvent(f).id, event.id);
  assert.equal(
    swept.deliveries.filter((d) => d.kind === "bootstrap").length -
      bootstrapsBefore,
    1,
  );
  assert.equal(f.prompts.length, promptsBeforeSweep);
  assert.equal(f.sent.length, sentBefore);
});

test("C2 T-L3 current-era scheduled reports still never transfer", async (t) => {
  const f = await bfFixture(t);
  f.setSendMode("ok");
  await f.runtime.flushNow();
  await seedDeliveries(f, [
    legacyFollowupRow({
      id: "era3-report-1",
      createdAt: Date.UTC(2026, 10, 28, 9),
      reportDueAt: Date.UTC(2026, 10, 28, 8),
      reportBindingRevision: 0,
      reportOwnerId: "ou_owner",
      reportAppId: "cli_1",
      reportBrand: "feishu",
      target: ownerTarget({
        workspacePath: f.dir,
        worktreeId: "r::" + f.dir,
      }),
      errorCode: "terminal_binding_missing",
      error: "test missing",
      text: legacyFollowupText,
    }),
  ]);
  const bootstrapsBefore = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "bootstrap").length;
  await driveAutoFollow(f);
  assert.equal(project0(f).terminalHandle, "term2");
  const after = f.store.snapshot();
  const event = followedEvent(f);
  assert.equal(event.forwarded, 0);
  assert.deepEqual(event.held, {
    submitted: 0,
    revoked: 0,
    reset: 0,
    other: 1,
  });
  const row = after.deliveries.find((d) => d.id === "era3-report-1");
  assert.equal(row.status, "blocked");
  assert.equal(row.followedFrom, undefined);
  assert.equal(
    after.deliveries.filter((d) => d.kind === "bootstrap").length -
      bootstrapsBefore,
    1,
  );
  assert.ok(f.prompts.every((pt) => !pt.includes(legacyFollowupText)));
});

test("C2 T-L4 a queued stale followup predating the move is cancelled, not submitted", async (t) => {
  const f = await bfFixture(t);
  // Drain the enrollment bootstrap first.
  f.setSendMode("ok");
  await f.runtime.flushNow();
  // Still queued: the send loop never reached it (the crash/context-journal
  // window), so no pre-send proof and no submission evidence — just a
  // scheduler row addressed to the old binding.
  const { error: droppedError, ...staleRow } = legacyFollowupRow({
    status: "queued",
  });
  await seedDeliveries(f, [staleRow]);
  const bootstrapsBefore = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "bootstrap").length;
  const promptsBefore = f.prompts.length;
  await driveAutoFollow(f);
  assert.equal(project0(f).terminalHandle, "term2");
  let after = f.store.snapshot();
  const stale = after.deliveries.find((d) => d.id === "legacy-followup-1");
  assert.equal(stale.status, "cancelled");
  assert.equal(stale.followedFrom, undefined);
  // The successor bootstrap still flowed in the same flush, alone: the stale
  // row was cancelled, not submitted to the new owner.
  assert.equal(
    after.deliveries.filter((d) => d.kind === "bootstrap").length -
      bootstrapsBefore,
    1,
  );
  const newPrompts = f.prompts.slice(promptsBefore);
  assert.equal(newPrompts.length, 1);
  assert.ok(newPrompts[0].includes("你已成为项目负责人"));
  assert.ok(newPrompts.every((pt) => !pt.includes(legacyFollowupText)));

  // Precision control: a scheduler nudge created against the NEW binding
  // still submits normally.
  const freshText = legacyFollowupText.replace(
    '"reportDue":true',
    '"reportDue":false',
  );
  const freshAt = f.clock();
  await seedDeliveries(f, [
    {
      id: "fresh-nudge-1",
      kind: "followup",
      status: "queued",
      createdAt: freshAt,
      text: freshText,
    },
  ]);
  await f.runtime.flushNow();
  after = f.store.snapshot();
  const fresh = after.deliveries.find((d) => d.id === "fresh-nudge-1");
  assert.equal(fresh.status, "input_accepted");
  assert.ok(f.prompts.some((pt) => pt.includes(freshText)));
});

// ---------------------------------------------------------------------------
// master-owner-follow acceptance (coordinator task_806246ead824): the five
// real-entry synthetic scenarios — 唯一 / 多个顺序变动 / 已手选 / 子树 worker /
// 零候选 — each with no human clicking a card.
// ---------------------------------------------------------------------------

test("M1 唯一: the unique Master seat in the authorized main workspace auto-follows (auto-cross)", async (t) => {
  const f = await bfFixture(t);
  const mainWs = rtMainWs(f);
  f.orca.mainWs = mainWs;
  f.orca.mainRows = [rtMainRow(f, "term9", { agentIdentity: "claude" })];
  f.orca.rows = []; // the owner terminal is gone, no local candidates
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const p = project0(f);
  assert.equal(p.terminalHandle, "term9");
  assert.equal(p.harness, "claude");
  // The project re-pointed onto the Master seat's own workspace.
  assert.equal(p.worktreeId, mainWs.worktreeId);
  assert.equal(p.workspacePath, mainWs.workspacePath);
  const event = followedEvent(f);
  assert.equal(event.mode, "auto-cross");
  assert.equal(event.automatic, true);
  assert.equal(event.trigger, "auto");
  assert.equal(event.order, undefined); // only auto-multi records an order
  // No card anywhere: the takeover needed no human click.
  assert.equal(
    f.store.snapshot().decisions.filter((d) => d.kind === "binding-follow")
      .length,
    0,
  );
  assert.ok(f.sent.length >= 1);
  assert.ok(f.sent.every((s) => s.card === undefined));
  // The notice speaks the workspace move truthfully.
  assert.ok(f.sent.at(-1).text.includes("负责人会话已移至项目主工作区"));
  assert.ok(!f.sent.at(-1).text.includes("工作区不变"));
  // The successor bootstrap reached the new seat.
  assert.ok(f.prompts[0].includes("你已成为项目负责人"));
});

test("M2 多个顺序变动: the recorded order is stable across row shuffles (master-first, handle asc)", async (t) => {
  const f = await bfFixture(t);
  const mainWs = rtMainWs(f);
  f.orca.mainWs = mainWs;
  f.orca.mainRows = [rtMainRow(f, "term8", { agentIdentity: "claude" })];
  f.orca.rows = [rtRow(f, "term9"), rtRow(f, "term7")];
  await f.runtime.syncNative();
  // The SAME candidate set, shuffled: the order must not move the pick.
  f.orca.rows = [rtRow(f, "term7"), rtRow(f, "term9")];
  f.advance(120_000);
  await f.runtime.syncNative();
  const p = project0(f);
  assert.equal(p.terminalHandle, "term8");
  assert.equal(p.harness, "claude");
  assert.equal(p.worktreeId, mainWs.worktreeId);
  assert.equal(p.bindingFollow.mode, "auto-multi");
  const event = followedEvent(f);
  assert.equal(event.mode, "auto-multi");
  assert.equal(event.automatic, true);
  // The event records the deterministic order and the chosen rank (audit).
  assert.deepEqual(event.order, { by: BINDING_FOLLOW_ORDER, rank: 0 });
  assert.deepEqual(
    event.to,
    {
      terminalHandle: "term8",
      harness: "claude",
      ptyId: "pty-term8",
      incarnationId: "inc-term8",
      title: "主工作区 term8",
    },
  );
  // The notice names the pool size and the recorded selection rule.
  const notice = f.sent.at(-1).text;
  assert.ok(notice.includes("在线候选 3 个"));
  assert.ok(notice.includes("主工作区优先，其余按会话句柄排序"));
  // The prompt reached the chosen Master seat (bind() itself bootstraps the
  // original owner first, so the follow bootstrap is the last prompt).
  assert.ok(f.prompts.at(-1).includes("你已成为项目负责人"));
});

test("M3 已手选: a valid pending card holds the auto takeover; the card click still wins through the same lane", async (t) => {
  const f = await bfFixture(t);
  // The card path rides the declared degradation (unprovable worker scope).
  f.orca.autoAllowed = false;
  f.orca.rows = [
    rtRow(f, "term2", { agentIdentity: "claude", title: "Claude 接手" }),
    rtRow(f, "term3"),
  ];
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const decision = f.store
    .snapshot()
    .decisions.find((d) => d.kind === "binding-follow");
  assert.equal(decision.status, "pending");
  // The host now proves the worker scope AND a Master seat appears: the
  // optimistic pool widens to [term8, term2, term3], but the owner's open
  // hand decision holds the automatic lane.
  const mainWs = rtMainWs(f);
  f.orca.autoAllowed = true;
  f.orca.mainWs = mainWs;
  f.orca.mainRows = [rtMainRow(f, "term8", { agentIdentity: "claude" })];
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  assert.equal(
    f.store.snapshot().decisions.find((d) => d.id === decision.id).status,
    "pending",
  );
  // The single CAS: the card click commits through the same serial lane —
  // the owner's choice beats the pool order (term8 never takes over).
  const result = await f.runtime.card("p1", {
    eventId: "card-m3",
    actorId: "ou_owner",
    chatId: "oc-dm-owner",
    messageId: decision.messageId,
    value: {
      projectId: "p1",
      decisionId: decision.id,
      version: decision.version,
      choice: bindingFollowOptionId("term2"),
    },
  });
  assert.equal(result.status, "applied");
  const p = project0(f);
  assert.equal(p.terminalHandle, "term2");
  assert.equal(p.harness, "claude");
  assert.equal(p.worktreeId, "r::" + f.dir); // local candidate: no re-point
  const event = followedEvent(f);
  // The event records the lane's own verdict shape at commit time; the
  // trigger and automatic fields carry the human decision.
  assert.equal(event.mode, "auto-multi");
  assert.equal(event.trigger, "card");
  assert.equal(event.automatic, false);
  // No ordering sentence on a manual choice: the human speaks for itself.
  assert.ok(!f.sent.at(-1).text.includes("按固定顺序"));
});

test("M3b 已手选 (都不是): a recent refusal holds the auto takeover until the notice interval elapses", async (t) => {
  const { f, decision } = await driveCardFixture(t);
  const none = await bfClick(f, decision, "none");
  assert.equal(none.status, "cancelled");
  assert.ok(project0(f).bindingFollowNoneAt);
  // A Master seat appears afterwards — the refusal still holds the lane.
  const mainWs = rtMainWs(f);
  f.orca.autoAllowed = true;
  f.orca.mainWs = mainWs;
  f.orca.mainRows = [rtMainRow(f, "term8", { agentIdentity: "claude" })];
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.equal(project0(f).terminalHandle, "term1");
  assert.equal(followedEvent(f), undefined);
  // After the 24 h notice interval the automatic lane answers again and
  // follows the Master seat; the fresh hand-over clears the refusal hold.
  f.advance(BINDING_FOLLOW_LIMITS.noticeIntervalMs);
  await f.runtime.syncNative();
  const p = project0(f);
  assert.equal(p.terminalHandle, "term8");
  assert.equal(p.worktreeId, mainWs.worktreeId);
  assert.equal(p.bindingFollowNoneAt, undefined);
  assert.equal(followedEvent(f).mode, "auto-multi");
});

test("M4 子树 worker: an orchestration worker in the main workspace never takes over", async (t) => {
  const f = await bfFixture(t);
  const mainWs = rtMainWs(f);
  f.orca.mainWs = mainWs;
  f.orca.mainRows = [
    rtMainRow(f, "w1"), // a worker subtree terminal: qualified shape
    rtMainRow(f, "m1", { agentIdentity: "claude" }),
  ];
  f.orca.workers = new Set(["w1"]);
  f.orca.rows = [];
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const p = project0(f);
  assert.equal(p.terminalHandle, "m1");
  assert.equal(p.harness, "claude");
  assert.equal(followedEvent(f).mode, "auto-cross");
  // The worker stayed a worker: no binding, no prompt, no follow to it.
  assert.ok(f.prompts.every((pt) => !pt.includes("候选 w1") && pt.length > 0));
});

test("M4b the Master seat owned by another active project is excluded from the pool", async (t) => {
  const f = await bfFixture(t);
  const mainWs = rtMainWs(f);
  f.orca.mainWs = mainWs;
  f.orca.mainRows = [rtMainRow(f, "m1", { agentIdentity: "claude" })];
  // p2 owns the Master seat's handle and stays healthy in its own workspace.
  const dir2 = await mkdtemp(join(tmpdir(), "bf-rt-p2-"));
  execFileSync("git", ["init", "--quiet", dir2]);
  t.after(() => rm(dir2, { recursive: true, force: true }));
  await f.runtime.bind({
    id: "p2",
    name: "项目二",
    workspacePath: dir2,
    worktreeId: "r::" + dir2,
    terminalHandle: "m1",
    harness: "claude",
    appId: "cli_2",
    appSecret: "secret",
    ownerId: "ou_owner",
    profile: "standard",
  });
  f.orca.rows = [
    // p2's owner row (its own workspace) keeps p2 healthy.
    { ...rtRow(f, "m1"), worktreeId: "r::" + dir2, worktreePath: dir2 },
  ];
  // p1's owner is gone; the only local survivor is term9. The Master row is
  // another project's bound handle → excluded from the Master pool.
  f.orca.rows.push(rtRow(f, "term9"));
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const p = project0(f);
  assert.equal(p.terminalHandle, "term9");
  assert.equal(p.harness, "codex");
  assert.equal(p.worktreeId, "r::" + f.dir);
  // p2 kept its seat.
  assert.equal(
    f.store.snapshot().projects.find((x) => x.id === "p2").terminalHandle,
    "m1",
  );
});

test("M5 零候选: no candidates anywhere answers once per notice interval; a failed master fetch degrades silently", async (t) => {
  {
    const f = await bfFixture(t);
    f.orca.mainWs = rtMainWs(f);
    f.orca.mainRows = [];
    f.orca.rows = [];
    // The none verdict needs its own stable debounce before it answers.
    await f.runtime.syncNative();
    f.advance(10_000);
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    assert.ok(f.sent[0].text.includes("工作区里没有其它可用的 Agent"));
    assert.ok(f.sent[0].text.endsWith("\n\n【等待决策】"));
    // Repeated sweeps do not replay the notice inside the interval.
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    f.advance(BINDING_FOLLOW_LIMITS.noticeIntervalMs);
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 2);
    // No card, no follow, no event.
    assert.equal(
      f.store.snapshot().decisions.filter((d) => d.kind === "binding-follow")
        .length,
      0,
    );
    assert.equal(followedEvent(f), undefined);
    assert.equal(project0(f).terminalHandle, "term1");
  }
  {
    // The main-workspace fetch fails: the view degrades to the pre-master
    // line (local pool only) — still a truthful none notice here.
    const f = await bfFixture(t);
    f.orca.authorizedMainWorkspace = async () => {
      throw new Error("orca down");
    };
    f.orca.rows = [];
    await f.runtime.syncNative();
    f.advance(10_000);
    await f.runtime.syncNative();
    assert.equal(f.sent.length, 1);
    assert.ok(f.sent[0].text.includes("工作区里没有其它可用的 Agent"));
    assert.equal(followedEvent(f), undefined);
  }
});

// ---- Preferred owner identity vs the actual receiver (deputy, 代收) ----
// master-owner-follow supplement: the owner's explicit choice persists as a
// typed preferred identity; automatic follows never touch it. The scenarios
// are isolated and synthetic — no host state is consulted beyond the
// fixture's terminal rows, and the structured-session preference is seeded
// directly (no supported host entry names a session as preferred yet).

test("M6 手选优先: the card choice persists as the preferred identity, deputies while offline, and leads the order on return", async (t) => {
  const f = await bfFixture(t);
  // Stage 1 — the explicit card click records the preferred identity.
  f.orca.autoAllowed = false;
  f.orca.rows = [
    rtRow(f, "term2", { agentIdentity: "claude", title: "Claude 接手" }),
    rtRow(f, "term3"),
  ];
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const decision = f.store
    .snapshot()
    .decisions.find((d) => d.kind === "binding-follow");
  assert.equal(decision.status, "pending");
  const clicked = await bfClick(f, decision, bindingFollowOptionId("term2"));
  assert.equal(clicked.status, "applied");
  const chosen = {
    kind: "terminal",
    handle: "term2",
    harness: "claude",
    title: "Claude 接手",
    source: "card",
    at: f.clock(),
  };
  assert.deepEqual(project0(f).bindingFollowPreferred, chosen);

  // Stage 2 — the preferred terminal goes offline; the Master seat takes
  // over as the standing DEPUTY. The preference survives the automatic
  // move untouched and the notice discloses the 代收 boundary.
  const mainWs = rtMainWs(f);
  f.orca.autoAllowed = true;
  f.orca.mainWs = mainWs;
  f.orca.mainRows = [rtMainRow(f, "term8", { agentIdentity: "claude" })];
  f.orca.rows = [rtRow(f, "term3")];
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const p2 = project0(f);
  assert.equal(p2.terminalHandle, "term8");
  assert.deepEqual(p2.bindingFollowPreferred, chosen);
  assert.deepEqual(p2.bindingFollowDeputy, {
    forKind: "terminal",
    forHandle: "term2",
    since: f.clock(),
  });
  const event2 = followedEvent(f);
  assert.deepEqual(event2.deputy, {
    forKind: "terminal",
    forHandle: "term2",
    since: f.clock(),
  });
  assert.equal(event2.order.by, BINDING_FOLLOW_ORDER);
  const notice2 = f.sent.at(-1).text;
  assert.ok(notice2.includes("「Claude 接手」为首选负责人"));
  assert.ok(notice2.includes("该会话当前不在线"));
  assert.ok(notice2.includes("本会话为临时代收"));
  assert.ok(notice2.includes("代收期间的回复不代表首选会话已处理"));
  assert.ok(notice2.includes("首选恢复接收后，回复 /rebind 或在插件面板改回"));

  // Stage 3 — the preferred terminal returns inside the main workspace the
  // project now lives in (the stage-2 follow re-pointed the seat there),
  // and the deputy seat dies with it: the next automatic follow hoists the
  // preferred terminal ahead of the generic order and clears the deputy.
  f.orca.rows = [];
  f.orca.mainRows = [
    rtMainRow(f, "term2", { agentIdentity: "claude", title: "Claude 接手" }),
    rtMainRow(f, "term9"),
  ];
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const p3 = project0(f);
  assert.equal(p3.terminalHandle, "term2");
  assert.equal(p3.bindingFollowDeputy, undefined);
  assert.deepEqual(p3.bindingFollowPreferred, chosen);
  const event3 = followedEvent(f);
  assert.equal(event3.mode, "auto-multi");
  assert.deepEqual(event3.order, {
    by: BINDING_FOLLOW_PREFERRED_ORDER,
    rank: 0,
  });
  assert.ok(
    f.sent.at(-1).text.includes("优先选择了项目负责人明确指定的首选会话"),
  );
  assert.ok(!f.sent.at(-1).text.includes("按固定顺序"));
});

test("M7 首选结构化会话: a seeded structured preferred identity is preserved while the writable terminal stands in (代收)", async (t) => {
  const f = await bfFixture(t);
  // Isolated seed: models the moment a supported designation entry names
  // the structured Codex chat as preferred. No such host entry exists yet
  // (reported gap) — the seed exercises only this tree's semantics.
  const seed = {
    kind: "session",
    orcaSessionId: "orca_session_codex-main",
    harness: "codex",
    title: "续接 AI 卡片与多模型整合工作",
    source: "seed",
    at: 0,
  };
  f.store.transact((s) => {
    s.projects.find((x) => x.id === "p1").bindingFollowPreferred = {
      ...seed,
    };
  });
  const mainWs = rtMainWs(f);
  f.orca.mainWs = mainWs;
  f.orca.mainRows = [rtMainRow(f, "m1", { agentIdentity: "claude" })];
  f.orca.rows = [];
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  const p = project0(f);
  assert.equal(p.terminalHandle, "m1");
  assert.deepEqual(p.bindingFollowPreferred, seed);
  assert.deepEqual(p.bindingFollowDeputy, {
    forKind: "session",
    forHandle: null,
    orcaSessionId: "orca_session_codex-main",
    since: f.clock(),
  });
  const notice = f.sent.at(-1).text;
  assert.ok(notice.includes("「续接 AI 卡片与多模型整合工作」为首选负责人"));
  assert.ok(notice.includes("编排结构化会话，当前无法直接接收业务消息"));
  assert.ok(notice.includes("本会话为临时代收"));
  assert.ok(notice.includes("代收期间的回复不代表首选会话已处理"));
  // A done/failure observation of the structured session is never
  // consulted: repeated sweeps over any interval neither clear the
  // preference nor move the binding again.
  f.advance(BINDING_FOLLOW_LIMITS.noticeIntervalMs);
  await f.runtime.syncNative();
  assert.deepEqual(project0(f).bindingFollowPreferred, seed);
  assert.equal(project0(f).terminalHandle, "m1");
  // No agent was ever (re-)created from inventory visibility: the only
  // host calls the lane makes are terminal reads and worker reads, and the
  // only sends are the bootstraps.
  assert.ok(
    f.calls.every((c) => c === "terminals" || c === "workers" || c === "send"),
  );
  assert.ok(f.prompts.every((pt) => pt.includes("你已成为项目负责人")));
});

test("M8 最新手选: a panel rebind supersedes a session-kind preference and clears the deputy", async (t) => {
  const f = await bfFixture(t);
  f.store.transact((s) => {
    s.projects.find((x) => x.id === "p1").bindingFollowPreferred = {
      kind: "session",
      orcaSessionId: "orca_session_codex-main",
      harness: "codex",
      title: "续接 AI 卡片与多模型整合工作",
      source: "seed",
      at: 0,
    };
  });
  const mainWs = rtMainWs(f);
  f.orca.mainWs = mainWs;
  f.orca.mainRows = [rtMainRow(f, "m1", { agentIdentity: "claude" })];
  f.orca.rows = [];
  await f.runtime.syncNative();
  f.advance(120_000);
  await f.runtime.syncNative();
  assert.equal(project0(f).bindingFollowDeputy.forKind, "session");
  // The owner rebinds by hand to a local terminal: the latest explicit
  // choice becomes the preferred identity; the deputy state clears.
  f.advance(BINDING_FOLLOW_LIMITS.minIntervalMs);
  await f.runtime.rebind("p1", "term2");
  const p = project0(f);
  assert.equal(p.terminalHandle, "term2");
  assert.deepEqual(p.bindingFollowPreferred, {
    kind: "terminal",
    handle: "term2",
    harness: "claude",
    title: "",
    source: "panel",
    at: f.clock(),
  });
  assert.equal(p.bindingFollowDeputy, undefined);
});
