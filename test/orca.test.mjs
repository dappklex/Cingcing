import test from "node:test";
import assert from "node:assert/strict";
import { OrcaAdapter } from "../src/orca.mjs";

test("mail requires a receipt matching the submitted seat, destination, and source", async () => {
  const input = {
    fromHandle: "seat",
    toSessionId: "session",
    subject: "飞书来信 source",
    body: "business text",
  };
  const message = {
    id: "msg_1",
    from_handle: input.fromHandle,
    to_handle: "orca_session_id:session",
    subject: input.subject,
  };
  const adapter = new OrcaAdapter({
    run: async () => ({
      stdout: JSON.stringify({
        ok: true,
        result: { message, mutation: { requestId: "req_1" } },
      }),
    }),
  });
  assert.deepEqual(await adapter.sendSessionMail(input), {
    messageId: "msg_1",
    requestId: "req_1",
  });
  message.to_handle = "orca_session_id:unexpected";
  await assert.rejects(adapter.sendSessionMail(input), /无法核对/);
});

test("mail cannot authorize a truncated agent list or ambiguous main worktree", async () => {
  const mains = ["/main", "/second"].map((path) => ({
    repoId: "repo", path, id: "repo::" + path, isMainWorktree: true, hostId: "local",
  }));
  const adapter = new OrcaAdapter({
    run: async (_bin, [command]) => ({
      stdout: JSON.stringify({
        ok: true,
        result: command === "agent"
          ? { agents: [], truncated: true }
          : { worktrees: mains },
      }),
    }),
  });
  await assert.rejects(adapter.sessions(), /inventory unavailable/);
  await assert.rejects(
    adapter.authorizedMainWorkspace({ worktreeId: "repo::/main" }, { strict: true }),
    /ambiguous/,
  );
});

test("routes text literally to the bound terminal and reports acceptance separately from execution", async () => {
  const calls = [];
  const adapter = new OrcaAdapter({
    run: async (bin, args, options) => {
      calls.push({ bin, args, options });
      if (args[0] === "terminal" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              terminals: [
                {
                  handle: "term-a",
                  worktreeId: "repo::/tmp/a",
                  agentIdentity: "codex",
                },
              ],
            },
          }),
        };
      if (args[1] === "read")
        return {
          stdout: JSON.stringify({ ok: true, result: { text: "ready" } }),
        };
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            accepted: true,
            requestId: "r1",
            stages: ["input_accepted"],
          },
        }),
      };
    },
  });
  const result = await adapter.send(
    {
      workspacePath: "/tmp/a",
      worktreeId: "repo::/tmp/a",
      terminalHandle: "term-a",
      harness: "codex",
    },
    "$(touch /tmp/unsafe)",
  );
  assert.equal(result.status, "input_accepted");
  assert.equal(result.requestId, "r1");
  const call = calls.at(-1);
  assert.ok(call.args.includes("term-a"));
  assert.ok(call.args.includes("$(touch /tmp/unsafe)"));
  assert.equal(call.options.shell, false);
  assert.ok(!call.args.includes("--interrupt"));
});

test("a stale terminal is never replaced with another agent in the workspace", async () => {
  let sent = false;
  const adapter = new OrcaAdapter({
    run: async (_bin, args) => {
      if (args[1] === "send") sent = true;
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            terminals: [
              { handle: "other", worktreeId: "r", agentIdentity: "codex" },
            ],
          },
        }),
      };
    },
  });
  const result = await adapter.send(
    {
      workspacePath: "/tmp",
      worktreeId: "r",
      terminalHandle: "stale",
      harness: "codex",
    },
    "hello",
  );
  assert.equal(result.status, "blocked");
  assert.equal(sent, false);
});

test("lost send response is uncertain, never marked safe to retry", async () => {
  const adapter = new OrcaAdapter({
    run: async (_bin, args) => {
      if (args[1] === "list")
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              terminals: [
                { handle: "t", worktreeId: "r", agentIdentity: "codex" },
              ],
            },
          }),
        };
      if (args[1] === "read") return { stdout: '{"ok":true,"result":{}}' };
      throw new Error("timeout");
    },
  });
  assert.equal(
    (
      await adapter.send(
        {
          workspacePath: "/tmp",
          worktreeId: "r",
          terminalHandle: "t",
          harness: "codex",
        },
        "hello",
      )
    ).status,
    "uncertain",
  );
});

function sender(send) {
  return new OrcaAdapter({
    run: async (_bin, args) => {
      if (args[1] === "list")
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              terminals: [
                { handle: "t", worktreeId: "r", agentIdentity: "codex" },
              ],
            },
          }),
        };
      if (args[1] === "read") return { stdout: '{"ok":true,"result":{}}' };
      return send();
    },
  });
}
const project = {
  workspacePath: "/tmp",
  worktreeId: "r",
  terminalHandle: "t",
  harness: "codex",
};

test("actual CLI nested prompt receipt records turn start and request identity", async () => {
  const adapter = sender(() => ({
    stdout: JSON.stringify({
      ok: true,
      result: {
        send: {
          accepted: true,
          prompt: {
            requestId: "real-request",
            stages: ["input_accepted", "turn_started"],
          },
        },
      },
    }),
  }));
  assert.deepEqual(await adapter.send(project, "hello"), {
    status: "turn_started",
    requestId: "real-request",
  });
});

test("normal nonzero exit preserves explicit structured refusal", async () => {
  for (const code of ["agent_prompt_blocked", "terminal_handle_stale"]) {
    const adapter = sender(() => {
      throw Object.assign(new Error("command failed"), {
        code: 1,
        stdout: JSON.stringify({ ok: false, error: { code } }),
      });
    });
    assert.equal((await adapter.send(project, "hello")).status, "blocked");
  }
  const adapter = sender(() => {
    throw Object.assign(new Error("command failed"), {
      code: 1,
      stdout: JSON.stringify({
        ok: true,
        result: { send: { accepted: false } },
      }),
    });
  });
  assert.equal((await adapter.send(project, "hello")).status, "blocked");
});

test("killed CLI never trusts partial refusal output as proof of non-submission", async () => {
  const adapter = sender(() => {
    throw Object.assign(new Error("timeout"), {
      code: 1,
      killed: true,
      signal: "SIGTERM",
      stdout: JSON.stringify({
        ok: false,
        error: { code: "agent_prompt_blocked" },
      }),
    });
  });
  assert.equal((await adapter.send(project, "hello")).status, "uncertain");
});

test("provision starts a waiting owner before task and communication bootstrap", async () => {
  const calls = [];
  const adapter = new OrcaAdapter({
    run: async (_bin, args) => {
      calls.push(args);
      const result =
        args[0] === "worktree"
          ? { worktree: { id: "w" } }
          : args[0] === "agent"
            ? { launch: { outcome: { handle: "t" } } }
            : {};
      return { stdout: JSON.stringify({ ok: true, result }) };
    },
  });
  assert.deepEqual(
    await adapter.provision("/tmp/new", "Immediately implement SECRET-GOAL"),
    { worktreeId: "w", terminalHandle: "t" },
  );
  const prompt = calls.at(-1)[calls.at(-1).indexOf("--prompt") + 1];
  assert.ok(!prompt.includes("SECRET-GOAL"));
  assert.match(prompt, /等待/);
});

test("Claude terminal delivery requires its bound harness and worktree", async () => {
  const sent = [];
  const adapter = new OrcaAdapter({
    run: async (_bin, args) => {
      if (args[1] === "list")
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              terminals: [
                {
                  handle: "claude-owner",
                  worktreeId: "w",
                  agentIdentity: "claude",
                },
              ],
            },
          }),
        };
      if (args[1] === "read") return { stdout: '{"ok":true,"result":{}}' };
      sent.push(args);
      return { stdout: '{"ok":true,"result":{"send":{"accepted":true}}}' };
    },
  });
  const binding = {
    workspacePath: "/tmp",
    worktreeId: "w",
    terminalHandle: "claude-owner",
    harness: "claude",
  };
  assert.equal(
    (await adapter.send({ ...binding, harness: "codex" }, "wrong harness"))
      .status,
    "blocked",
  );
  assert.equal(
    (await adapter.send({ ...binding, worktreeId: "other" }, "wrong workspace"))
      .status,
    "blocked",
  );
  assert.equal(sent.length, 0);
  assert.equal(
    (await adapter.send(binding, "continue")).status,
    "input_accepted",
  );
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes("claude-owner"));
});

test("target discovery confines terminal identities to the same local project", async () => {
  const calls = [];
  const adapter = new OrcaAdapter({
    run: async (_bin, args) => {
      calls.push(args);
      const worktree = args[args.indexOf("--worktree") + 1];
      const result =
        args[0] === "worktree"
          ? {
              worktrees: [
                {
                  id: "repo::/tmp/core",
                  path: "/tmp/core",
                  repoId: "repo",
                  displayName: "core",
                },
                {
                  id: "repo::/tmp/child",
                  path: "/tmp/child",
                  repoId: "repo",
                  displayName: "child",
                },
                {
                  id: "repo2::/tmp/foreign",
                  path: "/tmp/foreign",
                  repoId: "repo2",
                },
                {
                  id: "repo::/tmp/remote",
                  path: "/tmp/remote",
                  repoId: "repo",
                  hostId: "remote",
                },
                {
                  id: "repo::/tmp/mismatch",
                  path: "/tmp/wrong",
                  repoId: "repo",
                },
                {
                  id: "repo::/tmp/archived",
                  path: "/tmp/archived",
                  repoId: "repo",
                  isArchived: true,
                },
                { id: "repo::/tmp/gone", path: "/tmp/gone", repoId: "repo" },
              ],
            }
          : {
              terminals:
                worktree === "id:repo::/tmp/core"
                  ? [
                      {
                        handle: "owner",
                        worktreeId: "repo::/tmp/core",
                        agentIdentity: "claude",
                      },
                      {
                        handle: "business",
                        worktreeId: "repo::/tmp/core",
                        agentIdentity: "pi",
                      },
                      { handle: "shell", worktreeId: "repo::/tmp/core" },
                    ]
                  : [
                      {
                        handle: "child",
                        worktreeId: "repo::/tmp/child",
                        agentIdentity: "codex",
                      },
                      {
                        handle: "spoof",
                        worktreeId: "repo2::/tmp/foreign",
                        agentIdentity: "codex",
                      },
                    ],
            };
      if (worktree === "id:repo::/tmp/gone")
        throw new Error("missing workspace");
      return { stdout: JSON.stringify({ ok: true, result }) };
    },
  });
  const targets = await adapter.targets({
    workspacePath: "/tmp/core",
    worktreeId: "repo::/tmp/core",
    terminalHandle: "owner",
    harness: "claude",
    name: "ri",
  });
  assert.deepEqual(
    targets.map((t) => [t.id, t.harness, t.worktreeId]),
    [
      ["owner", "claude", "repo::/tmp/core"],
      ["business", "pi", "repo::/tmp/core"],
      ["child", "codex", "repo::/tmp/child"],
    ],
  );
  assert.equal(targets[2].workspacePath, "/tmp/child");
  assert.match(targets[2].label, /child/);
  assert.ok(
    !calls.some(
      (a) =>
        a.includes("id:repo2::/tmp/foreign") ||
        a.includes("id:repo::/tmp/remote") ||
        a.includes("id:repo::/tmp/mismatch") ||
        a.includes("id:repo::/tmp/archived"),
    ),
  );
});

test("folder target discovery includes only its exact workspace", async () => {
  const adapter = new OrcaAdapter({
    run: async (_bin, args) => ({
      stdout: JSON.stringify({
        ok: true,
        result:
          args[0] === "worktree"
            ? { worktrees: [] }
            : {
                terminals: [
                  {
                    handle: "t",
                    worktreeId: "folder:x",
                    agentIdentity: "codex",
                  },
                  {
                    handle: "bad",
                    worktreeId: "folder:y",
                    agentIdentity: "codex",
                  },
                ],
              },
      }),
    }),
  });
  assert.deepEqual(
    (
      await adapter.targets({
        workspacePath: "/tmp",
        worktreeId: "folder:x",
        terminalHandle: "t",
        harness: "codex",
        name: "folder",
      })
    ).map((t) => t.id),
    ["t"],
  );
});

test("native reset commands are literal, harness mapped, and reject arbitrary commands", async () => {
  for (const [harness, input, expected] of [
    ["codex", "/clear", "/clear"],
    ["claude", "/new", "/clear"],
    ["pi", "/clear", "/new"],
  ]) {
    const sent = [];
    const adapter = new OrcaAdapter({
      run: async (_bin, args) => {
        if (args[1] === "list")
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                terminals: [
                  { handle: "t", worktreeId: "r", agentIdentity: harness },
                ],
              },
            }),
          };
        if (args[1] === "read") return { stdout: '{"ok":true,"result":{}}' };
        sent.push(args);
        return { stdout: '{"ok":true,"result":{"send":{"accepted":true}}}' };
      },
    });
    assert.equal(
      (await adapter.command({ ...project, harness }, input)).status,
      "input_accepted",
    );
    assert.equal(sent[0][sent[0].indexOf("--text") + 1], expected);
    await assert.rejects(
      adapter.command({ ...project, harness }, "/clear\nrun dangerous"),
    );
    assert.equal(sent.length, 1);
  }
});

test("Pi without a model reports a setup block before submitting user input", async () => {
  const adapter = new OrcaAdapter({
    run: async (_bin, args) => ({
      stdout: JSON.stringify({
        ok: true,
        result:
          args[1] === "list"
            ? {
                terminals: [
                  { handle: "pi", worktreeId: "r::/p", agentIdentity: "pi" },
                ],
              }
            : args[1] === "read"
              ? {
                  terminal: {
                    tail: [
                      "Warning: No models available. Use /login",
                      "↑0 ↓0 unknown",
                    ],
                  },
                }
              : { accepted: true },
      }),
    }),
  });
  const r = await adapter.send(
    {
      workspacePath: "/p",
      worktreeId: "r::/p",
      terminalHandle: "pi",
      harness: "pi",
    },
    "行情",
  );
  assert.equal(r.status, "blocked");
  assert.match(r.error, /模型/);
});

// The real Orca 1.4.281 `orchestration worker-list --json` page shape,
// desensitized (keys and value vocabulary verified read-only on the host):
// workers[].{dispatchId, taskId, state, outcome, liveness, agent, terminal,
// terminalState, workspace, host}, scope.{source}, nextCursor, warnings.
// state ∈ succeeded/failed/stopped/abandoned/ready/unsupervised;
// terminalState ∈ released/retained/release_unknown/—(absent);
// liveness ∈ live/exited/unverifiable. Rows with a finished or failed run
// and no dispatch terminal carry NO terminal key at all (380 of the real
// 716 rows).
const workerRow = (terminal, over = {}) => ({
  dispatchId: "ctx_" + terminal,
  taskId: "task_" + terminal,
  state: "ready",
  outcome: null,
  liveness: "live",
  agent: "claude",
  terminal,
  terminalState: "retained",
  workspace: { path: "/synthetic/ws" },
  host: "local",
  ...over,
});
const workerPage = (workers, { nextCursor = null, source = "all" } = {}) => ({
  ok: true,
  result: {
    workers,
    scope: { source },
    nextCursor,
    warnings: nextCursor ? ["Showing 100 of 712 Dispatches, newest first"] : [],
  },
});
const workerAdapter = (page) => {
  const seen = [];
  const adapter = new OrcaAdapter({
    run: async (_exe, args) => {
      seen.push(args);
      return { stdout: JSON.stringify(page(args, seen.length)) };
    },
  });
  return { adapter, seen };
};

test("B1 worker pages follow the real contract: workers[].terminal, nextCursor, scope", async () => {
  const { adapter, seen } = workerAdapter((args) =>
    args.includes("--cursor")
      ? workerPage([workerRow("term_w2")], { source: "bound" })
      : workerPage(
          [workerRow("term_w1"), workerRow("structworker_x"), workerRow("term_done", { state: "succeeded", outcome: "succeeded", liveness: "exited", terminalState: "released" }), workerRow("term_stopped", { state: "stopped", liveness: "exited", terminalState: "released" }), workerRow("term_abandoned", { state: "abandoned", liveness: "unverifiable", terminalState: "released" })],
          { nextCursor: "page-2" },
        ),
  );
  const out = await adapter.listWorkerTerminals();
  // Live workers occupy their terminals; finished ones release them.
  assert.deepEqual([...out.workerTerminals].sort(), [
    "structworker_x",
    "term_w1",
    "term_w2",
  ]);
  // Pagination follows nextCursor with --cursor, once per page.
  assert.equal(seen.length, 2);
  assert.deepEqual(
    seen[1].slice(seen[1].indexOf("--cursor"), seen[1].indexOf("--cursor") + 2),
    ["--cursor", "page-2"],
  );
  // A bound-scope page anywhere proves the range incomplete: no auto.
  assert.equal(out.autoAllowed, false);
});

test("B1 unknown worker states keep the terminal conservatively occupied", async () => {
  const { adapter } = workerAdapter(() =>
    workerPage([
      workerRow("term_stateless", { state: undefined }),
      workerRow("term_exiting", { state: "finalizing", terminalState: "retained" }),
    ]),
  );
  const out = await adapter.listWorkerTerminals();
  assert.equal(out.autoAllowed, true);
  assert.deepEqual([...out.workerTerminals].sort(), [
    "term_exiting",
    "term_stateless",
  ]);
});

test("B1 a page that cannot prove completeness or structure forbids auto", async () => {
  // Missing scope: the range cannot be proven complete.
  {
    const { adapter } = workerAdapter(() => ({
      ok: true,
      result: { workers: [workerRow("term_w1")], nextCursor: null },
    }));
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false);
    assert.equal(out.workerTerminals.has("term_w1"), true);
  }
  // A row without a recognizable terminal key: structure unknown.
  {
    const { adapter } = workerAdapter(() =>
      workerPage([workerRow("term_w1"), { dispatchId: "ctx_x" }]),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false);
    // The recognizable rows are still collected.
    assert.equal(out.workerTerminals.has("term_w1"), true);
  }
  // workers missing or not an array: page structure unknown.
  {
    const { adapter } = workerAdapter(() => ({
      ok: true,
      result: { scope: { source: "all" }, nextCursor: null },
    }));
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false);
  }
});

test("B1 interrupted, duplicated, or over-limit pagination degrades, never lies", async () => {
  // A page failure mid-pagination keeps what it saw and forbids auto.
  {
    const { adapter } = workerAdapter((args, n) =>
      n === 1
        ? workerPage([workerRow("term_w1")], { nextCursor: "page-2" })
        : (() => {
            const e = new Error("orca down");
            e.code = 1;
            throw e;
          })(),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false);
    assert.equal(out.workerTerminals.has("term_w1"), true);
  }
  // A server that returns the same nextCursor twice must not loop forever.
  {
    const { adapter, seen } = workerAdapter(() =>
      workerPage([workerRow("term_w1")], { nextCursor: "page-2" }),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false);
    assert.ok(seen.length < 10);
  }
  // Endless pages hit the page cap: incomplete range, bounded calls.
  {
    const { adapter, seen } = workerAdapter((_args, n) =>
      workerPage([workerRow("term_w" + n)], { nextCursor: "page-" + (n + 1) }),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false);
    assert.equal(seen.length, 64);
    assert.equal(out.workerTerminals.size, 64);
  }
  // A clean single page with nothing more stays automatic.
  {
    const { adapter, seen } = workerAdapter(() =>
      workerPage([workerRow("term_w1")]),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, true);
    assert.equal(seen.length, 1);
    assert.deepEqual([...out.workerTerminals], ["term_w1"]);
  }
});

// B1-1: a handle-less row is a finished (or failed) dispatch record with no
// terminal left to occupy — the real host carries 380 of these on every
// page, and each one must not switch every automatic mode off. Only a row
// that still reports liveness (or reports nothing) stays conservative.
test("B1-1 clearly-ended handle-less rows are history, not occupancy: no degrade", async () => {
  const handleless = (state, liveness) => ({
    dispatchId: "ctx_h" + Math.random(),
    taskId: "task_h",
    state,
    outcome: state,
    liveness,
    agent: "claude",
    workspace: { path: "/synthetic/ws" },
    host: "local",
  });
  const { adapter } = workerAdapter(() =>
    workerPage([
      handleless("succeeded", "unverifiable"),
      handleless("succeeded", "exited"),
      handleless("failed", "unverifiable"),
      handleless("failed", "exited"),
      handleless("stopped", "exited"),
      workerRow("term_w1"),
    ]),
  );
  const out = await adapter.listWorkerTerminals();
  assert.equal(out.autoAllowed, true);
  assert.deepEqual([...out.workerTerminals], ["term_w1"]);
});

test("B1-1 a handle-less row that still reports liveness degrades the round", async () => {
  const handleless = (state, liveness) => ({
    dispatchId: "ctx_h",
    taskId: "task_h",
    state,
    outcome: state,
    liveness,
    agent: "claude",
    workspace: { path: "/synthetic/ws" },
    host: "local",
  });
  for (const liveness of ["live", undefined]) {
    const { adapter } = workerAdapter(() =>
      workerPage([handleless("succeeded", liveness), workerRow("term_w1")]),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false, "liveness " + String(liveness));
    assert.equal(out.workerTerminals.has("term_w1"), true);
  }
});

test("B1-1 real-proportion pages: 100 handle-less records + handle rows over two pages stay automatic", async () => {
  const handleless = (i) => ({
    dispatchId: "ctx_" + i,
    taskId: "task_" + i,
    state: i % 5 === 0 ? "failed" : "succeeded",
    outcome: i % 5 === 0 ? "failed" : "succeeded",
    liveness: i % 2 ? "unverifiable" : "exited",
    agent: "claude",
    workspace: { path: "/synthetic/ws" },
    host: "local",
  });
  const { adapter, seen } = workerAdapter((args) =>
    args.includes("--cursor")
      ? workerPage([
          ...Array.from({ length: 40 }, (_, i) => handleless(i)),
          workerRow("term_w2", {
            state: "succeeded",
            outcome: "succeeded",
            liveness: "exited",
            terminalState: "released",
          }),
        ])
      : workerPage([
          ...Array.from({ length: 100 }, (_, i) => handleless(i)),
          workerRow("term_w1"),
          workerRow("structworker_x"),
        ], { nextCursor: "page-2" }),
  );
  const out = await adapter.listWorkerTerminals();
  assert.equal(out.autoAllowed, true);
  assert.equal(seen.length, 2);
  assert.deepEqual([...out.workerTerminals].sort(), [
    "structworker_x",
    "term_w1",
  ]);
});

// R-b: release needs the run to be over AND the host to have released the
// terminal. A retained terminal still belongs to the orchestration layer
// (the six live retained rows on the real host), release_unknown and
// missing terminalState are unproven, and a failed run never proves a
// clean release.
test("R-b only a done state with a released, not-live terminal frees the handle", async () => {
  const cases = [
    ["succeeded+released+exited (dominant real shape)", { state: "succeeded", outcome: "succeeded", liveness: "exited", terminalState: "released" }, false],
    ["succeeded+retained+exited", { state: "succeeded", outcome: "succeeded", liveness: "exited", terminalState: "retained" }, true],
    ["succeeded+retained+live (the real host's 6 live rows)", { state: "succeeded", outcome: "succeeded", liveness: "live", terminalState: "retained" }, true],
    ["succeeded+release_unknown+unverifiable", { state: "succeeded", outcome: "succeeded", liveness: "unverifiable", terminalState: "release_unknown" }, true],
    ["succeeded with terminalState missing", { state: "succeeded", outcome: "succeeded", liveness: "unverifiable", terminalState: undefined }, true],
    ["succeeded+released but still live", { state: "succeeded", outcome: "succeeded", liveness: "live", terminalState: "released" }, true],
    ["stopped+released+exited", { state: "stopped", liveness: "exited", terminalState: "released" }, false],
    ["abandoned+released+exited", { state: "abandoned", liveness: "exited", terminalState: "released" }, false],
    ["abandoned+retained+unverifiable (real rows)", { state: "abandoned", liveness: "unverifiable", terminalState: "retained" }, true],
    ["failed+released+exited stays occupied", { state: "failed", outcome: "failed", liveness: "exited", terminalState: "released" }, true],
    ["ready+released+live stays occupied", { state: "ready", liveness: "live", terminalState: "released" }, true],
    ["unknown state+released+exited stays occupied", { state: "finalizing", liveness: "exited", terminalState: "released" }, true],
  ];
  for (const [label, over, occupied] of cases) {
    const { adapter } = workerAdapter(() =>
      workerPage([workerRow("term_x", over)]),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(
      out.workerTerminals.has("term_x"),
      occupied,
      label,
    );
  }
});

// F2 (fix round 3): a handle-less row may only be read as finished history
// when the run itself reached a state this code knows ended AND nothing
// still reports it alive. An active or unknown row whose liveness happens
// to read exited/unverifiable is not proof of an ended dispatch — it must
// keep the round manual.
test("F2 handle-less rows are history only with a known end state and no live evidence", async () => {
  const handleless = (state, liveness) => ({
    dispatchId: "ctx_h" + Math.random(),
    taskId: "task_h",
    state,
    outcome: state ?? null,
    liveness,
    agent: "claude",
    workspace: { path: "/synthetic/ws" },
    host: "local",
  });
  // Known ended states (failed included: the real host carries 23 failed
  // handle-less rows) with no live evidence are history.
  for (const state of ["succeeded", "failed", "stopped", "abandoned"])
    for (const liveness of ["exited", "unverifiable"]) {
      const { adapter } = workerAdapter(() =>
        workerPage([handleless(state, liveness)]),
      );
      const out = await adapter.listWorkerTerminals();
      assert.equal(out.autoAllowed, true, `${state}/${liveness}`);
    }
  // Active, queued, in-review, or unknown states are NOT history, no matter
  // what the liveness column says (the 14 cells the round-2 review flagged).
  for (const state of [
    "ready",
    "running",
    "pending",
    "queued",
    "unsupervised",
    "waiting-for-review",
    undefined,
  ])
    for (const liveness of ["exited", "unverifiable"]) {
      const { adapter } = workerAdapter(() =>
        workerPage([handleless(state, liveness)]),
      );
      const out = await adapter.listWorkerTerminals();
      assert.equal(out.autoAllowed, false, `${state}/${liveness}`);
    }
  // Live evidence keeps the round manual even for a done state, and the
  // occupancy the other rows proved is preserved in every refusing case.
  for (const state of ["succeeded", "failed", "ready"]) {
    const { adapter } = workerAdapter(() =>
      workerPage([handleless(state, "live"), workerRow("term_w1")]),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false, state + "/live");
    assert.equal(out.workerTerminals.has("term_w1"), true, state + "/live");
  }
});

// F3 (fix round 3): an illegal nextCursor type is a malformed page, not the
// end of the range — it must forbid the automatic modes while keeping the
// occupancy the earlier pages already proved. Only null, undefined and the
// empty string mean "no more pages".
test("F3 an illegal nextCursor type forbids auto and keeps the known occupancy", async () => {
  for (const bad of [123, 1.5, true, false, 0, { page: 2 }, ["page-2"]]) {
    const { adapter, seen } = workerAdapter(() =>
      workerPage([workerRow("term_w1")], { nextCursor: bad }),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false, JSON.stringify(bad));
    assert.equal(
      out.workerTerminals.has("term_w1"),
      true,
      "partial occupancy kept: " + JSON.stringify(bad),
    );
    assert.equal(seen.length, 1, "no paging past a malformed cursor");
  }
  for (const end of [null, undefined, ""]) {
    const { adapter, seen } = workerAdapter(() =>
      workerPage([workerRow("term_w1")], { nextCursor: end }),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, true, String(end));
    assert.equal(seen.length, 1);
    assert.deepEqual([...out.workerTerminals], ["term_w1"]);
  }
});

// R1 (integrated-candidate ruling): a terminal field that is EXPLICITLY
// present but not a string is malformed page data — the row can be neither
// trusted as occupancy nor read as released history, so the automatic modes
// stay off while occupancy other rows already proved is kept. A normal
// missing field (undefined/null) is not malformation: the F2 history path
// stays usable.
test("R1 an explicitly malformed terminal field forbids auto; a missing one stays history", async () => {
  for (const bad of [12345, 1.5, true, { id: "term_x" }, ["term_x"]]) {
    const { adapter } = workerAdapter(() =>
      workerPage([
        workerRow("term_ok", {
          state: "succeeded",
          outcome: "succeeded",
          liveness: "exited",
          terminalState: "released",
          terminal: bad,
        }),
      ]),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false, JSON.stringify(bad));
    assert.equal(
      out.workerTerminals.size,
      0,
      "no handle from a malformed row: " + JSON.stringify(bad),
    );
  }
  // Proven occupancy from other rows survives the malformed one.
  {
    const { adapter } = workerAdapter(() =>
      workerPage([
        workerRow("term_bad", {
          state: "succeeded",
          outcome: "succeeded",
          liveness: "exited",
          terminalState: "released",
          terminal: 12345,
        }),
        workerRow("term_w1"),
      ]),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, false);
    assert.equal(out.workerTerminals.has("term_w1"), true);
    assert.equal(out.workerTerminals.has("term_bad"), false);
  }
  // A missing terminal field rides the F2 history gate: an ended row stays
  // history and the automatic modes stay available.
  for (const missing of [undefined, null]) {
    const { adapter } = workerAdapter(() =>
      workerPage([
        workerRow("term_hist", {
          state: "succeeded",
          outcome: "succeeded",
          liveness: "exited",
          terminalState: "released",
          terminal: missing,
        }),
      ]),
    );
    const out = await adapter.listWorkerTerminals();
    assert.equal(out.autoAllowed, true, String(missing));
  }
});

test("Pi historical warning does not block a configured current model", async () => {
  const adapter = new OrcaAdapter({
    run: async (_b, args) => ({
      stdout: JSON.stringify({
        ok: true,
        result:
          args[1] === "list"
            ? {
                terminals: [
                  { handle: "pi", worktreeId: "r::/p", agentIdentity: "pi" },
                ],
              }
            : args[1] === "read"
              ? {
                  terminal: {
                    tail: [
                      "Warning: No models available. Use /login",
                      "↑1 ↓1 deepseek-v4-flash",
                    ],
                  },
                }
              : { accepted: true },
      }),
    }),
  });
  assert.equal(
    (
      await adapter.send(
        {
          workspacePath: "/p",
          worktreeId: "r::/p",
          terminalHandle: "pi",
          harness: "pi",
        },
        "行情",
      )
    ).status,
    "input_accepted",
  );
});
