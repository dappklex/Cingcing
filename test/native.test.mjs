import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  writeFile,
  rm,
  open,
  appendFile,
  rename,
  truncate,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeSessionAdapter } from "../src/native.mjs";

const project = {
  worktreeId: "r::/project",
  workspacePath: "/project",
  terminalHandle: "term-bound",
  harness: "codex",
};
const row = (id, role, blocks, extra = {}) => ({
  id,
  role,
  blocks,
  source: "transcript",
  timestamp: 1794237000000,
  transcriptOrder: Number(id.replace(/\D/g, "")) || 0,
  ...extra,
});
const user = (id = "u1", text = "Feishu prompt", extra) =>
  row(id, "user", [{ type: "text", text }], extra);
const ask = (id = "a2", callId = "call-1", extra = {}) =>
  row(
    id,
    "assistant",
    [
      {
        type: "tool-call",
        name: "request_user_input_async",
        callId,
        input: {
          questions: [
            { title: "Choose?", options: ["A", "B", "C", "D", "E"] },
            { title: "Details?" },
          ],
        },
      },
    ],
    extra,
  );
const answer = (id = "a3", text = "Final answer", extra) =>
  row(id, "assistant", [{ type: "text", text }], extra);
function tab(extra = {}) {
  return {
    type: "terminal",
    terminal: "term-bound",
    ptyId: "pty-bound",
    incarnationId: "inc-1",
    parentTabId: "tab",
    leafId: "leaf",
    status: "ready",
    agentStatus: {
      terminalHandle: "term-bound",
      worktreeId: project.worktreeId,
      paneKey: "tab:leaf",
      agentType: "codex",
      state: "working",
      updatedAt: 1794237005000,
      providerSession: {
        id: "session-1",
        key: "session_id",
        transcriptPath: "/sessions/session-1.jsonl",
        cwd: "/project",
      },
    },
    ...extra,
  };
}
function fixture({
  tabs = [tab()],
  pages = [{ messages: [user(), ask()], hasMore: false }],
  afterTabs,
  ...options
} = {}) {
  let tabReads = 0;
  const calls = [];
  const adapter = new NativeSessionAdapter({
    ...options,
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === "session.tabs.list") {
        assert.equal(params.worktree, `id:${project.worktreeId}`);
        return {
          ok: true,
          _meta: { runtimeId: "runtime-1" },
          result: {
            worktree: project.worktreeId,
            tabs: tabReads++ && afterTabs ? afterTabs : tabs,
          },
        };
      }
      assert.equal(method, "nativeChat.readSession");
      assert.equal(params.sessionId, "session-1");
      assert.equal(
        params.agent,
        tabs.find((t) => t.terminal === project.terminalHandle).agentStatus
          .agentType,
      );
      return {
        ok: true,
        _meta: { runtimeId: "runtime-1" },
        result: pages[params.beforeOffset === undefined ? 0 : 1],
      };
    },
  });
  return { adapter, calls };
}

test("reads only the bound terminal and preserves every question and option", async () => {
  const unrelated = tab({
    terminal: "term-focused",
    agentStatus: { agentType: "codex", providerSession: { id: "private" } },
  });
  const { adapter } = fixture({ tabs: [unrelated, tab()] });
  const result = await adapter.read(project);
  assert.equal(result.complete, true);
  assert.equal(result.pending.length, 1);
  assert.deepEqual(result.pending[0].questions, [
    { title: "Choose?", options: ["A", "B", "C", "D", "E"] },
    { title: "Details?", options: [] },
  ]);
  assert.equal(result.pending[0].callId, "call-1");
  assert.equal(result.pending[0].sourceRowId, "a2");
  assert.deepEqual(result.completions, []);
  assert.deepEqual(await adapter.read(project), result);
});

test("question identity changes with session incarnation but not definition edits", async () => {
  const first = await fixture().adapter.read(project);
  const edited = ask();
  edited.blocks[0].input.questions[0].title = "Reworded?";
  const second = await fixture({
    pages: [{ messages: [user(), edited], hasMore: false }],
  }).adapter.read(project);
  assert.equal(first.pending[0].id, second.pending[0].id);
  const third = await fixture({
    tabs: [tab({ incarnationId: "inc-2" })],
  }).adapter.read(project);
  assert.notEqual(first.identity, third.identity);
  assert.notEqual(first.pending[0].id, third.pending[0].id);
});

test("tool results and agent notices do not answer async questions; delivered desktop input does", async () => {
  const messages = [
    user(),
    ask(),
    row("t3", "tool", [
      { type: "tool-result", callId: "call-1", output: "accepted" },
    ]),
    user("u4", "Agent notice", { from: { kind: "agent" } }),
  ];
  assert.equal(
    (
      await fixture({ pages: [{ messages, hasMore: false }] }).adapter.read(
        project,
      )
    ).pending.length,
    1,
  );
  messages.push(user("u5", "> Choose?\n\nA"));
  assert.deepEqual(
    (
      await fixture({ pages: [{ messages, hasMore: false }] }).adapter.read(
        project,
      )
    ).pending,
    [],
  );
});

test("queued input remains unresolved and interrupts cancel pending questions", async () => {
  for (const flag of [
    { queued: true },
    { pendingSend: "op" },
    { deliveryState: "pending" },
    { unsent: true },
  ]) {
    const result = await fixture({
      pages: [
        {
          messages: [user(), ask(), user("u3", "answer", flag)],
          hasMore: false,
        },
      ],
    }).adapter.read(project);
    assert.equal(result.pending.length, 1);
  }
  const interrupted = row("s4", "system", [
    { type: "text", text: "Conversation interrupted" },
  ]);
  assert.deepEqual(
    (
      await fixture({
        pages: [{ messages: [ask(), interrupted], hasMore: false }],
      }).adapter.read(project)
    ).pending,
    [],
  );
});

test("pages backward until a human boundary and deduplicates overlapping call ids", async () => {
  const duplicate = ask("a3");
  const { adapter, calls } = fixture({
    pages: [
      { messages: [ask(), duplicate], hasMore: true, beforeOffset: 20 },
      { messages: [user()], hasMore: true, beforeOffset: 10 },
    ],
  });
  const result = await adapter.read(project);
  assert.equal(result.complete, true);
  assert.equal(result.pending.length, 1);
  assert.equal(
    calls.filter((c) => c.method === "nativeChat.readSession").length,
    2,
  );
});

test("incomplete and pending histories cannot establish absence", async () => {
  const capped = await fixture({
    maxPages: 1,
    pages: [{ messages: [], hasMore: true, beforeOffset: 20 }],
  }).adapter.read(project);
  assert.equal(capped.complete, false);
  const pending = await fixture({
    pages: [{ messages: [], hasMore: false, pending: true }],
  }).adapter.read(project);
  assert.equal(pending.complete, false);
});

test("rejects mismatched workspace, harness, missing provider and ambiguous terminal", async () => {
  for (const change of [
    { worktreeId: "wrong" },
    { agentType: "claude" },
    { providerSession: undefined },
    { paneKey: "other:leaf" },
  ]) {
    const candidate = tab();
    Object.assign(candidate.agentStatus, change);
    await assert.rejects(
      fixture({ tabs: [candidate] }).adapter.read(project),
      /Native session unavailable/,
    );
  }
  await assert.rejects(
    fixture({ tabs: [tab(), tab()] }).adapter.read(project),
    /Native session unavailable/,
  );
});

test("source replacement during history read fails closed", async () => {
  await assert.rejects(
    fixture({ afterTabs: [tab({ incarnationId: "inc-2" })] }).adapter.read(
      project,
    ),
    /Native session unavailable/,
  );
});

test("unsupported malformed questions fail explicitly without silently losing options", async () => {
  for (const input of [
    { questions: [{ title: "Choose?", options: ["ok", {}] }] },
    { questions: [] },
    "not JSON",
  ]) {
    const q = ask();
    q.blocks[0].input = input;
    await assert.rejects(
      fixture({
        pages: [{ messages: [user(), q], hasMore: false }],
      }).adapter.read(project),
      /Native session unavailable/,
    );
  }
});

test("emits only the final assistant message of a completed human turn with milliseconds", async () => {
  const done = tab();
  done.agentStatus.state = "done";
  done.agentStatus.lastCompletedAssistantMessage = "Final answer";
  const messages = [
    user("u1", "Feishu prompt", { timestamp: 1794237000 }),
    answer("a2", "Working on it"),
    answer("a3", "Final answer", { timestamp: "2026-11-09T12:30:00Z" }),
  ];
  const result = await fixture({
    tabs: [done],
    pages: [
      {
        messages,
        hasMore: false,
        lifecycle: { state: "completed", turnId: "turn-1" },
      },
    ],
  }).adapter.read(project);
  assert.equal(result.completions.length, 1);
  assert.equal(result.completions[0].text, "Final answer");
  assert.equal(result.completions[0].userText, "Feishu prompt");
  assert.equal(result.completions[0].userId, "u1");
  assert.equal(result.completions[0].userTimestamp, 1794237000000);
  assert.equal(
    result.completions[0].timestamp,
    Date.parse("2026-11-09T12:30:00Z"),
  );
});

test("working, interrupted, unmatched or queued turns never emit a final", async () => {
  for (const variant of ["working", "interrupted", "mismatch", "queued"]) {
    const candidate = tab();
    candidate.agentStatus.state = variant === "working" ? "working" : "done";
    candidate.agentStatus.lastCompletedAssistantMessage =
      variant === "mismatch" ? "Older final" : "Final answer";
    const messages = [user(), answer()];
    if (variant === "queued")
      messages.push(user("u4", "Next prompt", { queued: true }));
    const result = await fixture({
      tabs: [candidate],
      pages: [
        {
          messages,
          hasMore: false,
          lifecycle: {
            state: variant === "interrupted" ? "interrupted" : "working",
          },
        },
      ],
    }).adapter.read(project);
    assert.deepEqual(result.completions, []);
  }
});

test("does not expose runtime exceptions or provider history in errors", async () => {
  const adapter = new NativeSessionAdapter({
    call: async () => {
      throw new Error("token=secret transcript data");
    },
  });
  await assert.rejects(
    adapter.read(project),
    (e) =>
      e.code === "native_session_unavailable" && !e.message.includes("secret"),
  );
});

test("a completed desktop turn supersedes malformed historic question data", async () => {
  const stale = ask("a1");
  stale.blocks[0].input = "legacy malformed input";
  const result = await fixture({
    pages: [{ messages: [stale, user("u2")], hasMore: false }],
  }).adapter.read(project);
  assert.equal(result.complete, true);
  assert.deepEqual(result.pending, []);
});

test("status movement during the history read cannot prove question absence", async () => {
  const changed = tab();
  changed.agentStatus.updatedAt += 1000;
  const result = await fixture({
    afterTabs: [changed],
    pages: [{ messages: [user()], hasMore: false }],
  }).adapter.read(project);
  assert.equal(result.complete, false);
});

test("Claude final requires matching completed assistant evidence when lifecycle is absent", async () => {
  const claude = tab();
  claude.agentStatus.agentType = "claude";
  claude.agentStatus.state = "done";
  const bound = { ...project, harness: "claude" };
  const pages = [{ messages: [user(), answer()], hasMore: false }];
  const unsupported = await fixture({ tabs: [claude], pages }).adapter.read(
    bound,
  );
  assert.deepEqual(unsupported.completions, []);
  claude.agentStatus.lastCompletedAssistantMessage = "Final answer";
  const supported = await fixture({ tabs: [claude], pages }).adapter.read(
    bound,
  );
  assert.equal(supported.completions[0].text, "Final answer");
});

test("invalid explicit runtime module paths fail with a sanitized unsupported-source error", async () => {
  const adapter = new NativeSessionAdapter({
    runtimeClientPath: "/missing/orca/private/secret/client.js",
  });
  await assert.rejects(
    adapter.read(project),
    (e) =>
      e.code === "native_session_unavailable" && !e.message.includes("secret"),
  );
});

test("Pi reads only the bound session's completed active branch, not tool output or abandoned text", async (t) => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "cingcing-pi-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "session.jsonl");
  const head = {
    type: "session",
    version: 3,
    id: "session-1",
    cwd: "/project",
  };
  const entry = (id, parentId, role, content, stopReason) => ({
    type: "message",
    id,
    parentId,
    timestamp: "2026-11-10T01:00:00Z",
    message: { role, content, stopReason },
  });
  const lines = [
    head,
    entry("u1", null, "user", "old question"),
    entry(
      "a2",
      "u1",
      "assistant",
      [{ type: "text", text: "abandoned reply" }],
      "stop",
    ),
    entry("u3", "u1", "user", "market question"),
    entry(
      "a4",
      "u3",
      "assistant",
      [
        { type: "thinking", thinking: "private" },
        { type: "text", text: "working" },
      ],
      "toolUse",
    ),
    entry("t5", "a4", "toolResult", [
      { type: "text", text: "secret tool data" },
    ]),
    entry(
      "a6",
      "t5",
      "assistant",
      [{ type: "text", text: "market reply" }],
      "stop",
    ),
  ];
  lines[3].timestamp = "2026-11-10T00:59:00Z";
  await writeFile(file, lines.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const piTab = tab();
  piTab.agentStatus.agentType = "pi";
  piTab.agentStatus.state = "done";
  piTab.agentStatus.providerSession.transcriptPath = file;
  const f = fixture({ tabs: [piTab] });
  const result = await f.adapter.read({ ...project, harness: "pi" });
  assert.equal(result.complete, true);
  assert.deepEqual(result.pending, []);
  assert.equal(result.completions.length, 1);
  assert.equal(result.completions[0].text, "market reply");
  assert.equal(result.completions[0].userText, "market question");
  assert.equal(result.completions[0].userId, "u3");
  assert.equal(result.completions[0].userTimestamp, 1794272340000);
  assert.equal(result.completions[0].timestamp, 1794272400000);
  assert.equal(
    f.calls.some((c) => c.method === "nativeChat.readSession"),
    false,
  );
  for (const reason of ["toolUse", "error", "aborted", "length"]) {
    lines.at(-1).message.stopReason = reason;
    await writeFile(
      file,
      lines.map((x) => JSON.stringify(x)).join("\n") + "\n",
    );
    assert.deepEqual(
      (await f.adapter.read({ ...project, harness: "pi" })).completions,
      [],
    );
  }
  lines[0].id = "other-session";
  await writeFile(file, lines.map((x) => JSON.stringify(x)).join("\n") + "\n");
  await assert.rejects(
    f.adapter.read({ ...project, harness: "pi" }),
    /session identity/,
  );
});

test("Pi fails closed for unsafe files, wrong cwd, malformed ancestry, and source movement", async (t) => {
  const { mkdtemp, writeFile, rm, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "cingcing-pi-invalid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "session.jsonl");
  const make = () => [
    { type: "session", version: 3, id: "session-1", cwd: "/project" },
    {
      type: "message",
      id: "u1",
      parentId: null,
      message: { role: "user", content: "question" },
    },
    {
      type: "message",
      id: "a2",
      parentId: "u1",
      timestamp: "2026-11-10T01:00:00Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "reply" }],
        stopReason: "stop",
      },
    },
  ];
  const piTab = tab();
  piTab.agentStatus.agentType = "pi";
  piTab.agentStatus.state = "done";
  piTab.agentStatus.providerSession.transcriptPath = file;
  const p = { ...project, harness: "pi" };
  for (const mutate of [
    (rows) => {
      rows[0].cwd = "/another-project";
    },
    (rows) => {
      rows[2].parentId = "missing";
    },
    (rows) => {
      rows[2].parentId = "a2";
    },
    (rows) => {
      rows[2].id = "u1";
    },
  ]) {
    const rows = make();
    mutate(rows);
    await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    await assert.rejects(fixture({ tabs: [piTab] }).adapter.read(p), {
      code: "native_session_unavailable",
    });
  }
  await writeFile(
    file,
    make()
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
  const linked = join(dir, "linked.jsonl");
  await symlink(file, linked);
  const linkedTab = structuredClone(piTab);
  linkedTab.agentStatus.providerSession.transcriptPath = linked;
  await assert.rejects(fixture({ tabs: [linkedTab] }).adapter.read(p), {
    code: "native_session_unavailable",
  });
  const working = structuredClone(piTab);
  working.agentStatus.state = "working";
  assert.deepEqual(
    (await fixture({ tabs: [working] }).adapter.read(p)).completions,
    [],
  );
  const moved = structuredClone(piTab);
  moved.incarnationId = "replacement";
  await assert.rejects(
    fixture({ tabs: [piTab], afterTabs: [moved] }).adapter.read(p),
    /session changed/,
  );
  for (const type of ["custom_message", "branch_summary", "compaction"]) {
    const rows = make();
    rows.splice(2, 0, { type, id: "c1", parentId: "u1" });
    rows[3].parentId = "c1";
    await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    assert.deepEqual(
      (await fixture({ tabs: [piTab] }).adapter.read(p)).completions,
      [],
    );
  }
});

function restoredTab(handle = "term-restored") {
  const original = tab();
  return {
    ...original,
    terminal: handle,
    ptyId: "pty-restored",
    incarnationId: "inc-restored",
    agentStatus: { ...original.agentStatus, terminalHandle: handle },
  };
}

test("provider anchor survives terminal incarnation without conflating transport identity", async () => {
  const a = await fixture().adapter.read(project);
  const b = await fixture({
    tabs: [tab({ incarnationId: "inc-restored" })],
  }).adapter.read(project);
  assert.equal(a.sessionAnchor?.providerId, "session-1");
  assert.deepEqual(a.sessionAnchor, b.sessionAnchor);
  assert.notEqual(a.identity, b.identity);
});

test("locates a missing handle only by a unique verified original provider session", async () => {
  const { sessionAnchor } = await fixture().adapter.read(project);
  const f = fixture({ tabs: [restoredTab()] });
  const found = await f.adapter.locate(project, sessionAnchor);
  assert.equal(found.terminalHandle, "term-restored");
  assert.deepEqual(found.sessionAnchor, sessionAnchor);
  assert.equal(
    f.calls.filter((c) => c.method === "nativeChat.readSession").length,
    0,
  );
});

test("session relocation refuses missing proof, different session, ambiguity and a still-live old handle", async () => {
  const { sessionAnchor } = await fixture().adapter.read(project);
  const wrong = restoredTab();
  wrong.agentStatus.providerSession = {
    ...wrong.agentStatus.providerSession,
    id: "another-session",
  };
  for (const tabs of [
    [wrong],
    [restoredTab(), restoredTab("second")],
    [tab(), restoredTab()],
  ]) {
    assert.equal(
      await fixture({ tabs }).adapter.locate(project, sessionAnchor),
      null,
    );
  }
  assert.equal(
    await fixture({ tabs: [restoredTab()] }).adapter.locate(project, null),
    null,
  );
  const foreign = { ...sessionAnchor, workspacePath: "/other" };
  assert.equal(
    await fixture({ tabs: [restoredTab()] }).adapter.locate(project, foreign),
    null,
  );
});

test("session relocation rejects a changing provider incarnation during verification", async () => {
  const { sessionAnchor } = await fixture().adapter.read(project);
  const after = restoredTab();
  after.incarnationId = "changed-again";
  assert.equal(
    await fixture({ tabs: [restoredTab()], afterTabs: [after] }).adapter.locate(
      project,
      sessionAnchor,
    ),
    null,
  );
});

const logTime = 1794237000000;
const piEntry = (id, parentId, role, content, stopReason, offset = 0) => ({
  type: "message",
  id,
  parentId,
  timestamp: new Date(logTime + offset).toISOString(),
  message: { role, content, ...(stopReason ? { stopReason } : {}) },
});
const piTurns = () => [
  { type: "session", version: 3, id: "session-1", cwd: "/project" },
  piEntry("u1", null, "user", "Delivery A"),
  piEntry(
    "a2",
    "u1",
    "assistant",
    [{ type: "text", text: "Final A" }],
    "stop",
    1000,
  ),
  piEntry("u3", "a2", "user", "Delivery B", undefined, 2000),
  piEntry(
    "a4",
    "u3",
    "assistant",
    [{ type: "text", text: "Working B" }],
    "toolUse",
    3000,
  ),
];
const codexLine = (type, payload, offset = 0) => ({
  type,
  payload,
  timestamp: new Date(logTime + offset).toISOString(),
});
const codexTurns = () => [
  codexLine("session_meta", {
    id: "session-1",
    session_id: "session-1",
    cwd: "/project",
    cli_version: "0.167.0",
    source: "cli",
  }),
  codexLine("event_msg", { type: "task_started", turn_id: "turn-a" }),
  codexLine("turn_context", { turn_id: "turn-a", cwd: "/project" }),
  codexLine("event_msg", { type: "user_message", message: "Delivery A" }),
  codexLine(
    "response_item",
    {
      type: "message",
      role: "assistant",
      phase: "final_answer",
      content: [{ type: "output_text", text: "Final A" }],
    },
    1000,
  ),
  codexLine(
    "event_msg",
    {
      type: "task_complete",
      turn_id: "turn-a",
      last_agent_message: "Final A",
    },
    1100,
  ),
  codexLine("event_msg", { type: "task_started", turn_id: "turn-b" }, 2000),
  codexLine("turn_context", { turn_id: "turn-b", cwd: "/project" }, 2000),
  codexLine("event_msg", { type: "user_message", message: "Delivery B" }, 2000),
  codexLine(
    "response_item",
    {
      type: "message",
      role: "assistant",
      phase: "commentary",
      content: [{ type: "output_text", text: "Working B" }],
    },
    3000,
  ),
];
async function logFixture(t, harness, rows) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-native-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "session.jsonl");
  const save = (value = rows) =>
    writeFile(file, value.map((r) => JSON.stringify(r)).join("\n") + "\n");
  await save();
  const source = tab();
  source.agentStatus.agentType = harness;
  source.agentStatus.providerSession.transcriptPath = file;
  const f = fixture({ tabs: [source] });
  return { ...f, file, save, rows, source, project: { ...project, harness } };
}

for (const [harness, make] of [
  ["pi", piTurns],
  ["codex", codexTurns],
]) {
  test(`${harness} retains proven final A while B is working before the first poll`, async (t) => {
    const f = await logFixture(t, harness, make());
    const first = await f.adapter.read(f.project);
    assert.equal(first.completions.length, 1);
    assert.equal(first.completions[0].text, "Final A");
    assert.equal(first.completions[0].userText, "Delivery A");
    assert.equal(first.completions[0].userTimestamp, logTime);
    assert.equal(first.completions[0].historical, true);
    assert.deepEqual(
      (await f.adapter.read(f.project)).completions,
      first.completions,
    );
    assert.equal(
      first.completions.some((c) => c.text === "Working B"),
      false,
    );
  });
}

test("Pi later input never completes unfinished, failed, tool-bearing or interrupted A", async (t) => {
  const f = await logFixture(t, "pi", piTurns());
  for (const mutate of [
    (rows) => {
      rows[2].message.stopReason = "toolUse";
    },
    (rows) => {
      rows[2].message.stopReason = "error";
    },
    (rows) => {
      rows[2].message.stopReason = "aborted";
    },
    (rows) => {
      rows[2].message.stopReason = "length";
    },
    (rows) => {
      delete rows[2].message.stopReason;
    },
    (rows) => {
      rows[2].message.errorMessage = "provider failed";
    },
    (rows) => {
      rows[2].message.content.push({
        type: "toolCall",
        id: "tool",
        name: "private",
      });
    },
    (rows) => {
      delete rows[1].timestamp;
    },
    (rows) => {
      rows[2].timestamp = logTime - 1;
    },
    (rows) => {
      rows[0].parentSession = "/other/session.jsonl";
    },
    (rows) => {
      rows[3].parentId = "u1";
    }, // abandoned final A
  ]) {
    const rows = piTurns();
    mutate(rows);
    await f.save(rows);
    assert.deepEqual((await f.adapter.read(f.project)).completions, []);
  }
  for (const type of ["custom_message", "branch_summary", "compaction"]) {
    const rows = piTurns();
    rows.splice(3, 0, { type, id: "boundary", parentId: "a2" });
    rows[4].parentId = "boundary";
    await f.save(rows);
    assert.deepEqual((await f.adapter.read(f.project)).completions, []);
  }
});

test("Codex historical finals require exact successful turn evidence and root ancestry", async (t) => {
  const f = await logFixture(t, "codex", codexTurns());
  for (const mutate of [
    (rows) => {
      rows.splice(5, 1);
    }, // final text alone is not completion
    (rows) => {
      rows[5].payload.error = { message: "failed" };
    },
    (rows) => {
      rows[5].payload.turn_id = "different-turn";
    },
    (rows) => {
      rows[5].payload.last_agent_message = "a different final";
    },
    (rows) => {
      rows[5].payload.type = "turn_aborted";
    },
    (rows) => {
      rows[5].payload.root_turn_id = "foreign-root";
    },
    (rows) => {
      rows[1].payload.root_turn_id = "foreign-root";
    },
    (rows) => {
      rows[2].payload.turn_id = "foreign-turn";
    },
    (rows) => {
      rows[2].payload.cwd = "/another-project";
    },
    (rows) => {
      rows.splice(2, 1);
    }, // no verified turn context
    (rows) => {
      rows.splice(3, 1);
    }, // no human occurrence
    (rows) => {
      rows.splice(4, 0, structuredClone(rows[3]));
    }, // ambiguous steering
    (rows) => {
      rows[4].payload.phase = "commentary";
    },
    (rows) => {
      rows[4].payload.content.push({ type: "tool_call", text: "private" });
    },
    (rows) => {
      rows[4].timestamp = logTime - 1;
    },
    (rows) => {
      delete rows[3].timestamp;
    },
    (rows) => {
      rows[5].timestamp = logTime - 1;
    },
    (rows) => {
      rows.splice(6, 0, structuredClone(rows[1]));
    }, // reused turn identity
    (rows) => {
      rows.splice(6, 0, structuredClone(rows[5]));
    }, // conflicting/replayed completion
    (rows) => {
      rows[0].payload.id = "another-session";
    },
    (rows) => {
      rows[0].payload.session_id = "another-root-session";
    },
    (rows) => {
      rows[0].payload.cwd = "/another-project";
    },
    (rows) => {
      rows[0].payload.cli_version = "0.168.0";
    },
    (rows) => {
      rows[0].payload.source = { subagent: { parent_thread_id: "private" } };
    },
    (rows) => {
      rows[0].payload.forked_from_id = "parent";
    },
    (rows) => {
      rows[0].payload.parent_thread_id = "parent";
    },
    (rows) => {
      rows[0].payload.history_base = { thread_id: "private" };
    },
    (rows) => {
      rows[0].payload.subagent_history_start_ordinal = 42;
    },
    (rows) => {
      rows.push(
        codexLine("event_msg", { type: "thread_rolled_back", num_turns: 1 }),
      );
    },
    (rows) => {
      rows.push(codexLine("compacted", {}));
    },
  ]) {
    const rows = codexTurns();
    mutate(rows);
    await f.save(rows);
    assert.deepEqual((await f.adapter.read(f.project)).completions, []);
  }
  const aliases = codexTurns();
  aliases[1].payload.type = "turn_started";
  aliases[5].payload.type = "turn_complete";
  await f.save(aliases);
  assert.equal(
    (await f.adapter.read(f.project)).completions[0].text,
    "Final A",
  );
});

for (const [harness, make] of [
  ["pi", piTurns],
  ["codex", codexTurns],
]) {
  test(`${harness} returns multiple completed turns but withholds the current unfinished one`, async (t) => {
    const rows = make();
    if (harness === "pi") {
      rows.at(-1).message.stopReason = "stop";
      rows.at(-1).message.content[0].text = "Final B";
      rows.push(piEntry("u5", "a4", "user", "Delivery C", undefined, 4000));
    } else {
      rows.at(-1).payload.phase = "final_answer";
      rows.at(-1).payload.content[0].text = "Final B";
      rows.push(
        codexLine(
          "event_msg",
          {
            type: "task_complete",
            turn_id: "turn-b",
            last_agent_message: "Final B",
          },
          3100,
        ),
        codexLine(
          "event_msg",
          { type: "task_started", turn_id: "turn-c" },
          4000,
        ),
        codexLine("turn_context", { turn_id: "turn-c", cwd: "/project" }, 4000),
        codexLine(
          "event_msg",
          { type: "user_message", message: "Delivery C" },
          4000,
        ),
      );
    }
    const f = await logFixture(t, harness, rows);
    const result = await f.adapter.read(f.project);
    assert.deepEqual(
      result.completions.map((c) => [c.userText, c.text]),
      [
        ["Delivery A", "Final A"],
        ["Delivery B", "Final B"],
      ],
    );
    const moved = structuredClone(f.source);
    moved.agentStatus.updatedAt += 1000;
    assert.deepEqual(
      (
        await fixture({ tabs: [f.source], afterTabs: [moved] }).adapter.read(
          f.project,
        )
      ).completions,
      [],
    );
    const replaced = structuredClone(f.source);
    replaced.incarnationId = "other-incarnation";
    await assert.rejects(
      fixture({ tabs: [f.source], afterTabs: [replaced] }).adapter.read(
        f.project,
      ),
      /session changed/,
    );
  });
}

test("historical log reads reject unfinished records and enforce byte, line and record budgets", async (t) => {
  const f = await logFixture(t, "pi", piTurns());
  for (const raw of [
    piTurns()
      .map((r) => JSON.stringify(r))
      .join("\n"),
    piTurns()
      .map((r) => JSON.stringify(r))
      .join("\n") + '\n{"unfinished":',
    "not-json\n",
    '{"padding":"' + "x".repeat(2 * 1024 * 1024) + '"}\n',
    "{}\n".repeat(100_001),
  ]) {
    await writeFile(f.file, raw);
    await assert.rejects(f.adapter.read(f.project), {
      code: "native_session_unavailable",
    });
  }
  await truncate(f.file, 64 * 1024 * 1024 + 1);
  await assert.rejects(f.adapter.read(f.project), /transcript size/);
});

test("historical log snapshot rejects append, rewrite, truncation and path replacement during the descriptor read", async (t) => {
  for (const change of ["append", "rewrite", "truncate", "replace"]) {
    await t.test(change, async (t) => {
      const f = await logFixture(t, "pi", piTurns());
      const probe = await open(f.file, "r");
      const proto = Object.getPrototypeOf(probe);
      const read = proto.read;
      await probe.close();
      let changed = false;
      t.mock.method(proto, "read", async function (...args) {
        const result = await read.apply(this, args);
        if (!changed) {
          changed = true;
          if (change === "append") await appendFile(f.file, "{}\n");
          if (change === "rewrite")
            await writeFile(f.file, "x".repeat(result.bytesRead));
          if (change === "truncate") await truncate(f.file, 0);
          if (change === "replace") {
            await writeFile(f.file + ".replacement", "{}\n");
            await rename(f.file + ".replacement", f.file);
          }
        }
        return result;
      });
      await assert.rejects(f.adapter.read(f.project), /changed during read/);
      assert.equal(changed, true);
    });
  }
});

test("unsupported Codex log schemas and Claude retain explicit current-turn-only support", async (t) => {
  const rows = codexTurns();
  rows[0].payload.cli_version = "unknown-version";
  const f = await logFixture(t, "codex", rows);
  const result = await f.adapter.read(f.project);
  assert.equal(result.completionSupport, "current-turn-only");
  assert.deepEqual(result.completions, []);
  const claude = tab();
  claude.agentStatus.agentType = "claude";
  const historical = await fixture({
    tabs: [claude],
    pages: [{ messages: [user(), answer(), user("u3", "B")], hasMore: false }],
  }).adapter.read({ ...project, harness: "claude" });
  assert.equal(historical.completionSupport, "current-turn-only");
  assert.deepEqual(historical.completions, []);
});

test("Codex completion cannot be retroactively supplied with an input, context or final", async (t) => {
  const f = await logFixture(t, "codex", codexTurns());
  const rows = codexTurns();
  const complete = rows.splice(5, 1)[0];
  delete complete.payload.last_agent_message;
  rows.splice(2, 0, complete);
  await f.save(rows);
  assert.deepEqual((await f.adapter.read(f.project)).completions, []);
});

test("Codex historical evidence does not suppress an independently verified current final", async (t) => {
  const rows = codexTurns().slice(0, 6);
  delete rows[4].payload.phase;
  const f = await logFixture(t, "codex", rows);
  f.source.agentStatus.state = "done";
  f.source.agentStatus.lastCompletedAssistantMessage = "Final A";
  const reader = fixture({
    tabs: [f.source],
    pages: [
      {
        messages: [user("u1", "Delivery A"), answer("a2", "Final A")],
        hasMore: false,
        lifecycle: { state: "completed", turnId: "turn-a" },
      },
    ],
  });
  const result = await reader.adapter.read(f.project);
  assert.equal(result.completions.length, 1);
  assert.equal(result.completions[0].text, "Final A");
});

for (const [harness, make, count] of [
  ["pi", piTurns, 3],
  ["codex", codexTurns, 6],
]) {
  test(`${harness} completion identity survives the transition from current A to historical A`, async (t) => {
    const f = await logFixture(t, harness, make().slice(0, count));
    f.source.agentStatus.state = "done";
    f.source.agentStatus.lastCompletedAssistantMessage = "Final A";
    const before = await f.adapter.read(f.project);
    assert.equal(before.completions.length, 1);
    await f.save(make());
    f.source.agentStatus.state = "working";
    f.source.agentStatus.updatedAt += 1000;
    const after = await f.adapter.read(f.project);
    assert.equal(after.completions.length, 1);
    assert.equal(after.completions[0].id, before.completions[0].id);
  });
}

test("Codex proven history is independent of an incomplete current transcript snapshot", async (t) => {
  const f = await logFixture(t, "codex", codexTurns());
  const reader = fixture({
    tabs: [f.source],
    pages: [{ messages: [], hasMore: false, pending: true }],
  });
  const result = await reader.adapter.read(f.project);
  assert.equal(result.complete, false);
  assert.deepEqual(result.pending, []);
  assert.deepEqual(
    result.completions.map((c) => c.text),
    ["Final A"],
  );
});

test("Codex explicit failed turn yields a safe failure occurrence without final text", async (t) => {
  const rows = codexTurns().slice(0, 6);
  rows.splice(4, 1);
  rows.at(-1).payload.error = {
    message: "error decoding response body token=PRIVATE",
    codex_error_info: "other",
  };
  rows.at(-1).payload.last_agent_message = null;
  const f = await logFixture(t, "codex", rows);
  const first = await f.adapter.read(f.project);
  assert.equal(first.failures?.length, 1);
  assert.equal(first.failures[0].category, "provider_error");
  assert.equal(first.failures[0].userText, "Delivery A");
  assert.equal(first.failures[0].userTimestamp, logTime);
  assert.equal(first.failures[0].timestamp, logTime + 1100);
  assert.equal(JSON.stringify(first.failures).includes("PRIVATE"), false);
  assert.deepEqual(first.completions, []);
  f.source.agentStatus.updatedAt += 1000;
  assert.equal(
    (await f.adapter.read(f.project)).failures[0].id,
    first.failures[0].id,
  );
});

test("Pi explicit error at the stopped active leaf yields a safe failure occurrence", async (t) => {
  const rows = piTurns().slice(0, 3);
  rows[2].message.stopReason = "error";
  rows[2].message.content = [];
  rows[2].message.errorMessage = "error decoding response body token=PRIVATE";
  const f = await logFixture(t, "pi", rows);
  f.source.agentStatus.state = "done";
  f.source.agentStatus.mainAgent = {
    state: "done",
    outcome: "failure",
    stateStartedAt: logTime + 1100,
  };
  const result = await f.adapter.read(f.project);
  assert.equal(result.failures?.length, 1);
  assert.equal(result.failures[0].category, "provider_error");
  assert.equal(result.failures[0].userId, "u1");
  assert.equal(JSON.stringify(result.failures).includes("PRIVATE"), false);
  assert.deepEqual(result.completions, []);
});

test("Codex failure alerts require a terminal fault, not prose, retries, cancellation or nonfatal provider errors", async (t) => {
  const failed = () => {
    const rows = codexTurns().slice(0, 6);
    rows.splice(4, 1);
    rows.at(-1).payload.error = {
      message: "PRIVATE",
      codex_error_info: "other",
    };
    rows.at(-1).payload.last_agent_message = null;
    return rows;
  };
  const f = await logFixture(t, "codex", failed());
  for (const mutate of [
    (rows) => {
      rows.at(-1).payload.type = "error";
    },
    (rows) => {
      rows.at(-1).payload.type = "turn_aborted";
    },
    (rows) => {
      rows.at(-1).payload.error = "error decoding response body";
    },
    (rows) => {
      rows.at(-1).payload.error = [];
    },
    (rows) => {
      rows.at(-1).payload.turn_id = "other-turn";
    },
    (rows) => {
      rows[2].payload.cwd = "/other-project";
    },
    (rows) => {
      rows.splice(4, 0, structuredClone(rows[3]));
    },
    (rows) => {
      rows.at(-1).payload.error.codex_error_info = "thread_rollback_failed";
    },
    (rows) => {
      rows.at(-1).payload.error.codex_error_info = {
        active_turn_not_steerable: { turn_kind: "review" },
      };
    },
    (rows) => {
      rows.at(-1).payload.error.codex_error_info = "future_unknown_arm";
    },
  ]) {
    const rows = failed();
    mutate(rows);
    await f.save(rows);
    assert.deepEqual((await f.adapter.read(f.project)).failures, []);
  }
  const prose = codexTurns().slice(0, 6);
  prose[4].payload.content[0].text = "error decoding response body";
  prose[5].payload.last_agent_message = "error decoding response body";
  await f.save(prose);
  assert.deepEqual((await f.adapter.read(f.project)).failures, []);
});

test("Pi error alerts withhold ongoing retries, intentional/unknown endings and old desktop branches", async (t) => {
  const rows = piTurns().slice(0, 3);
  rows[2].message.stopReason = "error";
  rows[2].message.content = [];
  const f = await logFixture(t, "pi", rows);
  for (const [state, mainAgent, interrupted] of [
    ["working", undefined, false],
    ["done", { state: "working" }, false],
    ["done", { state: "done", outcome: "success" }, false],
    ["done", { state: "done", outcome: "cancellation" }, false],
    ["done", { state: "done", outcome: "superseded" }, false],
    ["done", { state: "done", outcome: "unconfirmed" }, false],
    ["done", { state: "done", outcome: "failure" }, true],
  ]) {
    Object.assign(f.source.agentStatus, { state, mainAgent, interrupted });
    assert.deepEqual((await f.adapter.read(f.project)).failures, []);
  }
  Object.assign(f.source.agentStatus, {
    state: "done",
    mainAgent: undefined,
    interrupted: false,
  });
  assert.equal((await f.adapter.read(f.project)).failures.length, 1);
  const id = (await f.adapter.read(f.project)).failures[0].id;
  f.source.incarnationId = "restored-incarnation";
  assert.equal((await f.adapter.read(f.project)).failures[0].id, id);
  rows.push(
    piEntry("u3", "u1", "user", "unrelated desktop turn", undefined, 2000),
  );
  await f.save(rows);
  assert.deepEqual((await f.adapter.read(f.project)).failures, []);
});

test("explicit Codex terminal failure excludes the same current fallback final", async (t) => {
  const rows = codexTurns().slice(0, 6);
  rows[5].payload.error = {
    message: "fake stream decoding error",
    codex_error_info: "other",
  };
  const f = await logFixture(t, "codex", rows);
  f.source.agentStatus.state = "done";
  f.source.agentStatus.lastCompletedAssistantMessage = "Final A";
  const reader = fixture({
    tabs: [f.source],
    pages: [
      {
        messages: [
          user("u1", "Delivery A", { timestamp: logTime }),
          answer("a2", "Final A", { timestamp: logTime + 1000 }),
        ],
        hasMore: false,
        lifecycle: { state: "completed", turnId: "turn-a" },
      },
    ],
  });
  const result = await reader.adapter.read(f.project);
  assert.equal(result.failures.length, 1);
  assert.deepEqual(
    result.completions,
    [],
    "an explicitly failed turn was also classified as successful",
  );
});

test("Codex failure conflict filtering preserves a different-input current fallback", async (t) => {
  for (const [lifecycle, timestamp] of [
    [true, logTime + 2000],
    [false, logTime + 2000],
  ]) {
    const rows = codexTurns().slice(0, 6);
    rows[5].payload.error = {
      message: "fake terminal error",
      codex_error_info: "other",
    };
    const f = await logFixture(t, "codex", rows);
    f.source.agentStatus.state = "done";
    f.source.agentStatus.lastCompletedAssistantMessage = "Later success";
    // A different input does not conflict with the proven failed request.
    const reader = fixture({
      tabs: [f.source],
      pages: [
        {
          messages: [
            user("u-later", "Delivery B", { timestamp }),
            answer("a-later", "Later success", { timestamp: logTime + 3000 }),
          ],
          hasMore: false,
          ...(lifecycle
            ? { lifecycle: { state: "completed", turnId: "later-turn" } }
            : {}),
        },
      ],
    });
    const result = await reader.adapter.read(f.project);
    assert.equal(result.failures.length, 1);
    assert.deepEqual(
      result.completions.map((c) => c.text),
      ["Later success"],
    );
  }
});

test("Codex terminal failure excludes ambiguous or conflicting lifecycle fallback evidence", async (t) => {
  for (const [timestamp, lifecycle] of [
    [logTime, undefined],
    [undefined, undefined],
    [logTime, { state: "completed", turnId: "different-latest-turn" }],
    [logTime + 1, { state: "completed", turnId: "different-latest-turn" }],
    [logTime + 500, { state: "completed", turnId: "different-latest-turn" }],
    [logTime + 1100, { state: "completed", turnId: "different-latest-turn" }],
    [logTime + 1101, { state: "completed", turnId: "different-latest-turn" }],
    [undefined, { state: "completed", turnId: "different-latest-turn" }],
  ]) {
    const rows = codexTurns().slice(0, 6);
    rows[5].payload.error = {
      message: "fake terminal error",
      codex_error_info: "other",
    };
    const f = await logFixture(t, "codex", rows);
    f.source.agentStatus.state = "done";
    f.source.agentStatus.lastCompletedAssistantMessage = "Final A";
    const reader = fixture({
      tabs: [f.source],
      pages: [
        {
          messages: [
            user("u1", "Delivery A", { timestamp }),
            answer("a2", "Final A", { timestamp: logTime + 1000 }),
          ],
          hasMore: false,
          ...(lifecycle ? { lifecycle } : {}),
        },
      ],
    });
    assert.deepEqual((await reader.adapter.read(f.project)).completions, []);
  }
});

test("Codex retains proven later success for the same failed input", async (t) => {
  const rows = codexTurns();
  rows[5].payload.error = {
    message: "fake terminal error",
    codex_error_info: "other",
  };
  rows[8].payload.message = "Delivery A";
  rows[9].payload.phase = "final_answer";
  rows[9].payload.content = [{ type: "output_text", text: "Later success" }];
  rows.push(
    codexLine(
      "event_msg",
      {
        type: "task_complete",
        turn_id: "turn-b",
        last_agent_message: "Later success",
      },
      3100,
    ),
  );
  const f = await logFixture(t, "codex", rows);
  f.source.agentStatus.state = "done";
  f.source.agentStatus.lastCompletedAssistantMessage = "Later success";
  const reader = fixture({
    tabs: [f.source],
    pages: [
      {
        messages: [
          user("u-later", "Delivery A", { timestamp: logTime + 2000 }),
          answer("a-later", "Later success", { timestamp: logTime + 3000 }),
        ],
        hasMore: false,
        lifecycle: { state: "completed", turnId: "turn-b" },
      },
    ],
  });
  const result = await reader.adapter.read(f.project);
  assert.equal(result.failures.length, 1);
  assert.equal(result.completions.length, 1);
  assert.equal(result.completions[0].text, "Later success");
  assert.equal(result.completions[0].historical, true);
});

test("current turn evidence tracks the last delivered human input row", async () => {
  const result = await fixture({
    pages: [
      { messages: [user("u1", "Feishu prompt"), ask(), answer()], hasMore: false },
    ],
  }).adapter.read(project);
  assert.equal(result.currentTurn.userRowId, "u1");
  assert.equal(result.currentTurn.userText, "Feishu prompt");
  assert.equal(result.currentTurn.userTimestamp, 1794237000000);
  assert.equal(result.currentTurn.tailRows, 2);
  assert.equal(result.currentTurn.lastRowId, "a3");
  assert.equal(result.currentTurn.lastRowTimestamp, 1794237000000);
  assert.equal(result.currentTurn.agentState, "working");
  assert.equal(result.currentTurn.agentUpdatedAt, 1794237005000);
  assert.equal(result.currentTurn.interrupted, false);
  assert.equal(result.currentTurn.stable, true);
  assert.equal(typeof result.currentTurn.cursor, "string");
  assert.ok(result.currentTurn.cursor.length > 0);
  assert.ok(result.currentTurn.cursor.length <= 128);
});

test("current turn evidence handles an unparseable user timestamp and an empty text", async () => {
  const result = await fixture({
    pages: [
      {
        messages: [
          user("u1", "", { timestamp: "not-a-date" }),
          user("u2", "queued later", { queued: true }),
        ],
        hasMore: false,
      },
    ],
  }).adapter.read(project);
  assert.equal(result.currentTurn.userRowId, "u1");
  assert.equal(result.currentTurn.userText, "");
  assert.equal(result.currentTurn.userTimestamp, null);
  assert.equal(result.currentTurn.tailRows, 1);
  assert.equal(result.currentTurn.lastRowId, "u2");
  assert.equal(result.currentTurn.lastRowTimestamp, 1794237000000);
});

test("a delivered user row with no following rows has an empty tail", async () => {
  const result = await fixture({
    pages: [{ messages: [user()], hasMore: false }],
  }).adapter.read(project);
  assert.equal(result.currentTurn.tailRows, 0);
  assert.equal(result.currentTurn.lastRowId, null);
  assert.equal(result.currentTurn.lastRowTimestamp, null);
});

test("a session without any delivered human input reports no current turn", async () => {
  for (const flag of [
    { queued: true },
    { pendingSend: "op" },
    { unsent: true },
    { deliveryState: "pending" },
    { stoppedBeforeStart: true },
    { awaitsRetry: true },
    { sentWhileStopping: true },
    { from: { kind: "agent" } },
  ]) {
    const result = await fixture({
      pages: [{ messages: [user("u1", "only input", flag)], hasMore: false }],
    }).adapter.read(project);
    assert.equal(result.currentTurn, null, JSON.stringify(flag));
  }
});

test("an unstable read marks the current turn evidence unstable", async () => {
  const changed = tab();
  changed.agentStatus.updatedAt += 1000;
  const result = await fixture({
    afterTabs: [changed],
    pages: [{ messages: [user(), ask()], hasMore: false }],
  }).adapter.read(project);
  assert.equal(result.currentTurn.stable, false);
  assert.equal(result.currentTurn.agentUpdatedAt, 1794237006000);
  assert.equal(result.complete, false);
});

test("the activity cursor moves with new tail rows, state and status movement but not question edits", async () => {
  const base = await fixture({
    pages: [{ messages: [user(), ask()], hasMore: false }],
  }).adapter.read(project);
  assert.equal(base.currentTurn.cursor, (await fixture({
    pages: [{ messages: [user(), ask()], hasMore: false }],
  }).adapter.read(project)).currentTurn.cursor);
  const edited = ask();
  edited.blocks[0].input.questions[0].title = "Reworded?";
  assert.equal(base.currentTurn.cursor, (await fixture({
    pages: [{ messages: [user(), edited], hasMore: false }],
  }).adapter.read(project)).currentTurn.cursor);
  assert.notEqual(base.currentTurn.cursor, (await fixture({
    pages: [{ messages: [user(), ask(), answer()], hasMore: false }],
  }).adapter.read(project)).currentTurn.cursor);
  const done = tab();
  done.agentStatus.state = "done";
  assert.notEqual(base.currentTurn.cursor, (await fixture({
    tabs: [done],
    pages: [{ messages: [user(), ask()], hasMore: false }],
  }).adapter.read(project)).currentTurn.cursor);
  const moved = tab();
  moved.agentStatus.updatedAt += 1000;
  assert.notEqual(base.currentTurn.cursor, (await fixture({
    tabs: [moved],
    pages: [{ messages: [user(), ask()], hasMore: false }],
  }).adapter.read(project)).currentTurn.cursor);
});

test("the activity cursor moves when the last row's text grows in place", async () => {
  const base = await fixture({
    pages: [{ messages: [user(), ask(), answer()], hasMore: false }],
  }).adapter.read(project);
  const grown = answer("a3", "Final answer grown in place");
  assert.notEqual(base.currentTurn.cursor, (await fixture({
    pages: [{ messages: [user(), ask(), grown], hasMore: false }],
  }).adapter.read(project)).currentTurn.cursor);
});

test("the pi path keeps its return shape without current turn evidence", async (t) => {
  const f = await logFixture(t, "pi", piTurns());
  const result = await f.adapter.read(f.project);
  assert.equal("currentTurn" in result, false);
  assert.equal(result.completions.length, 1);
});
