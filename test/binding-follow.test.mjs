import test from "node:test";
import assert from "node:assert/strict";
import {
  BINDING_FOLLOW_LIMITS,
  bindingFollowStableMs,
  debounceRecord,
  debounceReady,
  bindingFollowToken,
  bindingFollowNativeBinding,
  observeBinding,
  ownerLane,
  preSendBlock,
  forwardable,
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

test("S1 with a cross-kind candidate degrades to a card listing everything", () => {
  const p = project();
  const rows = [
    terminal({ handle: "term3", agentIdentity: "claude" }),
    terminal({ handle: "term2", agentIdentity: "codex" }),
  ];
  const view = observe(p, rows, new Set());
  assert.equal(view.kind, "S1");
  assert.equal(view.mode, "card");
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
