import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { Store, createProject } from "../src/core.mjs";
import { Lifecycle } from "../src/lifecycle.mjs";
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const credentials = {
  appId: "new-app",
  appSecret: "NEVER-PERSIST-SECRET",
  ownerId: "new-app-owner",
  brand: "feishu",
};
async function fixture(t, overrides = {}) {
  const baseDir = await mkdtemp(join(tmpdir(), "cingcing-lifecycle-"));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  const store = new Store(join(baseDir, "state.json"));
  await store.load();
  const calls = { bind: [], send: [], provision: [] };
  const runtime = {
    store,
    async change(fn) {
      return store.transact(fn);
    },
    async bind(input) {
      calls.bind.push(input);
      return input;
    },
    async agentAction(...args) {
      calls.send.push(args);
    },
    orca: {
      async provision(...args) {
        calls.provision.push(args);
        return { worktreeId: "new-worktree", terminalHandle: "new-terminal" };
      },
    },
  };
  const lifecycle = new Lifecycle({
    runtime,
    baseDir,
    registerBot: async () => credentials,
    ...overrides,
  });
  t.after(() => lifecycle.close());
  return { baseDir, store, calls, runtime, lifecycle };
}
const existing = {
  name: "Existing project",
  brief: "Continue existing work",
  workspacePath: "/tmp/existing",
  worktreeId: "existing-worktree",
  terminalHandle: "existing-terminal",
};
test("start returns promptly, persists authorization URL, then binds with per-app owner", async (t) => {
  const gate = deferred();
  let onUrl;
  const f = await fixture(t, {
    registerBot: async (options) => {
      onUrl = options.onUrl;
      return gate.promise;
    },
  });
  await f.runtime.change((s) =>
    s.projects.push(
      createProject(
        {
          id: "source",
          name: "Source",
          workspacePath: "/tmp/source",
          worktreeId: "source-w",
          terminalHandle: "source-t",
          appId: "source-app",
          ownerId: "source-owner",
        },
        1,
      ),
    ),
  );
  const result = await f.lifecycle.start({
    ...existing,
    sourceProjectId: "source",
  });
  assert.equal(result.status, "authorizing");
  assert.equal(f.calls.bind.length, 0);
  await onUrl("https://open.feishu.cn/authorize");
  assert.equal(
    f.store.snapshot().onboardings[0].url,
    "https://open.feishu.cn/authorize",
  );
  assert.equal(f.calls.send[0][0], "source");
  assert.equal(f.calls.send[0][1].urgency, "urgent");
  gate.resolve(credentials);
  await f.lifecycle.jobs.get(result.id);
  assert.equal(f.calls.bind[0].ownerId, "new-app-owner");
  assert.equal(f.calls.bind[0].terminalHandle, "existing-terminal");
  assert.equal(f.calls.provision.length, 0);
  assert.equal(f.store.snapshot().onboardings[0].status, "complete");
  assert.equal(
    JSON.stringify(f.store.snapshot()).includes(credentials.appSecret),
    false,
  );
});
test("new project creates isolated git repository and provisions explicit binding", async (t) => {
  const f = await fixture(t);
  const result = await f.lifecycle.start({
    name: "New project 项目",
    brief: "Build feature",
  });
  await f.lifecycle.jobs.get(result.id);
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.status, "complete");
  assert.ok(isAbsolute(row.workspacePath));
  assert.ok(row.workspacePath.startsWith(f.baseDir + "/"));
  assert.ok((await stat(join(row.workspacePath, ".git"))).isDirectory());
  assert.equal(f.calls.provision[0][0], row.workspacePath);
  assert.equal(f.calls.provision[0][1], "Build feature");
  assert.equal(f.calls.bind[0].worktreeId, "new-worktree");
  assert.equal(f.calls.bind[0].workspacePath, row.workspacePath);
  assert.equal(f.calls.bind[0].brief, "Build feature");
});
test("cancel and close abort registrations even when provider ignores signal", async (t) => {
  const signals = [];
  const f = await fixture(t, {
    registerBot: async ({ signal }) => {
      signals.push(signal);
      return new Promise(() => {});
    },
  });
  const first = await f.lifecycle.start({ ...existing, name: "One" });
  const second = await f.lifecycle.start({ ...existing, name: "Two" });
  await f.lifecycle.cancel(first.id);
  assert.equal(f.store.snapshot().onboardings[0].status, "cancelled");
  await f.lifecycle.close();
  assert.equal(
    signals.every((s) => s.aborted),
    true,
  );
  assert.equal(f.store.snapshot().onboardings[1].status, "cancelled");
  assert.equal(f.calls.bind.length, 0);
});
test("archiving source during registration prevents URL notification and binding", async (t) => {
  let onUrl;
  const gate = deferred();
  const f = await fixture(t, {
    registerBot: async (o) => {
      onUrl = o.onUrl;
      return gate.promise;
    },
  });
  await f.runtime.change((s) =>
    s.projects.push(
      createProject(
        {
          id: "source",
          name: "Source",
          workspacePath: "/tmp/source",
          worktreeId: "source-w",
          terminalHandle: "source-t",
          appId: "source-app",
          ownerId: "source-owner",
        },
        1,
      ),
    ),
  );
  const result = await f.lifecycle.start({
    ...existing,
    sourceProjectId: "source",
  });
  await f.runtime.change((s) => {
    s.projects[0].status = "archived";
  });
  await onUrl("https://open.feishu.cn/authorize");
  gate.resolve(credentials);
  await f.lifecycle.jobs.get(result.id);
  assert.equal(f.calls.send.length, 0);
  assert.equal(f.calls.bind.length, 0);
  assert.equal(f.store.snapshot().onboardings[0].status, "failed");
});
test("invalid input, inactive source and duplicate active names reject before registration", async (t) => {
  let count = 0;
  const f = await fixture(t, {
    registerBot: async () => {
      count++;
      return new Promise(() => {});
    },
  });
  for (const input of [
    { name: "../escape", brief: "x" },
    { name: "OK", brief: "" },
    { ...existing, terminalHandle: undefined },
    { ...existing, sourceProjectId: "missing" },
    { ...existing, workspacePath: "relative" },
  ])
    await assert.rejects(f.lifecycle.start(input));
  await f.lifecycle.start(existing);
  await assert.rejects(
    f.lifecycle.start({ ...existing, name: "existing PROJECT" }),
  );
  assert.equal(count, 1);
});
test("unsupported brand and provisioning failures persist sanitized recoverable information", async (t) => {
  const f = await fixture(t, {
    registerBot: async () => ({ ...credentials, brand: "lark" }),
  });
  let result = await f.lifecycle.start({ ...existing, name: "Lark" });
  await f.lifecycle.jobs.get(result.id);
  assert.equal(f.store.snapshot().onboardings[0].status, "failed");
  assert.equal(f.calls.bind.length, 0);
  f.lifecycle.registerBot = async () => credentials;
  f.lifecycle.provision = async () => {
    throw Error(credentials.appSecret);
  };
  result = await f.lifecycle.start({
    name: "Partial resource",
    brief: "Build",
  });
  await f.lifecycle.jobs.get(result.id);
  const row = f.store.snapshot().onboardings[1];
  assert.equal(row.status, "failed");
  assert.ok((await stat(row.workspacePath)).isDirectory());
  assert.equal(
    JSON.stringify(f.store.snapshot()).includes(credentials.appSecret),
    false,
  );
  assert.ok(row.error);
});
test("late registration callbacks cannot notify or bind after cancellation", async (t) => {
  const gate = deferred();
  let onUrl;
  const f = await fixture(t, {
    registerBot: async (options) => {
      onUrl = options.onUrl;
      return gate.promise;
    },
  });
  const result = await f.lifecycle.start(existing);
  await f.lifecycle.cancel(result.id);
  await onUrl("https://open.feishu.cn/authorize");
  gate.resolve(credentials);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls.bind.length, 0);
  assert.equal(f.calls.send.length, 0);
  assert.equal(f.store.snapshot().onboardings[0].url, undefined);
});
test("multiline briefs are passed intact to provisioning", async (t) => {
  const f = await fixture(t);
  const result = await f.lifecycle.start({
    name: "Multiline",
    brief: "First line\nSecond line",
  });
  await f.lifecycle.jobs.get(result.id);
  assert.equal(f.calls.provision[0][1], "First line\nSecond line");
});
test("closing during initial persistence never starts late registration", async (t) => {
  let registrations = 0;
  const f = await fixture(t, {
    registerBot: async () => {
      registrations++;
      return credentials;
    },
  });
  const entered = deferred(),
    release = deferred();
  const change = f.runtime.change.bind(f.runtime);
  let first = true;
  f.runtime.change = async (fn) => {
    const value = await change(fn);
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    return value;
  };
  const starting = f.lifecycle.start(existing);
  await entered.promise;
  await f.lifecycle.close();
  release.resolve();
  const result = await starting;
  await f.lifecycle.jobs.get(result.id);
  assert.equal(registrations, 0);
  assert.equal(f.store.snapshot().onboardings[0].status, "cancelled");
});

test("authorization stores actual expiry and distinguishes expired and denied responses", async (t) => {
  let onUrl;
  const gate = deferred();
  const f = await fixture(t, {
    clock: () => 1000,
    registerBot: async (options) => {
      onUrl = options.onUrl;
      return gate.promise;
    },
  });
  const result = await f.lifecycle.start(existing);
  await onUrl("https://open.feishu.cn/authorize", { expireIn: 900 });
  assert.equal(
    f.store.snapshot().onboardings[0].authorizationExpiresAt,
    901000,
  );
  gate.reject(
    Object.assign(new Error("SECRET"), { code: "REGISTRATION_EXPIRED" }),
  );
  await f.lifecycle.jobs.get(result.id);
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.failureCode, "REGISTRATION_EXPIRED");
  assert.match(row.error, /过期/);
  assert.ok(!row.error.includes("SECRET"));
  f.lifecycle.registerBot = async () => {
    throw Object.assign(new Error("SECRET"), { code: "REGISTRATION_DENIED" });
  };
  const second = await f.lifecycle.start({ ...existing, name: "Denied" });
  await f.lifecycle.jobs.get(second.id);
  assert.match(f.store.snapshot().onboardings[1].error, /拒绝/);
});

test("unsupported harnesses and new Claude provisioning reject before registration or persistence", async (t) => {
  let registrations = 0;
  const f = await fixture(t, {
    registerBot: async () => {
      registrations++;
      return credentials;
    },
  });
  for (const input of [
    { ...existing, harness: "gemini" },
    { name: "New Claude", brief: "Build", harness: "claude" },
    { name: "New unknown", brief: "Build", harness: "unknown" },
  ])
    await assert.rejects(f.lifecycle.start(input), /harness/i);
  assert.equal(registrations, 0);
  assert.equal(f.store.snapshot().onboardings?.length ?? 0, 0);
  assert.equal(f.calls.provision.length, 0);
});
