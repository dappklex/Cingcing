import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openCodexSession, buildCodexInput } from "../src/codex-managed.mjs";
const executable = fileURLToPath(
  new URL("fixtures/fake-codex-app-server.mjs", import.meta.url),
);
async function fixture(t, mode = "normal", overrides = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "cingcing-managed-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, ".fake-mode.json"), JSON.stringify({ mode }));
  const options = {
    executable,
    cwd,
    model: "fake-model",
    contract: "Short trusted contract, once only.",
    requestTimeoutMs: 5000,
    turnTimeoutMs: 5000,
    ...overrides,
  };
  let session;
  t.after(async () => {
    await session?.close();
  });
  return {
    cwd,
    options,
    open: async () => (session = await openCodexSession(options)),
    trace: async () =>
      (await readFile(join(cwd, ".fake-trace.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse),
  };
}
test("managed Codex handshake creates one fresh thread and subsequent turns carry only current input", async (t) => {
  const f = await fixture(t),
    session = await f.open();
  assert.deepEqual(session.capabilities, {
    providerVersion: "0.167.0",
    ownedThread: true,
    tools: false,
    images: false,
    resume: false,
  });
  assert.equal(
    (await session.submit([{ type: "text", text: "first input" }])).status,
    "completed",
  );
  assert.equal(
    (await session.submit([{ type: "text", text: "second input" }])).text,
    "result 2",
  );
  const trace = await f.trace();
  assert.deepEqual(
    trace.map((x) => x.method),
    ["initialize", "initialized", "thread/start", "turn/start", "turn/start"],
  );
  assert.equal(trace[2].params.developerInstructions, f.options.contract);
  assert.deepEqual(trace[4].params, {
    threadId: "owned-thread",
    input: [{ type: "text", text: "second input", text_elements: [] }],
  });
  assert.equal(JSON.stringify(trace[4]).includes(f.options.contract), false);
});

test("owned session accepts supported events before ack and fragmented UTF-8 frames", async (t) => {
  for (const mode of [
    "early-events",
    "early-completion",
    "thread-notifications",
    "fragmented",
    "item-events",
  ]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t, mode),
        session = await f.open();
      assert.equal(
        (await session.submit([{ type: "text", text: "当前输入" }])).status,
        "completed",
      );
    });
  }
});
test("busy input is rejected without a second submission, and close confirms process exit", async (t) => {
  const f = await fixture(t, "hold"),
    session = await f.open();
  const pending = session.submit([{ type: "text", text: "first" }]);
  await assert.rejects(
    session.submit([{ type: "text", text: "duplicate" }]),
    (e) => e.code === "session_busy" && e.outcome === "not_submitted",
  );
  const info = JSON.parse(
    await readFile(join(f.cwd, ".fake-process.json"), "utf8"),
  );
  await session.close();
  await session.close();
  assert.equal((await pending).status, "outcome_unknown");
  assert.throws(() => process.kill(info.pid, 0), { code: "ESRCH" });
  await assert.rejects(stat(info.home), { code: "ENOENT" });
  assert.ok(
    (await f.trace()).filter((x) => x.method === "turn/start").length <= 1,
  );
});
test("failed and interrupted terminal events remain distinct from completed", async (t) => {
  for (const mode of ["failed", "interrupted"]) {
    const f = await fixture(t, mode),
      s = await f.open(),
      r = await s.submit([{ type: "text", text: "fake" }]);
    assert.equal(r.status, mode);
    assert.equal(r.text, undefined);
    assert.equal(JSON.stringify(r).includes("FAKE_PRIVATE"), false);
  }
});
test("unsupported events, damaged streams, exits and timeouts never complete or replay", async (t) => {
  for (const mode of [
    "exit",
    "partial",
    "invalid-utf8",
    "oversized",
    "unknown-event",
    "unknown-item",
    "unknown-protocol",
    "foreign-thread",
    "foreign-turn",
    "no-start",
    "unknown-status",
    "contradiction",
    "server-request",
    "duplicate-id",
    "rpc-error",
    "request-timeout",
    "turn-timeout",
    "delta-only",
    "missing-item",
  ]) {
    await t.test(mode, async (t) => {
      const timeouts = mode.includes("timeout")
        ? { requestTimeoutMs: 3000, turnTimeoutMs: 3500 }
        : {};
      const f = await fixture(t, mode, timeouts),
        s = await f.open();
      const r = await s.submit([{ type: "text", text: "one attempt" }]);
      assert.equal(r.status, "outcome_unknown");
      assert.equal(JSON.stringify(r).includes("FAKE_PRIVATE"), false);
      await assert.rejects(
        s.submit([{ type: "text", text: "retry" }]),
        (e) => e.outcome === "not_submitted",
      );
      await s.close();
      assert.equal(
        (await f.trace()).filter((x) => x.method === "turn/start").length,
        1,
      );
    });
  }
});
test("version, handshake and owned thread mismatches fail before any turn", async (t) => {
  for (const mode of [
    "wrong-version",
    "broken-init",
    "init-timeout",
    "wrong-id",
    "inherited-thread",
    "wrong-model",
  ]) {
    await t.test(mode, async (t) => {
      const f = await fixture(
        t,
        mode,
        mode === "init-timeout" ? { requestTimeoutMs: 3000 } : {},
      );
      await assert.rejects(
        f.open(),
        (e) =>
          e.outcome === "not_submitted" && !e.message.includes("FAKE_PRIVATE"),
      );
      if (mode !== "wrong-version")
        assert.equal(
          (await f.trace()).some((x) => x.method === "turn/start"),
          false,
        );
    });
  }
});
test("verified descriptor serialization does not claim model image or scoped tool capability", async (t) => {
  assert.deepEqual(
    buildCodexInput([
      { type: "text", text: "literal $() 中文" },
      { type: "localImage", path: "/tmp/fake image.png" },
    ]),
    [
      { type: "text", text: "literal $() 中文", text_elements: [] },
      { type: "localImage", path: "/tmp/fake image.png" },
    ],
  );
  for (const input of [
    [{ type: "text", text: "a\0b" }],
    [{ type: "text", text: "\ud800" }],
    [{ type: "localImage", path: "relative.png" }],
    [{ type: "image", url: "https://example.invalid" }],
    [{ type: "text", text: "x", scopeToken: "FAKE_PRIVATE" }],
  ])
    assert.throws(() => buildCodexInput(input));
  const f = await fixture(t),
    s = await f.open();
  await assert.rejects(
    s.submit([{ type: "localImage", path: "/tmp/fake.png" }]),
    (e) => e.code === "capability_unavailable",
  );
  assert.equal(
    (await f.trace()).some((x) => x.method === "turn/start"),
    false,
  );
  for (const option of [
    { threadId: "existing" },
    { resume: "existing" },
    { tools: ["conversation_read"] },
    { scopeToken: "FAKE_PRIVATE" },
  ])
    await assert.rejects(
      openCodexSession({ ...f.options, ...option }),
      (e) => e.code === "capability_unavailable",
    );
});
test("upstream stderr and host private environment do not escape into results or child environment", async (t) => {
  const key = "CINGCING_TEST_PRIVATE_SCOPE_TOKEN",
    previous = process.env[key];
  process.env[key] = "FAKE_PRIVATE_TOKEN";
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const f = await fixture(t, "stderr"),
    s = await f.open();
  const info = JSON.parse(
    await readFile(join(f.cwd, ".fake-process.json"), "utf8"),
  );
  assert.equal(info.envKeys.includes(key), false);
  assert.equal(info.homeMode, 0o700);
  const states = [];
  s.subscribe((value) => states.push(value));
  const r = await s.submit([{ type: "text", text: "input" }]);
  assert.equal(r.status, "completed");
  assert.equal(JSON.stringify(states).includes("FAKE_PRIVATE"), false);
});

test("text and localImage encoding validates against the generated official UserInput schema", async () => {
  const { default: Ajv } = await import("ajv");
  const schema = JSON.parse(
    await readFile(
      new URL("fixtures/codex-0.167.0-contract.json", import.meta.url),
      "utf8",
    ),
  );
  const ajv = new Ajv({ strict: false, validateFormats: false });
  ajv.addSchema(schema, "pinned");
  const valid = ajv.compile({ $ref: "pinned#/definitions/UserInput" });
  for (const item of buildCodexInput([
    { type: "text", text: "中文 input" },
    { type: "localImage", path: "/tmp/fake.png" },
  ]))
    assert.equal(valid(item), true);
  assert.equal(
    Object.hasOwn(
      schema.definitions.ThreadStartParams.properties,
      "dynamicTools",
    ),
    false,
  );
});

test("private stdio request IDs correlate responses returned in reverse order", async (t) => {
  const { CodexStdio } = await import("../src/codex-stdio.mjs");
  const f = await fixture(t, "out-of-order");
  let failure;
  const transport = new CodexStdio({
    executable,
    cwd: f.cwd,
    env: { PATH: process.env.PATH, CODEX_HOME: f.cwd },
    timeoutMs: 3000,
    onNotification: () => {
      throw Error("unexpected");
    },
    onFailure: (e) => {
      failure = e;
    },
  });
  t.after(() => transport.close());
  const first = transport.request("model/list", {}),
    second = transport.request("account/read", {});
  assert.deepEqual(await first, { method: "model/list" });
  assert.deepEqual(await second, { method: "account/read" });
  assert.equal(failure, undefined);
});

test("safe close escalates for a noncooperating owned child and confirms its exit", async (t) => {
  const f = await fixture(t, "stubborn"),
    s = await f.open();
  const pending = s.submit([{ type: "text", text: "wait" }]);
  // Let the real peer receive the request before testing close escalation.
  for (let i = 0; i < 100; i++) {
    if ((await f.trace()).some((x) => x.method === "turn/start")) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const info = JSON.parse(
    await readFile(join(f.cwd, ".fake-process.json"), "utf8"),
  );
  await s.close();
  assert.equal((await pending).status, "outcome_unknown");
  assert.throws(() => process.kill(info.pid, 0), { code: "ESRCH" });
});

test("a reused provider turn ID cannot associate a settled turn with a new input", async (t) => {
  const f = await fixture(t, "reused-turn"),
    s = await f.open();
  assert.equal(
    (await s.submit([{ type: "text", text: "one" }])).status,
    "completed",
  );
  assert.equal(
    (await s.submit([{ type: "text", text: "two" }])).status,
    "outcome_unknown",
  );
});
