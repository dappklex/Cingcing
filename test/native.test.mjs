import test from "node:test";
import assert from "node:assert/strict";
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
