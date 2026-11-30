import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { Store, createProject } from "../src/core.mjs";
import { Lifecycle } from "../src/lifecycle.mjs";
import { panelSnapshot } from "../src/panel-snapshot.mjs";
import { Runtime } from "../src/runtime.mjs";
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
  const secrets = new Map();
  const runtime = {
    store,
    secrets: {
      get: async (key) => secrets.get(key),
      set: async (key, value) => {
        secrets.set(key, value);
      },
    },
    async change(fn) {
      return store.transact(fn);
    },
    async bind(input) {
      calls.bind.push(input);
      await store.transact((s) =>
        s.deliveries.push({
          id: "initial-bootstrap",
          projectId: input.id,
          kind: "bootstrap",
          status: "turn_started",
        }),
      );
      return {
        ...input,
        connectionStatus: "connected",
        bootstrapStatus: "delivered",
      };
    },
    async sendOnboardingInvitation(id, revision) {
      const row = store.snapshot().onboardings.find((o) => o.id === id);
      calls.send.push([row.sourceProjectId, { urgency: "urgent", revision }]);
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
  return { baseDir, store, calls, runtime, lifecycle, secrets };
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
  await eventually(() => typeof onUrl === "function");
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
  await eventually(() => typeof onUrl === "function");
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
test("a refusal is decided inside the transaction but raised after it: the write itself never rejects", async (t) => {
  // A host write gate fails for good on a rejected write
  // (plugin-write-gate.mjs), so an expected refusal must leave the
  // transaction intact.
  const f = await fixture(t, {
    registerBot: () => new Promise(() => {}),
  });
  const rejected = [];
  const change = f.runtime.change;
  f.runtime.change = (fn) =>
    change(async (state) => {
      try {
        return await fn(state);
      } catch (error) {
        rejected.push(error.message);
        throw error;
      }
    });
  await f.lifecycle.start(existing);
  await assert.rejects(
    f.lifecycle.start({ ...existing, name: "existing PROJECT" }),
    /已有同名创建任务或已确认资源/,
  );
  await assert.rejects(
    f.lifecycle.start({
      ...existing,
      name: "Another project",
      sourceProjectId: "missing",
    }),
    /Source project is not active/,
  );
  assert.deepEqual(rejected, [], "no transaction callback rejected");
  assert.equal(
    f.store.snapshot().onboardings.length,
    1,
    "only the first request registered",
  );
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
  await eventually(() => typeof onUrl === "function");
  await f.lifecycle.cancel(result.id);
  await eventually(() => typeof onUrl === "function");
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
  await eventually(() => typeof onUrl === "function");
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

for (const [
  name,
  connectionStatus,
  bootstrapStatus,
  deliveryStatus,
  expected,
] of [
  ["connection error", "error", "queued", "queued", "connection_failed"],
  [
    "bootstrap failure",
    "connected",
    "failed",
    "blocked",
    "initialization_failed",
  ],
  ["queued bootstrap", "connected", "queued", "queued", "verifying"],
  ["submitting bootstrap", "connected", "queued", "sending", "verifying"],
  ["uncertain bootstrap", "connected", "failed", "uncertain", "needs_review"],
  [
    "accepted input only",
    "connected",
    "delivered",
    "input_accepted",
    "verifying",
  ],
]) {
  test(`${name} cannot be reported as completed initialization`, async (t) => {
    const f = await fixture(t);
    f.runtime.bind = async (input) => {
      await f.store.transact((s) =>
        s.deliveries.push({
          id: "bootstrap",
          projectId: input.id,
          kind: "bootstrap",
          status: deliveryStatus,
        }),
      );
      return { ...input, connectionStatus, bootstrapStatus };
    };
    const { id } = await f.lifecycle.start(existing);
    await f.lifecycle.jobs.get(id);
    const row = f.store.snapshot().onboardings[0];
    assert.equal(row.status, expected);
    assert.equal(row.projectId, id);
    assert.equal(row.resourcesCreated, true);
    assert.equal(row.readiness.trial, "unverified");
    assert.equal(row.readiness.initialization, deliveryStatus);
    assert.ok(
      !JSON.stringify(f.store.snapshot()).includes(credentials.appSecret),
    );
  });
}

test("confirmed turn start completes resource creation but leaves trial checks visible", async (t) => {
  const f = await fixture(t);
  f.runtime.bind = async (input) => {
    await f.store.transact((s) =>
      s.deliveries.push({
        id: "bootstrap",
        projectId: input.id,
        kind: "bootstrap",
        status: "turn_started",
      }),
    );
    return {
      ...input,
      connectionStatus: "connected",
      bootstrapStatus: "delivered",
    };
  };
  const { id } = await f.lifecycle.start(existing);
  await f.lifecycle.jobs.get(id);
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.status, "complete");
  assert.equal(row.readiness.initialization, "turn_started");
  assert.equal(row.readiness.trial, "unverified");
  const view = panelSnapshot(f.store.snapshot()).onboardings[0];
  assert.equal(view.status, "complete");
  assert.equal(view.readiness.trial, "unverified");
});

test("legacy complete is reprojected from current evidence without trusting the delivered label", () => {
  const state = {
    projects: [
      {
        id: "legacy",
        status: "active",
        connectionStatus: "connected",
        bootstrapStatus: "delivered",
      },
    ],
    onboardings: [
      { id: "legacy", projectId: "legacy", name: "Legacy", status: "complete" },
    ],
    deliveries: [],
  };
  assert.equal(panelSnapshot(state).onboardings[0].status, "verifying");
  for (const legacyStatus of ["queued", "failed"]) {
    state.projects[0].bootstrapStatus = legacyStatus;
    const [row] = panelSnapshot(state).onboardings;
    assert.equal(row.status, "verifying");
    assert.equal(row.readiness.initialization, "unknown");
  }
  state.deliveries.push({
    id: "b",
    projectId: "legacy",
    kind: "bootstrap",
    status: "turn_started",
  });
  assert.equal(panelSnapshot(state).onboardings[0].status, "complete");
  state.projects[0].connectionStatus = "error";
  assert.equal(panelSnapshot(state).onboardings[0].status, "connection_failed");
  assert.equal(state.onboardings[0].status, "complete");
});

test("changed owner binding cannot inherit an earlier initialization failure", () => {
  const snapshot = panelSnapshot({
    projects: [{
      id: "p", terminalHandle: "new", connectionStatus: "connected",
      bootstrapStatus: "failed",
    }],
    onboardings: [{
      id: "p", projectId: "p", status: "initialization_failed",
      bindingObservation: { terminalHandle: "old" },
    }],
    deliveries: [{ projectId: "p", kind: "bootstrap", status: "blocked" }],
  });
  assert.equal(snapshot.onboardings[0].status, "verifying");
  assert.equal(snapshot.onboardings[0].readiness.initialization, "unknown");
  assert.equal(snapshot.onboardings[0].error, null);
});

test("registration credentials and app/owner checkpoint are saved before provision", async (t) => {
  const f = await fixture(t);
  let atProvision;
  f.lifecycle.provision = async () => {
    const row = f.store.snapshot().onboardings[0];
    atProvision = {
      registration: row.registration,
      secret: f.secrets.get(row.registration?.credentialRef),
    };
    return { worktreeId: "new-worktree", terminalHandle: "new-terminal" };
  };
  const { id } = await f.lifecycle.start({
    name: "Checkpoint",
    brief: "Synthetic",
  });
  await f.lifecycle.jobs.get(id);
  assert.equal(atProvision.registration.appId, "new-app");
  assert.equal(atProvision.registration.ownerId, "new-app-owner");
  assert.equal(atProvision.registration.credentialStatus, "saved");
  assert.equal(atProvision.secret, credentials.appSecret);
  assert.ok(
    !JSON.stringify(f.store.snapshot()).includes(credentials.appSecret),
  );
  assert.ok(
    !JSON.stringify(panelSnapshot(f.store.snapshot())).includes(
      credentials.appSecret,
    ),
  );
});

test("secret storage failure retains resource identity and prevents workspace/provision/bind", async (t) => {
  const f = await fixture(t);
  f.runtime.secrets.set = async () => {
    throw new Error(credentials.appSecret);
  };
  const { id } = await f.lifecycle.start({
    name: "Secret failure",
    brief: "Synthetic",
  });
  await f.lifecycle.jobs.get(id);
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.status, "failed");
  assert.equal(row.registration.appId, "new-app");
  assert.equal(row.registration.credentialStatus, "failed");
  assert.equal(row.workspacePath, undefined);
  assert.equal(f.calls.provision.length, 0);
  assert.equal(f.calls.bind.length, 0);
  assert.ok(
    !JSON.stringify(f.store.snapshot()).includes(credentials.appSecret),
  );
});

test("provision failure and reload retain credential reference and never recreate confirmed resources", async (t) => {
  const f = await fixture(t);
  f.lifecycle.provision = async () => {
    throw new Error("uncertain launch");
  };
  const input = { name: "Retained resources", brief: "Synthetic" };
  const { id } = await f.lifecycle.start(input);
  await f.lifecycle.jobs.get(id);
  const reloaded = new Store(f.store.file);
  await reloaded.load();
  const row = reloaded.snapshot().onboardings[0];
  assert.equal(row.status, "failed");
  assert.equal(row.registration.appId, "new-app");
  assert.equal(
    await f.runtime.secrets.get(row.registration.credentialRef),
    credentials.appSecret,
  );
  assert.equal(row.provisionStatus, "unconfirmed");
  assert.ok((await stat(row.workspacePath)).isDirectory());
  let registrations = 0;
  const restarted = new Lifecycle({
    runtime: {
      ...f.runtime,
      store: reloaded,
      change: (fn) => reloaded.transact(fn),
    },
    baseDir: f.baseDir,
    registerBot: async () => {
      registrations++;
      return credentials;
    },
  });
  await assert.rejects(restarted.start(input), /资源/);
  assert.equal(registrations, 0);
  await restarted.close();
});

async function eventually(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(check(), "confirmed resources should become durably visible");
}

test("late registration after cancellation checkpoints resources without reactivating work", async (t) => {
  const gate = deferred(),
    entered = deferred();
  const f = await fixture(t, {
    registerBot: async () => {
      entered.resolve();
      return gate.promise;
    },
  });
  const { id } = await f.lifecycle.start(existing);
  await entered.promise;
  await f.lifecycle.cancel(id);
  gate.resolve(credentials);
  await eventually(
    () =>
      f.store.snapshot().onboardings[0].registration?.credentialStatus ===
      "saved",
  );
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.status, "cancelled");
  assert.equal(row.registration.appId, "new-app");
  assert.equal(
    f.secrets.get(row.registration.credentialRef),
    credentials.appSecret,
  );
  assert.equal(f.calls.bind.length, 0);
  assert.equal(f.calls.provision.length, 0);
  await assert.rejects(f.lifecycle.start(existing), /资源/);
});

test("late provision after cancellation retains exact session identity without binding or relaunch", async (t) => {
  const gate = deferred(),
    entered = deferred();
  const f = await fixture(t, {
    provision: async () => {
      entered.resolve();
      return gate.promise;
    },
  });
  const { id } = await f.lifecycle.start({
    name: "Late session",
    brief: "Synthetic",
  });
  await entered.promise;
  await f.lifecycle.cancel(id);
  gate.resolve({
    worktreeId: "late-worktree",
    terminalHandle: "late-terminal",
  });
  await eventually(
    () => f.store.snapshot().onboardings[0].terminalHandle === "late-terminal",
  );
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.status, "cancelled");
  assert.equal(row.provisionStatus, "confirmed");
  assert.equal(row.worktreeId, "late-worktree");
  assert.equal(f.calls.bind.length, 0);
});

test("cancelling while credentials save preserves the later checkpoint without binding", async (t) => {
  const gate = deferred(),
    entered = deferred();
  const f = await fixture(t);
  f.runtime.secrets.set = async (key, value) => {
    f.secrets.set(key, value);
    entered.resolve();
    await gate.promise;
  };
  const { id } = await f.lifecycle.start(existing);
  await entered.promise;
  await f.lifecycle.cancel(id);
  gate.resolve();
  await eventually(
    () =>
      f.store.snapshot().onboardings[0].registration?.credentialStatus ===
      "saved",
  );
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.status, "cancelled");
  assert.equal(row.resourceReviewNeeded, true);
  assert.equal(f.calls.bind.length, 0);
  assert.equal(
    f.secrets.get(row.registration.credentialRef),
    credentials.appSecret,
  );
});

test("close fences late registration and keeps its result explicitly unconfirmed", async (t) => {
  const gate = deferred(),
    entered = deferred();
  const f = await fixture(t, {
    registerBot: async () => {
      entered.resolve();
      return gate.promise;
    },
  });
  const { id } = await f.lifecycle.start({
    name: "Late close",
    brief: "Synthetic",
  });
  await entered.promise;
  await f.lifecycle.close();
  gate.resolve(credentials);
  await new Promise((resolve) => setImmediate(resolve));
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.status, "cancelled");
  assert.equal(row.registrationStatus, "unconfirmed");
  assert.equal(row.registration, undefined);
  assert.equal(f.secrets.has(`onboarding-app:${id}`), false);
  assert.equal(row.workspacePath, undefined);
  assert.equal(f.calls.bind.length, 0);
  assert.equal(f.calls.provision.length, 0);
});

test("a bind completing during cancellation retains the project and truthful initialization evidence", async (t) => {
  const gate = deferred(),
    entered = deferred();
  const f = await fixture(t);
  f.runtime.bind = async (input) => {
    const { appSecret, ...details } = input;
    await f.store.transact((s) => s.projects.push(createProject(details)));
    entered.resolve();
    await gate.promise;
    return {
      ...input,
      connectionStatus: "connected",
      bootstrapStatus: "queued",
    };
  };
  const { id } = await f.lifecycle.start(existing);
  await entered.promise;
  const cancelled = f.lifecycle.cancel(id);
  gate.resolve();
  await cancelled;
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.status, "cancelled");
  assert.equal(row.projectId, id);
  assert.equal(row.resourcesCreated, true);
  assert.equal(
    panelSnapshot(f.store.snapshot()).onboardings[0].readiness.trial,
    "unverified",
  );
});

test("an unresolved cancelled registration cannot be retried as a new app", async (t) => {
  const gate = deferred(),
    entered = deferred();
  let registrations = 0;
  const f = await fixture(t, {
    registerBot: async () => {
      registrations++;
      entered.resolve();
      return gate.promise;
    },
  });
  const { id } = await f.lifecycle.start(existing);
  await entered.promise;
  await f.lifecycle.cancel(id);
  assert.equal(
    f.store.snapshot().onboardings[0].registrationStatus,
    "unconfirmed",
  );
  await assert.rejects(f.lifecycle.start(existing), /资源|核对/);
  assert.equal(registrations, 1);
  gate.resolve(credentials);
  await eventually(
    () =>
      f.store.snapshot().onboardings[0].registration?.credentialStatus ===
      "saved",
  );
});

test("recovery of an interrupted provision retains its confirmed app and never auto-runs external steps", async (t) => {
  const gate = deferred(),
    entered = deferred();
  const f = await fixture(t, {
    provision: async () => {
      entered.resolve();
      return gate.promise;
    },
  });
  const input = { name: "Crash checkpoint", brief: "Synthetic" };
  await f.lifecycle.start(input);
  await entered.promise;
  const copy = new Store(join(f.baseDir, "recovered.json"));
  await copy.load();
  await copy.transact((s) => Object.assign(s, f.store.snapshot()));
  let calls = 0;
  const runtime = new Runtime({
    store: copy,
    secrets: f.runtime.secrets,
    orca: {
      provision: async () => {
        calls++;
      },
    },
  });
  await runtime.recover();
  const restarted = new Lifecycle({
    runtime,
    baseDir: f.baseDir,
    registerBot: async () => {
      calls++;
      return credentials;
    },
  });
  const row = copy.snapshot().onboardings[0];
  assert.equal(row.status, "interrupted");
  assert.equal(row.provisionStatus, "unconfirmed");
  assert.equal(row.registration.appId, "new-app");
  assert.equal(
    await runtime.secrets.get(row.registration.credentialRef),
    credentials.appSecret,
  );
  await assert.rejects(restarted.start(input), /资源|核对/);
  assert.equal(calls, 0);
  await restarted.close();
});

test("a bind throwing after project persistence retains the created project without exposing the error", async (t) => {
  const f = await fixture(t);
  f.runtime.bind = async (input) => {
    const { appSecret, ...details } = input;
    await f.store.transact((s) => s.projects.push(createProject(details)));
    throw new Error(appSecret);
  };
  const { id } = await f.lifecycle.start(existing);
  await f.lifecycle.jobs.get(id);
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.status, "failed");
  assert.equal(row.projectId, id);
  assert.equal(row.resourcesCreated, true);
  assert.ok(
    !JSON.stringify(f.store.snapshot()).includes(credentials.appSecret),
  );
  await assert.rejects(f.lifecycle.start(existing), /资源/);
});

test("credential checkpoint preserves secret bytes rather than trimming a validated value", async (t) => {
  const appSecret = "  FAKE-CREDENTIAL-WITH-SPACE  ";
  const f = await fixture(t, {
    registerBot: async () => ({ ...credentials, appSecret }),
  });
  const { id } = await f.lifecycle.start(existing);
  await f.lifecycle.jobs.get(id);
  const row = f.store.snapshot().onboardings[0];
  assert.equal(
    await f.runtime.secrets.get(row.registration.credentialRef),
    appSecret,
  );
  assert.equal(f.calls.bind[0].appSecret, appSecret);
  assert.ok(!JSON.stringify(f.store.snapshot()).includes(appSecret));
});

test("an explicitly archived bound project does not permanently reserve its name", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects.push(
      createProject({
        ...existing,
        id: "old",
        status: "archived",
        appId: "old-app",
        ownerId: "old-owner",
      }),
    );
    s.onboardings = [
      {
        id: "old",
        projectId: "old",
        name: existing.name,
        status: "complete",
        registration: {
          appId: "old-app",
          ownerId: "old-owner",
          credentialStatus: "saved",
          credentialRef: "app:old",
        },
      },
    ];
  });
  const { id } = await f.lifecycle.start(existing);
  await f.lifecycle.jobs.get(id);
  assert.equal(f.store.snapshot().onboardings[1].status, "complete");
  assert.equal(f.store.snapshot().onboardings[0].registration.appId, "old-app");
  assert.equal(f.calls.bind.length, 1);
});

async function ownedLifecycleFixture(t, registerBot = async () => credentials) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-onboarding-fence-"));
  const store = new Store(join(dir, "state.json"));
  await store.load();
  const secrets = new Map(),
    calls = { agent: 0, chat: 0 };
  const runtime = new Runtime({
    store,
    secrets: {
      get: async (key) => secrets.get(key),
      set: async (key, value) => {
        secrets.set(key, value);
      },
    },
    orca: {
      send: async () => {
        calls.agent++;
        return { status: "input_accepted" };
      },
    },
    connectionFactory: () => ({
      connect: async () => {},
      close: async () => {},
      sendText: async () => {
        calls.chat++;
        return { messageId: "FAKE_RECEIPT" };
      },
    }),
    cliPath: "/tmp/FAKE_CLI",
  });
  runtime.endpoint = "http://127.0.0.1:12345";
  const lifecycle = new Lifecycle({ runtime, baseDir: dir, registerBot });
  t.after(async () => {
    await lifecycle.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    store,
    runtime,
    lifecycle,
    secrets,
    calls,
    input: { ...existing, workspacePath: dir },
  };
}

test("closed old Lifecycle cannot overwrite replacement Store with late registration", async (t) => {
  const gate = deferred(),
    entered = deferred();
  const f = await ownedLifecycleFixture(t, async () => {
    entered.resolve();
    return gate.promise;
  });
  const { id } = await f.lifecycle.start(f.input);
  await entered.promise;
  await f.lifecycle.close();
  await f.runtime.close();
  const replacement = new Store(f.store.file);
  await replacement.load();
  await replacement.transact((s) =>
    s.events.push({ id: "replacement-sentinel" }),
  );
  gate.resolve(credentials);
  await new Promise((resolve) => setImmediate(resolve));
  await f.store.drain();
  const disk = JSON.parse(await readFile(f.store.file, "utf8"));
  assert.ok(disk.events.some((e) => e.id === "replacement-sentinel"));
  assert.equal(
    f.secrets.has(`onboarding-app:${id}`),
    false,
    "post-close results cannot invoke a new secret save",
  );
  assert.equal(f.calls.agent, 0);
  assert.equal(f.calls.chat, 0);
});

test("cancelled queued bind never starts project, greeting or bootstrap", async (t) => {
  const f = await ownedLifecycleFixture(t),
    gate = deferred(),
    entered = deferred(),
    queued = deferred();
  const busy = f.runtime.serial(async () => {
    entered.resolve();
    await gate.promise;
  });
  await entered.promise;
  const bind = f.runtime.bind.bind(f.runtime);
  f.runtime.bind = (...args) => {
    queued.resolve();
    return bind(...args);
  };
  const { id } = await f.lifecycle.start(f.input);
  await queued.promise;
  const cancelling = f.lifecycle.cancel(id);
  const prompt = await Promise.race([
    cancelling.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
  ]);
  gate.resolve();
  await busy;
  await cancelling;
  assert.equal(
    prompt,
    true,
    "cancelling queued work must not wait for another serial operation",
  );
  assert.equal(f.store.snapshot().projects.length, 0);
  assert.equal(f.calls.agent, 0);
  assert.equal(f.calls.chat, 0);
  assert.equal(f.store.snapshot().onboardings[0].status, "cancelled");
});

test("cancel during bind connection fences later greeting/bootstrap and pauses retained resources", async (t) => {
  const f = await ownedLifecycleFixture(t),
    gate = deferred(),
    entered = deferred();
  let closes = 0;
  f.runtime.connectionFactory = () => ({
    connect: async () => {
      entered.resolve();
      await gate.promise;
    },
    close: async () => {
      closes++;
    },
    sendText: async () => {
      f.calls.chat++;
      return { messageId: "FAKE" };
    },
  });
  const { id } = await f.lifecycle.start(f.input);
  await entered.promise;
  const cancelling = f.lifecycle.cancel(id);
  const result = await Promise.race([
    cancelling.then(() => "cancelled"),
    new Promise((r) => setTimeout(() => r("waiting"), 200)),
  ]);
  gate.resolve();
  await cancelling;
  await new Promise((r) => setImmediate(r));
  await f.runtime.tail;
  assert.equal(
    result,
    "cancelled",
    "an uncooperative connect must not hold cancellation",
  );
  assert.equal(f.calls.agent, 0);
  assert.equal(f.calls.chat, 0);
  assert.equal(f.store.snapshot().projects[0].status, "paused");
  assert.equal(f.store.snapshot().onboardings[0].projectId, id);
  assert.ok(closes > 0);
  await f.runtime.close();
  const next = new Runtime({
    store: f.store,
    secrets: f.runtime.secrets,
    orca: f.runtime.orca,
    connectionFactory: f.runtime.connectionFactory,
    cliPath: f.runtime.cliPath,
  });
  next.endpoint = f.runtime.endpoint;
  await next.start();
  await next.close();
  assert.equal(
    f.calls.agent,
    0,
    "restart must not initialize the cancelled project",
  );
});

test("a transient identity JSON failure still saves secret and app identity but cannot provision", async (t) => {
  const f = await fixture(t);
  const change = f.runtime.change.bind(f.runtime);
  let failed = false;
  f.runtime.change = (fn) =>
    change((s) => {
      const result = fn(s);
      if (!failed && s.onboardings?.some((o) => o.registration)) {
        failed = true;
        throw new Error("FAKE_METADATA_FAILURE");
      }
      return result;
    });
  const { id } = await f.lifecycle.start({
    name: "Metadata retry",
    brief: "Synthetic",
  });
  await f.lifecycle.jobs.get(id);
  const row = f.store.snapshot().onboardings[0];
  assert.equal(f.secrets.get(`onboarding-app:${id}`), credentials.appSecret);
  assert.equal(row.registration.appId, credentials.appId);
  assert.equal(row.registration.ownerId, credentials.ownerId);
  assert.equal(row.registration.credentialStatus, "saved");
  assert.equal(row.status, "failed");
  assert.equal(f.calls.provision.length, 0);
  assert.equal(f.calls.bind.length, 0);
  assert.equal(
    JSON.stringify(f.store.snapshot()).includes(credentials.appSecret),
    false,
  );
});

test("legacy orphan resource rows reserve their name without new checkpoint fields", async (t) => {
  const f = await fixture(t);
  let registrations = 0;
  f.lifecycle.registerBot = async () => {
    registrations++;
    return credentials;
  };
  await f.store.transact((s) => {
    s.onboardings = [
      {
        id: "legacy-orphan",
        name: existing.name,
        status: "failed",
        workspacePath: "/tmp/retained",
        worktreeId: "orphan-worktree",
        terminalHandle: "orphan-agent",
      },
    ];
  });
  await assert.rejects(f.lifecycle.start(existing), /资源|核对/);
  assert.equal(registrations, 0);
});

test("legacy complete compares its retained binding to the current owner", () => {
  const state = {
    projects: [
      {
        id: "legacy",
        terminalHandle: "NEW",
        worktreeId: "W",
        harness: "codex",
        connectionStatus: "connected",
        bootstrapStatus: "delivered",
      },
    ],
    deliveries: [
      { projectId: "legacy", kind: "bootstrap", status: "turn_started" },
    ],
    onboardings: [
      {
        id: "legacy",
        projectId: "legacy",
        name: "Legacy",
        status: "complete",
        terminalHandle: "OLD",
        worktreeId: "W",
        harness: "codex",
      },
    ],
  };
  const row = panelSnapshot(state).onboardings[0];
  assert.equal(row.status, "verifying");
  assert.equal(row.readiness.initialization, "unknown");
});

for (const kind of ["introduction", "bootstrap"]) {
  test(`cancellation after ${kind} claim prevents its unsubmitted send`, async (t) => {
    const f = await ownedLifecycleFixture(t),
      entered = deferred(),
      gate = deferred();
    const change = f.runtime.change.bind(f.runtime);
    let held = false;
    f.runtime.change = async (fn) => {
      const result = await change(fn);
      const rows =
        kind === "introduction"
          ? f.store.snapshot().messages
          : f.store.snapshot().deliveries;
      if (
        !held &&
        rows.some((row) => row.kind === kind && row.status === "sending")
      ) {
        held = true;
        entered.resolve();
        await gate.promise;
      }
      return result;
    };
    const { id } = await f.lifecycle.start(f.input);
    await entered.promise;
    const cancelling = f.lifecycle.cancel(id);
    gate.resolve();
    await cancelling;
    await f.runtime.tail;
    assert.equal(f.calls.agent, 0);
    assert.equal(f.calls.chat, kind === "introduction" ? 0 : 1);
    const rows =
      kind === "introduction"
        ? f.store.snapshot().messages
        : f.store.snapshot().deliveries;
    assert.equal(rows.find((row) => row.kind === kind).status, "cancelled");
    assert.equal(f.store.snapshot().projects[0].status, "paused");
  });
}

test("cancellation retains an already submitted greeting receipt but never starts bootstrap", async (t) => {
  const f = await ownedLifecycleFixture(t),
    entered = deferred(),
    gate = deferred();
  f.runtime.connectionFactory = () => ({
    connect: async () => {},
    close: async () => {},
    sendText: async () => {
      f.calls.chat++;
      entered.resolve();
      await gate.promise;
      return { messageId: "ALREADY_SUBMITTED_RECEIPT" };
    },
  });
  const { id } = await f.lifecycle.start(f.input);
  await entered.promise;
  const cancelling = f.lifecycle.cancel(id);
  gate.resolve();
  await cancelling;
  await f.runtime.tail;
  assert.equal(f.calls.chat, 1);
  assert.equal(f.calls.agent, 0);
  const greeting = f.store
    .snapshot()
    .messages.find((m) => m.kind === "introduction");
  assert.equal(greeting.status, "sent");
  assert.equal(greeting.externalId, "ALREADY_SUBMITTED_RECEIPT");
  assert.equal(f.store.snapshot().projects[0].status, "paused");
});

test("late provision after true close cannot write through the old Store", async (t) => {
  const f = await ownedLifecycleFixture(t),
    entered = deferred(),
    gate = deferred();
  f.lifecycle.provision = async () => {
    entered.resolve();
    return gate.promise;
  };
  await f.lifecycle.start({
    name: "Late provision after close",
    brief: "Synthetic",
  });
  await entered.promise;
  await f.lifecycle.close();
  await f.runtime.close();
  const replacement = new Store(f.store.file);
  await replacement.load();
  await replacement.transact((s) =>
    s.events.push({ id: "replacement-after-provision" }),
  );
  gate.resolve({
    worktreeId: "LATE_EXTERNAL_WORKTREE",
    terminalHandle: "LATE_EXTERNAL_AGENT",
  });
  await new Promise((r) => setImmediate(r));
  await f.store.drain();
  const disk = JSON.parse(await readFile(f.store.file, "utf8"));
  assert.ok(disk.events.some((e) => e.id === "replacement-after-provision"));
  assert.equal(disk.onboardings[0].provisionStatus, "unconfirmed");
  assert.equal(disk.onboardings[0].terminalHandle, undefined);
  assert.equal(f.calls.agent, 0);
  assert.equal(f.calls.chat, 0);
});

test("provision metadata failure retries exact resource identity and never binds", async (t) => {
  const f = await fixture(t);
  const change = f.runtime.change.bind(f.runtime);
  let failed = false;
  f.runtime.change = (fn) =>
    change((s) => {
      const result = fn(s);
      if (
        !failed &&
        s.onboardings?.some((row) => row.provisionStatus === "confirmed")
      ) {
        failed = true;
        throw new Error("FAKE_SESSION_CHECKPOINT_FAILURE");
      }
      return result;
    });
  const { id } = await f.lifecycle.start({
    name: "Provision checkpoint retry",
    brief: "Synthetic",
  });
  await f.lifecycle.jobs.get(id);
  const row = f.store.snapshot().onboardings[0];
  assert.equal(row.status, "failed");
  assert.equal(row.worktreeId, "new-worktree");
  assert.equal(row.terminalHandle, "new-terminal");
  assert.equal(f.calls.bind.length, 0);
  assert.equal(f.calls.provision.length, 1);
  assert.equal(f.secrets.get(`onboarding-app:${id}`), credentials.appSecret);
});

test("an admitted late secret checkpoint cannot overwrite replacement active credentials", async (t) => {
  const f = await ownedLifecycleFixture(t),
    entered = deferred(),
    gate = deferred();
  f.runtime.secrets.set = async (key, value) => {
    entered.resolve();
    await gate.promise;
    f.secrets.set(key, value);
  };
  const { id } = await f.lifecycle.start(f.input);
  await entered.promise;
  await f.lifecycle.close();
  await f.runtime.close();
  f.secrets.set(`app:${id}`, "FAKE_REPLACEMENT_ACTIVE_SECRET");
  gate.resolve();
  await new Promise((r) => setImmediate(r));
  await f.store.drain();
  assert.equal(f.secrets.get(`app:${id}`), "FAKE_REPLACEMENT_ACTIVE_SECRET");
  assert.equal(f.secrets.get(`onboarding-app:${id}`), credentials.appSecret);
  assert.equal(
    f.store.snapshot().onboardings[0].registration.credentialStatus,
    "saving",
  );
  assert.equal(
    JSON.stringify(f.store.snapshot()).includes(credentials.appSecret),
    false,
  );
});

test("cancellation during connection setup does not leave an unobserved readiness rejection", async (t) => {
  const f = await ownedLifecycleFixture(t);
  f.runtime.connectionFactory = () => {
    const id = f.store.snapshot().onboardings[0].id;
    f.lifecycle.controllers.get(id).abort();
    return {
      connect: async () => {},
      close: async () => {},
      sendText: async () => {
        f.calls.chat++;
        return { messageId: "FAKE" };
      },
    };
  };
  const { id } = await f.lifecycle.start(f.input);
  await f.lifecycle.jobs.get(id);
  await f.runtime.tail;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls.chat, 0);
  assert.equal(f.calls.agent, 0);
  assert.equal(f.store.snapshot().projects[0].status, "paused");
});

async function addOnboardingSource(f) {
  await f.store.transact((s) =>
    s.projects.push(
      createProject({
        ...existing,
        id: "source",
        name: "Source",
        workspacePath: join(f.dir, "source"),
        worktreeId: "SOURCE_W",
        terminalHandle: "SOURCE_T",
        appId: "SOURCE_APP",
        ownerId: "SOURCE_OWNER",
      }),
    ),
  );
}

async function settlesBeforeRelease(work, release) {
  let timer;
  const prompt = await Promise.race([
    work.then(() => true),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), 100);
    }),
  ]);
  clearTimeout(timer);
  await release();
  await work;
  return prompt;
}

for (const stop of ["cancel", "close"]) {
  test(`onboarding ${stop} ends stalled notification wait without continuing bind`, async (t) => {
    let onUrl;
    const registration = deferred(),
      notification = deferred(),
      entered = deferred();
    const f = await ownedLifecycleFixture(t, async (options) => {
      onUrl = options.onUrl;
      return registration.promise;
    });
    await addOnboardingSource(f);
    f.runtime.sendOnboardingInvitation = async () => {
      entered.resolve();
      return notification.promise;
    };
    const { id } = await f.lifecycle.start({
      ...f.input,
      sourceProjectId: "source",
    });
    await eventually(() => typeof onUrl === "function");
    const published = onUrl("https://open.feishu.cn/fake-authorize");
    await entered.promise;
    registration.resolve(credentials);
    await eventually(
      () =>
        f.store.snapshot().onboardings[0].registration?.credentialStatus ===
        "saved",
    );
    // Let run reach the notification aggregation before requesting shutdown.
    await new Promise((resolve) => setImmediate(resolve));
    const stopping =
      stop === "close" ? f.lifecycle.close() : f.lifecycle.cancel(id);
    const prompt = await settlesBeforeRelease(stopping, () =>
      notification.reject(new Error("FAKE_LATE_NOTIFICATION")),
    );
    await published;
    await f.runtime.tail;
    assert.equal(
      prompt,
      true,
      "cancel/close stayed blocked on notification delivery",
    );
    assert.equal(
      f.store.snapshot().projects.some((p) => p.id === id),
      false,
    );
    assert.equal(f.calls.agent, 0);
    assert.equal(f.store.snapshot().onboardings[0].status, "cancelled");
    assert.equal(f.store.snapshot().onboardings[0].warning, undefined);
  });

  test(`onboarding ${stop} ends stalled saved-secret read and ignores late secret`, async (t) => {
    const f = await ownedLifecycleFixture(t),
      gate = deferred(),
      entered = deferred();
    const get = f.runtime.secrets.get;
    f.runtime.secrets.get = async (key) => {
      if (key.startsWith("onboarding-app:")) {
        entered.resolve();
        await gate.promise;
      }
      return get(key);
    };
    const { id } = await f.lifecycle.start(f.input);
    await entered.promise;
    const stopping =
      stop === "close" ? f.lifecycle.close() : f.lifecycle.cancel(id);
    let before, disk;
    const prompt = await settlesBeforeRelease(stopping, async () => {
      if (stop === "close") await f.runtime.close();
      before = f.store.snapshot();
      disk = await readFile(f.store.file, "utf8");
      gate.resolve();
    });
    await new Promise((resolve) => setImmediate(resolve));
    await f.store.drain();
    assert.equal(
      prompt,
      true,
      "cancel/close stayed blocked on saved-secret read",
    );
    assert.deepEqual(
      f.store.snapshot(),
      before,
      "late secret read mutated JSON",
    );
    assert.equal(
      await readFile(f.store.file, "utf8"),
      disk,
      "late secret read wrote closed JSON",
    );
    assert.equal(
      f.store.snapshot().projects.some((p) => p.id === id),
      false,
    );
    assert.equal(f.calls.agent, 0);
    assert.equal(f.calls.chat, 0);
  });
}

for (const state of ["active", "paused", "archived", "missing"]) {
  test(`queued onboarding bind uses current ${state} source authorization`, async (t) => {
    const f = await ownedLifecycleFixture(t),
      gate = deferred(),
      entered = deferred(),
      queued = deferred();
    await addOnboardingSource(f);
    const busy = f.runtime.serial(async () => {
      entered.resolve();
      await gate.promise;
    });
    await entered.promise;
    const changed = f.runtime.serial(() =>
      f.runtime.change((s) => {
        if (state === "missing")
          s.projects = s.projects.filter((p) => p.id !== "source");
        else s.projects.find((p) => p.id === "source").status = state;
      }),
    );
    const bind = f.runtime.bind.bind(f.runtime);
    f.runtime.bind = (...args) => {
      queued.resolve();
      return bind(...args);
    };
    const { id } = await f.lifecycle.start({
      ...f.input,
      sourceProjectId: "source",
    });
    await queued.promise;
    gate.resolve();
    await busy;
    await changed;
    await f.lifecycle.jobs.get(id);
    await f.runtime.tail;
    assert.equal(
      f.store.snapshot().projects.some((p) => p.id === id),
      state === "active",
    );
    assert.equal(f.calls.agent, state === "active" ? 1 : 0);
    assert.equal(f.calls.chat, state === "active" ? 1 : 0);
    if (state !== "active") {
      assert.equal(f.secrets.has(`app:${id}`), false);
      assert.equal(
        f.secrets.get(`onboarding-app:${id}`),
        credentials.appSecret,
      );
    }
  });
}

for (const boundary of [
  "credential-save",
  "connect",
  "greeting-claim",
  "bootstrap-claim",
]) {
  test(`onboarding source pause at ${boundary} stops subsequent side effects`, async (t) => {
    const f = await ownedLifecycleFixture(t);
    await addOnboardingSource(f);
    const pause = () =>
      f.store.transact((s) => {
        s.projects.find((p) => p.id === "source").status = "paused";
      });
    if (boundary === "credential-save") {
      const set = f.runtime.secrets.set;
      f.runtime.secrets.set = async (key, value) => {
        await set(key, value);
        if (key.startsWith("app:")) await pause();
      };
    } else if (boundary === "connect") {
      const factory = f.runtime.connectionFactory;
      f.runtime.connectionFactory = (...args) => ({
        ...factory(...args),
        connect: pause,
      });
    } else {
      const change = f.runtime.change.bind(f.runtime);
      let paused = false;
      f.runtime.change = async (fn) => {
        const result = await change(fn);
        const s = f.store.snapshot();
        const claimed =
          boundary === "greeting-claim"
            ? s.messages.some(
                (m) => m.kind === "introduction" && m.status === "sending",
              )
            : s.deliveries.some(
                (d) => d.kind === "bootstrap" && d.status === "sending",
              );
        if (!paused && claimed) {
          paused = true;
          await pause();
        }
        return result;
      };
    }
    const { id } = await f.lifecycle.start({
      ...f.input,
      sourceProjectId: "source",
    });
    await f.lifecycle.jobs.get(id);
    await f.runtime.tail;
    assert.equal(f.calls.agent, 0);
    assert.equal(f.calls.chat, boundary === "bootstrap-claim" ? 1 : 0);
    const project = f.store.snapshot().projects.find((p) => p.id === id);
    assert.equal(
      project?.status,
      boundary === "credential-save" ? undefined : "paused",
    );
    assert.equal(f.secrets.get(`onboarding-app:${id}`), credentials.appSecret);
  });
}

for (const submitted of ["greeting", "bootstrap"]) {
  test(`source revocation retains an already submitted ${submitted} receipt`, async (t) => {
    const f = await ownedLifecycleFixture(t);
    await addOnboardingSource(f);
    const pause = () =>
      f.store.transact((s) => {
        s.projects.find((p) => p.id === "source").status = "paused";
      });
    if (submitted === "greeting") {
      const factory = f.runtime.connectionFactory;
      f.runtime.connectionFactory = (...args) => ({
        ...factory(...args),
        sendText: async () => {
          f.calls.chat++;
          await pause();
          return { messageId: "FAKE_CONFIRMED_GREETING" };
        },
      });
    } else {
      f.runtime.orca.send = async () => {
        f.calls.agent++;
        await pause();
        return { status: "input_accepted" };
      };
    }
    const { id } = await f.lifecycle.start({
      ...f.input,
      sourceProjectId: "source",
    });
    await f.lifecycle.jobs.get(id);
    await f.runtime.tail;
    const s = f.store.snapshot();
    assert.equal(s.projects.find((p) => p.id === id).status, "paused");
    assert.equal(f.calls.chat, 1);
    assert.equal(f.calls.agent, submitted === "bootstrap" ? 1 : 0);
    assert.equal(
      s.messages.find((m) => m.kind === "introduction").status,
      "sent",
    );
    if (submitted === "bootstrap")
      assert.equal(
        s.deliveries.find((d) => d.kind === "bootstrap").status,
        "input_accepted",
      );
  });
}

test("completed onboarding does not keep source guards on later connection health", async (t) => {
  const f = await ownedLifecycleFixture(t);
  await addOnboardingSource(f);
  const factory = f.runtime.connectionFactory;
  let onHealth;
  f.runtime.connectionFactory = (options) => {
    onHealth = options.onHealth;
    return factory(options);
  };
  const { id } = await f.lifecycle.start({
    ...f.input,
    sourceProjectId: "source",
  });
  await f.lifecycle.jobs.get(id);
  await f.runtime.setStatus("source", "paused");
  await onHealth({ status: "reconnecting" });
  assert.equal(f.runtime.project(id).connectionStatus, "reconnecting");
  assert.equal(f.runtime.project(id).status, "active");
});

test("saved-secret rejection is observed when its read synchronously cancels onboarding", async (t) => {
  const f = await ownedLifecycleFixture(t);
  f.runtime.secrets.get = (key) => {
    const id = key.slice("onboarding-app:".length);
    f.lifecycle.controllers.get(id).abort();
    return Promise.reject(new Error("FAKE_SECRET_READ_REJECTED"));
  };
  const { id } = await f.lifecycle.start(f.input);
  await f.lifecycle.jobs.get(id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.store.snapshot().onboardings[0].status, "cancelled");
  assert.equal(f.store.snapshot().projects.length, 0);
  assert.equal(f.calls.chat, 0);
  assert.equal(f.calls.agent, 0);
});
