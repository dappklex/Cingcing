import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import { openClaudeSession } from "../src/claude-managed.mjs";

const fake = fileURLToPath(new URL("fixtures/fake-claude-stream.mjs", import.meta.url));
await chmod(fake, 0o755);

async function workspace(t, mode) {
  const dir = await mkdtemp(join(tmpdir(), "claude-managed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (mode) await writeFile(join(dir, ".fake-claude-mode"), mode);
  return dir;
}
async function loopback() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    endpoint: "http://127.0.0.1:" + server.address().port,
    async close() {
      const closed = once(server, "close");
      server.close();
      await closed;
    },
  };
}
// The executor's registry contract: one tracked child per launch, a stop
// receipt only after its physical exit.
function registry() {
  const children = new Set();
  return {
    children,
    track({ child }) {
      children.add(child);
      child.once("close", () => children.delete(child));
    },
    assertStopped() {
      if (children.size) throw new Error("close_unconfirmed");
      return { receiptId: "stopped", kind: "physical-process-stopped" };
    },
  };
}
async function open(t, { mode, endpoint, turnTimeoutMs, observe, cwd } = {}) {
  const model = endpoint ?? (await loopback());
  const mcp = await loopback();
  t.after(() => mcp.close());
  t.after(() => model.close());
  const processRegistry = registry();
  const session = await openClaudeSession({
    executable: fake,
    cwd: cwd ?? (await workspace(t, mode)),
    model: "fixture-model",
    contract: "Answer the current Feishu message.",
    contextMcp: { endpoint: mcp.endpoint + "/mcp", token: "a".repeat(64) },
    processRegistry,
    endpoint: model.endpoint,
    turnTimeoutMs,
    observe,
  });
  t.after(() => session.close());
  return { session, processRegistry, model };
}
const settle = (promise) =>
  promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

test("an owned session accepts one frame, echoes acceptance and completes", async (t) => {
  const events = [];
  const { session, processRegistry } = await open(t, {
    observe: (record) => events.push(record),
  });
  assert.deepEqual(session.capabilities, {
    provider: "claude",
    providerVersion: "2.1.81",
    capabilityVersion: "claude-2.1.81-stream-json-v1",
    ownedThread: true,
    tools: true,
    images: false,
    resume: false,
  });
  const ready = session.readTurn();
  assert.equal(ready.status, "ready");
  const seen = [];
  session.subscribe((state) => seen.push(state.status));
  const result = await settle(session.submit([{ type: "text", text: "Remember WORD-abc123. Reply OK." }]));
  assert.equal(result.error, undefined);
  assert.equal(result.value.status, "completed");
  assert.deepEqual(seen, ["submitting", "accepted", "completed"]);
  const turn = session.readTurn();
  assert.equal(turn.status, "completed");
  assert.equal(turn.turnId, result.value.turnId);
  assert.equal(turn.text, "WORD-abc123");
  assert.equal(result.value.receiptId.startsWith("result-"), true);
  // A second frame reuses the same process and session.
  const second = await session.submit([{ type: "text", text: "Return the remembered word." }]);
  assert.equal(second.status, "completed");
  assert.equal(session.readTurn().threadId, ready.threadId);
  assert.equal(processRegistry.children.size, 1);
  await session.close();
  assert.equal(processRegistry.children.size, 0);
  assert.deepEqual(processRegistry.assertStopped(), { receiptId: "stopped", kind: "physical-process-stopped" });
  assert.deepEqual(
    events.filter((e) => e.kind === "turn").map((e) => [e.status, e.code]),
    [["completed", undefined], ["completed", undefined]],
  );
  assert.ok(events.filter((e) => e.kind === "frame").every((e) => e.bytes > 0));
  const usage = events.find((e) => e.kind === "event" && e.type === "result");
  assert.deepEqual(usage.modelUsage, {
    "fixture-model": { inputTokens: 20, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  });
  // Observe records never carry prompt or reply bodies.
  assert.equal(JSON.stringify(events).includes("Remember WORD"), false);
  assert.equal(JSON.stringify(events).includes("Reply OK"), false);
});

test("a foreign session id retires the session as an unknown outcome", async (t) => {
  const { session } = await open(t, { mode: "mismatch" });
  const result = await settle(session.submit([{ type: "text", text: "hello" }]));
  assert.equal(result.error?.code, "session_mismatch");
  assert.equal(result.error?.outcome, "outcome_unknown");
  assert.equal(session.readTurn().status, "outcome_unknown");
  await assert.rejects(session.submit([{ type: "text", text: "again" }]), { code: "session_unavailable" });
});

test("a duplicate acknowledgment is never a receipt", async (t) => {
  const { session } = await open(t, { mode: "dup" });
  const result = await settle(session.submit([{ type: "text", text: "hello" }]));
  assert.equal(result.error?.code, "duplicate_ack");
  assert.equal(session.readTurn().status, "outcome_unknown");
});

test("a result without acceptance is unconfirmed", async (t) => {
  const { session } = await open(t, { mode: "unconfirmed" });
  const result = await settle(session.submit([{ type: "text", text: "hello" }]));
  assert.equal(result.error?.code, "unconfirmed_result");
  assert.equal(session.readTurn().status, "outcome_unknown");
});

test("an error result after acceptance is a confirmed failure with the accepted turn", async (t) => {
  const { session } = await open(t, { mode: "error-result" });
  const accepted = [];
  session.subscribe((state) => accepted.push(state.status));
  const result = await settle(session.submit([{ type: "text", text: "hello" }]));
  assert.equal(result.error, undefined);
  assert.equal(result.value.status, "failed");
  assert.equal(result.value.code, "provider_result_error_during_execution");
  assert.deepEqual(accepted, ["submitting", "accepted", "failed"]);
  assert.equal(session.readTurn().turnId, result.value.turnId);
});

test("a disconnect after submission is an unknown outcome", async (t) => {
  const { session } = await open(t, { mode: "disconnect" });
  const result = await settle(session.submit([{ type: "text", text: "hello" }]));
  assert.equal(result.error?.code, "disconnected");
  assert.equal(result.error?.outcome, "outcome_unknown");
  assert.equal(session.readTurn().status, "outcome_unknown");
});

test("a silent turn times out as an unknown outcome", async (t) => {
  const { session, processRegistry } = await open(t, { mode: "hang", turnTimeoutMs: 1000 });
  const started = Date.now();
  const result = await settle(session.submit([{ type: "text", text: "hello" }]));
  assert.equal(result.error?.code, "turn_timeout");
  assert.ok(Date.now() - started < 10000);
  await session.close();
  assert.equal(processRegistry.children.size, 0);
});

test("only one frame is in flight per session", async (t) => {
  const { session } = await open(t, { mode: "hang", turnTimeoutMs: 60000 });
  await assert.rejects(session.submit([{ type: "text", text: "\0" }]), { code: "invalid_options" });
  await assert.rejects(session.submit([]), { code: "invalid_options" });
  const first = settle(session.submit([{ type: "text", text: "one" }]));
  await assert.rejects(session.submit([{ type: "text", text: "two" }]), { code: "session_unavailable" });
  await session.close();
  const settled = await first;
  assert.equal(settled.error, undefined);
  assert.equal(settled.value.status, "interrupted");
  assert.equal(settled.value.code, "provider_unavailable");
  await assert.rejects(session.submit([{ type: "text", text: "three" }]), { code: "session_unavailable" });
});

test("an unqualified CLI build or a non-loopback model is refused before launch", async (t) => {
  await assert.rejects(open(t, { mode: "bad-version" }), { code: "unsupported_version" });
  const cwd = await workspace(t);
  const mcp = await loopback();
  t.after(() => mcp.close());
  await assert.rejects(
    openClaudeSession({
      executable: fake,
      cwd,
      model: "fixture-model",
      contract: "Answer.",
      contextMcp: { endpoint: mcp.endpoint + "/mcp", token: "a".repeat(64) },
      endpoint: "https://example.invalid",
    }),
    { code: "invalid_options" },
  );
  await assert.rejects(
    openClaudeSession({
      executable: "claude",
      cwd,
      model: "fixture-model",
      contract: "Answer.",
      contextMcp: { endpoint: mcp.endpoint + "/mcp", token: "a".repeat(64) },
      endpoint: mcp.endpoint,
    }),
    { code: "invalid_options" },
  );
});
