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
    "final-full-match",
  ]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t, mode),
        session = await f.open();
      const result = await session.submit([{ type: "text", text: "当前输入" }]);
      assert.equal(result.status, "completed");
      assert.equal(
        result.text,
        mode === "fragmented"
          ? "结论"
          : mode === "early-completion"
            ? "early result"
            : "result 1",
      );
    });
  }
});

test("terminal full views cannot rewrite confirmed final identity or repeat item IDs", async (t) => {
  for (const mode of [
    "final-phase-conflict",
    "final-type-conflict",
    "final-text-conflict",
    "duplicate-item-final",
    "duplicate-item-plan",
    "duplicate-item-summary",
    "duplicate-item-failed",
    "duplicate-item-interrupted",
  ]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t, mode),
        s = await f.open();
      const states = [];
      s.subscribe((state) => states.push(state));
      const result = await s.submit([{ type: "text", text: "one attempt" }]);
      assert.equal(result.status, "outcome_unknown");
      assert.equal(
        states.some((state) => state.status === "completed"),
        false,
      );
      assert.equal(result.text, undefined);
      await assert.rejects(
        s.submit([{ type: "text", text: "retry" }]),
        (error) => error.outcome === "not_submitted",
      );
      await s.close();
      assert.equal(
        (await f.trace()).filter((m) => m.method === "turn/start").length,
        1,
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

test("version probes that ignore TERM have bounded time/output and honest cleanup", async (t) => {
  for (const mode of [
    "version-stubborn",
    "version-stdout-budget",
    "version-stderr-budget",
    "version-inherited-pipes",
  ]) {
    await t.test(mode, async (t) => {
      const outputBudget = mode.endsWith("-budget");
      const unconfirmed = mode === "version-inherited-pipes";
      const f = await fixture(t, mode, {
        requestTimeoutMs: outputBudget ? 3000 : 1000,
      });
      const opening = f.open().then(
        (session) => ({ session }),
        (error) => ({ error }),
      );
      let info, timer;
      try {
        for (let i = 0; i < 200; i++) {
          try {
            info = JSON.parse(
              await readFile(join(f.cwd, ".fake-probe.json"), "utf8"),
            );
            break;
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
            await new Promise((r) => setTimeout(r, 10));
          }
        }
        assert.ok(info, "fake version subprocess started");
        const result = await Promise.race([
          opening,
          new Promise((resolve) => {
            timer = setTimeout(
              () => resolve({ pending: true }),
              outputBudget ? 2000 : 3500,
            );
          }),
        ]);
        assert.equal(
          result.pending,
          undefined,
          "version probe remained pending after its shutdown budget",
        );
        assert.equal(
          result.error?.code,
          unconfirmed ? "close_unconfirmed" : "version_probe_failed",
        );
        assert.equal(
          result.error.outcome,
          unconfirmed ? "outcome_unknown" : "not_submitted",
        );
        for (const secret of ["FAKE_PRIVATE", f.cwd, info.home, executable])
          assert.equal(String(result.error.stack).includes(secret), false);
        assert.equal(
          await readFile(join(f.cwd, ".fake-probe-term"), "utf8"),
          "term\n",
        );
        assert.throws(() => process.kill(info.pid, 0), { code: "ESRCH" });
        if (unconfirmed) {
          assert.equal((await stat(info.home)).isDirectory(), true);
          assert.doesNotThrow(() => process.kill(info.descendantPid, 0));
        } else await assert.rejects(stat(info.home), { code: "ENOENT" });
        await assert.rejects(stat(join(f.cwd, ".fake-trace.jsonl")), {
          code: "ENOENT",
        });
      } finally {
        clearTimeout(timer);
        if (info) {
          if (info.descendantPid) process.kill(info.descendantPid, "SIGKILL");
          try {
            process.kill(info.pid, "SIGKILL");
          } catch (error) {
            if (error.code !== "ESRCH") throw error;
          }
        }
        const result = await opening;
        await result.session?.close();
        if (info) await rm(info.home, { recursive: true, force: true });
      }
    });
  }
});

test("unsupported RPC root fields cannot bypass the turn envelope budget", async (t) => {
  const f = await fixture(t, "review-top-envelope"),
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

for (const path of ["ack", "completed"])
  for (const size of [0, 131071, 131072, 131073, 200000])
    test(`${path} rejects unsupported RPC root at ${size} bytes instead of discarding it`, async (t) => {
      const f = await fixture(t, `root-envelope-${path}-${size}`),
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

for (const kind of ["sync", "async"]) {
  test(`subscriber ${kind} failure at accepted fails closed without completion or unhandled rejection`, async (t) => {
    const f = await fixture(t, "early-completion"),
      s = await f.open();
    const states = [],
      unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));
    s.subscribe((state) => {
      if (state.status === "accepted") {
        if (kind === "async")
          return Promise.reject(new Error("synthetic DB failure"));
        throw new Error("synthetic DB failure");
      }
    });
    s.subscribe((state) => states.push(state.status));
    const result = await s.submit([{ type: "text", text: "fixture" }]);
    assert.equal(result.status, "outcome_unknown");
    assert.equal(result.code, "controller_callback_failed");
    await s.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(states.includes("completed"), false);
    assert.equal(states.includes("accepted"), false);
    assert.deepEqual(unhandled, []);
    assert.equal(s.readTurn().code, "controller_callback_failed");
  });
}

test("terminal subscriber failure cannot leave submit falsely completed or recurse", async (t) => {
  const f = await fixture(t),
    s = await f.open();
  let failures = 0;
  s.subscribe((state) => {
    if (
      ["completed", "outcome_unknown", "unavailable"].includes(state.status)
    ) {
      failures++;
      throw new Error("fixture persistence failed");
    }
  });
  const result = await s.submit([{ type: "text", text: "fixture" }]);
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.code, "controller_callback_failed");
  assert.equal(failures, 1);
  await s.close();
});

test("submitting subscriber failure prevents the provider turn request", async (t) => {
  const f = await fixture(t),
    s = await f.open();
  s.subscribe((state) => {
    if (state.status === "submitting") throw new Error("fixture");
  });
  const result = await s.submit([{ type: "text", text: "fixture" }]);
  await s.close();
  assert.equal(result.code, "controller_callback_failed");
  assert.equal(
    (await f.trace()).some((x) => x.method === "turn/start"),
    false,
  );
});

test("probe and app-server are both tracked and closed with old close API intact", async (t) => {
  const tracked = [];
  const f = await fixture(t, "normal", {
    processRegistry: {
      track({ role, child }) {
        tracked.push({ role, child, closed: false });
        child.once("close", () => {
          tracked.find((x) => x.child === child).closed = true;
        });
      },
    },
  });
  const s = await f.open();
  assert.deepEqual(
    tracked.map((x) => x.role),
    ["probe", "app-server"],
  );
  assert.equal(tracked[0].closed, true);
  assert.equal(tracked[1].closed, false);
  await s.close();
  assert.equal(
    tracked.every((x) => x.closed),
    true,
  );
});

for (const role of ["probe", "app-server"])
  test(`track failure for ${role} waits for the actual child close before open rejects`, async (t) => {
    let trackedChild,
      closed = false;
    const f = await fixture(t, "normal", {
      processRegistry: {
        track(info) {
          if (info.role === role) {
            trackedChild = info.child;
            info.child.once("close", () => {
              closed = true;
            });
            throw new Error("fixture DB failed");
          }
        },
      },
    });
    await assert.rejects(f.open());
    assert.ok(trackedChild);
    assert.equal(closed, true);
  });

test("spawn failure is tracked and settles without a fake successful exit", async (t) => {
  const tracked = [];
  const f = await fixture(t, "normal", {
    executable: "/nonexistent/cingcing-fixture-executable",
    processRegistry: {
      track(info) {
        tracked.push(info);
      },
    },
  });
  await assert.rejects(f.open());
  assert.deepEqual(
    tracked.map((x) => x.role),
    ["probe"],
  );
  assert.equal(tracked[0].child.pid, undefined);
});

test("even a fulfilled thenable violates the synchronous subscription contract", async (t) => {
  const f = await fixture(t),
    s = await f.open();
  s.subscribe((state) =>
    state.status === "accepted" ? Promise.resolve() : undefined,
  );
  const result = await s.submit([{ type: "text", text: "fixture" }]);
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.code, "controller_callback_failed");
  await s.close();
  assert.throws(
    () => s.subscribe(() => {}),
    (e) => e.code === "session_unavailable",
  );
});

test("a failure-state subscriber exception is recorded without recursive notification", async (t) => {
  const f = await fixture(t, "exit"),
    s = await f.open();
  let calls = 0;
  s.subscribe((state) => {
    if (state.status === "outcome_unknown") {
      calls++;
      throw new Error("fixture");
    }
  });
  const result = await s.submit([{ type: "text", text: "fixture" }]);
  await s.close();
  assert.equal(result.code, "controller_callback_failed");
  assert.equal(s.readTurn().code, "controller_callback_failed");
  assert.equal(calls, 1);
});

for (const status of ["submitting", "accepted", "completed"]) {
  for (const kind of ["hidden-then", "throwing-then"]) {
    test(`subscriber ${status} ${kind} Promise cannot bypass persistence fencing`, async (t) => {
      const f = await fixture(t),
        s = await f.open();
      const later = [],
        unhandled = [];
      const onUnhandled = (error) => unhandled.push(error);
      process.on("unhandledRejection", onUnhandled);
      t.after(() => process.off("unhandledRejection", onUnhandled));
      s.subscribe((state) => {
        if (state.status !== status) return;
        const result =
          kind === "hidden-then"
            ? Promise.resolve()
            : Promise.reject(new Error("synthetic persistence failure"));
        Object.defineProperty(
          result,
          "then",
          kind === "hidden-then"
            ? { value: null }
            : {
                get() {
                  throw new Error("synthetic getter failure");
                },
              },
        );
        return result;
      });
      s.subscribe((state) => later.push(state.status));
      const result = await s.submit([{ type: "text", text: "fixture" }]);
      await s.close();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(result.status, "outcome_unknown");
      assert.equal(result.code, "controller_callback_failed");
      assert.equal(later.includes(status), false);
      assert.deepEqual(unhandled, []);
      if (status === "submitting")
        assert.equal(
          (await f.trace()).some((x) => x.method === "turn/start"),
          false,
        );
    });
  }
}

for (const role of ["probe", "app-server"]) {
  for (const resultKind of [
    "native-resolved",
    "native-rejected",
    "custom-resolved",
    "custom-rejected",
    "throwing-getter",
    "native-rejected-throwing-getter",
  ]) {
    test(`async track ${role} ${resultKind} is consumed and closed before open rejects`, async (t) => {
      const tracked = [],
        unhandled = [];
      let closed = false;
      const onUnhandled = (error) => unhandled.push(error);
      process.on("unhandledRejection", onUnhandled);
      t.after(() => process.off("unhandledRejection", onUnhandled));
      const f = await fixture(t, "normal", {
        processRegistry: {
          track(info) {
            tracked.push(info.role);
            if (info.role !== role) return;
            info.child.once("close", () => {
              closed = true;
            });
            if (resultKind === "native-resolved") return Promise.resolve();
            if (resultKind === "native-rejected")
              return Promise.reject(new Error("synthetic persistence failure"));
            if (resultKind === "custom-resolved")
              return {
                then(resolve) {
                  resolve();
                },
              };
            if (resultKind === "custom-rejected")
              return {
                then(resolve, reject) {
                  reject(new Error("synthetic persistence failure"));
                },
              };
            const value =
              resultKind === "native-rejected-throwing-getter"
                ? Promise.reject(new Error("synthetic persistence failure"))
                : {};
            return Object.defineProperty(value, "then", {
              get() {
                throw new Error("synthetic getter failure");
              },
            });
          },
        },
      });
      await assert.rejects(
        f.open(),
        (error) =>
          error.code === "process_registry_failed" &&
          error.outcome === "not_submitted",
      );
      assert.equal(closed, true);
      assert.deepEqual(
        tracked,
        role === "probe" ? ["probe"] : ["probe", "app-server"],
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
      if (role === "app-server") {
        const trace = await readFile(
          join(f.cwd, ".fake-trace.jsonl"),
          "utf8",
        ).catch((error) => {
          if (error.code === "ENOENT") return "";
          throw error;
        });
        const frames = trace.trim()
          ? trace.trim().split("\n").map(JSON.parse)
          : [];
        assert.equal(
          frames.some((x) => x.method === "thread/start"),
          false,
        );
      }
    });
  }
}
