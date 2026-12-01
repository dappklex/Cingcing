import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activatePlugin } from "../src/main.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";

test("plugin initializes persistent settings, exposes panel handlers, and never leaks stored credentials", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-plugin-"));
  const reportDirectory = join(dir, "retrospective");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const handlers = new Map(),
    secrets = new Map();
  const host = {
    host: {
      has: () => true,
      call: async (name, args) => {
        if (name === "secrets.get")
          return { value: secrets.get(args.key) ?? null };
        if (name === "secrets.set") {
          secrets.set(args.key, args.value);
          return { ok: true };
        }
        return {};
      },
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
  };
  const instance = await activatePlugin(host, {
    stateDirectory: dir,
    orca: { workspaces: async () => [] },
    dailyRetrospective: {
      reportDirectory,
      now: () => Date.parse("2026-11-30T01:00:00+08:00"),
    },
  });
  t.after(() => instance.close());
  assert.equal(
    (await handlers.get("snapshot")()).settings.timezone,
    "Asia/Shanghai",
  );
  await handlers.get("settings")({
    timezone: "Asia/Shanghai",
    quietStart: 23,
    quietEnd: 7,
    dailyBudget: 5,
  });
  await handlers.get("check")();
  // The real entry wires the job and runs the close once. A fresh store holds
  // no evidence, so per the R1 ruling the completed day is recorded missing
  // with its reason — never fabricated into a zero-count report.
  let marker;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      marker = JSON.parse(
        await readFile(join(reportDirectory, "run-state.json"), "utf8"),
      );
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.ok(marker, "the first tick must persist the close marker");
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(marker.lastCompletedDay));
  assert.equal(marker.missing.length, 1);
  assert.equal(marker.missing[0].day, marker.lastCompletedDay);
  assert.equal(marker.missing[0].reason, "no evidence covers this day");
  assert.equal(typeof marker.missing[0].recordedAt, "number");
  const artifacts = await readdir(reportDirectory);
  assert.deepEqual(
    artifacts.filter((n) => n.startsWith("daily-")),
    [],
    "an evidence-free day must not get a fabricated zero-count report",
  );
  assert.equal((await handlers.get("snapshot")()).settings.dailyBudget, 5);
  assert.deepEqual(await handlers.get("workspaces")(), []);
  await assert.rejects(
    handlers.get("settings")({
      timezone: "invalid",
      quietStart: 23,
      quietEnd: 7,
      dailyBudget: 5,
    }),
  );
  assert.ok(
    !JSON.stringify(await handlers.get("snapshot")()).includes("appSecret"),
  );
  const { createProject } = await import("../src/core.mjs");
  const now = Date.now();
  const project = createProject(
    {
      id: "synthetic-report-project",
      name: "Report status fixture",
      workspacePath: dir,
      worktreeId: "fixture-worktree",
      terminalHandle: "fixture-owner",
      appId: "fixture-app",
      ownerId: "fixture-open-id",
      nextReportAt: now,
    },
    now,
  );
  await instance.store.transact((state) => {
    state.projects.push(project);
    state.deliveries.push({
      id: "operator-report-wake",
      projectId: project.id,
      kind: "followup",
      status: "uncertain",
      reportDueAt: now,
      reportOwnerId: project.ownerId,
      reportBindingRevision: 0,
      target: instance.runtime.pinTarget(project),
      text: "fixture body absent from report fault metadata",
    });
  });
  await instance.runtime.recover();
  const snapshot = await handlers.get("snapshot")();
  const fault = snapshot.projects.find((p) => p.id === project.id).reportFault;
  assert.equal(fault.noticeStatus, "unavailable");
  assert.equal(fault.status, "uncertain");
  const acknowledge = handlers.get("acknowledge");
  await assert.rejects(acknowledge({ id: fault.wakeId }));
  assert.deepEqual(
    await acknowledge({
      id: fault.wakeId,
      projectId: project.id,
      reportFault: fault.acknowledgement,
    }),
    { ok: true },
  );
  assert.equal(
    (await handlers.get("snapshot")()).projects.find((p) => p.id === project.id)
      .reportFault,
    undefined,
  );
  assert.equal(instance.store.snapshot().deliveries.at(-1).status, "uncertain");
});

test(
  "worker-only capabilities activate promptly while connection recovery hangs and close fences late completion",
  { timeout: 3000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "cingcing-plugin-recovery-"));
    let instance;
    let release;
    const hanging = new Promise((resolve) => {
      release = resolve;
    });
    t.after(async () => {
      release();
      await instance?.close();
      await rm(dir, { recursive: true, force: true });
    });
    const { Store, createProject } = await import("../src/core.mjs");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    await promisify(execFile)("git", ["init", "--quiet"], { cwd: dir });
    const store = new Store(join(dir, "state.json"));
    await store.load();
    await store.transact((s) =>
      s.projects.push(
        createProject(
          {
            id: "p",
            name: "Project",
            workspacePath: dir,
            worktreeId: "w",
            terminalHandle: "t",
            appId: "app",
            ownerId: "owner",
          },
          Date.now(),
        ),
      ),
    );
    let connected;
    const connectionStarted = new Promise((resolve) => {
      connected = resolve;
    });
    const handlers = new Map();
    let connects = 0,
      closes = 0,
      sends = 0;
    const host = {
      host: {
        has: (name) => name === "statusBar.update",
        call: async (name) =>
          name === "secrets.get" ? { value: "fake-secret" } : {},
      },
      panels: {
        handle: (name, fn) => {
          handlers.set(name, fn);
          return {
            dispose() {
              handlers.delete(name);
            },
          };
        },
        post() {},
      },
      commands: { register: () => ({ dispose() {} }) },
    };
    instance = await activatePlugin(host, {
      stateDirectory: dir,
      orca: {
        workspaces: async () => [],
        send: async () => {
          sends++;
          return { status: "input_accepted" };
        },
      },
      connectionFactory: () => ({
        async connect() {
          connects++;
          connected();
          await hanging;
        },
        async close() {
          closes++;
        },
        async sendText() {
          sends++;
          return { messageId: "m" };
        },
      }),
    });
    const snapshot = await handlers.get("snapshot")();
    assert.equal(snapshot.projects.length, 1);
    assert.ok(instance.recovery instanceof Promise);
    await connectionStarted;
    assert.equal(connects, 1);
    await instance.close();
    assert.ok(closes >= 1);
    release();
    await instance.recovery;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sends, 0);
    assert.equal(instance.runtime.connections.size, 0);
    assert.equal(handlers.size, 0);
  },
);

test("policy updates serialize with status and rebind and schedule by effective interval", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-plugin-policy-"));
  let instance;
  t.after(async () => {
    await instance?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const handlers = new Map();
  const host = {
    host: { has: () => true, call: async () => ({}) },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: { register: () => ({ dispose() {} }) },
  };
  instance = await activatePlugin(host, {
    stateDirectory: dir,
    orca: { workspaces: async () => [] },
  });
  await instance.recovery;
  const { createProject } = await import("../src/core.mjs");
  await instance.runtime.change((s) =>
    s.projects.push(
      createProject(
        {
          id: "p",
          name: "Project",
          workspacePath: dir,
          worktreeId: "w",
          terminalHandle: "old",
          appId: "app",
          ownerId: "owner",
        },
        Date.now(),
      ),
    ),
  );
  let unlock, entered;
  const gated = new Promise((resolve) => {
    unlock = resolve;
  });
  const reached = new Promise((resolve) => {
    entered = resolve;
  });
  const prior = instance.runtime.serial(async () => {
    entered();
    await gated;
    await instance.runtime.change((s) => {
      s.projects[0].status = "paused";
      s.projects[0].terminalHandle = "new";
    });
  });
  await reached;
  const before = Date.now();
  let policySettled = false;
  const updating = handlers.get("policy")({
    id: "p",
    profile: "standard",
    policy: { checkMs: 120000 },
    allowedChatIds: [],
    snoozedUntil: null,
  });
  updating.then(() => {
    policySettled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(policySettled, false);
  unlock();
  await prior;
  await updating;
  const p = instance.store.snapshot().projects[0];
  assert.equal(p.status, "paused");
  assert.equal(p.terminalHandle, "new");
  assert.ok(
    p.nextCheckAt >= before + 120000 && p.nextCheckAt <= Date.now() + 120000,
  );
});

test("background recovery failures are diagnosed without exposing provider errors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-plugin-failure-"));
  let instance;
  t.after(async () => {
    await instance?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { Store, createProject } = await import("../src/core.mjs");
  const store = new Store(join(dir, "state.json"));
  await store.load();
  await store.transact((s) =>
    s.projects.push(
      createProject(
        {
          id: "p",
          name: "Project",
          workspacePath: dir,
          worktreeId: "w",
          terminalHandle: "t",
          appId: "app",
          ownerId: "owner",
        },
        Date.now(),
      ),
    ),
  );
  const errors = [];
  t.mock.method(console, "error", (message) => errors.push(message));
  const handlers = new Map();
  const host = {
    host: {
      has: (name) => name === "statusBar.update",
      call: async (name) => {
        if (name === "secrets.get") throw Error("SECRET-MUST-NOT-LEAK");
        return {};
      },
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: { register: () => ({ dispose() {} }) },
  };
  instance = await activatePlugin(host, {
    stateDirectory: dir,
    orca: { workspaces: async () => [] },
  });
  await instance.recovery;
  const snapshot = await handlers.get("snapshot")();
  assert.equal(snapshot.worker.status, "error");
  assert.ok(snapshot.worker.error);
  assert.equal(
    JSON.stringify(snapshot).includes("SECRET-MUST-NOT-LEAK"),
    false,
  );
  assert.equal(JSON.stringify(errors).includes("SECRET-MUST-NOT-LEAK"), false);
});

test("shutdown retains the worker lock until pending storage transactions settle", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-plugin-drain-"));
  let instance, release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(async () => {
    release();
    await instance?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const host = {
    host: { has: () => true, call: async () => ({}) },
    panels: { handle: () => ({ dispose() {} }), post() {} },
    commands: { register: () => ({ dispose() {} }) },
  };
  instance = await activatePlugin(host, {
    stateDirectory: dir,
    orca: { workspaces: async () => [] },
  });
  await instance.recovery;
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const writing = instance.store.transact(async (state) => {
    entered();
    await gate;
    state.settings.dailyBudget = 17;
  });
  await started;
  let closed = false;
  const closing = instance.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const early = closed;
  const locked = await readFile(join(dir, "worker.lock"), "utf8").then(
    () => true,
    () => false,
  );
  release();
  await writing;
  await closing;
  assert.equal(early, false);
  assert.equal(locked, true);
  assert.equal(
    JSON.parse(await readFile(join(dir, "state.json"), "utf8")).settings
      .dailyBudget,
    17,
  );
  await assert.rejects(readFile(join(dir, "worker.lock"), "utf8"), {
    code: "ENOENT",
  });
});

test("startup waits for host consent publication without requiring another approval", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-plugin-consent-"));
  let instance;
  t.after(async () => {
    await instance?.close();
    await rm(dir, { recursive: true, force: true });
  });
  let calls = 0;
  const errors = [];
  t.mock.method(console, "warn", (...args) => errors.push(args));
  t.mock.method(console, "error", (...args) => errors.push(args));
  const host = {
    host: {
      has: () => true,
      call: async (name) => {
        if (name === "statusBar.update" && ++calls === 1)
          throw Object.assign(
            new Error("plugin is not enabled with current consent"),
            { code: "consent_required" },
          );
        return {};
      },
    },
    panels: { handle: () => ({ dispose() {} }), post() {} },
    commands: { register: () => ({ dispose() {} }) },
  };
  instance = await activatePlugin(host, {
    stateDirectory: dir,
    orca: { workspaces: async () => [] },
  });
  await instance.recovery;
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(calls, 2);
  assert.equal(instance.store.snapshot().worker.status, "ready");
  assert.deepEqual(errors, []);
});

async function bindingFixture(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-plugin-binding-"));
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "--quiet", dir]);
  let instance;
  t.after(async () => {
    await instance?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const handlers = new Map(),
    secrets = new Map(),
    sent = [];
  let registrations = 0;
  const terminals = [
    { handle: "claude-owner", worktreeId: "w", agentIdentity: "claude" },
    { handle: "claude-next", worktreeId: "w", agentIdentity: "claude" },
    { handle: "codex-owner", worktreeId: "w", agentIdentity: "codex" },
    { handle: "unsupported", worktreeId: "w", agentIdentity: "gemini" },
    { handle: "foreign", worktreeId: "other", agentIdentity: "claude" },
  ];
  const host = {
    host: {
      has: () => true,
      call: async (name, args) => {
        if (name === "secrets.get") return { value: secrets.get(args.key) };
        if (name === "secrets.set") secrets.set(args.key, args.value);
        return {};
      },
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: { register: () => ({ dispose() {} }) },
  };
  instance = await activatePlugin(host, {
    stateDirectory: dir,
    orca: {
      workspaces: async () => [{ id: "w", path: dir, hostId: "local" }],
      terminals: async () => terminals,
      send: async (project) => {
        sent.push(project);
        return { status: "input_accepted" };
      },
    },
    registerBot: async () => {
      registrations++;
      return {
        appId: "app",
        appSecret: "test-secret",
        ownerId: "owner",
        brand: "feishu",
      };
    },
    connectionFactory: () => ({
      connect: async () => {},
      close: async () => {},
      sendText: async () => ({ messageId: "m" }),
    }),
    ...overrides,
  });
  await instance.recovery;
  const input = {
    name: "Owner",
    brief: "Continue work",
    workspacePath: dir,
    worktreeId: "w",
    terminalHandle: "claude-owner",
    appId: "app",
    appSecret: "test-secret",
    ownerId: "owner",
  };
  return {
    ...instance,
    handlers,
    input,
    sent,
    secrets,
    registrations: () => registrations,
  };
}

test("native sync handler forwards a bound question and stops after plugin close", async (t) => {
  const f = await bindingFixture(t, {
    native: {
      read: async () => ({
        identity: "bound-native-session",
        complete: true,
        pending: [
          {
            id: "ask-1",
            callId: "call-1",
            sourceRowId: "row-1",
            questions: [{ title: "Which device?", options: ["X4", "X4 Pro"] }],
          },
        ],
        completions: [],
      }),
    },
    connectionFactory: () => ({
      connect: async () => {},
      close: async () => {},
      sendText: async () => ({ messageId: "intro" }),
      sendCard: async () => ({ messageId: "native-card" }),
    }),
  });
  const p = await f.handlers.get("bind")({
    ...f.input,
    terminalHandle: "codex-owner",
  });
  assert.equal(typeof f.handlers.get("sync-native"), "function");
  await f.handlers.get("sync-native")();
  const decisions = f.store
    .snapshot()
    .decisions.filter((d) => d.projectId === p.id);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].native.id, "ask-1");
  assert.equal(decisions[0].messageId, "native-card");
  await f.close();
  await assert.rejects(async () => f.handlers.get("sync-native")(), /关闭/);
});

for (const harness of [undefined, "claude"]) {
  test(`manual binding ${harness ? "accepts explicit" : "infers"} Claude identity and follows a cross-kind successor on rebind`, async (t) => {
    const f = await bindingFixture(t);
    const p = await f.handlers.get("bind")({
      ...f.input,
      ...(harness ? { harness } : {}),
    });
    assert.equal(p.harness, "claude");
    assert.equal(p.bootstrapStatus, "delivered");
    assert.equal(f.sent[0].terminalHandle, "claude-owner");
    assert.equal(f.sent[0].harness, "claude");
    // §5.3: the harness follows the target terminal's real identity —
    // a Codex successor is a legal rebind and switches the harness. One
    // changed rebind per fixture: the 60 s interval guards the next one.
    await f.handlers.get("rebind")({ id: p.id, terminalHandle: "codex-owner" });
    assert.equal(f.runtime.project(p.id).harness, "codex");
    assert.equal(f.runtime.project(p.id).terminalHandle, "codex-owner");
  });
}

test("binding and registration reject mismatched identity or workspace before side effects", async (t) => {
  const f = await bindingFixture(t);
  for (const handler of ["bind", "register"]) {
    for (const patch of [
      { harness: "codex" },
      { harness: "gemini" },
      { terminalHandle: "unsupported" },
      { terminalHandle: "foreign" },
      { terminalHandle: "missing" },
      { workspacePath: join(f.input.workspacePath, "other") },
      { worktreeId: "other" },
    ])
      await assert.rejects(f.handlers.get(handler)({ ...f.input, ...patch }));
  }
  assert.equal(f.registrations(), 0);
  assert.equal(f.secrets.size, 0);
  assert.equal(f.store.snapshot().projects.length, 0);
  assert.equal(f.store.snapshot().onboardings?.length ?? 0, 0);
});

for (const harness of [undefined, "claude"]) {
  test(`existing registration carries ${harness ? "explicit" : "inferred"} Claude identity into runtime and storage`, async (t) => {
    const f = await bindingFixture(t);
    const result = await f.handlers.get("register")({
      ...f.input,
      ...(harness ? { harness } : {}),
    });
    for (let attempt = 0; attempt < 200; attempt++) {
      const row = f.store.snapshot().onboardings[0];
      if (["complete", "verifying", "failed"].includes(row.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(f.registrations(), 1);
    const row = f.store.snapshot().onboardings[0];
    assert.equal(row.id, result.id);
    assert.equal(row.status, "verifying");
    assert.equal(row.readiness.initialization, "input_accepted");
    assert.equal(row.readiness.trial, "unverified");
    assert.equal(row.harness, "claude");
    assert.equal(f.store.snapshot().projects[0].harness, "claude");
    assert.equal(f.sent[0].harness, "claude");
    const { Store } = await import("../src/core.mjs");
    const reloaded = new Store(f.store.file);
    await reloaded.load();
    assert.equal(reloaded.snapshot().projects[0].harness, "claude");
  });
}

async function waitForRegistrationBinding(f, id) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const row = f.store.snapshot().onboardings.find((item) => item.id === id);
    if (row?.phase === "verification" || row?.status === "failed") return row;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("registration did not reach its binding checkpoint");
}

test("first owner messages are durable while bootstrap submission waits and then drain once", async (t) => {
  let callbacks, startBootstrap;
  const greeted = [];
  const bootstrapStarted = new Promise((resolve) => { startBootstrap = resolve; });
  const bootstrap = Promise.withResolvers();
  const calls = [];
  const f = await bindingFixture(t, {
    connectionFactory: (descriptor) => {
      callbacks = descriptor;
      return {
        connect: async () => {},
        close: async () => {},
        sendText: async ({ text }) => {
          greeted.push(text);
          return { messageId: "intro" };
        },
      };
    },
  });
  f.runtime.orca.send = async (_, text) => {
    calls.push(text);
    if (calls.length === 1) {
      startBootstrap();
      return bootstrap.promise;
    }
    return { status: "input_accepted" };
  };
  const { id } = await f.handlers.get("register")(f.input);
  await bootstrapStarted;
  const dm = (messageId, eventId = messageId) => parseFeishuInbound({
    event_id: eventId,
    sender: { sender_type: "user", sender_id: { open_id: "owner" } },
    message: {
      message_id: messageId,
      chat_id: "dm",
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text: `Owner input ${messageId}` }),
    },
  }, "bot");
  try {
    const first = callbacks.onMessage(dm("first"));
    const repeated = callbacks.onMessage(dm("first", "retry"));
    const second = callbacks.onMessage(dm("second"));
    let timer;
    const admitted = await Promise.race([
      Promise.all([first, repeated, second]),
      new Promise((resolve) => { timer = setTimeout(resolve, 1000, "still waiting"); }),
    ]).finally(() => clearTimeout(timer));
    assert.notEqual(admitted, "still waiting");
    assert.deepEqual(admitted.map((item) => item.status), [
      "received", "duplicate", "received",
    ]);
    const durable = JSON.parse(await readFile(f.store.file, "utf8"));
    assert.deepEqual(durable.deliveries.map((d) => [d.kind, d.status]), [
      ["bootstrap", "sending"], ["message", "queued"], ["message", "queued"],
    ]);
    assert.equal(calls.length, 1);
    assert.match(greeted[0], /初始化尚待确认/);
    assert.doesNotMatch(greeted[0], /正在整理|【执行中】/);
  } finally {
    bootstrap.resolve({ status: "input_accepted" });
    await waitForRegistrationBinding(f, id);
  }
  assert.equal(calls.length, 3);
  assert.match(calls[1], /Owner input first/);
  assert.match(calls[2], /Owner input second/);
  const row = (await f.handlers.get("snapshot")()).onboardings[0];
  assert.equal(row.readiness.initialization, "input_accepted");
  assert.match(row.readiness.summary, /尚未确认开始执行/);
});

test("the ordinary entry accepts a real message's 13-digit create_time, keeps it in the stored source and still serves the old shape", async (t) => {
  let callbacks;
  const f = await bindingFixture(t, {
    connectionFactory: (descriptor) => {
      callbacks = descriptor;
      return {
        connect: async () => {},
        close: async () => {},
        sendText: async () => ({ messageId: "intro" }),
      };
    },
  });
  const receipts = [];
  f.runtime.orca.send = async (project, text) => {
    receipts.push({ project, text });
    return { status: "input_accepted" };
  };
  await f.handlers.get("bind")({ ...f.input, terminalHandle: "codex-owner" });
  // Feishu sends message.create_time as epoch milliseconds in a decimal string;
  // the parser carries it as createdAt and every real receive_v1 message has it.
  const createTime = String(Date.now());
  const dm = (messageId, time) =>
    parseFeishuInbound(
      {
        event_id: "evt_" + messageId,
        sender: { sender_type: "user", sender_id: { open_id: "owner" } },
        message: {
          message_id: messageId,
          chat_id: "dm",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: `Owner input ${messageId}` }),
          ...(time === undefined ? {} : { create_time: time }),
        },
      },
      "bot",
    );
  const timed = dm("timed", createTime);
  assert.equal(timed.createdAt, Number(createTime));
  assert.deepEqual(
    [
      await callbacks.onMessage(timed),
      await callbacks.onMessage(dm("legacy")),
      await callbacks.onMessage({ ...dm("bad", createTime), createdAt: 1.5 }),
    ],
    [{ status: "received" }, { status: "received" }, { status: "ignored" }],
  );
  for (let attempt = 0; attempt < 200 && receipts.length < 3; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  // receipts[0] is the binding bootstrap; the owner inputs reached the terminal.
  assert.equal(receipts.length, 3);
  assert.match(receipts[1].text, /Owner input timed/);
  assert.match(receipts[2].text, /Owner input legacy/);
  assert.ok(
    receipts.slice(1).every((r) => r.project.terminalHandle === "codex-owner"),
  );
  const snapshot = f.store.snapshot();
  assert.deepEqual(
    snapshot.messages
      .filter((m) => m.direction === "inbound")
      .map((m) => [m.source.messageId, m.source.createdAt]),
    [["timed", Number(createTime)], ["legacy", undefined]],
  );
  assert.equal(
    snapshot.events.filter((e) => e.id.endsWith(":message:bad")).length,
    0,
  );
});

test("registration snapshot stops asking for authorization while credentials are being saved", async (t) => {
  const authorizationShown = Promise.withResolvers();
  const authorized = Promise.withResolvers();
  const saving = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const f = await bindingFixture(t, {
    async registerBot({ onUrl }) {
      await onUrl("https://open.feishu.cn/example", { expireIn: 60 });
      authorizationShown.resolve();
      await authorized.promise;
      return { appId: "app", ownerId: "owner", appSecret: "secret", brand: "feishu" };
    },
  });
  const set = f.runtime.secrets.set.bind(f.runtime.secrets);
  f.runtime.secrets.set = async (key, value) => {
    if (key.startsWith("onboarding-app:")) {
      saving.resolve();
      await finish.promise;
    }
    return set(key, value);
  };
  const { id } = await f.handlers.get("register")(f.input);
  try {
    await authorizationShown.promise;
    const [waiting] = (await f.handlers.get("snapshot")()).onboardings;
    assert.equal(waiting.status, "authorizing");
    assert.equal(waiting.url, "https://open.feishu.cn/example");
    assert.match(waiting.readiness.summary, /等待你在飞书完成授权/);
    authorized.resolve();
    await saving.promise;
    const [row] = (await f.handlers.get("snapshot")()).onboardings;
    assert.equal(row.status, "creating");
    assert.equal(row.phase, "credential_checkpoint");
    assert.equal(row.resourceSummary.credentialStatus, "saving");
    assert.equal(row.url, undefined);
    assert.match(row.readiness.summary, /正在保存凭证/);
  } finally {
    authorized.resolve();
    finish.resolve();
    await waitForRegistrationBinding(f, id);
  }
});

test("initial greeting is withheld while the transport reports reconnecting", async (t) => {
  let greetings = 0;
  const f = await bindingFixture(t, {
    connectionFactory: () => ({
      connect: async () => {},
      close: async () => {},
      getHealthSnapshot: () => ({ capability: "available", state: "reconnecting" }),
      sendText: async () => {
        greetings++;
        return { messageId: "intro" };
      },
    }),
  });
  const project = await f.handlers.get("bind")(f.input);
  assert.equal(project.connectionStatus, "reconnecting");
  assert.equal(greetings, 0);
  assert.equal(f.store.snapshot().messages.some((m) => m.kind === "introduction"), false);
});

test("sent mobile decision applies only the first of simultaneous choices", async (t) => {
  let callbacks, sentCard;
  const updates = [];
  const f = await bindingFixture(t, {
    connectionFactory: (descriptor) => {
      callbacks = descriptor;
      return {
        connect: async () => {},
        close: async () => {},
        sendText: async () => ({ messageId: "intro" }),
        sendCard: async ({ card }) => {
          sentCard = card;
          return { messageId: "mobile-card" };
        },
        updateCard: async (args) => updates.push(args),
      };
    },
  });
  const project = await f.handlers.get("bind")(f.input);
  const options = Array.from({ length: 8 }, (_, i) => ({
    id: `release-${i + 1}`,
    label: i % 2 === 0
      ? `第 ${i + 1} 个选项在检查完发布流程、回执和手机窄屏长文字后再继续`
      : `Option ${i + 1} preserves all of its English text and the corresponding short selector at narrow widths.`,
  }));
  await f.runtime.agentAction(project.id, {
    action: "decide", title: "手机发布选择", context: "选择后继续", options,
  });
  const buttons = sentCard.body.elements.filter((e) => e.tag === "button");
  assert.equal(buttons.length, options.length);
  const sendChoice = (button, eventId) => callbacks.onCard({
    actorId: "owner", chatId: "dm", messageId: "mobile-card", eventId,
    value: button.behaviors[0].value,
  });
  const results = await Promise.all([
    sendChoice(buttons[7], "first"),
    sendChoice(buttons[7], "first"),
    sendChoice(buttons[0], "different-click"),
  ]);
  assert.deepEqual(results.map((r) => r.status), ["applied", "duplicate", "duplicate"]);
  const state = f.store.snapshot();
  assert.equal(state.decisions[0].choice, options[7].id);
  assert.equal(state.deliveries.filter((d) => d.kind === "decision").length, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].card.body.elements.some((e) => e.tag === "button"), false);
});

test("decision card callback reports saved, cancelled and unverified clicks without executing again", async (t) => {
  let callbacks, card, failCard = false;
  const sent = [];
  const f = await bindingFixture(t, {
    connectionFactory: (descriptor) => {
      callbacks = descriptor;
      return {
        connect: async () => {},
        close: async () => {},
        sendText: async (message) => {
          sent.push(message);
          return { messageId: "text-" + sent.length };
        },
        sendCard: async ({ card: value }) => {
          card = value;
          if (failCard) throw Object.assign(new Error(), { code: "TIMEOUT" });
          return { messageId: "original-card" };
        },
        updateCard: async () => {},
      };
    },
  });
  const project = await f.handlers.get("bind")(f.input);
  const createCard = async () => {
    await f.runtime.agentAction(project.id, {
      action: "decide", title: "项目选择", context: "原始卡片",
      options: [{ id: "yes", label: "确认" }, { id: "no", label: "取消" }],
    });
    return card.body.elements.filter((e) => e.tag === "button").map((b) => b.behaviors[0].value);
  };
  const click = (value, eventId, extra = {}) => callbacks.onCard({
    actorId: "owner", chatId: "dm", messageId: "original-card", eventId, value, ...extra,
  });
  const [yes, no] = await createCard();
  assert.equal((await click(yes, "first")).status, "applied");
  const before = sent.length;
  await Promise.all([click(no, "repeat"), click(no, "repeat")]);
  assert.equal(sent.length, before + 1);
  assert.match(sent.at(-1).text, /选择已保存.*无需再次点击/u);
  assert.equal(sent.at(-1).receiveId, "owner");

  const [cancelled] = await createCard();
  await f.runtime.agentAction(project.id, { action: "resolve", decisionId: cancelled.decisionId, status: "cancelled" });
  await click(cancelled, "cancelled");
  assert.match(sent.at(-1).text, /已取消.*本次点击未执行/u);

  failCard = true;
  const [uncertain] = await createCard();
  assert.equal((await click(uncertain, "no-id", { messageId: undefined })).status, "unauthorized");
  assert.equal(f.store.snapshot().decisions.find((d) => d.id === uncertain.decisionId).status, "pending");
  await f.runtime.agentAction(project.id, { action: "resolve", decisionId: uncertain.decisionId, status: "cancelled" });
  await click(uncertain, "unverified", { messageId: "unconfirmed-card" });
  assert.match(sent.at(-1).text, /无法核对原卡片.*本次点击未执行/u);
  assert.equal(sent.length, before + 3);
  await click(uncertain, "foreign", { actorId: "other" });
  assert.equal(sent.length, before + 3);
  const state = f.store.snapshot();
  assert.equal(state.decisions.find((d) => d.id === yes.decisionId).choice, "yes");
  assert.equal(state.decisions.find((d) => d.id === cancelled.decisionId).status, "cancelled");
  assert.equal(state.decisions.find((d) => d.id === uncertain.decisionId).status, "cancelled");
  assert.equal(state.messages.find((m) => m.decisionId === uncertain.decisionId).status, "uncertain");
  assert.equal(state.deliveries.filter((d) => d.kind === "decision").length, 1);
});

test("Codex binding remains the default for actual Codex owners and follows a Claude terminal on rebind", async (t) => {
  const f = await bindingFixture(t);
  const p = await f.handlers.get("bind")({
    ...f.input,
    terminalHandle: "codex-owner",
  });
  assert.equal(p.harness, "codex");
  // §5.3: a Claude successor is a legal follow target; the harness switches.
  await f.handlers.get("rebind")({ id: p.id, terminalHandle: "claude-owner" });
  assert.equal(f.runtime.project(p.id).terminalHandle, "claude-owner");
  assert.equal(f.runtime.project(p.id).harness, "claude");
});

test("inbox inspection reads the proven project conversation and exposes no foreign sender as owner", async (t) => {
  const f = await inboxProofFixture(t);
  f.rows([
    f.remote("new", "hello"),
    {
      ...f.remote("foreign", "other"),
      sender: { id: "other", id_type: "open_id", sender_type: "user" },
    },
  ]);
  const r = await f.inspect();
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].text, "hello");
  assert.equal(r.chatId, "dm");
});

test("inbox recovery only accepts inspected owner text and deduplicates by original message id", async (t) => {
  const f = await inboxProofFixture(t);
  f.rows([f.remote("new", "status"), f.remote("clear", "/clear")]);
  await assert.rejects(f.recover({ messageId: "new" }));
  await f.inspect();
  await assert.rejects(f.recover({ messageId: "clear" }), /旧原生命令/);
  await f.recover({ messageId: "new" });
  await f.recover({ messageId: "new" });
  assert.equal(
    f.store.snapshot().messages.filter((m) => m.source?.messageId === "new")
      .length,
    1,
  );
});

test("retrying a proven blocked message retains its target and excludes uncertain sends", async (t) => {
  const f = await bindingFixture(t);
  await f.handlers.get("bind")({ ...f.input, terminalHandle: "codex-owner" });
  const p = f.store.snapshot().projects[0];
  f.runtime.orca.send = async () => ({ status: "blocked", error: "no model" });
  await f.runtime.incoming(p.id, {
    actorId: "owner",
    messageId: "blocked",
    chatId: "dm",
    chatType: "p2p",
    text: "hello",
  });
  const d = f.store
    .snapshot()
    .deliveries.find((d) => d.source?.messageId === "blocked");
  f.runtime.orca.targets = async () => [
    { ...d.target, id: d.target.terminalHandle },
  ];
  f.runtime.orca.send = async () => ({ status: "input_accepted" });
  const r = await f.handlers.get("retry-blocked")({
    id: p.id,
    deliveryId: d.id,
  });
  assert.equal(r.status, "input_accepted");
  for (const patch of [
    { status: "uncertain" },
    { status: "blocked", contextReset: true },
    { status: "blocked", contextReset: false, kind: "command" },
  ]) {
    await f.runtime.change((s) =>
      Object.assign(
        s.deliveries.find((x) => x.id === d.id),
        patch,
      ),
    );
    await assert.rejects(() =>
      f.handlers.get("retry-blocked")({ id: p.id, deliveryId: d.id }),
    );
  }
});

test("panel snapshot fits host transport with large report history while store and CLI retain full records", async (t) => {
  const f = await bindingFixture(t);
  await f.handlers.get("bind")(f.input);
  const project = f.store.snapshot().projects[0];
  const report = "# 完整报告🙂\n" + '中文增长与风险\\"🙂'.repeat(1500);
  await f.store.transact((s) => {
    for (let i = 0; i < 240; i++)
      s.messages.push({
        id: `large-message-${i}`,
        projectId: project.id,
        direction: "outbound",
        kind: "document",
        text: report,
        markdown: report,
        source: { nested: report },
        status: i % 3 === 0 ? "queued" : "sent",
        createdAt: i + 1,
      });
    for (let i = 0; i < 120; i++)
      s.deliveries.push({
        id: `large-delivery-${i}`,
        projectId: project.id,
        kind: "message",
        status: i % 2 ? "input_accepted" : "uncertain",
        text: report.repeat(3),
        error: "需要人工核对",
        createdAt: i + 1,
      });
    for (let i = 0; i < 12; i++)
      s.decisions.push({
        id: `pending-${i}`,
        projectId: project.id,
        status: "pending",
        title: `当前决策${i}`,
        context: report,
        createdAt: i + 1,
        expiresAt: Date.now() + 3600000,
      });
  });
  const original = f.store.snapshot();
  assert.ok(Buffer.byteLength(JSON.stringify(original)) > 1048576);
  const view = await f.handlers.get("snapshot")();
  assert.ok(
    Buffer.byteLength(JSON.stringify(view)) <= 750000,
    "panel must fit comfortably below the 1MiB host limit",
  );
  assert.equal(view.panel.counts.pendingDecisions, 12);
  assert.equal(view.panel.counts.queuedItems, 140);
  assert.equal(view.panel.counts.messages, original.messages.length);
  assert.equal(view.decisions.filter((d) => d.status === "pending").length, 12);
  assert.equal(view.projects[0].terminalHandle, project.terminalHandle);
  assert.equal(view.projects[0].ownerId, project.ownerId);
  assert.deepEqual(view.settings, original.settings);
  assert.ok(view.panel.limited);
  assert.ok(
    view.messages.every(
      (m) => m.markdown === undefined && m.source === undefined,
    ),
  );
  assert.ok(view.deliveries.every((d) => d.text === undefined));
  assert.deepEqual(f.store.snapshot(), original);
  const history = await f.runtime.agentAction(project.id, {
    action: "history",
    query: "完整报告",
    limit: 1,
  });
  assert.equal(history.messages[0].text, report);
  assert.equal(history.messages[0].markdown, report);
});

test("context service configuration survives restart and closes its owned process", async (t) => {
  const { Store, createProject } = await import("../src/core.mjs");
  const dir = await mkdtemp(join(tmpdir(), "cingcing-context-plugin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const s = new Store(join(dir, "state.json"));
  await s.load();
  await s.transact((state) =>
    state.projects.push(
      createProject({
        id: "p",
        name: "test",
        status: "paused",
        workspacePath: dir,
        worktreeId: "folder:test",
        terminalHandle: "t",
        harness: "codex",
        appId: "app",
        ownerId: "human",
      }),
    ),
  );
  const handlers = new Map();
  let starts = 0,
    closes = 0;
  const host = {
    host: { has: () => true, call: async () => ({}) },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
  };
  const options = {
    stateDirectory: dir,
    orca: {},
    contextFactory: async () => {
      starts++;
      return {
        endpoint: "http://127.0.0.1:1",
        control: async () => {},
        close: async () => {
          closes++;
        },
      };
    },
  };
  let instance = await activatePlugin(host, options);
  t.after(() => instance.close());
  await instance.recovery;
  assert.equal(typeof handlers.get("context-service"), "function");
  await handlers.get("context-service")({
    nodeExecutable: "/verified/node",
    projectIds: ["p"],
  });
  assert.equal(instance.store.snapshot().contextService.status, "ready");
  assert.equal(starts, 1);
  await instance.close();
  assert.equal(closes, 1);
  instance = await activatePlugin(host, options);
  await instance.recovery;
  assert.equal(starts, 2);
  await assert.rejects(
    handlers.get("context-service")({
      nodeExecutable: "relative-node",
      projectIds: ["p"],
    }),
  );
});

test("a replacement worker lock owner keeps its state after old registration resolves late", async (t) => {
  const dir = await mkdtemp(
    join(tmpdir(), "cingcing-plugin-late-registration-"),
  );
  const handlers = new Map(),
    secrets = new Map();
  let old, replacement, resolveRegistration, entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const pending = new Promise((resolve) => {
    resolveRegistration = resolve;
  });
  t.after(async () => {
    await replacement?.close();
    await old?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const host = {
    host: {
      has: () => true,
      call: async (name, args) => {
        if (name === "secrets.get")
          return { value: secrets.get(args.key) ?? null };
        if (name === "secrets.set") {
          secrets.set(args.key, args.value);
          return { ok: true };
        }
        return {};
      },
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: { register: () => ({ dispose() {} }) },
  };
  old = await activatePlugin(host, {
    stateDirectory: dir,
    orca: { workspaces: async () => [] },
    registerBot: async () => {
      entered();
      return pending;
    },
  });
  await old.recovery;
  const { id } = await handlers.get("register")({
    name: "FAKE_LATE_REGISTRATION",
    brief: "Synthetic test only",
  });
  await started;
  await old.close();
  replacement = await activatePlugin(host, {
    stateDirectory: dir,
    orca: { workspaces: async () => [] },
  });
  await replacement.recovery;
  await handlers.get("settings")({
    timezone: "Asia/Shanghai",
    quietStart: 23,
    quietEnd: 7,
    dailyBudget: 37,
  });
  resolveRegistration({
    appId: "FAKE_APP",
    ownerId: "FAKE_OWNER",
    appSecret: "FAKE_SECRET",
    brand: "feishu",
  });
  await new Promise((resolve) => setImmediate(resolve));
  await old.store.drain();
  const disk = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
  assert.equal(disk.settings.dailyBudget, 37);
  assert.equal(disk.onboardings[0].registrationStatus, "unconfirmed");
  assert.equal(secrets.has(`onboarding-app:${id}`), false);
  assert.ok(await readFile(join(dir, "worker.lock"), "utf8"));
});

const healthDeferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
async function healthEventually(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.ok(check(), "worker health did not converge");
}
async function healthFixture(
  t,
  { failed = ["p1"], contextFailure = false, orca, sendText } = {},
) {
  const { Store, createProject } = await import("../src/core.mjs");
  const { mkdir } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "cingcing-health-")),
    store = new Store(join(dir, "state.json"));
  await store.load();
  for (const id of ["p1", "p2"]) await mkdir(join(dir, id));
  await store.transact((s) => {
    for (const id of ["p1", "p2"])
      s.projects.push(
        createProject({
          id,
          name: id,
          workspacePath: join(dir, id),
          worktreeId: "w-" + id,
          terminalHandle: "t-" + id,
          appId: id,
          ownerId: "fake-owner-" + id,
          bootstrapStatus: "delivered",
          introductionEstablished: true,
        }),
      );
    if (contextFailure)
      s.contextService = {
        nodeExecutable: "/FAKE/node",
        projectIds: ["p1"],
        status: "ready",
      };
  });
  const failures = new Set(failed),
    callbacks = new Map(),
    handlers = new Map(),
    calls = { send: 0, agent: 0, status: 0 },
    settings = { hostFailure: false };
  const host = {
    host: {
      has: () => true,
      call: async (name) => {
        if (name === "secrets.get") return { value: "FAKE_ONLY_SECRET" };
        if (name === "statusBar.update") {
          calls.status++;
          if (settings.hostFailure) throw Error("PRIVATE_HOST_ERROR");
        }
        return {};
      },
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
  };
  const options = {
    stateDirectory: dir,
    native: undefined,
    orca: {
      workspaces: async () => [],
      send: async () => {
        calls.agent++;
        return { status: "input_accepted" };
      },
      ...orca,
    },
    connectionFactory: (o) => {
      callbacks.set(o.appId, o);
      return {
        connect: async () => {
          if (failures.has(o.appId)) throw Error("PRIVATE_CONNECTION_ERROR");
        },
        close: async () => {},
        sendText: async (payload) => {
          calls.send++;
          return sendText ? sendText(o.appId, payload) : { messageId: "FAKE_SENT" };
        },
      };
    },
    contextFactory: async () => {
      throw Error("PRIVATE_CONTEXT_ERROR");
    },
  };
  const instance = await activatePlugin(host, options);
  const replacements = [];
  t.after(async () => {
    for (const next of replacements) await next.close();
    await instance.close();
    await rm(dir, { recursive: true, force: true });
  });
  await instance.recovery;
  const reconnect = async (id) => {
    failures.delete(id);
    return handlers.get("reconnect")({ id });
  };
  const health = (id, status) => callbacks.get(id).onHealth({ status });
  return {
    dir,
    instance,
    store: instance.store,
    callbacks,
    handlers,
    calls,
    settings,
    host,
    options,
    reconnect,
    health,
    replacements,
  };
}

test("typed connection summary recovers after manual reconnect without resubmitting work", async (t) => {
  const f = await healthFixture(t);
  assert.equal(f.store.snapshot().worker.status, "error");
  assert.equal(
    f.store.snapshot().projects.find((p) => p.id === "p1").connectionStatus,
    "error",
  );
  await f.reconnect("p1");
  await healthEventually(() => f.store.snapshot().worker.status === "ready");
  const w = f.store.snapshot().worker;
  assert.equal(w.lifecycle, "running");
  assert.equal(w.startup, "complete");
  assert.deepEqual(w.connections, {
    status: "connected",
    active: 2,
    connected: 2,
    unavailable: 0,
  });
  assert.equal(w.error, undefined);
  assert.equal(w.errorCode, undefined);
  const view = await f.handlers.get("snapshot")();
  assert.equal(view.worker.lifecycle, "running");
  assert.equal(view.worker.connections.connected, 2);
  assert.equal(f.calls.agent, 0);
  assert.equal(f.calls.send, 0);
});

test("typed connection summary follows current callback health, not model or delivery status", async (t) => {
  const f = await healthFixture(t, { failed: [] });
  await f.health("p2", "reconnecting");
  await healthEventually(() => f.store.snapshot().worker.status === "error");
  assert.equal(f.store.snapshot().worker.errorSource, "connection_recovery");
  assert.equal(
    f.store.snapshot().worker.errorCode,
    "project_connections_unavailable",
  );
  await f.instance.runtime.change((s) =>
    s.deliveries.push({
      id: "blocked-model",
      projectId: "p2",
      kind: "bootstrap",
      status: "blocked",
      error: "FAKE_MODEL_BLOCKED",
    }),
  );
  await f.health("p2", "connected");
  await healthEventually(() => f.store.snapshot().worker.status === "ready");
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.id === "blocked-model").status,
    "blocked",
  );
  assert.equal(f.calls.agent, 0);
  assert.equal(f.calls.send, 0);
});

for (const status of ["paused", "archived"])
  test(`typed connection summary drops inactive ${status} faults but keeps another active fault`, async (t) => {
    const f = await healthFixture(t, { failed: ["p1", "p2"] });
    await f.handlers.get("status")({ id: "p1", status });
    await healthEventually(
      () => f.store.snapshot().worker.connections?.active === 1,
    );
    assert.equal(f.store.snapshot().worker.status, "error");
    assert.equal(f.store.snapshot().worker.connections.unavailable, 1);
    await f.handlers.get("status")({ id: "p2", status });
    await healthEventually(() => f.store.snapshot().worker.status === "ready");
    assert.deepEqual(f.store.snapshot().worker.connections, {
      status: "idle",
      active: 0,
      connected: 0,
      unavailable: 0,
    });
    assert.equal(f.calls.agent, 0);
    assert.equal(f.calls.send, 0);
  });

test("startup diagnostics survive a successful connection sweep and later callbacks", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await healthFixture(t, { failed: [], contextFailure: true });
  const initial = f.store.snapshot().worker;
  assert.equal(initial.status, "error");
  assert.equal(initial.errorSource, "diagnostic");
  assert.equal(initial.errorCode, "context_recovery_failed");
  await f.health("p1", "reconnecting");
  await f.health("p1", "connected");
  await healthEventually(
    () => f.store.snapshot().worker.connections?.connected === 2,
  );
  assert.equal(f.store.snapshot().worker.errorCode, "context_recovery_failed");
  assert.ok(
    !JSON.stringify(await f.handlers.get("snapshot")()).includes(
      "PRIVATE_CONTEXT_ERROR",
    ),
  );
});

test("internal and untyped faults cannot be cleared by matching the old Chinese connection warning", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await healthFixture(t, { failed: [] });
  f.settings.hostFailure = true;
  await f.instance.runtime.change((s) =>
    s.events.push({ id: "trigger-host-failure" }),
  );
  await healthEventually(
    () => f.store.snapshot().worker.errorCode === "status_bar_update_failed",
  );
  f.settings.hostFailure = false;
  await f.health("p1", "reconnecting");
  await f.health("p1", "connected");
  await healthEventually(
    () => f.store.snapshot().worker.connections?.connected === 2,
  );
  assert.equal(f.store.snapshot().worker.errorCode, "status_bar_update_failed");
  await f.instance.runtime.change((s) => {
    s.worker = {
      status: "error",
      error: "部分项目连接恢复失败，请检查项目连接状态。",
      errorCode: "UNRELATED_INTERNAL_ERROR",
    };
  });
  await f.health("p1", "connected");
  await healthEventually(
    () => f.store.snapshot().worker.connections?.connected === 2,
  );
  assert.equal(f.store.snapshot().worker.status, "error");
  assert.equal(f.store.snapshot().worker.errorCode, "UNRELATED_INTERNAL_ERROR");
});

test("coalesced health refresh does not write recursively for unchanged connection state", async (t) => {
  const f = await healthFixture(t, { failed: [] });
  let attempts = 0;
  const transact = f.store.transact.bind(f.store);
  f.store.transact = (fn) => {
    attempts++;
    return transact(fn);
  };
  await Promise.all(
    Array.from({ length: 30 }, () => f.health("p1", "connected")),
  );
  await new Promise((r) => setTimeout(r, 30));
  const stable = attempts;
  assert.equal(
    stable,
    30,
    "unchanged health should not enqueue aggregate writes",
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(attempts, stable);
  assert.equal(f.store.snapshot().worker.status, "ready");
  assert.equal(f.calls.agent, 0);
  assert.equal(f.calls.send, 0);
});

test("queued health reconciliation preserves a later diagnostic rather than replacing stale worker state", async (t) => {
  const f = await healthFixture(t, { failed: [] });
  await f.health("p1", "reconnecting");
  await healthEventually(
    () => f.store.snapshot().worker.errorSource === "connection_recovery",
  );
  const gate = healthDeferred(),
    entered = healthDeferred();
  const hold = f.store.transact(async () => {
    entered.resolve();
    await gate.promise;
  });
  await entered.promise;
  const update = f.health("p1", "connected");
  const diagnostic = f.instance.runtime.change((s) => {
    s.worker = {
      ...s.worker,
      status: "error",
      errorSource: "diagnostic",
      errorCode: "FAKE_LATER_DIAGNOSTIC",
      error: "Internal failure",
    };
  });
  gate.resolve();
  await Promise.all([hold, update, diagnostic]);
  await healthEventually(
    () => f.store.snapshot().worker.connections?.connected === 2,
  );
  assert.equal(f.store.snapshot().worker.errorCode, "FAKE_LATER_DIAGNOSTIC");
  assert.equal(f.store.snapshot().worker.status, "error");
});

test("close drains an admitted health update before releasing ownership and old callbacks cannot touch replacement", async (t) => {
  const f = await healthFixture(t, { failed: [] });
  await f.health("p1", "reconnecting");
  await healthEventually(
    () => f.store.snapshot().worker.errorSource === "connection_recovery",
  );
  const gate = healthDeferred(),
    entered = healthDeferred(),
    transact = f.store.transact.bind(f.store);
  let held = false;
  f.store.transact = (fn) =>
    transact(async (s) => {
      const before = JSON.stringify(s.worker);
      const result = await fn(s);
      if (
        !held &&
        before !== JSON.stringify(s.worker) &&
        s.worker.connections?.connected === 2
      ) {
        held = true;
        entered.resolve();
        await gate.promise;
      }
      return result;
    });
  const oldHealth = f.callbacks.get("p1").onHealth;
  const updating = f.health("p1", "connected");
  await entered.promise;
  const closing = f.instance.close();
  await assert.rejects(activatePlugin(f.host, f.options), /另一个/);
  assert.ok(await readFile(join(f.dir, "worker.lock"), "utf8"));
  gate.resolve();
  await updating;
  await closing;
  const next = await activatePlugin(f.host, f.options);
  f.replacements.push(next);
  await next.recovery;
  await next.runtime.change((s) =>
    s.events.push({ id: "REPLACEMENT_SENTINEL" }),
  );
  const saved = await readFile(join(f.dir, "state.json"), "utf8");
  f.instance.runtime.onChange();
  await oldHealth({ status: "connected" });
  await new Promise((r) => setImmediate(r));
  await f.store.drain();
  assert.equal(await readFile(join(f.dir, "state.json"), "utf8"), saved);
});

test("host lifecycle records stopped under the lock without clearing diagnostic evidence", async (t) => {
  const f = await healthFixture(t, { failed: [] });
  await f.instance.runtime.change((s) => {
    s.worker = {
      ...s.worker,
      status: "error",
      errorSource: "diagnostic",
      errorCode: "FAKE_INTERNAL_FAULT",
      error: "Retained diagnostic",
    };
  });
  await f.instance.close();
  const saved = JSON.parse(await readFile(join(f.dir, "state.json"), "utf8"));
  assert.equal(saved.worker.lifecycle, "stopped");
  assert.equal(saved.worker.startup, "complete");
  assert.equal(saved.worker.errorCode, "FAKE_INTERNAL_FAULT");
  await assert.rejects(readFile(join(f.dir, "worker.lock"), "utf8"), {
    code: "ENOENT",
  });
});

test("aggregate cannot clear while a failed reconnect left stale connected metadata", async (t) => {
  const f = await healthFixture(t);
  const original = f.instance.runtime.connectionFactory;
  f.instance.runtime.connectionFactory = (options) => {
    const connection = original(options);
    if (options.appId === "p2")
      connection.connect = async () => {
        throw Error("FAKE_RECONNECT_FAILURE");
      };
    return connection;
  };
  await assert.rejects(f.handlers.get("reconnect")({ id: "p2" }));
  assert.equal(f.instance.runtime.connections.has("p2"), false);
  await f.reconnect("p1");
  await new Promise((r) => setTimeout(r, 20));
  const state = f.store.snapshot();
  assert.equal(
    state.worker.connections.unavailable,
    1,
    JSON.stringify(state.worker),
  );
  assert.equal(state.worker.status, "error");
});

test("reconnect retains missing-bootstrap initialization without repeating accepted work", async (t) => {
  const f = await healthFixture(t);
  await f.instance.runtime.change((s) => {
    delete s.projects.find((p) => p.id === "p1").bootstrapStatus;
  });
  await f.reconnect("p1");
  assert.equal(f.calls.agent, 1);
  const original = f.store
    .snapshot()
    .deliveries.find((d) => d.projectId === "p1" && d.kind === "bootstrap");
  assert.equal(original.status, "input_accepted");
  await f.reconnect("p1");
  assert.equal(f.calls.agent, 1);
  assert.equal(
    f.store
      .snapshot()
      .deliveries.filter((d) => d.projectId === "p1" && d.kind === "bootstrap")
      .length,
    1,
  );
});

async function outboundFixture(t) {
  const calls = [],
    now = Date.now();
  const candidate = (extra = {}) => ({
    message_id: "remote",
    chat_id: "dm",
    sender: { id: "app", id_type: "app_id", sender_type: "app" },
    create_time: String(now),
    msg_type: "text",
    body: { content: JSON.stringify({ text: "same text" }) },
    ...extra,
  });
  const control = {
    sends: 0,
    response: { code: 0, data: { items: [candidate()], has_more: false } },
  };
  const connection = {
    options: { appId: "app" },
    connect: async () => {},
    close: async () => {},
    sendText: async () => {
      control.sends++;
      return { messageId: "initial" };
    },
    call: async (_op, fn) => fn(),
    client: {
      im: {
        message: {
          list: async (request) => {
            calls.push(request);
            return control.read ? control.read() : control.response;
          },
        },
      },
    },
  };
  const f = await bindingFixture(t, { connectionFactory: () => connection });
  await f.handlers.get("bind")({ ...f.input, terminalHandle: "codex-owner" });
  const id = f.store.snapshot().projects[0].id;
  control.sends = 0;
  await f.runtime.change((s) => {
    const p = s.projects.find((p) => p.id === id);
    s.deliveries.push({
      id: "origin",
      projectId: id,
      kind: "message",
      status: "input_accepted",
      target: f.runtime.pinTarget(p),
      source: {
        source: "feishu",
        senderType: "user",
        actorId: "owner",
        chatType: "p2p",
        chatId: "dm",
      },
    });
    s.messages.push({
      id: "out",
      projectId: id,
      direction: "outbound",
      kind: "message",
      status: "uncertain",
      error: "TIMEOUT",
      attemptedAt: now,
      chatId: "dm",
      replyTo: "origin",
      target: f.runtime.pinTarget(p),
      text: "same text",
    });
  });
  return {
    ...f,
    id,
    calls,
    control,
    connection,
    candidate,
    inspect: (extra = {}) =>
      f.handlers.get("inspect-outbound")({ id, messageId: "out", ...extra }),
  };
}

test("inspect-outbound observes only fixed-chat current app candidates and never rewrites TIMEOUT", async (t) => {
  const f = await outboundFixture(t);
  f.control.response.data.items.push(
    f.candidate({
      message_id: "other-bot",
      sender: { id: "other", id_type: "app_id", sender_type: "app" },
    }),
    f.candidate({ message_id: "other-chat", chat_id: "foreign" }),
    f.candidate({
      message_id: "user",
      sender: { id: "app", id_type: "open_id", sender_type: "user" },
    }),
    f.candidate({ message_id: "old", create_time: "1" }),
  );
  const before = f.store.snapshot();
  const result = await f.inspect();
  assert.equal(result.status, "observed_unconfirmed");
  assert.equal(f.control.sends, 0);
  assert.deepEqual(
    result.items.map((m) => m.messageId),
    ["remote"],
  );
  assert.equal(f.calls[0].params.container_id, "dm");
  assert.ok(f.calls[0].params.start_time && f.calls[0].params.end_time);
  assert.deepEqual(f.store.snapshot().messages, before.messages);
  assert.deepEqual(f.store.snapshot().deliveries, before.deliveries);
});

for (const reason of [
  "unknown-source",
  "foreign-project",
  "old-target",
  "no-attempt",
  "owner",
  "app",
  "group-revoked",
])
  test(`inspect-outbound rejects ${reason} before reading`, async (t) => {
    const f = await outboundFixture(t);
    await f.runtime.change((s) => {
      const m = s.messages.find((m) => m.id === "out"),
        p = s.projects.find((p) => p.id === f.id),
        d = s.deliveries.find((d) => d.id === "origin");
      if (reason === "unknown-source") delete m.replyTo;
      if (reason === "foreign-project") m.projectId = "foreign";
      if (reason === "old-target") m.target.terminalHandle = "stale";
      if (reason === "no-attempt") delete m.attemptedAt;
      if (reason === "owner") p.ownerId = "changed";
      if (reason === "app") p.appId = "changed";
      if (reason === "group-revoked") d.source.chatType = "group";
    });
    await assert.rejects(f.inspect(), (e) => typeof e.code === "string");
    assert.equal(f.calls.length, 0);
  });

for (const boundary of [
  "owner",
  "app",
  "target",
  "connection",
  "group",
  "close",
])
  test(`inspect-outbound discards result after ${boundary} changes across await`, async (t) => {
    const f = await outboundFixture(t);
    if (boundary === "group")
      await f.runtime.change((s) => {
        s.projects[0].allowedChatIds = ["dm"];
        s.deliveries.find((d) => d.id === "origin").source.chatType = "group";
      });
    f.control.read = async () => {
      if (boundary === "close") await f.close();
      else if (boundary === "connection") f.runtime.connections.delete(f.id);
      else
        await f.runtime.change((s) => {
          const p = s.projects.find((p) => p.id === f.id);
          if (boundary === "owner") p.ownerId = "changed";
          if (boundary === "app") p.appId = "changed";
          if (boundary === "target") p.terminalHandle = "changed";
          if (boundary === "group") p.allowedChatIds = [];
        });
      return f.control.response;
    };
    await assert.rejects(f.inspect(), (e) => typeof e.code === "string");
  });

test("inspect-outbound page token is opaque and bound to original attempt and current permissions", async (t) => {
  const f = await outboundFixture(t);
  f.control.response.data.has_more = true;
  f.control.response.data.page_token = "PRIVATE_UPSTREAM_TOKEN";
  const first = await f.inspect();
  assert.ok(first.pageToken);
  assert.notEqual(first.pageToken, "PRIVATE_UPSTREAM_TOKEN");
  await assert.rejects(
    f.inspect({ pageToken: "PRIVATE_UPSTREAM_TOKEN" }),
    (e) => !!e.code,
  );
  await assert.rejects(
    f.inspect({ pageToken: first.pageToken, messageId: "another" }),
    (e) => !!e.code,
  );
  f.control.response.data.page_token = "PRIVATE_NEXT_TOKEN";
  await f.inspect({ pageToken: first.pageToken });
  assert.equal(f.calls[1].params.page_token, "PRIVATE_UPSTREAM_TOKEN");
  await f.runtime.change((s) => {
    s.projects[0].ownerId = "changed";
  });
  await assert.rejects(
    f.inspect({ pageToken: first.pageToken }),
    (e) => !!e.code,
  );
});

for (const code of ["TIMEOUT", "API_99991672", "PRIVATE_SECRET_ERROR"])
  test(`inspect-outbound sanitizes read failure ${code}`, async (t) => {
    const f = await outboundFixture(t);
    f.control.read = async () => {
      throw Object.assign(Error("PRIVATE_UPSTREAM_BODY"), { code });
    };
    await assert.rejects(
      f.inspect(),
      (e) =>
        e.code === (code === "PRIVATE_SECRET_ERROR" ? "UNAVAILABLE" : code) &&
        !e.message.includes("PRIVATE_UPSTREAM_BODY") &&
        !e.message.includes("PRIVATE_SECRET_ERROR"),
    );
  });

for (const failure of [
  "bot-identity",
  "missing-chat",
  "size",
  "items",
  "api-code",
  "injected-chat",
])
  test(`inspect-outbound bounds and rejects ${failure}`, async (t) => {
    const f = await outboundFixture(t);
    if (failure === "bot-identity") delete f.connection.options;
    if (failure === "missing-chat")
      await f.runtime.change((s) => {
        delete s.deliveries.find((d) => d.id === "origin").source.chatId;
      });
    if (failure === "size") f.control.response.padding = "x".repeat(512 * 1024);
    if (failure === "items")
      f.control.response.data.items = Array(51).fill(f.candidate());
    if (failure === "api-code")
      f.control.response = { code: 99991672, msg: "PRIVATE_API_BODY" };
    await assert.rejects(
      f.inspect(failure === "injected-chat" ? { chatId: "arbitrary" } : {}),
      (e) => !!e.code && !e.message.includes("PRIVATE_API_BODY"),
    );
  });

test("inspect-outbound has a finite read timeout and does not mutate receipts", async (t) => {
  const f = await outboundFixture(t),
    before = f.store.snapshot();
  f.control.read = () => new Promise(() => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reading = f.inspect();
  const rejected = assert.rejects(reading, (e) => e.code === "TIMEOUT");
  t.mock.timers.tick(5001);
  await rejected;
  t.mock.timers.reset();
  assert.deepEqual(f.store.snapshot().messages, before.messages);
  assert.deepEqual(f.store.snapshot().deliveries, before.deliveries);
});

test("inspect-outbound owner private chat needs explicit owner and inbound proof", async (t) => {
  const f = await outboundFixture(t);
  await f.runtime.change((s) => {
    const m = s.messages.find((m) => m.id === "out");
    delete m.replyTo;
    delete m.chatId;
    m.ownerId = "owner";
    s.messages.push({
      id: "proof",
      projectId: f.id,
      direction: "inbound",
      createdAt: m.attemptedAt - 1,
      source: {
        source: "feishu",
        senderType: "user",
        actorId: "owner",
        chatType: "p2p",
        chatId: "dm",
      },
    });
  });
  assert.equal((await f.inspect()).chatId, "dm");
});

test("inspect-outbound group remains restricted to current fixed allowlist", async (t) => {
  const f = await outboundFixture(t);
  await f.runtime.change((s) => {
    s.projects[0].allowedChatIds = ["dm"];
    s.deliveries.find((d) => d.id === "origin").source.chatType = "group";
  });
  assert.equal((await f.inspect()).items.length, 1);
});

test("inspect-outbound expires pagination and caps one observation at five pages", async (t) => {
  const f = await outboundFixture(t);
  f.control.response.data.has_more = true;
  f.control.response.data.page_token = "first";
  const first = await f.inspect(),
    now = Date.now();
  const clock = t.mock.method(Date, "now", () => now + 6 * 60 * 1000);
  await assert.rejects(
    f.inspect({ pageToken: first.pageToken }),
    (e) => e.code === "INVALID_PAGE_TOKEN",
  );
  clock.mock.restore();
  let response = await f.inspect();
  for (let page = 2; page <= 5; page++) {
    f.control.response.data.page_token = "page-" + page;
    response = await f.inspect({ pageToken: response.pageToken });
  }
  assert.equal(response.pageLimitReached, true);
  assert.equal(response.pageToken, undefined);
});

test("inspect-outbound checks permission again when the SDK wrapper defers invocation", async (t) => {
  const f = await outboundFixture(t);
  f.connection.call = async (_op, fn) => {
    await f.runtime.change((s) => {
      s.projects[0].ownerId = "revoked";
    });
    return fn();
  };
  await assert.rejects(f.inspect(), (e) => !!e.code);
  assert.equal(f.calls.length, 0);
});

test("inspect-outbound requires an explicit successful remote result code", async (t) => {
  const f = await outboundFixture(t);
  delete f.control.response.code;
  await assert.rejects(f.inspect(), (e) => e.code === "INVALID_RESPONSE");
});

async function outboundGroup(f) {
  await f.handlers.get("policy")({ id: f.id, allowedChatIds: ["dm"] });
  await f.runtime.change((s) => {
    s.deliveries.find((d) => d.id === "origin").source.chatType = "group";
  });
}
async function outboundRevokeRegrant(f) {
  await f.handlers.get("policy")({ id: f.id, allowedChatIds: [] });
  await f.handlers.get("policy")({ id: f.id, allowedChatIds: ["dm"] });
}

test("inspect-outbound pending read rejects group revoke and regrant ABA", async (t) => {
  const f = await outboundFixture(t);
  await outboundGroup(f);
  f.control.read = async () => {
    await outboundRevokeRegrant(f);
    return f.control.response;
  };
  await assert.rejects(f.inspect(), (e) => e.code === "CONTEXT_CHANGED");
  assert.equal(f.control.sends, 0);
});

test("inspect-outbound cursor rejects group revoke and regrant ABA before remote read", async (t) => {
  const f = await outboundFixture(t);
  await outboundGroup(f);
  f.control.response.data.has_more = true;
  f.control.response.data.page_token = "fake-upstream-first";
  const first = await f.inspect();
  await outboundRevokeRegrant(f);
  f.control.response.data.has_more = false;
  await assert.rejects(f.inspect({ pageToken: first.pageToken }), (e) =>
    ["INVALID_PAGE_TOKEN", "CONTEXT_CHANGED"].includes(e.code),
  );
  assert.equal(f.calls.length, 1);
});

test("inspect-outbound SDK invocation rejects group revoke and regrant ABA", async (t) => {
  const f = await outboundFixture(t);
  await outboundGroup(f);
  f.connection.call = async (_op, fn) => {
    await outboundRevokeRegrant(f);
    return fn();
  };
  await assert.rejects(f.inspect(), (e) => e.code === "CONTEXT_CHANGED");
  assert.equal(f.calls.length, 0);
});

test("inspect-outbound new read after reauthorization succeeds while old cursor stays invalid", async (t) => {
  const f = await outboundFixture(t);
  await outboundGroup(f);
  f.control.response.data.has_more = true;
  f.control.response.data.page_token = "fake-upstream-first";
  const first = await f.inspect();
  await outboundRevokeRegrant(f);
  f.control.response.data.has_more = false;
  assert.equal((await f.inspect()).status, "observed_unconfirmed");
  await assert.rejects(f.inspect({ pageToken: first.pageToken }), (e) =>
    ["INVALID_PAGE_TOKEN", "CONTEXT_CHANGED"].includes(e.code),
  );
  assert.equal(f.calls.length, 2);
});

test("inspect-outbound pending read and cursor expire on same-target rebind", async (t) => {
  const f = await outboundFixture(t);
  f.control.response.data.has_more = true;
  f.control.response.data.page_token = "before-rebind";
  const first = await f.inspect();
  f.control.read = async () => {
    await f.handlers.get("rebind")({ id: f.id, terminalHandle: "codex-owner" });
    return f.control.response;
  };
  await assert.rejects(f.inspect(), (e) => e.code === "CONTEXT_CHANGED");
  const reads = f.calls.length;
  await assert.rejects(f.inspect({ pageToken: first.pageToken }), (e) =>
    ["INVALID_PAGE_TOKEN", "CONTEXT_CHANGED"].includes(e.code),
  );
  assert.equal(f.calls.length, reads);
  f.control.read = undefined;
  f.control.response.data.has_more = false;
  assert.equal((await f.inspect()).status, "observed_unconfirmed");
});

test("inspect-outbound close fences the delayed SDK closure", async (t) => {
  const f = await outboundFixture(t);
  f.connection.call = async (_op, fn) => {
    await f.close();
    return fn();
  };
  await assert.rejects(f.inspect(), (e) => e.code === "CONTEXT_CHANGED");
  assert.equal(f.calls.length, 0);
});

// All messages/identity and SDK responses in this fixture are fabricated. No API.
async function inboxProofFixture(t) {
  let listGate, getGate;
  const calls = { get: 0, list: 0 };
  const sender = { id: "owner", id_type: "open_id", sender_type: "user" };
  const remote = (messageId, text = "fake recovered text") => ({
    message_id: messageId,
    chat_id: "dm",
    msg_type: "text",
    sender: { ...sender },
    body: { content: JSON.stringify({ text }) },
    create_time: "1000",
  });
  let rows = [remote("unseen")];
  const f = await bindingFixture(t, {
    connectionFactory: (config) => ({
      options: { appId: config.appId },
      connect: async () => {},
      close: async () => {},
      sendText: async () => ({ messageId: "fake-sent" }),
      call: async (_op, fn) => fn(),
      client: {
        im: {
          message: {
            get: async () => {
              calls.get++;
              await getGate?.();
              return {
                code: 0,
                data: { items: [remote("anchor", "anchor text")] },
              };
            },
            list: async () => {
              calls.list++;
              await listGate?.();
              return {
                code: 0,
                data: { items: structuredClone(rows), has_more: false },
              };
            },
          },
        },
      },
    }),
  });
  await f.handlers.get("bind")({ ...f.input, terminalHandle: "codex-owner" });
  const id = f.store.snapshot().projects[0].id;
  const { parseFeishuInbound } = await import("../src/feishu-inbound.mjs");
  const source = parseFeishuInbound(
    {
      event_id: "anchor-event",
      sender: { sender_type: "user", sender_id: { open_id: "owner" } },
      message: {
        message_id: "anchor",
        chat_id: "dm",
        chat_type: "p2p",
        message_type: "text",
        content: '{"text":"anchor text"}',
      },
    },
    "fake-bot",
  );
  await f.runtime.incoming(id, source);
  return {
    ...f,
    id,
    remote,
    calls,
    inspect: (input) => f.handlers.get("inspect-inbox")({ id, ...input }),
    recover: (input) =>
      f.handlers.get("recover-inbox")({ id, messageId: "unseen", ...input }),
    rows: (value) => {
      rows = value;
    },
    gateList: (fn) => {
      listGate = fn;
    },
    gateGet: (fn) => {
      getGate = fn;
    },
    projectChange: (fn) =>
      f.store.transact((s) => fn(s.projects.find((p) => p.id === id))),
  };
}
function inboxBarrier() {
  let release, enter;
  const waiting = new Promise((r) => (release = r)),
    entered = new Promise((r) => (enter = r));
  return {
    entered,
    release,
    block: () => {
      enter();
      return waiting;
    },
  };
}
function noRecovered(f) {
  assert.equal(
    f.store.snapshot().messages.some((m) => m.source?.messageId === "unseen"),
    false,
  );
  assert.equal(
    f.store.snapshot().deliveries.some((d) => d.source?.messageId === "unseen"),
    false,
  );
}

test("inbox proof refuses false author after owner changes during inspection", async (t) => {
  const f = await inboxProofFixture(t),
    b = inboxBarrier();
  f.gateList(b.block);
  const pending = assert.rejects(f.inspect());
  await b.entered;
  await f.projectChange((p) => {
    p.ownerId = "replacement";
  });
  b.release();
  await pending;
  await assert.rejects(f.recover());
  noRecovered(f);
});

for (const [label, first, second] of [
  [
    "owner ABA",
    (p) => {
      p.ownerId = "replacement";
    },
    (p) => {
      p.ownerId = "owner";
    },
  ],
  [
    "group revoke/regrant",
    (p) => {
      p.allowedChatIds = [];
    },
    (p) => {
      p.allowedChatIds = ["group"];
    },
  ],
]) {
  test(`inbox proof invalidates ${label} during inspection`, async (t) => {
    const f = await inboxProofFixture(t);
    await f.projectChange((p) => {
      p.allowedChatIds = ["group"];
    });
    const b = inboxBarrier();
    f.gateList(b.block);
    const pending = assert.rejects(f.inspect());
    await b.entered;
    await f.projectChange(first);
    await f.projectChange(second);
    b.release();
    await pending;
    await assert.rejects(f.recover());
    noRecovered(f);
  });
  test(`inbox proof checks ${label} while recovery waits for Runtime serial`, async (t) => {
    const f = await inboxProofFixture(t);
    await f.projectChange((p) => {
      p.allowedChatIds = ["group"];
    });
    await f.inspect();
    const b = inboxBarrier(),
      held = f.runtime.serial(b.block);
    await b.entered;
    const pending = assert.rejects(f.recover());
    await f.projectChange(first);
    await f.projectChange(second);
    b.release();
    await held;
    await pending;
    noRecovered(f);
  });
}

test("inbox proof preserves author/source and original message id idempotency", async (t) => {
  const f = await inboxProofFixture(t);
  await f.inspect();
  await f.recover();
  await f.recover();
  const received = f.store
    .snapshot()
    .messages.filter((m) => m.source?.messageId === "unseen");
  assert.equal(received.length, 1);
  assert.equal(received[0].source.actorId, "owner");
  assert.equal(received[0].source.chatType, "p2p");
  assert.equal(received[0].source.chatId, "dm");
});

for (const [label, change] of [
  [
    "paused",
    (p) => {
      p.status = "paused";
    },
  ],
  [
    "different app",
    (p) => {
      p.appId = "replacement-app";
    },
  ],
  [
    "different binding",
    (p) => {
      p.terminalHandle = "replacement-terminal";
    },
  ],
])
  test(`inbox proof rejects ${label} after inspection`, async (t) => {
    const f = await inboxProofFixture(t);
    await f.inspect();
    await f.projectChange(change);
    await assert.rejects(f.recover());
    noRecovered(f);
  });

test("inbox proof rechecks source after the anchor get await and cannot use a retired connection", async (t) => {
  const f = await inboxProofFixture(t),
    b = inboxBarrier();
  f.gateGet(b.block);
  const pending = assert.rejects(f.inspect());
  await b.entered;
  await f.projectChange((p) => {
    p.appId = "changed-app";
  });
  b.release();
  await pending;
  assert.equal(f.calls.list, 0);
  noRecovered(f);
});

test("inbox proof fails closed for unknown/group source and never infers private from outbound", async (t) => {
  const f = await inboxProofFixture(t);
  await f.projectChange((p) => {
    p.allowedChatIds = ["group"];
  });
  for (const patch of [
    { chatType: "group", chatId: "group", mentionedBot: true },
    { chatType: undefined },
    { actorId: "foreign" },
  ]) {
    await f.store.transact((s) => {
      const m = s.messages.find((m) => m.source?.messageId === "anchor");
      Object.assign(m.source, patch);
      if (m.source.chatType === undefined) delete m.source.chatType;
    });
    await assert.rejects(f.inspect(), { code: "SOURCE_UNVERIFIED" });
  }
  assert.equal(f.calls.get, 0);
  assert.equal(f.calls.list, 0);
  await assert.rejects(f.recover());
  noRecovered(f);
});

test("inbox proof rejects anchor identity, listed identity, conflicting types and forged chat args", async (t) => {
  const f = await inboxProofFixture(t),
    conn = f.runtime.connections.get(f.id);
  await assert.rejects(f.inspect({ chatId: "caller-asserted" }), {
    code: "INVALID_INPUT",
  });
  for (const patch of [
    { chat_id: undefined },
    { chat_id: "foreign-chat" },
    { chat_type: "group" },
    { message_id: "" },
    { create_time: "NaN" },
  ]) {
    f.rows([{ ...f.remote("unseen"), ...patch }]);
    await assert.rejects(f.inspect());
    await assert.rejects(f.recover());
    noRecovered(f);
  }
  conn.client.im.message.get = async () => ({
    code: 0,
    data: {
      items: [
        {
          ...f.remote("anchor"),
          sender: { id: "foreign", id_type: "open_id", sender_type: "user" },
        },
      ],
    },
  });
  await assert.rejects(f.inspect(), { code: "SOURCE_UNVERIFIED" });
});

test("inbox proof refuses expired observations, old commands, changed content and oversized input", async (t) => {
  const f = await inboxProofFixture(t);
  f.rows([f.remote("unseen", " \n /clear")]);
  await f.inspect();
  await assert.rejects(f.recover(), { code: "HISTORICAL_COMMAND" });
  f.rows([f.remote("unseen", "different text")]);
  await assert.rejects(f.inspect(), { code: "SOURCE_UNVERIFIED" });
  await assert.rejects(f.recover());
  noRecovered(f);
  f.rows([f.remote("unseen")]);
  await f.inspect();
  const time = Date.now();
  t.mock.method(Date, "now", () => time + 600_100);
  await assert.rejects(f.recover(), { code: "EXPIRED" });
  noRecovered(f);
});

test("inbox proof bounds arguments and remote payloads and sanitizes upstream errors", async (t) => {
  const f = await inboxProofFixture(t);
  for (const input of [
    null,
    [],
    {},
    { id: [] },
    { id: f.id, since: -1 },
    { id: f.id, since: 0.5 },
    { id: f.id, since: Infinity },
    { id: f.id, since: Date.now() + 60_000 },
    { id: f.id, pageToken: 7 },
    { id: f.id, pageToken: "x".repeat(2049) },
    { id: f.id, pageToken: "a\nb" },
  ])
    await assert.rejects(f.handlers.get("inspect-inbox")(input), {
      code: "INVALID_INPUT",
    });
  assert.equal(f.calls.get, 0);
  for (const input of [
    null,
    {},
    { id: f.id, messageId: {} },
    { id: f.id, messageId: "unseen", actorId: "owner" },
  ])
    await assert.rejects(f.handlers.get("recover-inbox")(input), {
      code: "INVALID_INPUT",
    });
  f.rows(Array.from({ length: 51 }, (_, i) => f.remote(`id-${i}`)));
  await assert.rejects(f.inspect(), { code: "INVALID_RESPONSE" });
  f.rows([f.remote("unseen", "x".repeat(50_001))]);
  await assert.rejects(f.inspect(), { code: "INVALID_RESPONSE" });
  const conn = f.runtime.connections.get(f.id);
  conn.client.im.message.list = async () => {
    throw Object.assign(new Error("fake-secret /fake/private/path"), {
      code: "fake-secret",
    });
  };
  await assert.rejects(
    f.inspect(),
    (error) =>
      error.code === "UNAVAILABLE" &&
      !/fake-secret|private\/path/.test(error.message) &&
      error.cause === undefined,
  );
  conn.client.im.message.list = async () => {
    throw Object.defineProperty({}, "code", {
      get() {
        throw Error("fake-secret getter");
      },
    });
  };
  await assert.rejects(
    f.inspect(),
    (error) =>
      error.code === "UNAVAILABLE" && !error.message.includes("fake-secret"),
  );
  noRecovered(f);
});

test("inbox proof invalidates at the queued Store mutation, preserving rollback and old deliveries", async (t) => {
  const f = await inboxProofFixture(t);
  await f.inspect();
  const before = f.store.snapshot(),
    b = inboxBarrier();
  const held = f.store.transact(async (s) => {
    await b.block();
    s.projects[0].ownerId = "other";
  });
  await b.entered;
  const back = f.projectChange((p) => {
    p.ownerId = "owner";
  });
  // Observe real Runtime.change enqueue, retaining its actual Store transaction.
  const originalChange = f.runtime.change.bind(f.runtime);
  let entered;
  const queued = new Promise((r) => (entered = r));
  f.runtime.change = (fn) => {
    entered();
    return originalChange(fn);
  };
  const pending = assert.rejects(f.recover(), { code: "AUTHORITY_CHANGED" });
  await queued;
  b.release();
  await held;
  await back;
  await pending;
  assert.deepEqual(f.store.snapshot().messages, before.messages);
  assert.deepEqual(f.store.snapshot().deliveries, before.deliveries);
  assert.deepEqual(f.store.snapshot().events, before.events);
});

test("inbox proof is revoked by close while inspection waits without admitting a message", async (t) => {
  const f = await inboxProofFixture(t),
    b = inboxBarrier();
  f.gateList(b.block);
  const pending = assert.rejects(f.inspect());
  await b.entered;
  await f.close();
  b.release();
  await pending;
  noRecovered(f);
});

test("inbox proof invalidated by a conflicting observation cannot commit after queue wait", async (t) => {
  const f = await inboxProofFixture(t);
  await f.inspect();
  const b = inboxBarrier(),
    held = f.runtime.serial(b.block);
  await b.entered;
  const pending = assert.rejects(f.recover());
  f.rows([f.remote("unseen", "conflicting edited text")]);
  await assert.rejects(f.inspect(), { code: "SOURCE_UNVERIFIED" });
  b.release();
  await held;
  await pending;
  noRecovered(f);
});

test("inbox proof rejects a retired same-app connection and caller mutation cannot change the author", async (t) => {
  const f = await inboxProofFixture(t);
  const inspection = await f.inspect();
  Object.assign(inspection.items[0], {
    senderId: "replacement",
    ownerId: "replacement",
    appId: "other-app",
    chatId: "other-chat",
    chatType: "group",
    text: "/new",
  });
  await f.recover();
  const received = f.store
    .snapshot()
    .messages.find((m) => m.source?.messageId === "unseen");
  assert.equal(received.source.actorId, "owner");
  assert.equal(received.source.chatType, "p2p");
  assert.equal(received.text, "fake recovered text");
  const c = f.runtime.connections.get(f.id);
  f.runtime.connections.set(f.id, { ...c });
  await assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
  f.runtime.connections.set(f.id, c);
});

test("inbox proof never admits old session commands and a repeated original ID cannot resubmit accepted work", async (t) => {
  const f = await inboxProofFixture(t);
  const before = f.store.snapshot(),
    sent = f.sent.length;
  const commands = ["/new", "/clear", "/owner", "/sessions", "/agents"];
  f.rows(commands.map((command, i) => f.remote(`old-${i}`, command)));
  await f.inspect();
  for (let i = 0; i < commands.length; i++)
    await assert.rejects(f.recover({ messageId: `old-${i}` }), {
      code: "HISTORICAL_COMMAND",
    });
  assert.deepEqual(f.store.snapshot().deliveries, before.deliveries);
  assert.equal(f.sent.length, sent);
  f.rows([f.remote("unseen")]);
  await f.inspect();
  await f.recover();
  const accepted = f.store.snapshot(),
    submitted = f.sent.length;
  assert.equal((await f.inspect()).items[0].recorded, true);
  assert.equal((await f.recover()).status, "duplicate");
  assert.deepEqual(f.store.snapshot().deliveries, accepted.deliveries);
  assert.equal(f.sent.length, submitted);
});

for (const operation of ["inbox-message", "inbox-list"])
  for (const change of ["owner-ABA", "group-ABA", "retired-connection"])
    test(`inbox review ${operation} checks before deferred SDK invocation: ${change}`, async (t) => {
      const f = await inboxProofFixture(t),
        c = f.runtime.connections.get(f.id);
      c.call = async (op, fn) => {
        if (op === operation) {
          if (change === "owner-ABA") {
            await f.projectChange((p) => {
              p.ownerId = "replacement";
            });
            await f.projectChange((p) => {
              p.ownerId = "owner";
            });
          } else if (change === "group-ABA") {
            await f.projectChange((p) => {
              p.allowedChatIds = ["temporary-group"];
            });
            await f.projectChange((p) => {
              p.allowedChatIds = [];
            });
          } else f.runtime.connections.delete(f.id);
        }
        return fn();
      };
      await assert.rejects(f.inspect());
      assert.equal(
        operation === "inbox-message" ? f.calls.get : f.calls.list,
        0,
      );
      noRecovered(f);
    });

test("inbox review same-target public rebind invalidates the old observation", async (t) => {
  const f = await inboxProofFixture(t);
  await f.inspect();
  const before = f.runtime.project(f.id).bindingRevision ?? 0;
  await f.handlers.get("rebind")({ id: f.id, terminalHandle: "codex-owner" });
  assert.equal(f.runtime.project(f.id).terminalHandle, "codex-owner");
  assert.equal(f.runtime.project(f.id).bindingRevision, before + 1);
  await assert.rejects(f.recover(), { code: "AUTHORITY_CHANGED" });
  noRecovered(f);
});

for (const kind of ["deleted", "nontext"]) {
  const retracted = (f) =>
    kind === "deleted"
      ? { ...f.remote("unseen"), deleted: true }
      : { ...f.remote("unseen"), msg_type: "post" };
  test(`inbox review explicit same-source ${kind} invalidates cached text`, async (t) => {
    const f = await inboxProofFixture(t);
    await f.inspect();
    f.rows([retracted(f)]);
    assert.deepEqual((await f.inspect()).items, []);
    await assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
    noRecovered(f);
  });
  test(`inbox review explicit ${kind} invalidates a queued observation`, async (t) => {
    const f = await inboxProofFixture(t);
    await f.inspect();
    const before = f.store.snapshot(),
      b = inboxBarrier(),
      held = f.runtime.serial(b.block);
    await b.entered;
    const pending = assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
    f.rows([retracted(f)]);
    await f.inspect();
    b.release();
    await held;
    await pending;
    assert.deepEqual(f.store.snapshot().messages, before.messages);
    assert.deepEqual(f.store.snapshot().deliveries, before.deliveries);
    assert.deepEqual(f.store.snapshot().events, before.events);
  });
  test(`inbox review ${kind} dominates a text row of the same ID in either page order`, async (t) => {
    const f = await inboxProofFixture(t);
    for (const reverse of [false, true]) {
      f.rows([f.remote("unseen")]);
      await f.inspect();
      const rows = [f.remote("unseen"), retracted(f)];
      f.rows(reverse ? rows.reverse() : rows);
      assert.deepEqual((await f.inspect()).items, []);
      await assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
      noRecovered(f);
    }
  });
}

for (const kind of [
  "empty-page",
  "other-ID",
  "foreign-owner",
  "foreign-chat",
  "foreign-chat-type",
  "missing-sender",
  "unknown-type",
])
  test(`inbox review ${kind} does not assert deletion of a cached message`, async (t) => {
    const f = await inboxProofFixture(t);
    await f.inspect();
    let rows = [];
    if (kind === "other-ID") rows = [{ ...f.remote("another"), deleted: true }];
    if (kind === "foreign-owner")
      rows = [
        {
          ...f.remote("unseen"),
          deleted: true,
          sender: { id: "foreign", id_type: "open_id", sender_type: "user" },
        },
      ];
    if (kind === "foreign-chat")
      rows = [{ ...f.remote("unseen"), deleted: true, chat_id: "other-chat" }];
    if (kind === "foreign-chat-type")
      rows = [{ ...f.remote("unseen"), deleted: true, chat_type: "group" }];
    if (kind === "missing-sender")
      rows = [{ ...f.remote("unseen"), deleted: true, sender: undefined }];
    if (kind === "unknown-type")
      rows = [{ ...f.remote("unseen"), msg_type: undefined }];
    f.rows(rows);
    await f.inspect();
    await f.recover();
    assert.equal(
      f.store
        .snapshot()
        .messages.filter((m) => m.source?.messageId === "unseen").length,
      1,
    );
  });

async function lateInboxFixture(t, kind) {
  const f = await inboxProofFixture(t);
  await f.inspect();
  const b = inboxBarrier(),
    c = f.runtime.connections.get(f.id);
  let reads = 0;
  let rows = [
    {
      ...f.remote("unseen"),
      ...(kind === "deleted" ? { deleted: true } : { msg_type: "post" }),
    },
  ];
  c.client.im.message.list = async () => {
    if (++reads === 1) {
      await b.block();
      return {
        code: 0,
        data: { items: [f.remote("unseen")], has_more: false },
      };
    }
    return { code: 0, data: { items: structuredClone(rows), has_more: false } };
  };
  return {
    ...f,
    late: b,
    laterRows: (value) => {
      rows = value;
    },
  };
}

for (const kind of ["deleted", "nontext"]) {
  test(`inbox late ${kind} fences an older list response from restoring cached text`, async (t) => {
    const f = await lateInboxFixture(t, kind);
    const older = assert.rejects(f.inspect(), { code: "SOURCE_UNVERIFIED" });
    await f.late.entered;
    assert.deepEqual((await f.inspect()).items, []);
    await assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
    f.late.release();
    await older;
    await assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
    noRecovered(f);
  });
  test(`inbox late ${kind} keeps queued recovery invalid after the old response settles`, async (t) => {
    const f = await lateInboxFixture(t, kind),
      q = inboxBarrier();
    const older = assert.rejects(f.inspect(), { code: "SOURCE_UNVERIFIED" });
    await f.late.entered;
    const held = f.runtime.serial(q.block);
    await q.entered;
    const recovery = assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
    try {
      await f.inspect();
      f.late.release();
      await older;
    } finally {
      f.late.release();
      q.release();
      await held;
      await recovery;
    }
    noRecovered(f);
  });
  test(`inbox late ${kind} fence survives more than cache capacity and the observation TTL`, async (t) => {
    const f = await lateInboxFixture(t, kind);
    const older = assert.rejects(f.inspect(), { code: "SOURCE_UNVERIFIED" });
    await f.late.entered;
    await f.inspect();
    for (let page = 0; page < 8; page++) {
      f.laterRows(
        Array.from({ length: 50 }, (_, i) => ({
          ...f.remote(`retired-${page}-${i}`),
          deleted: true,
        })),
      );
      assert.deepEqual((await f.inspect()).items, []);
    }
    const now = Date.now();
    t.mock.method(Date, "now", () => now + 600_100);
    f.late.release();
    await older;
    await assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
    noRecovered(f);
    f.laterRows([f.remote("fresh")]);
    await f.inspect();
    await f.recover({ messageId: "fresh" });
    assert.equal(
      f.store.snapshot().messages.filter((m) => m.source?.messageId === "fresh")
        .length,
      1,
    );
  });
  test(`inbox late ${kind} response cannot publish after close`, async (t) => {
    const f = await lateInboxFixture(t, kind);
    const older = assert.rejects(f.inspect());
    await f.late.entered;
    await f.inspect();
    await f.close();
    f.late.release();
    await older;
    noRecovered(f);
  });
}

test("inbox late read fence leaves other cached IDs recoverable", async (t) => {
  const f = await inboxProofFixture(t);
  f.rows([f.remote("unseen"), f.remote("kept")]);
  await f.inspect();
  f.rows([{ ...f.remote("unseen"), deleted: true }]);
  await f.inspect();
  await assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
  await f.recover({ messageId: "kept" });
  assert.equal(
    f.store.snapshot().messages.filter((m) => m.source?.messageId === "kept")
      .length,
    1,
  );
});

for (const kind of ["empty", "foreign"])
  test(`inbox late ${kind} page does not fence a concurrent authorized read`, async (t) => {
    const f = await lateInboxFixture(t, "deleted");
    f.laterRows(
      kind === "empty"
        ? []
        : [
            {
              ...f.remote("unseen"),
              deleted: true,
              sender: {
                id: "foreign",
                id_type: "open_id",
                sender_type: "user",
              },
            },
          ],
    );
    const older = f.inspect();
    await f.late.entered;
    assert.deepEqual((await f.inspect()).items, []);
    f.late.release();
    assert.equal((await older).items[0].messageId, "unseen");
    await f.recover();
    assert.equal(
      f.store
        .snapshot()
        .messages.filter((m) => m.source?.messageId === "unseen").length,
      1,
    );
  });

test("inbox late explicit retractions still invalidate their exact ID when another retraction made the read stale", async (t) => {
  const f = await inboxProofFixture(t);
  f.rows([f.remote("unseen"), f.remote("other")]);
  await f.inspect();
  const b = inboxBarrier(),
    c = f.runtime.connections.get(f.id);
  let reads = 0;
  c.client.im.message.list = async () => {
    if (++reads === 1) {
      await b.block();
      return {
        code: 0,
        data: {
          items: [{ ...f.remote("other"), deleted: true }],
          has_more: false,
        },
      };
    }
    return {
      code: 0,
      data: {
        items: [{ ...f.remote("unseen"), deleted: true }],
        has_more: false,
      },
    };
  };
  const older = assert.rejects(f.inspect(), { code: "SOURCE_UNVERIFIED" });
  await b.entered;
  await f.inspect();
  b.release();
  await older;
  await assert.rejects(f.recover({ messageId: "other" }), {
    code: "SOURCE_UNVERIFIED",
  });
  noRecovered(f);
});

async function legacyInboxFixture(t) {
  const f = await inboxProofFixture(t);
  await f.store.transact((s) => {
    const m = s.messages.find((m) => m.source?.messageId === "anchor");
    for (const k of ["senderType", "parts", "messageType", "mentions"])
      delete m.source[k];
  });
  const since = Date.now() - 60000;
  f.rows([{ ...f.remote("unseen"), create_time: String(Date.now() - 1000) }]);
  return {
    ...f,
    legacy: (input) =>
      f.handlers.get("inspect-legacy-inbox")({ id: f.id, since, ...input }),
  };
}
test("legacy inbox verifies audited old p2p provenance without changing ordinary capture or history", async (t) => {
  const f = await legacyInboxFixture(t),
    before = f.store.snapshot().messages;
  await assert.rejects(f.inspect(), { code: "SOURCE_UNVERIFIED" });
  const page = await f.legacy();
  assert.equal(page.provenance, "legacy-v1-remote-verified");
  assert.equal(page.items[0].provenance, page.provenance);
  assert.equal(page.items[0].recorded, false);
  assert.deepEqual(f.store.snapshot().messages, before);
  await f.recover();
  assert.equal((await f.recover()).status, "duplicate");
});
for (const change of [
  "sender",
  "connection",
  "app",
  "anchor",
  "direction",
  "kind",
  "project",
  "owner-ABA",
])
  test(`legacy inbox rejects ${change} across remote awaits`, async (t) => {
    const f = await legacyInboxFixture(t),
      c = f.runtime.connections.get(f.id);
    if (change === "sender")
      c.client.im.message.get = async () => ({
        code: 0,
        data: {
          items: [
            {
              ...f.remote("anchor"),
              sender: {
                id: "foreign",
                id_type: "open_id",
                sender_type: "user",
              },
            },
          ],
        },
      });
    else
      f.gateGet(async () => {
        if (change === "connection") f.runtime.connections.set(f.id, { ...c });
        else if (change === "app")
          await f.projectChange((p) => {
            p.appId = "different";
          });
        else if (change === "owner-ABA") {
          await f.projectChange((p) => {
            p.ownerId = "different";
          });
          await f.projectChange((p) => {
            p.ownerId = "owner";
          });
        } else
          await f.store.transact((s) => {
            const m = s.messages.find((m) => m.source?.messageId === "anchor");
            if (change === "anchor") m.source.eventId = "changed";
            if (change === "direction") m.direction = "outbound";
            if (change === "kind") m.kind = "card";
            if (change === "project") m.projectId = "foreign";
          });
      });
    await assert.rejects(f.legacy());
    assert.equal(f.calls.list, 0);
    await assert.rejects(f.recover());
  });
test("legacy inbox requires bounded explicit time and rejects caller authority and pagination", async (t) => {
  const f = await legacyInboxFixture(t);
  for (const patch of [
    { since: undefined },
    { since: Date.now() - 86400001 },
    { chatId: "dm" },
    { actorId: "owner" },
    { token: "x" },
    { connection: {} },
    { proof: {} },
    { pageToken: "foreign" },
  ])
    await assert.rejects(f.legacy(patch), { code: "INVALID_INPUT" });
  assert.equal(f.calls.get, 0);
});
test("legacy observations retain source checks, retractions and expiry before recovery", async (t) => {
  const f = await legacyInboxFixture(t);
  await f.legacy();
  f.rows([{ ...f.remote("unseen"), deleted: true }]);
  await f.legacy();
  await assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
  f.rows([{ ...f.remote("unseen"), create_time: String(Date.now() - 1000) }]);
  await f.legacy();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 600001);
  await assert.rejects(f.recover(), { code: "EXPIRED" });
});

for (const patch of [
  { source: "feishu-recovered" },
  { source: "comment" },
  { chatType: "group" },
  { actorId: "foreign" },
  { eventId: "" },
  { messageId: "" },
  { senderType: "user" },
  { parts: [] },
  { messageType: "text" },
])
  test(`legacy inbox refuses unaudited source ${JSON.stringify(patch)}`, async (t) => {
    const f = await legacyInboxFixture(t);
    await f.store.transact((s) =>
      Object.assign(
        s.messages.find((m) => m.source?.messageId === "anchor").source,
        patch,
      ),
    );
    await assert.rejects(f.legacy(), { code: "SOURCE_UNVERIFIED" });
    assert.equal(f.calls.get, 0);
  });
for (const operation of ["inbox-message", "inbox-list"])
  test(`legacy inbox checks authority and exact connection before delayed ${operation} SDK closure`, async (t) => {
    const f = await legacyInboxFixture(t),
      c = f.runtime.connections.get(f.id);
    c.call = async (op, fn) => {
      if (op === operation) {
        await f.projectChange((p) => {
          p.allowedChatIds = ["temporary"];
        });
        await f.projectChange((p) => {
          p.allowedChatIds = [];
        });
      }
      return fn();
    };
    await assert.rejects(f.legacy(), { code: "AUTHORITY_CHANGED" });
    assert.equal(operation === "inbox-message" ? f.calls.get : f.calls.list, 0);
  });
test("legacy inbox rechecks list publication and recovery against the original anchor generation", async (t) => {
  const f = await legacyInboxFixture(t);
  f.gateList(() =>
    f.store.transact((s) => {
      s.messages.find((m) => m.source?.messageId === "anchor").direction =
        "outbound";
    }),
  );
  await assert.rejects(f.legacy(), { code: "SOURCE_UNVERIFIED" });
  await assert.rejects(f.recover());
  await f.store.transact((s) => {
    s.messages.find((m) => m.source?.messageId === "anchor").direction =
      "inbound";
  });
  f.gateList(undefined);
  await f.legacy();
  await f.store.transact((s) => {
    s.messages.find((m) => m.source?.messageId === "anchor").source.eventId =
      "changed";
  });
  await assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
});
test("legacy inbox reads one bounded page, reports provenance and never accepts a historical command", async (t) => {
  const f = await legacyInboxFixture(t),
    c = f.runtime.connections.get(f.id),
    since = Date.now() - 60000;
  c.client.im.message.list = async ({ params }) => {
    f.calls.list++;
    assert.equal(params.page_size, 50);
    assert.equal(params.start_time, String(Math.floor(since / 1000)));
    return {
      code: 0,
      data: {
        items: [
          { ...f.remote("unseen", "/new"), create_time: String(since + 1000) },
        ],
        has_more: true,
        page_token: "upstream",
      },
    };
  };
  const page = await f.legacy({ since });
  assert.equal(page.hasMore, true);
  assert.equal(page.pageLimitReached, true);
  assert.equal(page.pageToken, undefined);
  assert.equal(f.calls.list, 1);
  await assert.rejects(f.recover(), { code: "HISTORICAL_COMMAND" });
});
test("legacy inbox retraction fences prevent a stale page restoring recoverable text", async (t) => {
  const f = await legacyInboxFixture(t),
    c = f.runtime.connections.get(f.id),
    b = inboxBarrier();
  let reads = 0;
  c.client.im.message.list = async () => {
    if (++reads === 1) {
      await b.block();
      return {
        code: 0,
        data: {
          items: [
            { ...f.remote("unseen"), create_time: String(Date.now() - 1000) },
          ],
          has_more: false,
        },
      };
    }
    return {
      code: 0,
      data: {
        items: [{ ...f.remote("unseen"), deleted: true }],
        has_more: false,
      },
    };
  };
  const older = assert.rejects(f.legacy(), { code: "SOURCE_UNVERIFIED" });
  await b.entered;
  await f.legacy();
  b.release();
  await older;
  await assert.rejects(f.recover(), { code: "SOURCE_UNVERIFIED" });
});

test("legacy exact anchor get rejects wrong message, chat, sender type, ID type and deletion", async (t) => {
  const f = await legacyInboxFixture(t),
    c = f.runtime.connections.get(f.id);
  for (const patch of [
    { message_id: "foreign" },
    { chat_id: "other" },
    { deleted: true },
    { sender: { id: "owner", id_type: "open_id", sender_type: "app" } },
    { sender: { id: "owner", id_type: "user_id", sender_type: "user" } },
  ]) {
    c.client.im.message.get = async () => ({
      code: 0,
      data: { items: [{ ...f.remote("anchor"), ...patch }] },
    });
    await assert.rejects(f.legacy(), { code: "SOURCE_UNVERIFIED" });
  }
  assert.equal(f.calls.list, 0);
});

test("project checks show a deduplicated original worker warning and stop after verified settlement", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const dir = await mkdtemp(join(tmpdir(), "cingcing-worker-watch-"));
  const handlers = new Map(),
    commands = new Map();
  const dispatchId = "ctx_project_worker",
    runId = "run_project",
    taskId = "task_project",
    sessionId = "session-a",
    handle = "structured-worker-a",
    pane = "structured-agent-session-session-a:leaf",
    worktreeId = "child-wt";
  const dispatch = {
    id: dispatchId,
    runId,
    taskId,
    assigneeHandle: handle,
    assigneePaneKey: pane,
    processIncarnation: "structured:" + sessionId,
  };
  const projection = {
    dispatchId,
    runId,
    taskId,
    host: { id: "local", kind: "local" },
    workspace: { id: worktreeId },
    stage: { detail: "input_accepted", activity: "working" },
    liveness: { verdict: "live" },
  };
  const view = { dispatch, projection, worker: { dispatchId, worktreeId } };
  const messages = [];
  const mail = (sequence, type, payload) => ({
    id: type === "escalation" ? "msg_chaterr_" + sequence : "msg_done",
    sequence,
    type,
    from_handle: handle,
    to_handle: "run:" + runId,
    sender_pane_key: type === "escalation" ? null : pane,
    run_id: runId,
    payload: JSON.stringify({ taskId, dispatchId, ...payload }),
  });
  let reads = 0,
    inboxReads = 0,
    parent = "root-wt";
  const statusBar = [];
  const host = {
    host: {
      has: () => true,
      async call(name, args) {
        if (name === "statusBar.update") statusBar.push(args);
        return {};
      },
    },
    panels: {
      handle(name, fn) {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: {
      register(name, fn) {
        commands.set(name, fn);
        return { dispose() {} };
      },
    },
    events: { on: () => ({ dispose() {} }) },
  };
  const options = {
    stateDirectory: dir,
    orca: {
      async call(args) {
        if (args[0] === "worktree") {
          assert.equal(args[1], "show");
          return {
            worktree:
              args[3] === "id:root-wt"
                ? {
                    id: "root-wt",
                    path: dir,
                    hostId: "local",
                    childWorktreeIds: [worktreeId],
                  }
                : { id: worktreeId, hostId: "local", parentWorktreeId: parent },
          };
        }
        reads++;
        if (args[1] === "inbox") inboxReads++;
        assert.ok(["worker-show", "inbox"].includes(args[1]));
        return structuredClone(args[1] === "worker-show" ? view : { messages });
      },
    },
    connectionFactory: () => {
      throw Error("offline fixture");
    },
  };
  let instance = await activatePlugin(host, options);
  t.after(async () => {
    await instance.close();
    await rm(dir, { recursive: true, force: true });
  });
  await instance.recovery;
  const { createProject } = await import("../src/core.mjs");
  await instance.store.transact((state) =>
    state.projects.push(
      createProject({
        id: "p",
        name: "Project",
        worktreeId: "root-wt",
        workspacePath: dir,
        terminalHandle: "owner",
        appId: "fixture-app",
        ownerId: "fixture-owner",
        nextCheckAt: Date.now() + 3600_000,
      }),
    ),
  );
  const register = () =>
    handlers.get("watch-worker")({ projectId: "p", dispatchId });
  parent = "other-project";
  await assert.rejects(register, /无法核对项目工作区中的原任务/);
  assert.equal(inboxReads, 0);
  parent = "root-wt";
  await register();

  const observed = async () =>
    (await handlers.get("snapshot")()).projects[0].workerWatch;
  assert.equal((await observed()).progress, "working");
  for (const n of [11, 12])
    messages.push(
      mail(n, "escalation", {
        handle,
        sessionId,
        turnOutcome: "failure",
        failureKind: "providerResponseFailed",
        requestId: "fixture-failed-turn",
      }),
    );
  const initialReads = reads;
  t.mock.timers.tick(30_000);
  assert.equal(reads, initialReads + 1);
  await Promise.all([
    handlers.get("check")(),
    commands.get("cingcing.check")(),
  ]);
  assert.equal(reads, initialReads + 3);
  assert.equal((await observed()).status, "provider_response_failed");
  assert.equal((await observed()).noticeCount, 1);
  assert.match(statusBar.at(-1).tooltip, /1 个子任务故障待核对/);
  await instance.close();
  instance = await activatePlugin(host, options);
  await instance.recovery;
  await handlers.get("check")();
  assert.equal((await observed()).noticeCount, 1);

  parent = "other-project";
  const attachedInboxReads = inboxReads;
  await handlers.get("check")();
  assert.equal((await observed()).status, "identity_unverified");
  assert.equal(inboxReads, attachedInboxReads);
  parent = "root-wt";
  messages.push(mail(13, "worker_done", { outcome: "succeeded" }));
  await handlers.get("check")();
  assert.equal((await observed()).status, "provider_response_failed");
  dispatch.status = "completed";
  projection.stage.detail = "settled";
  projection.outcome = "succeeded";
  await handlers.get("check")();
  assert.equal((await observed()).status, "original_task_completed");
  assert.equal((await observed()).completionMessageId, "msg_done");
  assert.doesNotMatch(statusBar.at(-1).tooltip, /子任务故障待核对/);
  const settledReads = reads;
  await handlers.get("check")();
  assert.equal(reads, settledReads);
});

async function workerNoticeFixture(t, sendText) {
  const dispatchId = "ctx_notice",
    runId = "run_notice",
    taskId = "task_notice";
  const assigneeHandle = "worker",
    sessionId = "fixture";
  const pane = "structured-agent-session-fixture:leaf",
    worktreeId = "w-p1";
  const view = {
    dispatch: {
      id: dispatchId,
      runId,
      taskId,
      assigneeHandle,
      assigneePaneKey: pane,
      processIncarnation: "structured:" + sessionId,
    },
    worker: { dispatchId, worktreeId },
    projection: {
      dispatchId,
      runId,
      taskId,
      host: { id: "local", kind: "local" },
      workspace: { id: worktreeId },
      stage: { detail: "input_accepted", activity: "working" },
      liveness: { verdict: "live" },
    },
  };
  const messages = [];
  let unavailable = false;
  const f = await healthFixture(t, {
    failed: [],
    sendText,
    orca: {
      async call(args) {
        if (unavailable) throw Error("private Orca error");
        assert.ok(["worker-show", "inbox"].includes(args[1]));
        return structuredClone(args[1] === "worker-show" ? view : { messages });
      },
    },
  });
  await f.handlers.get("settings")({
    timezone: "UTC",
    quietStart: 0,
    quietEnd: 0,
    dailyBudget: 10,
  });
  const noticeRows = (instance = f.instance) =>
    instance.store
      .snapshot()
      .messages.filter((m) => m.kind === "worker-fault-notice");
  const mail = (sequence, type, payload) => ({
    id: type === "escalation" ? "msg_chaterr_" + sequence : "msg_worker_done",
    sequence,
    type,
    from_handle: assigneeHandle,
    to_handle: "run:" + runId,
    sender_pane_key: type === "escalation" ? null : pane,
    run_id: runId,
    payload: JSON.stringify({ taskId, dispatchId, ...payload }),
  });
  return {
    ...f,
    register: (notifyOwner = true, projectId = "p1") =>
      f.handlers.get("watch-worker")({ projectId, dispatchId, notifyOwner }),
    check: () => f.handlers.get("check")(),
    snooze: (until) =>
      f.handlers.get("policy")({ id: "p1", snoozedUntil: until }),
    unavailable(value) {
      unavailable = value;
    },
    failure(sequence, requestId) {
      messages.push(
        mail(sequence, "escalation", {
          handle: assigneeHandle,
          sessionId,
          turnOutcome: "failure",
          failureKind: "providerResponseFailed",
          requestId,
        }),
      );
    },
    settle(sequence) {
      messages.push(mail(sequence, "worker_done", { outcome: "succeeded" }));
      view.dispatch.status = "completed";
      view.projection.stage.detail = "settled";
      view.projection.outcome = "succeeded";
    },
    noticeRows,
    workerView: async () =>
      (await f.handlers.get("snapshot")()).projects.find((p) => p.id === "p1")
        .workerWatch,
    async restart(beforeOpen) {
      await (f.replacements.at(-1) ?? f.instance).close();
      if (beforeOpen) await beforeOpen(join(f.dir, "state.json"));
      const next = await activatePlugin(f.host, f.options);
      f.replacements.push(next);
      await next.recovery;
      return next;
    },
  };
}

test("opted-in worker notices delay, revalidate through restart, and send once to the bound owner", async (t) => {
  const sends = [];
  const f = await workerNoticeFixture(t, async (appId, payload) => {
    sends.push({ appId, ...payload });
    return { messageId: "notice-receipt" };
  });
  await assert.rejects(f.register(true, "p2"), /无法核对项目工作区中的原任务/);
  await f.register(false);
  f.failure(10, "already-local");
  await f.check();
  assert.deepEqual(f.noticeRows(), []);
  await f.register();
  await f.snooze(Date.now() + 60_000);
  f.failure(11, "new-failure");
  f.failure(12, "new-failure");
  await Promise.all([f.check(), f.check()]);
  const [queued] = f.noticeRows();
  assert.equal(f.noticeRows().length, 1);
  assert.equal(queued.status, "queued");
  assert.match(queued.text, /【阻塞】$/);
  assert.equal(sends.length, 0);
  assert.equal((await f.workerView()).delivery.queued, 1);
  f.unavailable(true);
  const historicalText = "子 Agent 原任务 ctx_notice 的提供方回合报错。请在 Orca 核对原聊天及任务进展。";
  const restarted = await f.restart(async (file) => {
    const { writeFile } = await import("node:fs/promises");
    const state = JSON.parse(await readFile(file, "utf8"));
    state.messages.find((m) => m.id === queued.id).text = historicalText;
    await writeFile(file, JSON.stringify(state));
  });
  await f.snooze(null);
  await f.check();
  assert.equal(sends.length, 0);
  assert.equal(f.noticeRows(restarted)[0].status, "queued");
  f.unavailable(false);
  await Promise.all([f.check(), f.check()]);
  const [sent] = f.noticeRows(restarted);
  assert.equal(sent.id, queued.id);
  assert.equal(sent.status, "sent");
  assert.equal(sent.externalId, "notice-receipt");
  assert.equal(sent.text, historicalText);
  assert.deepEqual(
    sends.map(({ appId, receiveId, uuid }) => ({ appId, receiveId, uuid })),
    [{ appId: "p1", receiveId: "fake-owner-p1", uuid: sent.id }],
  );
  assert.ok(!sends[0].text.includes("new-failure"));
  assert.match(sends[0].text, /子 Agent 原任务 ctx_notice.*【阻塞】$/);
  f.failure(13, "new-failure");
  await f.check();
  assert.equal(f.noticeRows(restarted).length, 1);
  assert.equal(sends.length, 1);
});

for (const reply of ["sent", "uncertain"])
  test(`verified worker settlement cancels queued notices and preserves a late ${reply} result`, async (t) => {
    const entered = Promise.withResolvers(),
      receipt = Promise.withResolvers();
    const f = await workerNoticeFixture(t, async (_app, payload) => {
      entered.resolve(payload);
      return receipt.promise;
    });
    t.after(() => receipt.resolve({}));
    await f.register();
    f.failure(20, "claimed");
    const attempt = f.check();
    try {
      await entered.promise;
      f.failure(21, "still-queued");
      void f.check().catch(() => {});
      await healthEventually(() => f.noticeRows().length === 2);
      f.settle(22);
      void f.check().catch(() => {});
      await healthEventually(() =>
        f.noticeRows().some((m) => m.status === "cancelled"),
      );
      assert.deepEqual(
        f.noticeRows().map((m) => m.status),
        ["sending", "cancelled"],
      );
    } finally {
      receipt.resolve(reply === "sent" ? { messageId: "late-original" } : {});
    }
    await attempt;
    const [record] = f.noticeRows();
    assert.equal(record.status, reply);
    if (reply === "sent") assert.equal(record.externalId, "late-original");
    else assert.equal(record.errorCode, "MISSING_RECEIPT");
    assert.equal((await f.workerView()).delivery[reply], 1);
    const restarted = await f.restart();
    await f.check();
    assert.equal(f.calls.send, 1);
    assert.deepEqual(
      f.noticeRows(restarted).map((m) => m.status),
      [reply, "cancelled"],
    );
  });

test("a recovered sending claim is visible as unknown and a changed owner cannot receive a pending notice", async (t) => {
  const f = await workerNoticeFixture(t);
  await f.register();
  await f.snooze(Date.now() + 60_000);
  f.failure(31, "claimed-before-restart");
  f.failure(32, "queued-before-rebind");
  await f.check();
  await f.store.transact((s) => {
    const row = s.messages.find((m) => m.kind === "worker-fault-notice");
    assert.equal(row.status, "queued");
    row.status = "sending";
    row.attemptedAt = Date.now();
  });
  const restarted = await f.restart();
  assert.equal((await f.workerView()).delivery.uncertain, 1);
  await restarted.store.transact((s) => {
    const project = s.projects.find((p) => p.id === "p1");
    project.ownerId = "new-owner";
    project.bindingRevision = (project.bindingRevision ?? 0) + 1;
    project.snoozedUntil = null;
  });
  await f.check();
  assert.equal(f.calls.send, 0);
  assert.deepEqual(
    f.noticeRows(restarted).map((row) => row.status),
    ["uncertain", "cancelled"],
  );
});
