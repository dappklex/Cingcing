import test from "node:test";
import assert from "node:assert/strict";
import { OrcaAdapter } from "../src/orca.mjs";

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
