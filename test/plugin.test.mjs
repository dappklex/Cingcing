import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activatePlugin } from "../src/main.mjs";

test("plugin initializes persistent settings, exposes panel handlers, and never leaks stored credentials", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-plugin-"));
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
  test(`manual binding ${harness ? "accepts explicit" : "infers"} Claude identity and preserves it on rebind`, async (t) => {
    const f = await bindingFixture(t);
    const p = await f.handlers.get("bind")({
      ...f.input,
      ...(harness ? { harness } : {}),
    });
    assert.equal(p.harness, "claude");
    assert.equal(p.bootstrapStatus, "delivered");
    assert.equal(f.sent[0].terminalHandle, "claude-owner");
    assert.equal(f.sent[0].harness, "claude");
    await assert.rejects(
      f.handlers.get("rebind")({ id: p.id, terminalHandle: "codex-owner" }),
    );
    assert.equal(f.runtime.project(p.id).terminalHandle, "claude-owner");
    await f.handlers.get("rebind")({ id: p.id, terminalHandle: "claude-next" });
    assert.equal(f.runtime.project(p.id).harness, "claude");
    assert.equal(f.runtime.project(p.id).terminalHandle, "claude-next");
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

test("Codex binding remains the default for actual Codex owners and cannot rebind to Claude", async (t) => {
  const f = await bindingFixture(t);
  const p = await f.handlers.get("bind")({
    ...f.input,
    terminalHandle: "codex-owner",
  });
  assert.equal(p.harness, "codex");
  await assert.rejects(
    f.handlers.get("rebind")({ id: p.id, terminalHandle: "claude-owner" }),
  );
  assert.equal(f.runtime.project(p.id).terminalHandle, "codex-owner");
  assert.equal(f.runtime.project(p.id).harness, "codex");
});

test("inbox inspection reads the project conversation and exposes no foreign sender as owner", async (t) => {
  const f = await bindingFixture(t, {
    connectionFactory: () => ({
      connect: async () => {},
      close: async () => {},
      sendText: async () => ({ messageId: "sent" }),
      client: {
        im: {
          message: {
            get: async () => ({
              code: 0,
              data: { items: [{ chat_id: "dm" }] },
            }),
            list: async () => ({
              code: 0,
              data: {
                items: [
                  {
                    message_id: "new",
                    msg_type: "text",
                    sender: {
                      id: "owner",
                      id_type: "open_id",
                      sender_type: "user",
                    },
                    body: { content: '{"text":"hello"}' },
                    create_time: "1000",
                  },
                  {
                    message_id: "foreign",
                    msg_type: "text",
                    sender: { id: "other", sender_type: "user" },
                    body: { content: '{"text":"other"}' },
                  },
                ],
                has_more: false,
              },
            }),
          },
        },
      },
      call: async (_op, fn) => fn(),
    }),
  });
  await f.handlers.get("bind")({ ...f.input, terminalHandle: "codex-owner" });
  const id = f.store.snapshot().projects[0].id;
  const r = await f.handlers.get("inspect-inbox")({ id });
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].text, "hello");
  assert.equal(r.chatId, "dm");
});

test("inbox recovery only accepts inspected owner text and deduplicates by original message id", async (t) => {
  const f = await bindingFixture(t, {
    connectionFactory: () => ({
      connect: async () => {},
      close: async () => {},
      sendText: async () => ({ messageId: "sent" }),
      client: {
        im: {
          message: {
            get: async () => ({
              code: 0,
              data: { items: [{ chat_id: "dm" }] },
            }),
            list: async () => ({
              code: 0,
              data: {
                items: [
                  {
                    message_id: "new",
                    msg_type: "text",
                    sender: {
                      id: "owner",
                      id_type: "open_id",
                      sender_type: "user",
                    },
                    body: { content: '{"text":"status"}' },
                    create_time: "1000",
                  },
                  {
                    message_id: "clear",
                    msg_type: "text",
                    sender: {
                      id: "owner",
                      id_type: "open_id",
                      sender_type: "user",
                    },
                    body: { content: '{"text":"/clear"}' },
                    create_time: "1001",
                  },
                ],
                has_more: false,
              },
            }),
          },
        },
      },
      call: async (_op, fn) => fn(),
    }),
  });
  await f.handlers.get("bind")({ ...f.input, terminalHandle: "codex-owner" });
  const id = f.store.snapshot().projects[0].id;
  await assert.rejects(() =>
    f.handlers.get("recover-inbox")({ id, messageId: "new" }),
  );
  await f.handlers.get("inspect-inbox")({ id });
  await assert.rejects(
    () => f.handlers.get("recover-inbox")({ id, messageId: "clear" }),
    /旧原生命令/,
  );
  await f.handlers.get("recover-inbox")({ id, messageId: "new" });
  await f.handlers.get("recover-inbox")({ id, messageId: "new" });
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
  { failed = ["p1"], contextFailure = false } = {},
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
    },
    connectionFactory: (o) => {
      callbacks.set(o.appId, o);
      return {
        connect: async () => {
          if (failures.has(o.appId)) throw Error("PRIVATE_CONNECTION_ERROR");
        },
        close: async () => {},
        sendText: async () => {
          calls.send++;
          return { messageId: "FAKE_SENT" };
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
