import nodeTest from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const supported = Number(process.versions.node.split(".")[0]) >= 24;
const test = (name, fn) =>
  nodeTest(
    name,
    { skip: supported ? false : "Context service requires Node >=24" },
    fn,
  );
const { startContextProcess } = supported
  ? await import("../src/context-process.mjs")
  : {};
test("independent service persists messages while capabilities expire with the process", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-service-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let service;
  t.after(async () => {
    await service?.close();
  });
  const scope = { projectId: "p", channelId: "group", agentId: "owner" };
  service = await startContextProcess({
    databasePath: join(dir, "state.sqlite"),
  });
  assert.notEqual(service.pid, process.pid);
  await service.control("registerAgent", { projectId: "p", agentId: "owner" });
  await service.control("registerChannel", {
    ...scope,
    mainAgentId: "owner",
    kind: "group",
  });
  const original = await service.control("append", {
    scope,
    input: {
      sourceKey: "external",
      targetAgentId: "owner",
      actorId: "human",
      body: "persistent",
    },
  });
  const token = await service.control("grant", { scope });
  const endpoint = service.endpoint;
  const call = (url, key) =>
    fetch(url + "/v1/context", {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tool: "read" }),
    });
  assert.equal(
    (await (await call(endpoint, token)).json()).result.items[0].body,
    "persistent",
  );
  await service.close();
  service = await startContextProcess({
    databasePath: join(dir, "state.sqlite"),
  });
  assert.equal((await call(service.endpoint, token)).status, 401);
  const again = await service.control("append", {
    scope,
    input: {
      sourceKey: "external",
      targetAgentId: "owner",
      actorId: "human",
      body: "persistent",
    },
  });
  assert.equal(again.taskId, original.taskId);
  assert.equal(again.duplicate, true);
});

test("a database has one service owner so capability revocation cannot split across processes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-owner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const databasePath = join(dir, "state.sqlite");
  const first = await startContextProcess({ databasePath });
  t.after(() => first.close());
  let second;
  try {
    await assert.rejects(async () => {
      second = await startContextProcess({ databasePath });
    }, /control failed/);
  } finally {
    await second?.close();
  }
});

test("shutdown confirms a stopped worker exits before returning an error", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX stop signal required");
  const dir = await mkdtemp(join(tmpdir(), "cingcing-stop-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = await startContextProcess({
    databasePath: join(dir, "state.sqlite"),
  });
  t.after(async () => {
    try {
      process.kill(service.pid, "SIGKILL");
    } catch {}
    await service.close().catch(() => {});
  });
  process.kill(service.pid, "SIGSTOP");
  await assert.rejects(service.close(), /timeout/);
  assert.throws(() => process.kill(service.pid, 0), { code: "ESRCH" });
});

test("unattached managed private commands reject before policy and reject config/proof injection without starting work", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "managed-private-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = await startContextProcess({ databasePath: join(dir, "db") });
  t.after(() => service.close());
  const scope = { projectId: "p", channelId: "new", agentId: "owner" };
  await service.control("registerAgent", { projectId: "p", agentId: "owner" });
  await service.control("registerChannel", {
    ...scope,
    kind: "group",
    mainAgentId: "owner",
  });
  const args = {
    scope,
    approvalId: "approval",
    authorizationVersion: 1,
    workspacePath: dir,
    providerProfileId: "fixture",
    origin: "new-owned",
    accessMode: "read-only",
    audience: "new",
  };
  await assert.rejects(service.control("managedEnroll", args), {
    code: "authorization_revoked",
    outcome: "not_submitted",
    message: "Context service control failed",
  });
  for (const [action, input] of [
    ["managedEnroll", { ...args, executable: "/private" }],
    ["managedStatus", { dispatchId: "x", proof: { token: "PRIVATE" } }],
    ["managedStop", { enrollmentId: "x", reason: "revoked", env: {} }],
    ["newAdmin", {}],
    ["close", { token: "private" }],
  ])
    await assert.rejects(service.control(action, input));
  await assert.rejects(
    service.control("managedStatus", { dispatchId: "x" }),
    (e) => !e.message.includes("SQLite") && !e.message.includes("private"),
  );
});

test("raw private IPC enforces init whitelist and does not execute injected configuration", async (t) => {
  const { fork } = await import("node:child_process");
  const child = fork(
    new URL("../src/context-worker.mjs", import.meta.url),
    [],
    {
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { PATH: process.env.PATH ?? "", LANG: "C.UTF-8" },
    },
  );
  t.after(
    () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", resolve);
        child.disconnect();
      }),
  );
  const dir = await mkdtemp(join(tmpdir(), "managed-raw-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const response = new Promise((resolve) => child.once("message", resolve));
  child.send({
    id: "init-1",
    action: "init",
    args: {
      databasePath: join(dir, "db"),
      factory: "PRIVATE_FACTORY",
      executable: "/never",
      env: { PRIVATE_TOKEN: "secret" },
      importPath: "/never",
    },
  });
  assert.deepEqual(await response, {
    id: "init-1",
    error: { code: "context_control_failed", outcome: "not_submitted" },
  });
  const { readdir } = await import("node:fs/promises");
  assert.deepEqual(await readdir(dir), []);
});
