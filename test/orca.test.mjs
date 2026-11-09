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
