import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  createContextMcp,
  contextToolDefinitions,
} from "../src/context-tools.mjs";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { openCodexSession } from "../src/codex-managed.mjs";
import { selectCodex170WireContract } from "../src/codex-wire-contract.mjs";
const executable = fileURLToPath(
  new URL("fixtures/fake-codex-app-server.mjs", import.meta.url),
);
const token = "ab".repeat(32);
// Reveal the private protocol opener only in this copy of the module. No
// exported runtime surface accepts 0.170 or a fake executable.
async function offlineWireOpener() {
  const url = new URL("../src/codex-managed.mjs", import.meta.url);
  const source = await readFile(url, "utf8");
  const anchored = source.replace(
    /from "(\.\/[^"]+)"/g,
    (_, path) => `from ${JSON.stringify(new URL(path, url).href)}`,
  );
  const testModule = anchored + "\nexport { openCodexWireSession };";
  const encoded = Buffer.from(testModule).toString("base64");
  return (await import("data:text/javascript;base64," + encoded))
    .openCodexWireSession;
}
const release170 = {
  providerVersion: "0.170.0",
  platform: "darwin-arm64",
  sourceCommit: "29eb79e9866b3262a777fdf8195c1b9e63684c91",
  nativeSha256:
    "9248cfeebec9b4cc3034d5114caab10fbf426cbfa79dba410c5fa1b72762abd6",
  modelId: "gpt-6.1-sol",
};
async function fixture(t, mode = "context-normal") {
  const cwd = await mkdtemp(join(tmpdir(), "cingcing-context-owned-test-"));
  const state = {
    authorized: true,
    expiresAt: Date.now() + 60000,
    requests: [],
    reads: 0,
    messages: 0,
    authFailures: 0,
    bodyErrors: 0,
    envelopeErrors: 0,
    maxEnvelope: 0,
  };
  let session;
  const http = createServer(async (req, res) => {
    if (req.url !== "/mcp" || req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    if (
      !state.authorized ||
      Date.now() >= state.expiresAt ||
      req.headers.authorization !== `Bearer ${token}`
    ) {
      state.authFailures++;
      res.writeHead(401).end();
      return;
    }
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const message = JSON.parse(body);
      state.requests.push({
        method: message.method,
        tool: message.params?.name,
      });
      const server = createContextMcp({
        read: async () => {
          state.reads++;
          if (Buffer.byteLength(state.resultText ?? "") > 200000) {
            state.bodyErrors++;
            throw Error("fake body budget");
          }
          return {
            messages: [{ text: state.resultText ?? "UNTRUSTED_TOOL_DATA" }],
          };
        },
        message: async () => {
          state.messages++;
          if (Buffer.byteLength(state.resultText ?? "") > 200000) {
            state.bodyErrors++;
            throw Error("fake body budget");
          }
          return { text: state.resultText ?? "UNTRUSTED_MESSAGE" };
        },
      });
      if (state.catalog)
        server.setRequestHandler(ListToolsRequestSchema, async () => {
          const tools = structuredClone(contextToolDefinitions);
          if (state.catalog === "extra")
            tools.push({
              name: "write_scope",
              inputSchema: { type: "object" },
            });
          if (state.catalog === "schema")
            tools[0].inputSchema.properties.scope = { type: "string" };
          if (state.catalog === "annotation")
            tools[0].annotations.readOnlyHint = false;
          return { tools };
        });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      // Emulate the HTTP service's response contract at the real SDK boundary,
      // without modifying its implementation in this worker's checkout.
      const send = transport.send.bind(transport);
      transport.send = async (response, options) => {
        if (
          Object.hasOwn(response, "result") &&
          Buffer.byteLength(JSON.stringify(response)) > 1024 * 1024
        ) {
          state.envelopeErrors++;
          response = {
            ...response,
            result: {
              isError: true,
              content: [
                { type: "text", text: "Context response exceeds budget" },
              ],
            },
          };
        }
        state.maxEnvelope = Math.max(
          state.maxEnvelope,
          Buffer.byteLength(JSON.stringify(response)),
        );
        return send(response, options);
      };
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, message);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${http.address().port}/mcp`;
  await writeFile(join(cwd, ".fake-mode.json"), JSON.stringify({ mode }));
  const options = {
    executable,
    cwd,
    model: "fake-model",
    contract: "Short trusted contract.",
    contextMcp: { endpoint, token },
    // Real subprocess + SDK + official schema compilation can contend with
    // other IDE workers; these cases test payload/identity, not timeout policy.
    requestTimeoutMs: 20000,
    turnTimeoutMs: 20000,
  };
  t.after(async () => {
    await session?.close();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
    await rm(cwd, { recursive: true, force: true });
  });
  return {
    cwd,
    state,
    options,
    open: async (override = {}, opener = openCodexSession) =>
      (session = await opener({ ...options, ...override })),
    trace: async () =>
      (await readFile(join(cwd, ".fake-trace.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse),
  };
}
test("quarantined 0.170 parser validates two owned offline turns and scoped inventory", async (t) => {
  const f = await fixture(t, "context-codex170");
  const openWire = await offlineWireOpener();
  const selected = selectCodex170WireContract(release170);
  const s = await f.open({ model: release170.modelId }, (options) =>
    openWire(options, selected),
  );
  assert.deepEqual(s.capabilities, {
    providerVersion: "0.170.0",
    ownedThread: true,
    tools: true,
    images: false,
    resume: false,
  });
  const accepted = [];
  s.subscribe((value) => {
    if (value.status === "accepted") accepted.push(value.turnId);
  });
  for (const turn of [1, 2]) {
    const receipt = await s.submit([
      { type: "text", text: "Fixture-only context" },
    ]);
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.turnId, "turn-" + turn);
    assert.equal(receipt.text, "result " + turn);
    assert.equal(receipt.toolCalls[0].tool, "conversation_read");
    assert.equal("contentTokenCount" in receipt, false);
  }
  assert.deepEqual(accepted, ["turn-1", "turn-2"]);
  assert.equal(f.state.reads, 2);
  const trace = await f.trace();
  assert.deepEqual(
    trace
      .filter((r) => r.method === "thread/start")
      .map(({ params }) => [
        params.model,
        params.sandbox,
        params.approvalPolicy,
        params.ephemeral,
      ]),
    [[release170.modelId, "read-only", "never", true]],
  );
  assert.ok(
    trace.some(
      (r) =>
        r.method === "mcpServerStatus/list" &&
        r.params.threadId === "owned-thread",
    ),
  );
  await s.close();
  const { pid } = JSON.parse(
    await readFile(join(f.cwd, ".fake-process.json"), "utf8"),
  );
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("0.170 wire refuses wrong version, model, provider or sandbox and legacy stays pinned", async (t) => {
  const openWire = await offlineWireOpener();
  const selected = selectCodex170WireContract(release170);
  const openSelected = (options) => openWire(options, selected);
  const options = { model: release170.modelId };
  for (const kind of [
    "wrong-version",
    "wrong-model",
    "wrong-provider",
    "wrong-sandbox",
  ]) {
    const f = await fixture(t, "context-codex170-" + kind);
    await assert.rejects(f.open(options, openSelected), {
      code: kind === "wrong-version" ? "unsupported_version" : "open_failed",
    });
    assert.equal(f.state.reads, 0);
  }
  const selectedFixture = await fixture(t, "context-codex170");
  await assert.rejects(selectedFixture.open(options), {
    code: "unsupported_version",
  });
  await assert.rejects(
    selectedFixture.open({ ...options, providerContract: selected }),
    { code: "capability_unavailable" },
  );
  const legacy = await fixture(t, "context-legacy-new-count");
  const legacySession = await legacy.open();
  assert.equal(
    (await legacySession.submit([{ type: "text", text: "Fixture" }])).status,
    "outcome_unknown",
  );
  for (const mode of ["invalid-count", "count-alias"]) {
    const invalid = await fixture(t, "context-codex170-" + mode);
    const invalidSession = await invalid.open(options, openSelected);
    assert.equal(
      (await invalidSession.submit([{ type: "text", text: "Fixture" }])).status,
      "outcome_unknown",
    );
  }
  const excessInventory = await fixture(t, "context-codex170");
  excessInventory.state.catalog = "extra";
  await assert.rejects(excessInventory.open(options, openSelected), {
    code: "open_failed",
  });
  assert.equal(excessInventory.state.reads, 0);
});
test("owned context MCP is enabled only after real child HTTP discovery and a connected thread inventory", async (t) => {
  const f = await fixture(t),
    s = await f.open();
  assert.equal(s.capabilities.tools, true);
  assert.ok(f.state.requests.some((r) => r.method === "initialize"));
  assert.ok(f.state.requests.some((r) => r.method === "tools/list"));
  assert.equal(f.state.reads, 0);
  const states = [];
  s.subscribe((value) => states.push(value));
  const result = await s.submit([
    { type: "text", text: "Read current context" },
  ]);
  assert.equal(result.status, "completed");
  assert.equal(result.text, "result 1");
  assert.deepEqual(result.toolCalls, [
    {
      itemId: "context-turn-1",
      tool: "conversation_read",
      status: "completed",
    },
  ]);
  assert.equal(f.state.reads, 1);
  const trace = await f.trace();
  assert.ok(trace.some((r) => r.method === "config/read"));
  assert.ok(
    trace.some(
      (r) =>
        r.method === "mcpServerStatus/list" &&
        r.params.threadId === "owned-thread",
    ),
  );
  assert.equal(JSON.stringify(trace).includes(token), false);
  assert.equal(JSON.stringify(trace).includes("UNTRUSTED_TOOL_DATA"), false);
  assert.equal(JSON.stringify(states).includes("FAKE_PRIVATE"), false);
  assert.equal(JSON.stringify(states).includes("UNTRUSTED_TOOL_DATA"), false);
  const info = JSON.parse(
    await readFile(join(f.cwd, ".fake-process.json"), "utf8"),
  );
  assert.equal(info.envKeys.includes("CINGCING_CONTEXT_CAP_TOKEN"), true);
  assert.equal(JSON.stringify(info.argv).includes(token), false);
  assert.equal(info.config.includes(token), false);
  assert.match(
    info.config,
    /bearer_token_env_var = "CINGCING_CONTEXT_CAP_TOKEN"/,
  );
  assert.match(info.config, /inherit = "none"/);
  assert.match(info.config, /trust_level = "untrusted"/);
  assert.equal(
    (await stat(join(info.home, "config.toml"))).mode & 0o777,
    0o600,
  );
  assert.equal(
    JSON.parse(
      await readFile(join(f.cwd, ".fake-version-env.json"), "utf8"),
    ).includes("CINGCING_CONTEXT_CAP_TOKEN"),
    false,
  );
});

test("trusted context descriptor is captured before asynchronous private-home creation", async (t) => {
  const f = await fixture(t);
  const opening = f.open();
  f.options.contextMcp.token = "cd".repeat(32);
  const session = await opening;
  assert.equal(session.capabilities.tools, true);
  assert.equal(f.state.authFailures, 0);
});

test("only canonical loopback /mcp and a private 64hex token are accepted before spawn", async (t) => {
  const f = await fixture(t);
  for (const endpoint of [
    "https://127.0.0.1:123/mcp",
    "http://localhost:123/mcp",
    "http://[::1]:123/mcp",
    "http://127.0.0.1:0/mcp",
    "http://127.0.0.1:65536/mcp",
    "http://127.0.0.1:00123/mcp",
    "http://127.0.0.1:123/mcp/",
    "http://127.0.0.1:123/%6dcp",
    "http://x:y@127.0.0.1:123/mcp",
    "http://127.0.0.1:123/mcp?token=x",
    "http://127.0.0.1:123/mcp#x",
  ]) {
    await assert.rejects(
      f.open({ contextMcp: { endpoint, token } }),
      (e) =>
        e.code === "context_mcp_unavailable" && !e.message.includes(endpoint),
    );
  }
  for (const descriptor of [
    null,
    {},
    { endpoint: f.options.contextMcp.endpoint, token: "A".repeat(64) },
    { endpoint: f.options.contextMcp.endpoint, token: "fake" },
    { ...f.options.contextMcp, scope: "other" },
  ])
    await assert.rejects(f.open({ contextMcp: descriptor }));
  await assert.rejects(stat(join(f.cwd, ".fake-process.json")), {
    code: "ENOENT",
  });
});

test("authentication and tool discovery failures cannot enable tools or submit a turn", async (t) => {
  for (const kind of [
    "bad-token",
    "expired",
    "extra",
    "schema",
    "annotation",
  ]) {
    await t.test(kind, async (t) => {
      const f = await fixture(t);
      if (kind === "expired") f.state.expiresAt = Date.now() - 1;
      if (["extra", "schema", "annotation"].includes(kind))
        f.state.catalog = kind;
      await assert.rejects(
        f.open(
          kind === "bad-token"
            ? {
                contextMcp: { ...f.options.contextMcp, token: "cd".repeat(32) },
              }
            : {},
        ),
        (e) => e.outcome === "not_submitted" && !e.message.includes(token),
      );
      assert.equal(
        (await f.trace()).some((r) => r.method === "turn/start"),
        false,
      );
      assert.equal(f.state.reads, 0);
    });
  }
});

test("effective config, inventory and startup must prove the fixed restricted server", async (t) => {
  for (const mode of [
    "config-extra",
    "config-redirect",
    "config-helper",
    "config-shell",
    "config-trust",
    "not-connected",
    "state-unknown",
    "auth-unknown",
    "tools-error",
    "inventory-extra",
    "origin-foreign",
    "pagination",
    "startup-foreign",
    "startup-unknown",
  ]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t, "context-" + mode);
      await assert.rejects(
        f.open(),
        (e) =>
          e.outcome === "not_submitted" && !e.message.includes("FAKE_PRIVATE"),
      );
      assert.equal(
        (await f.trace()).some((r) => r.method === "turn/start"),
        false,
      );
      assert.equal(f.state.reads, 0);
      if (mode.startsWith("config-")) assert.equal(f.state.requests.length, 0);
    });
  }
});

test("both registered tools use native MCP items and preserve explicit authorization failure without replay", async (t) => {
  const message = await fixture(t, "context-message"),
    session = await message.open();
  assert.deepEqual(
    (await session.submit([{ type: "text", text: "Get fake message" }]))
      .toolCalls,
    [{ itemId: "context-turn-1", tool: "message_get", status: "completed" }],
  );
  assert.equal(message.state.messages, 1);
  const revoked = await fixture(t),
    s = await revoked.open();
  revoked.state.authorized = false;
  const states = [];
  s.subscribe((value) => states.push(value));
  const result = await s.submit([
    { type: "text", text: "Context after revoke" },
  ]);
  assert.equal(result.status, "completed"); // Provider turn settled; the failed read remains explicit.
  assert.deepEqual(result.toolCalls, [
    { itemId: "context-turn-1", tool: "conversation_read", status: "failed" },
  ]);
  assert.equal(revoked.state.reads, 0);
  assert.equal(revoked.state.authFailures, 1);
  assert.equal(JSON.stringify([result, states]).includes(token), false);
  assert.equal(
    JSON.stringify([result, states]).includes("FAKE_PRIVATE"),
    false,
  );
  assert.equal(
    (await revoked.trace()).filter((r) => r.method === "turn/start").length,
    1,
  );
});

test("schema-valid failed MCP items retain failure even when result content is present", async (t) => {
  const f = await fixture(t, "context-failed-result"),
    s = await f.open();
  const result = await s.submit([
    { type: "text", text: "One explicit failure" },
  ]);
  assert.equal(result.status, "completed");
  assert.deepEqual(result.toolCalls, [
    { itemId: "context-turn-1", tool: "conversation_read", status: "failed" },
  ]);
  assert.equal(f.state.reads, 1);
});

test("expiration after registration is enforced by the next HTTP tool call", async (t) => {
  const f = await fixture(t),
    s = await f.open();
  f.state.expiresAt = Date.now() - 1;
  const result = await s.submit([{ type: "text", text: "Expired context" }]);
  assert.equal(result.toolCalls[0].status, "failed");
  assert.equal(f.state.reads, 0);
  assert.equal(f.state.authFailures, 1);
});

test("unknown, conflicting and uncertain MCP flows never complete or automatically repeat input", async (t) => {
  for (const mode of [
    "tool-unknown",
    "tool-foreign",
    "tool-scope",
    "progress-foreign",
    "tool-unfinished",
    "tool-status",
    "tool-contradiction",
    "tool-uncertain",
    "tool-item-reuse",
  ]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t, "context-" + mode),
        s = await f.open();
      const result = await s.submit([{ type: "text", text: "One attempt" }]);
      assert.equal(result.status, "outcome_unknown");
      assert.equal(JSON.stringify(result).includes(token), false);
      await assert.rejects(
        s.submit([{ type: "text", text: "Retry" }]),
        (e) => e.outcome === "not_submitted",
      );
      await s.close();
      assert.equal(
        (await f.trace()).filter((r) => r.method === "turn/start").length,
        1,
      );
      assert.ok(f.state.reads <= 1);
      if (mode === "tool-uncertain") {
        assert.equal(f.state.reads, 1);
        assert.equal(result.toolCalls[0].status, "outcome_unknown");
      }
    });
  }
});

for (const mode of ["context-large-read", "context-message"]) {
  test(`large bounded SDK context results preserve the session: ${mode}`, async (t) => {
    const f = await fixture(t, mode),
      s = await f.open();
    for (const text of ["界".repeat(45000), "界".repeat(66666) + "aa"]) {
      f.state.resultText = text;
      const result = await s.submit([
        { type: "text", text: "Read bounded context unchanged" },
      ]);
      assert.equal(result.status, "completed");
      assert.equal(result.toolCalls[0].status, "completed");
      assert.equal(f.state.resultText, text);
    }
    for (const [text, expected] of [
      ["x".repeat(200001), "bodyErrors"],
      ['"'.repeat(200000), "envelopeErrors"],
    ]) {
      f.state.resultText = text;
      const result = await s.submit([
        { type: "text", text: "Bounded tool error" },
      ]);
      assert.equal(result.status, "completed");
      assert.equal(result.toolCalls[0].status, "failed");
      assert.equal(f.state[expected], 1);
      assert.equal(f.state.resultText, text);
      f.state.resultText = "small result";
      const next = await s.submit([
        { type: "text", text: "A new current input" },
      ]);
      assert.equal(next.status, "completed");
      assert.equal(next.toolCalls[0].status, "completed");
    }
    assert.ok(f.state.maxEnvelope <= 1024 * 1024);
    const trace = await f.trace();
    assert.equal(trace.filter((r) => r.method === "turn/start").length, 6);
    assert.equal(f.state.reads + f.state.messages, 6);
    assert.equal(
      trace.some((r) => JSON.stringify(r).includes("界")),
      false,
    );
    if (mode === "context-message") {
      // Independent boundary scenario, explicitly release the earlier owner;
      // finite process wire capacity is never evaded by automatic task replay.
      await s.close();
      const near = await fixture(t, mode);
      near.state.resultText = '"'.repeat(174000);
      const owned = await near.open();
      assert.equal(
        (
          await owned.submit([
            { type: "text", text: "Independent near-limit input" },
          ])
        ).status,
        "completed",
      );
      assert.ok(
        near.state.maxEnvelope > 1040000 &&
          near.state.maxEnvelope <= 1024 * 1024,
      );
      assert.equal(
        (await near.trace()).filter((r) => r.method === "turn/start").length,
        1,
      );
    }
  });
}

test("all observed types reserve item identity through start/completion and final snapshots", async (t) => {
  for (const type of ["plan", "user", "reasoning", "commentary"]) {
    for (const stage of ["started", "completed"]) {
      for (const target of ["mcp", "final"]) {
        await t.test(`${stage} ${type} to ${target}`, async (t) => {
          const f = await fixture(
              t,
              `context-identity-${stage}-${type}-${target}`,
            ),
            s = await f.open();
          assert.equal(
            (await s.submit([{ type: "text", text: "One attempt" }])).status,
            "outcome_unknown",
          );
          await assert.rejects(s.submit([{ type: "text", text: "No replay" }]));
          await s.close();
          assert.equal(
            (await f.trace()).filter((r) => r.method === "turn/start").length,
            1,
          );
        });
      }
    }
  }
});

test("closed items cannot restart, complete twice or receive a later delta", async (t) => {
  for (const kind of ["repeat", "restart", "late-delta"]) {
    await t.test(kind, async (t) => {
      const f = await fixture(t, "context-identity-" + kind),
        s = await f.open();
      assert.equal(
        (await s.submit([{ type: "text", text: "One input" }])).status,
        "outcome_unknown",
      );
    });
  }
});

test("a completed unphased agent item cannot later become a final answer", async (t) => {
  const f = await fixture(t, "context-identity-completed-unphased-final"),
    s = await f.open();
  assert.equal(
    (await s.submit([{ type: "text", text: "One input" }])).status,
    "outcome_unknown",
  );
});

test("observed item registry preserves valid streams and has a shared 128 item bound", async (t) => {
  for (const [mode, expected] of [
    ["context-identity-valid", "completed"],
    ["context-identity-count-126", "completed"],
    ["context-identity-count-127", "outcome_unknown"],
  ]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t, mode),
        s = await f.open();
      const result = await s.submit([{ type: "text", text: "Current input" }]);
      assert.equal(result.status, expected);
      if (expected === "completed") assert.equal(result.text, "result 1");
    });
  }
});

test("completed MCP and agent final IDs cannot change to other observed item types or phases", async (t) => {
  for (const source of ["mcp", "final"])
    for (const type of ["plan", "user", "reasoning", "commentary"]) {
      await t.test(`${source} to ${type}`, async (t) => {
        const f = await fixture(t, `context-identity-from-${source}-${type}`),
          s = await f.open();
        assert.equal(
          (await s.submit([{ type: "text", text: "One input" }])).status,
          "outcome_unknown",
        );
        await assert.rejects(s.submit([{ type: "text", text: "No replay" }]));
      });
    }
});

test("inventory reply followed by a foreign notification in the same write rejects open and confirms cleanup", async (t) => {
  const f = await fixture(t, "context-review-open-failure");
  await assert.rejects(f.open(), (e) => e.outcome === "not_submitted");
  const info = JSON.parse(
    await readFile(join(f.cwd, ".fake-process.json"), "utf8"),
  );
  assert.throws(() => process.kill(info.pid, 0), { code: "ESRCH" });
  await assert.rejects(stat(info.home), { code: "ENOENT" });
  assert.equal(
    (await f.trace()).filter((r) => r.method === "turn/start").length,
    0,
  );
});

test("ACK MCP identity conflicts with subsequent events fail closed without replay", async (t) => {
  const f = await fixture(t, "context-review-snapshot-conflict"),
    s = await f.open();
  assert.equal(
    (await s.submit([{ type: "text", text: "one input" }])).status,
    "outcome_unknown",
  );
  await assert.rejects(
    s.submit([{ type: "text", text: "no replay" }]),
    (e) => e.outcome === "not_submitted",
  );
});

for (const path of ["ack", "started"])
  for (const status of ["inProgress", "completed", "failed"])
    for (const conflict of status === "inProgress"
      ? ["same", "args"]
      : ["same", "args", "outcome"])
      test(`${path} snapshot ${status} MCP ${conflict} retains identity and terminal outcome`, async (t) => {
        const f = await fixture(
            t,
            `context-snapshot-${path}-${status}-${conflict}`,
          ),
          s = await f.open();
        const result = await s.submit([{ type: "text", text: "one input" }]);
        assert.equal(
          result.status,
          conflict === "same" ? "completed" : "outcome_unknown",
        );
        if (conflict === "same")
          assert.equal(
            result.toolCalls[0].status,
            status === "failed" ? "failed" : "completed",
          );
        else
          await assert.rejects(
            s.submit([{ type: "text", text: "no replay" }]),
            (e) => e.outcome === "not_submitted",
          );
        assert.equal(
          (await f.trace()).filter((r) => r.method === "turn/start").length,
          1,
        );
        assert.ok(!JSON.stringify(result).includes("FAKE_SNAPSHOT_ERROR"));
      });

for (const [event, fields] of [
  ["completion", ["item", "delta", "message"]],
  ["status", ["item", "delta", "turn", "message"]],
  ["error", ["item", "delta", "turn", "message"]],
  ["startup", ["item", "delta", "turn", "message"]],
  ["progress", ["item", "delta", "turn"]],
  ["item", ["delta", "turn", "message"]],
])
  for (const field of fields)
    for (const size of ["small", "large"])
      test(`${event} unclassified params.${field} ${size} stays in the envelope budget`, async (t) => {
        const f = await fixture(
            t,
            `context-unclassified-${event}-${field}-${size}`,
          ),
          s = await f.open();
        const result = await s.submit([{ type: "text", text: "one input" }]);
        assert.equal(
          result.status,
          size === "small" ? "completed" : "outcome_unknown",
        );
        if (size === "large") {
          assert.equal(result.code, "turn_envelope_capacity_exceeded");
          await assert.rejects(
            s.submit([{ type: "text", text: "no replay" }]),
            (e) => e.outcome === "not_submitted",
          );
        }
        assert.equal(
          (await f.trace()).filter((r) => r.method === "turn/start").length,
          1,
        );
      });
