import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, realpathSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChildProcess } from "node:child_process";
import { ConversationStore } from "../src/conversation-store.mjs";
import { createManagedProviderConfig } from "../src/managed-provider-config.mjs";
import { buildCodexInput } from "../src/codex-managed.mjs";
import { createContextControl } from "../src/context-control.mjs";
const tick = () => new Promise((r) => setImmediate(r));
function fixture(t, { unconfirmed = false, defaultPolicy = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "managed-control-"))),
    store = new ConversationStore(join(dir, "db"));
  const scope = { projectId: "p", channelId: "new", agentId: "owner" };
  store.registerAgent({ projectId: "p", agentId: "owner" });
  store.registerChannel({ ...scope, kind: "group", mainAgentId: "owner" });
  const events = [],
    tokens = new Set();
  let submits = 0,
    opens = 0,
    grants = 0;
  const service = {
    endpoint: "http://127.0.0.1:1",
    grant() {
      const token =
        grants++ === 0 ? "PRIVATE_TOKEN" : "PRIVATE_TOKEN_" + grants;
      tokens.add(token);
      return token;
    },
    revoke(token) {
      events.push("revoke");
      tokens.delete(token);
    },
    revokeChannel() {
      events.push("channel");
      tokens.clear();
    },
    async close() {
      events.push("service");
    },
  };
  const providerConfig = createManagedProviderConfig({
    mode: "fixture",
    authorizedWorkspaces: [dir],
    profiles: [
      {
        id: "fixture",
        mode: "fixture",
        executable: "/fixture",
        model: "fixture",
        contractVersion: "v1",
        contract: "Contract",
      },
    ],
    buildCodexInput,
  });
  const control = createContextControl({
    store,
    service,
    ...(!defaultPolicy
      ? {
          managedOptions: {
            runtimeOwner: "fixture-boot",
            providerConfig,
            policy: { check() {} },
            providerFactory: async (o) => {
              opens++;
              const threadId = "thread-" + opens;
              let listener;
              const child = new ChildProcess();
              child.pid = 123456;
              child.kill = () => true;
              o.processRegistry.track({ role: "app-server", child });
              return {
                capabilities: {
                  providerVersion: "0.167.0",
                  ownedThread: true,
                  tools: true,
                  images: false,
                  resume: false,
                },
                readTurn: () => ({ status: "ready", threadId }),
                subscribe(fn) {
                  listener = fn;
                  return () => {
                    listener = null;
                  };
                },
                submit() {
                  submits++;
                  listener({
                    status: "accepted",
                    threadId,
                    turnId: "actual",
                  });
                  return new Promise(() => {});
                },
                async close() {
                  events.push("child");
                  if (unconfirmed) throw Error("PRIVATE_PROVIDER");
                  child.emit("close", 0, null);
                },
              };
            },
          },
        }
      : {}),
  });
  t.after(async () => {
    await control.close().catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const enroll = {
    scope,
    approvalId: "approval",
    authorizationVersion: 1,
    workspacePath: dir,
    providerProfileId: "fixture",
    origin: "new-owned",
    accessMode: "read-only",
    audience: "new",
  };
  const input = (id) => ({
    enrollmentId: id,
    authorizationVersion: 1,
    sourceKey: "source",
    actorId: "human",
    body: "synthetic",
    references: [],
    target: { ownerId: "human", endpointId: "endpoint" },
  });
  return {
    control,
    store,
    events,
    tokens,
    enroll,
    input,
    scope,
    get submits() {
      return submits;
    },
    get opens() {
      return opens;
    },
  };
}
test("pending provider admits quickly; status, revoke and stop stay responsive; lost receipt retry never submits twice", async (t) => {
  const f = fixture(t),
    e = await f.control.handle("managedEnroll", f.enroll),
    input = f.input(e.enrollmentId);
  const d = await f.control.handle("managedDispatch", input);
  await tick();
  assert.equal(f.submits, 1);
  assert.equal(
    (await f.control.handle("managedStatus", { dispatchId: d.dispatchId }))
      .state,
    "accepted",
  );
  const duplicate = await f.control.handle("managedDispatch", input);
  assert.equal(duplicate.state, "duplicate");
  assert.equal(duplicate.dispatchId, d.dispatchId);
  assert.equal(duplicate.messageId, d.messageId);
  assert.equal(duplicate.taskId, d.taskId);
  assert.equal(f.submits, 1);
  await f.control.handle("revoke", { token: "unrelated" });
  assert.equal(f.tokens.size, 1);
  await f.control.handle("revokeChannel", { projectId: "p", channelId: "new" });
  assert.equal(f.tokens.size, 0);
  assert.ok(f.events.includes("child"));
  assert.equal(
    (
      await f.control.handle("managedStop", {
        enrollmentId: e.enrollmentId,
        reason: "revoked",
      })
    ).state,
    "stopped",
  );
  assert.equal(f.submits, 1);
});
test("private whitelist and configuration injection fail closed; default policy cannot enroll", async (t) => {
  const f = fixture(t, { defaultPolicy: true });
  for (const [action, args] of [
    ["unknown", {}],
    ["managedEnroll", { ...f.enroll, token: "PRIVATE" }],
    ["managedStatus", { dispatchId: "x", proof: {} }],
    ["managedStop", { enrollmentId: "x", reason: "revoked", factory: "x" }],
  ])
    await assert.rejects(f.control.handle(action, args));
  await assert.rejects(f.control.handle("managedEnroll", f.enroll), {
    code: "policy_unavailable",
  });
  assert.equal(f.opens, 0);
});
test("shutdown fences controller before token service and retains unknown ownership", async (t) => {
  const f = fixture(t, { unconfirmed: true }),
    e = await f.control.handle("managedEnroll", f.enroll);
  await f.control.handle("managedDispatch", f.input(e.enrollmentId));
  await tick();
  assert.equal((await f.control.close()).state, "orphaned");
  assert.ok(f.events.indexOf("child") < f.events.indexOf("service"));
  assert.ok(
    f.store
      .managedExecutorState({ runtimeOwner: "fixture-boot" })
      .getEnrollment({ enrollmentId: e.enrollmentId }).launch,
  );
  await assert.rejects(
    f.control.handle("managedDispatch", f.input(e.enrollmentId)),
  );
});

test("direct managed token revocation stops its owned session while model remains pending", async (t) => {
  const f = fixture(t),
    e = await f.control.handle("managedEnroll", f.enroll);
  await f.control.handle("managedDispatch", f.input(e.enrollmentId));
  await tick();
  await f.control.handle("revoke", { token: "PRIVATE_TOKEN" });
  assert.equal(f.tokens.size, 0);
  assert.ok(f.events.includes("child"));
  assert.equal(f.submits, 1);
});

test("channel revoke racing enrollment receipt disables that enrollment before a later dispatch", async (t) => {
  const f = fixture(t),
    enrolling = f.control.handle("managedEnroll", f.enroll);
  const revoking = f.control.handle("revokeChannel", {
    projectId: "p",
    channelId: "new",
  });
  const e = await enrolling;
  await revoking;
  await assert.rejects(
    f.control.handle("managedDispatch", f.input(e.enrollmentId)),
    { code: "enrollment_disabled" },
  );
  assert.equal(f.opens, 0);
});

for (const action of ["revoke", "revokeChannel"])
  test(`${action} uses the intended agent or channel boundary`, async (t) => {
    const f = fixture(t);
    f.store.registerAgent({ projectId: "p", agentId: "child" });
    const first = await f.control.handle("managedEnroll", f.enroll);
    const dir = join(f.enroll.workspacePath, "child");
    mkdirSync(dir);
    const second = await f.control.handle("managedEnroll", {
      ...f.enroll,
      scope: { ...f.scope, agentId: "child" },
      approvalId: "child-approval",
      workspacePath: dir,
    });
    await f.control.handle("managedDispatch", f.input(first.enrollmentId));
    await tick();
    await f.control.handle("managedDispatch", {
      ...f.input(second.enrollmentId),
      sourceKey: "child-source",
    });
    await tick();
    assert.equal(f.submits, 2);
    await f.control.handle(
      action,
      action === "revoke"
        ? { token: "PRIVATE_TOKEN" }
        : { projectId: "p", channelId: "new" },
    );
    const admin = f.store.managedExecutorState({
      runtimeOwner: "fixture-boot",
    });
    assert.equal(
      admin.getEnrollment({ enrollmentId: first.enrollmentId }).state,
      "revoked",
    );
    assert.equal(
      admin.getEnrollment({ enrollmentId: second.enrollmentId }).state,
      action === "revoke" ? "enabled" : "revoked",
    );
    assert.equal(f.tokens.size, action === "revoke" ? 1 : 0);
    assert.equal(
      f.events.filter((e) => e === "child").length,
      action === "revoke" ? 1 : 2,
    );
  });
