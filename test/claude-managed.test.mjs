import test from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  claudeCredentialRef,
  claudeLiveGateway,
  claudeQualifiedEndpoint,
  openClaudeSession,
} from "../src/claude-managed.mjs";

const fake = fileURLToPath(new URL("fixtures/fake-claude-stream.mjs", import.meta.url));
await chmod(fake, 0o755);
// The stand-in that records environment facts (never values) for the
// credential path; see fixtures/claude-env-probe.mjs.
const probe = fileURLToPath(new URL("fixtures/claude-env-probe.mjs", import.meta.url));
await chmod(probe, 0o755);
// The adapter creates its owned HOME under os.tmpdir(). Other test files run
// in parallel and share that directory, so the "nothing was created" checks
// below get a private TMPDIR for this file.
const privateTmp = await mkdtemp(join(tmpdir(), "claude-managed-tmp-"));
process.env.TMPDIR = privateTmp;
process.on("exit", () => rmSync(privateTmp, { recursive: true, force: true }));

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
  // The build refusal is marked as never having started anything; the
  // malformed options refusal is not (the executor never issues one).
  await assert.rejects(open(t, { mode: "bad-version" }), (error) => error.code === "unsupported_version" && error.neverStarted === true);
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

// Live gateway qualification. A synthetic value stands in for the credential;
// nothing here contacts the gateway: the stand-in only records facts.
const SECRET = "synthetic-test-credential-" + "q".repeat(23);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const gateway = claudeLiveGateway.endpoint;
const gatewayVariants = [
  gateway + "/",
  gateway + "?",
  gateway + "?x=1",
  gateway + "#f",
  gateway + "/v1",
  gateway.slice(0, -"/anthropic".length),
  "https://open.bigmodel.cn",
  "https://user@" + gateway.slice("https://".length),
  "https://user:pw@" + gateway.slice("https://".length),
  "https://open.bigmodel.cn:443/api/anthropic",
  "http://open.bigmodel.cn/api/anthropic",
  "https://OPEN.bigmodel.cn/api/anthropic",
  "https://open.bigmodel.cn.example.org/api/anthropic",
  "https://open.bigmodel.cn.evil.example/api/anthropic",
  "https://open.bigmodel.cn@evil.example/api/anthropic",
  "https://open.bigmodel.cn/api/anthropic ",
  " " + gateway,
  gateway + "\n",
  "https://open.bigmodel.cn//api/anthropic",
  "https://open.bigmodel.cn/api/Anthropic",
  "",
];
const ownedHomes = async () =>
  (await readdir(tmpdir())).filter((n) => n.startsWith("cingcing-claude-owned-")).sort();
const credentialOf = (get, projectId = "project-1", profileId = "profile-1") => ({
  projectId,
  profileId,
  get,
});
const liveOptions = (cwd, mcp, credential, extra = {}) => ({
  executable: probe,
  cwd,
  model: claudeLiveGateway.models[0],
  contract: "Answer the current Feishu message.",
  contextMcp: { endpoint: mcp.endpoint + "/mcp", token: "a".repeat(64) },
  endpoint: gateway,
  ...(credential === undefined ? {} : { credential }),
  ...extra,
});
async function mcpOnly(t) {
  const mcp = await loopback();
  t.after(() => mcp.close());
  return mcp;
}
// macOS adds __CF_USER_TEXT_ENCODING to every process regardless of the
// environment it is given (verified with `env -i`); it is not the adapter's.
const adapterKeys = (keys) => keys.filter((k) => k !== "__CF_USER_TEXT_ENCODING");
const facts = async (cwd, phase) => {
  for (let i = 0; i < 500; i++) {
    try {
      return JSON.parse(await readFile(join(cwd, `.claude-env-probe-${phase}.json`), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`no ${phase} facts`);
};

test("the reviewed gateway is matched as the exact URL and its credential reference is bound to two verified ids", () => {
  assert.equal(Object.isFrozen(claudeLiveGateway), true);
  assert.equal(Object.isFrozen(claudeLiveGateway.models), true);
  assert.equal(claudeLiveGateway.authEnv, "ANTHROPIC_AUTH_TOKEN");
  assert.deepEqual([...claudeLiveGateway.models], ["glm-5.4"]);
  assert.equal(claudeQualifiedEndpoint(gateway), true);
  assert.equal(claudeQualifiedEndpoint("http://127.0.0.1:1234"), true);
  for (const variant of gatewayVariants)
    assert.equal(claudeQualifiedEndpoint(variant), false, JSON.stringify(variant));
  for (const variant of [
    undefined,
    null,
    1,
    new String(gateway),
    "http://127.0.0.1:1234/",
    "http://127.0.0.1:1234/x",
    "http://127.0.0.1:1234?x",
    "http://127.0.0.1:1234#x",
    "http://u@127.0.0.1:1234",
    "http://localhost:1234",
    "http://127.0.0.1",
    "https://127.0.0.1:1234",
    "http://127.0.0.1:1234\n",
  ])
    assert.equal(claudeQualifiedEndpoint(variant), false);
  assert.equal(claudeCredentialRef("project-1", "profile-1"), "claude:project-1:profile-1");
  assert.equal(claudeCredentialRef("a".repeat(128), "b"), "claude:" + "a".repeat(128) + ":b");
  for (const [projectId, profileId] of [
    ["", "profile-1"],
    [undefined, "profile-1"],
    [null, "profile-1"],
    [1, "profile-1"],
    ["a:b", "profile-1"],
    ["project-1", "a:b"],
    ["project-1", ""],
    ["project-1", undefined],
    ["project-1", "a/b"],
    ["-a", "profile-1"],
    [".a", "profile-1"],
    ["_a", "profile-1"],
    ["a".repeat(129), "profile-1"],
    ["project-1", "a".repeat(129)],
    ["a b", "profile-1"],
    [" project-1", "profile-1"],
    ["project-1\n", "profile-1"],
    ["próject-1", "profile-1"],
    ["a\\b", "profile-1"],
    ["a\tb", "profile-1"],
  ])
    assert.equal(claudeCredentialRef(projectId, profileId), null);
});

test("the live gateway needs a reviewed model and a well-formed project-bound credential before anything is created", async (t) => {
  const cwd = await workspace(t);
  const mcp = await mcpOnly(t);
  const homes = await ownedHomes();
  let reads = 0;
  const reader = async () => {
    reads++;
    return SECRET;
  };
  for (const [options, code] of [
    [liveOptions(cwd, mcp), "invalid_options"],
    [liveOptions(cwd, mcp, null), "invalid_options"],
    [liveOptions(cwd, mcp, credentialOf(reader, "a:b")), "invalid_options"],
    [liveOptions(cwd, mcp, credentialOf(reader, "", "profile-1")), "invalid_options"],
    [liveOptions(cwd, mcp, credentialOf(reader, "project-1", "")), "invalid_options"],
    [liveOptions(cwd, mcp, { get: reader }), "invalid_options"],
    [liveOptions(cwd, mcp, { projectId: "project-1", profileId: "profile-1" }), "invalid_options"],
    [liveOptions(cwd, mcp, { ...credentialOf(reader), extra: "x" }), "invalid_options"],
    [liveOptions(cwd, mcp, credentialOf(null)), "invalid_options"],
    [liveOptions(cwd, mcp, credentialOf(reader), { model: "glm-5.3-flash" }), "invalid_options"],
    [liveOptions(cwd, mcp, credentialOf(reader), { model: "GLM-5.4" }), "invalid_options"],
    [liveOptions(cwd, mcp, credentialOf(reader), { model: undefined }), "invalid_options"],
    [liveOptions(cwd, mcp, credentialOf(reader), { endpoint: mcp.endpoint }), "invalid_options"],
    ...gatewayVariants.map(
      (endpoint) => [liveOptions(cwd, mcp, credentialOf(reader), { endpoint }), "invalid_options"],
    ),
  ]) {
    await assert.rejects(openClaudeSession(options), {
      code,
      outcome: "not_submitted",
      message: `Claude session: ${code}`,
    });
  }
  // Nothing was read, created or launched: the refusals are pure validation.
  assert.equal(reads, 0);
  assert.deepEqual(await ownedHomes(), homes);
  assert.deepEqual(await readdir(cwd), []);
});

test("a missing or unreadable credential is visible as waiting_credentials after the build is qualified", async (t) => {
  const cwd = await workspace(t);
  const mcp = await mcpOnly(t);
  const homes = await ownedHomes();
  const keys = [];
  for (const value of [
    null,
    undefined,
    "",
    "  ",
    "\n",
    42,
    {},
    () => SECRET,
    "x".repeat(4097),
    "bad\0token",
    Symbol("x"),
  ]) {
    const result = await settle(
      openClaudeSession(
        liveOptions(cwd, mcp, credentialOf(async (key) => {
          keys.push(key);
          return value;
        })),
      ),
    );
    assert.equal(result.value, undefined);
    assert.equal(result.error?.code, "waiting_credentials");
    assert.equal(result.error?.outcome, "not_submitted");
    assert.equal(result.error?.message, "Claude session: waiting_credentials");
    // The refusal carries the executor's evidence that nothing was started.
    assert.equal(result.error?.neverStarted, true);
    assert.equal(result.error?.cause, undefined);
  }
  // A reader that throws is the same visible refusal, with the error dropped.
  const thrown = await settle(
    openClaudeSession(
      liveOptions(cwd, mcp, credentialOf(async (key) => {
        keys.push(key);
        throw new Error("synthetic-secret");
      })),
    ),
  );
  assert.equal(thrown.error?.code, "waiting_credentials");
  assert.equal(thrown.error?.neverStarted, true);
  assert.equal(String(thrown.error?.stack).includes("synthetic-secret"), false);
  assert.deepEqual(keys, Array(12).fill("claude:project-1:profile-1"));
  assert.deepEqual(await ownedHomes(), homes);
  // The installed-build probe ran with PATH alone and nothing else was created.
  assert.deepEqual(adapterKeys((await facts(cwd, "version")).keys), ["PATH"]);
  assert.equal((await facts(cwd, "version")).authTokenSha256, null);
  assert.equal((await readdir(cwd)).includes(".claude-env-probe-session.json"), false);
});

test("the resolved executable pin refuses before the version probe, credential, or managed spawn", async (t) => {
  const cwd = await workspace(t);
  const mcp = await mcpOnly(t);
  const homes = await ownedHomes();
  const checked = [];
  let reads = 0;
  const processRegistry = registry();
  const result = await settle(openClaudeSession(liveOptions(
    cwd, mcp, credentialOf(async () => { reads++; return SECRET; }),
    {
      processRegistry,
      assertExecutable(binary) {
        checked.push(binary);
        throw Error("drifted package");
      },
    },
  )));
  assert.equal(result.error?.code, "capability_unavailable");
  assert.equal(result.error?.outcome, "not_submitted");
  assert.equal(result.error?.neverStarted, true);
  assert.deepEqual(checked, [await realpath(probe)]);
  assert.equal(reads, 0);
  assert.equal(processRegistry.children.size, 0);
  assert.deepEqual(await ownedHomes(), homes);
  assert.deepEqual(await readdir(cwd), []);
});

test("the credential reaches the child alone under the reviewed env name and two turns complete", async (t) => {
  const cwd = await workspace(t);
  const mcp = await mcpOnly(t);
  const homes = await ownedHomes();
  const events = [];
  const keys = [];
  const processRegistry = registry();
  const session = await openClaudeSession({
    ...liveOptions(
      cwd,
      mcp,
      credentialOf(async (key) => {
        keys.push(key);
        return SECRET;
      }),
    ),
    processRegistry,
    observe: (record) => events.push(record),
  });
  t.after(() => session.close());
  // One read, by the derived reference, after the build probe.
  assert.deepEqual(keys, ["claude:project-1:profile-1"]);
  assert.deepEqual(adapterKeys((await facts(cwd, "version")).keys), ["PATH"]);
  const child = await facts(cwd, "session");
  // The closed environment the adapter hands the live child, nothing else.
  assert.deepEqual(adapterKeys(child.keys), [
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CINGCING_MCP_TOKEN",
    "CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "CLAUDE_CONFIG_DIR",
    "DISABLE_TELEMETRY",
    "HOME",
    "NO_PROXY",
    "PATH",
  ]);
  assert.equal(child.baseUrl, gateway);
  assert.equal(child.authTokenBytes, Buffer.byteLength(SECRET));
  assert.equal(child.authTokenSha256, sha256(SECRET));
  assert.equal(child.apiKey, null);
  assert.ok(child.argv.includes(claudeLiveGateway.models[0]));
  assert.equal(JSON.stringify(child.argv).includes(SECRET), false);
  assert.deepEqual(
    events.find((e) => e.kind === "open"),
    { sessionId: session.readTurn().threadId, kind: "open", pid: processRegistry.children.values().next().value.pid, version: "2.1.81 (Claude Code)", credentialRef: "claude:project-1:profile-1" },
  );
  const first = await session.submit([{ type: "text", text: "Remember WORD-live01. Reply OK." }]);
  assert.equal(first.status, "completed");
  const second = await session.submit([{ type: "text", text: "Return the remembered word." }]);
  assert.deepEqual([second.status, second.receiptId !== first.receiptId], ["completed", true]);
  assert.equal(processRegistry.children.size, 1);
  // No-leak: every surface outside the child environment — observe records,
  // turn state, capabilities, the stand-in's facts, the reference itself —
  // is free of the value and of any prefix of it.
  const publicSurface = JSON.stringify([
    events,
    session.readTurn(),
    session.capabilities,
    child,
    await facts(cwd, "version"),
    keys,
    ...Object.values(session).filter((v) => typeof v !== "function"),
  ]);
  assert.equal(publicSurface.includes(SECRET), false);
  assert.equal(publicSurface.includes(SECRET.slice(0, 10)), false);
  assert.equal(publicSurface.includes("synthetic-test-credential"), false);
  await session.close();
  assert.deepEqual(await ownedHomes(), homes);
});

test("the fixture path stays credential-free and byte-identical to the previous environment", async (t) => {
  const cwd = await workspace(t);
  const mcp = await mcpOnly(t);
  const events = [];
  const session = await openClaudeSession({
    ...liveOptions(cwd, mcp),
    endpoint: mcp.endpoint,
    model: "fixture-model",
    observe: (record) => events.push(record),
  });
  t.after(() => session.close());
  const child = await facts(cwd, "session");
  assert.equal(child.apiKey, "local-fixture-only");
  assert.equal(child.authTokenSha256, null);
  assert.equal(child.authTokenBytes, 0);
  assert.equal(child.baseUrl, mcp.endpoint);
  assert.equal(child.keys.includes("ANTHROPIC_AUTH_TOKEN"), false);
  assert.equal(events.find((e) => e.kind === "open").credentialRef, null);
  const first = await session.submit([{ type: "text", text: "Remember WORD-fx01. Reply OK." }]);
  assert.equal(first.status, "completed");
  const second = await session.submit([{ type: "text", text: "Return the remembered word." }]);
  assert.equal(second.status, "completed");
});

// Real installed CLI, version probe only: no session is opened, no model
// request is made, and the reader returns nothing. Skipped when the exact
// reviewed build is not on PATH.
const installed = await new Promise((resolve) =>
  execFile("which", ["claude"], { env: { PATH: process.env.PATH } }, (error, stdout) =>
    resolve(error ? null : stdout.trim()),
  ),
);
test("the installed CLI build is probed with PATH alone before the credential is read", { skip: installed === null }, async (t) => {
  const cwd = await workspace(t);
  const mcp = await mcpOnly(t);
  const homes = await ownedHomes();
  const keys = [];
  const result = await settle(
    openClaudeSession(
      liveOptions(cwd, mcp, credentialOf(async (key) => {
        keys.push(key);
        return null;
      }), { executable: await realpath(installed) }),
    ),
  );
  assert.equal(result.value, undefined);
  // The build passed (--version with PATH alone) and the missing credential
  // is what refuses; no session process, no home.
  assert.equal(result.error?.code, "waiting_credentials");
  assert.deepEqual(keys, ["claude:project-1:profile-1"]);
  assert.deepEqual(await ownedHomes(), homes);
});
