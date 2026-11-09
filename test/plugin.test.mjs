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
