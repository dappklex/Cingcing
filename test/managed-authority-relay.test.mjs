import test from "node:test";
import * as processModule from "../src/context-process.mjs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { createHook } from "node:async_hooks";
import {
  AUTHORITY_CHANNEL,
  validateAuthorityFrame,
} from "../src/context-protocol.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { readFile, rm, mkdir } from "node:fs/promises";
import { Store } from "../src/core.mjs";
import { createAuthorityTracker } from "../src/authority-tracker.mjs";
import * as relayModule from "../src/managed-authority-relay.mjs";
const { createManagedAuthorityRelay } = relayModule;
import {
  startContextProcess,
  claimContextAuthorityService,
} from "../src/context-process.mjs";
import { createPilotFixture } from "./helpers/managed-pilot-fixture.mjs";
const tick = () => new Promise((r) => setImmediate(r));
async function waitFor(f, predicate) {
  const deadline = performance.now() + 2000;
  while (!predicate(await f.command("snapshot"))) {
    if (performance.now() >= deadline)
      throw Error("controlled fixture phase not reached");
    await tick();
  }
}
const fixturePath = fileURLToPath(
  new URL("./fixtures/managed-authority-child.mjs", import.meta.url),
);
async function fixture(t, options = {}) {
  let baseCleanup, relay, service;
  const f = await createPilotFixture(
    {
      diagnostic: (message) => t.diagnostic(message),
      after: (fn) => {
        baseCleanup = fn;
      },
    },
    { make: false },
  );
  t.after(async () => {
    try {
      if (relay && options.closeFailure)
        await assert.rejects(relay.close(), { code: options.closeFailure });
      else if (relay) await relay.close();
      else await service?.close();
    } finally {
      await baseCleanup();
    }
  });
  const hook =
    options.hook ??
    relayModule.createManagedAuthorityRelayHook?.() ??
    ((input) => (relay ? relay.beforeCommit(input) : { kind: "allow" }));
  const store = new Store(
    join(f.base, "relay.json"),
    {
      ...(options.unhooked ? {} : { beforeCommit: hook }),
      ...(options.writeGate ? { writeGate: options.writeGate } : {}),
    },
  );
  await store.load();
  await store.transact((s) => s.projects.push(f.store.snapshot().projects[0]));
  const tracker = createAuthorityTracker(store);
  t.after(() => tracker.close());
  const approvals = f.make({
    store,
    tracker,
    approvedRecords: [
      {
        ...f.record,
        approvalRevision: options.approvalRevision ?? f.record.approvalRevision,
      },
    ],
    retire(projection, reason) {
      options.onRetire?.(relay);
      return relay?.retireApproval({
        approvalId: projection.approvalId,
        reason,
      });
    },
  });
  const realFork = childProcess.fork;
  let child;
  if (!options.realWorker)
    t.mock.method(childProcess, "fork", (path, args, options) => {
      assert.equal(
        path,
        fileURLToPath(new URL("../src/context-worker.mjs", import.meta.url)),
      );
      child = realFork(fixturePath, args, options);
      return child;
    });
  syncBuiltinESMExports();
  service = await startContextProcess({
    databasePath: join(f.base, "synthetic.sqlite"),
  });
  t.mock.restoreAll();
  syncBuiltinESMExports();
  if (!options.serviceOnly)
    relay = createManagedAuthorityRelay({
      store,
      tracker,
      owner: f.owner,
      domain: f.domain,
      approvals,
      service,
    });

  const command = async (op) => {
    const id = "fixture-" + Math.random();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("fixture timeout")), 2000);
      const listen = (m) => {
        if (m?.fixtureId === id) {
          clearTimeout(timeout);
          child.off("message", listen);
          resolve(m.data);
        }
      };
      child.on("message", listen);
      child.send({ fixtureId: id, op });
    });
  };
  const proof = approvals.capture({ approvalId: "approval" });
  return {
    ...f,
    hook,
    store,
    tracker,
    approvals,
    service,
    relay,
    proof,
    child,
    command,
  };
}

test("exact owned child attach is opaque, ACK precedes publish, and stale scope cannot regrant", async (t) => {
  const f = await fixture(t);
  const attachment = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  assert.deepEqual(Reflect.ownKeys(attachment), []);
  assert.equal((await f.command("snapshot")).active, 1);
  await f.command("holdAck");
  const write = f.store.transact((s) => {
    s.projects[0].ownerId = "other";
  });
  await waitFor(f, (s) => s.retired === 1);
  assert.equal(f.store.snapshot().projects[0].ownerId, "human");
  assert.throws(() => f.relay.assertCurrent(attachment), {
    code: "AUTHORITY_CHANGED",
  });
  await f.command("releaseAck");
  await write;
  assert.equal(f.store.snapshot().projects[0].ownerId, "other");
  assert.equal(f.store.snapshot().managedAuthorityFence, undefined);
  await f.store.transact((s) => {
    s.projects[0].ownerId = "human";
  });
  await assert.rejects(
    f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 }),
    {
      code: "AUTHORITY_CHANGED",
    },
  );
  assert.equal((await f.command("snapshot")).active, 0);
});

test("foreign proof, fake service, getters and cloned attachment cannot mint a relay capability", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.relay.attach({ approvalProof: {}, authorizationVersion: 1 }),
  );
  let calls = 0;
  await assert.rejects(
    f.relay.attach(
      Object.defineProperty({ authorizationVersion: 1 }, "approvalProof", {
        enumerable: true,
        get() {
          calls++;
          return f.proof;
        },
      }),
    ),
  );
  assert.equal(calls, 0);
  assert.throws(() =>
    createManagedAuthorityRelay({
      store: f.store,
      tracker: f.tracker,
      owner: f.owner,
      domain: f.domain,
      approvals: f.approvals,
      service: { ...f.service },
    }),
  );
  const a = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  assert.throws(() => f.relay.assertCurrent({ ...a }));
  await f.relay.retire({ attachment: a, reason: "operator_stop" });
  assert.throws(() => f.relay.assertCurrent(a));
  await assert.rejects(
    f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 }),
  );
});

test("fixed 5s ACK deadline persists durable block without waiting pending model or physical stop; late ACK cannot revive", async (t) => {
  const f = await fixture(t);
  const a = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  await f.command("holdAck");
  await f.command("holdClose");
  const before = Date.now();
  await f.store.transact((s) => {
    s.projects[0].appId = "other";
  });
  assert.ok(Date.now() - before >= 4900);
  assert.ok(Date.now() - before < 8000);
  assert.deepEqual(f.store.snapshot().managedAuthorityFence, {
    blockedProjectIds: ["p"],
    allBlocked: false,
  });
  assert.throws(() => f.relay.assertCurrent(a));
  const state = await f.command("snapshot");
  assert.equal(state.active, 0);
  assert.equal(state.closeRequested, true);
  await f.command("releaseAck");
  assert.throws(() => f.relay.assertCurrent(a));
  await f.command("releaseClose");
  await f.relay.close();
  assert.equal(f.child.exitCode, 0);
});

test("failed Core publication still leaves local and worker retirement fenced", async (t) => {
  const f = await fixture(t);
  const a = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  const original = f.store.snapshot();
  await rm(f.store.file);
  await mkdir(f.store.file);
  await assert.rejects(
    f.store.transact((s) => {
      s.projects[0].bindingRevision = 1;
    }),
  );
  assert.deepEqual(f.store.snapshot(), original);
  assert.throws(() => f.relay.assertCurrent(a));
  assert.equal((await f.command("snapshot")).active, 0);
});

test("retained draft cannot mutate the sealed authority projection while exact ACK is pending", async (t) => {
  const f = await fixture(t);
  await f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 });
  await f.command("holdAck");
  let retained;
  const write = f.store.transact((s) => {
    retained = s;
    s.projects[0].appId = "next";
  });
  await waitFor(f, (s) => s.retired === 1);
  retained.projects[0].appId = "injected";
  await f.command("releaseAck");
  await write;
  assert.equal(f.store.snapshot().projects[0].appId, "next");
  assert.deepEqual(
    JSON.parse(await readFile(f.store.file, "utf8")),
    f.store.snapshot(),
  );
});

test("A1 transition retires a pending attach before ACK without recursive Store writes", async (t) => {
  const f = await fixture(t);
  await f.command("holdAttach");
  let committed = 0;
  const unsub = f.store.subscribeCommitted(() => committed++);
  t.after(unsub);
  const opening = f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  opening.catch(() => {});
  await waitFor(f, (s) => s.active === 1);
  f.approvals.transition({ approvalId: "approval", status: "revoked" });
  await waitFor(f, (s) => s.retired === 1);
  assert.equal(committed, 0);
  await f.command("releaseAttach");
  await assert.rejects(opening, { code: "AUTHORITY_CHANGED" });
  assert.equal(committed, 0);
  await assert.rejects(
    f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 }),
  );
});

test("deny-only missing-record retirement and synchronous close reentry cannot publish a late attachment", async (t) => {
  const f = await fixture(t);
  assert.equal(
    await f.relay.retireApproval({
      approvalId: "approval",
      reason: "authority_changed",
    }),
    undefined,
  );
  await assert.rejects(
    f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 }),
  );
  assert.equal((await f.command("snapshot")).active, 0);
});

test("held attach ACK followed by close cannot publish and cleanup waits actual child close", async (t) => {
  const f = await fixture(t);
  await f.command("holdAttach");
  await f.command("holdClose");
  const opening = f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  opening.catch(() => {});
  await waitFor(f, (s) => s.active === 1);
  let done = false;
  const closing = f.relay.close().then(() => {
    done = true;
  });
  await waitFor(f, (s) => s.closeRequested);
  assert.equal(done, false);
  await f.command("releaseAttach");
  await assert.rejects(opening, { code: "AUTHORITY_CHANGED" });
  assert.equal(done, false);
  await f.command("releaseClose");
  await closing;
  assert.equal(f.child.exitCode, 0);
});

test("wrong boot nonce attachment digest and extra ACK never authorize a pending commit", async (t) => {
  const f = await fixture(t);
  await f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 });
  await f.command("holdAck");
  let published = false;
  const write = f.store
    .transact((s) => {
      s.projects[0].allowedChatIds = [];
    })
    .then(() => {
      published = true;
    });
  await waitFor(f, (s) => s.retired === 1);
  await f.command("badAck");
  await tick();
  assert.equal(published, false);
  assert.deepEqual(f.store.snapshot().projects[0].allowedChatIds, ["group"]);
  await f.command("releaseAck");
  await write;
  assert.equal(published, true);
});

const enrollment = (f) => ({
  scope: f.record.scope,
  approvalId: "approval",
  authorizationVersion: 1,
  workspacePath: f.workspace,
  providerProfileId: "profile",
  origin: "new-owned",
  accessMode: "read-only",
  audience: "new",
});
const input = (f, id) => ({
  enrollmentId: id,
  authorizationVersion: 1,
  sourceKey: "synthetic-current-input",
  actorId: "human",
  body: "synthetic current input",
  references: [],
  target: { ownerId: "human", endpointId: "endpoint-local-ref" },
});
test("real temp SQLite/provider child: pending model cannot delay grant revoke or ACK, and physical owner stays held", async (t) => {
  const f = await fixture(t);
  const a = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  const e = await f.service.control("managedEnroll", enrollment(f));
  const d = await f.service.control(
    "managedDispatch",
    input(f, e.enrollmentId),
  );
  await waitFor(f, (s) => s.submits === 1);
  assert.equal(
    (await f.service.control("managedStatus", { dispatchId: d.dispatchId }))
      .state,
    "accepted",
  );
  await f.command("holdClose");
  await f.store.transact((s) => {
    s.projects[0].bindingRevision = 1;
  });
  let s = await f.command("snapshot");
  assert.equal(s.tokens, 0);
  assert.equal(s.providerAlive, true);
  assert.equal(s.active, 0);
  assert.throws(() => f.relay.assertCurrent(a));
  await assert.rejects(
    f.service.control("managedDispatch", {
      ...input(f, e.enrollmentId),
      sourceKey: "not-a-retry",
    }),
  );
  assert.equal((await f.command("snapshot")).submits, 1);
  let done = false;
  const closing = f.relay.close().then(() => {
    done = true;
  });
  await waitFor(f, (s) => s.closeRequested);
  await tick();
  assert.equal(done, false);
  assert.equal(f.child.exitCode, null);
  await f.command("releaseClose");
  await closing;
  assert.equal(f.child.exitCode, 0);
});

test("worker binds actual actor/channel/agent/endpoint/version/workspace/profile, while unattached policy stays unavailable", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.service.control("managedEnroll", enrollment(f)), {
    code: "authorization_revoked",
  });
  await f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 });
  for (const patch of [
    { authorizationVersion: 2 },
    { scope: { ...f.record.scope, agentId: "other" } },
    { scope: { ...f.record.scope, channelId: "private:other" } },
    { workspacePath: f.base },
    { providerProfileId: "unknown" },
  ])
    await assert.rejects(
      f.service.control("managedEnroll", { ...enrollment(f), ...patch }),
    );
  const e = await f.service.control("managedEnroll", enrollment(f));
  for (const patch of [
    { actorId: "other" },
    { target: { ownerId: "human", endpointId: "other" } },
    { authorizationVersion: 2 },
  ])
    await assert.rejects(
      f.service.control("managedDispatch", {
        ...input(f, e.enrollmentId),
        ...patch,
      }),
    );
  assert.equal((await f.command("snapshot")).opens, 0);
  await assert.rejects(f.service.control("attach", {}));
  await assert.rejects(
    f.service.control("managedEnroll", {
      ...enrollment(f),
      approvalProof: {},
      authorizationVersion: 1,
    }),
  );
});

test("callback reentry closes relay before actual attach post; a large unrelated legacy transaction stays unchanged", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.events.push({ kind: "legacy", body: "x".repeat(600000) });
  });
  assert.equal(f.store.snapshot().managedAuthorityFence, undefined);
  let armed = true;
  f.setVerify(() => {
    if (armed) {
      armed = false;
      void f.relay.close();
    }
  });
  await assert.rejects(
    f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 }),
  );
  f.setVerify(() => {});
  await f.relay.close();
  assert.equal(f.child.exitCode, 0);
});

test("explicit durable revoke reports failed persistence truthfully without reenabling the old attachment", async (t) => {
  const f = await fixture(t, { closeFailure: "DURABILITY_UNKNOWN" });
  const a = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  await rm(f.store.file);
  await mkdir(f.store.file);
  await assert.rejects(
    f.relay.retire({ attachment: a, reason: "operator_stop" }),
    { code: "DURABILITY_UNKNOWN" },
  );
  assert.throws(() => f.relay.assertCurrent(a));
  assert.equal(f.store.snapshot().managedAuthorityFence, undefined);
  assert.equal((await f.command("snapshot")).active, 0);
});

test("an already local-retired approval still participates in the next Core ACK barrier", async (t) => {
  const f = await fixture(t);
  await f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 });
  await f.command("holdAck");
  const retired = f.relay.retireApproval({
    approvalId: "approval",
    reason: "authority_changed",
  });
  await waitFor(f, (s) => s.retired === 1);
  const write = f.store.transact((s) => {
    s.projects[0].appId = "new";
  });
  const observation = await Promise.race([
    write.then(() => "published"),
    new Promise((r) => setTimeout(() => r("held"), 100)),
  ]);
  await f.command("releaseAck");
  await retired;
  await write;
  assert.equal(observation, "held");
});

test("actual child close and terminate cannot turn an orphaned cleanup receipt into physical completion", async (t) => {
  const f = await fixture(t, { serviceOnly: true }),
    port = claimContextAuthorityService(f.service);
  let confirmed = false;
  port.physical.then(() => {
    confirmed = true;
  });
  await f.command("orphanClose");
  await f.service.close();
  if (f.child.exitCode === null)
    await new Promise((r) => f.child.once("close", r));
  await tick();
  assert.equal(f.child.exitCode, 0);
  assert.equal(confirmed, false);
  await assert.rejects(port.stop(), { code: "context_control_failed" });
});

test("equal foreign Store/Tracker are rejected before any Owner callback at relay construction", async (t) => {
  const f = await fixture(t),
    other = new Store(join(f.base, "foreign.json"));
  await other.load();
  await other.transact((s) => {
    s.projects = f.store.snapshot().projects;
  });
  const tracker = createAuthorityTracker(other);
  t.after(() => tracker.close());
  let calls = 0;
  f.setVerify(() => {
    calls++;
  });
  assert.throws(() =>
    createManagedAuthorityRelay({
      store: other,
      tracker,
      owner: f.owner,
      domain: f.domain,
      approvals: f.approvals,
      service: f.service,
    }),
  );
  assert.equal(calls, 0);
  f.setVerify(() => {});
});

test("private fixed frame schema rejects contradictory identity/reason/path and never executes accessors", async (t) => {
  const f = await fixture(t);
  const keys = [
    "approvalId",
    "approvalRevision",
    "scope",
    "actorId",
    "endpoint",
    "sourceAudience",
    "targetId",
    "bindingRevision",
    "workspaceRealpath",
    "profileId",
    "profileRevision",
    "contractVersion",
    "costApprovalId",
  ];
  const frame = {
    channel: AUTHORITY_CHANNEL,
    bootId: randomUUID(),
    nonce: randomUUID(),
    action: "attach",
    attachmentId: randomUUID(),
    binding: {
      ...Object.fromEntries(keys.map((k) => [k, f.record[k]])),
      authorizationVersion: 1,
    },
    reason: "attach",
  };
  assert.equal(validateAuthorityFrame(frame), frame);
  let calls = 0;
  for (const bad of [
    { ...frame, reason: "closed" },
    { ...frame, action: "retire" },
    { ...frame, authReady: true },
    { ...frame, binding: { ...frame.binding, actorId: "different-owner" } },
    {
      ...frame,
      binding: { ...frame.binding, workspaceRealpath: "/tmp/../other" },
    },
  ])
    assert.throws(() => validateAuthorityFrame(bad));
  const getter = Object.defineProperty({ ...frame }, "nonce", {
    enumerable: true,
    get() {
      calls++;
      return frame.nonce;
    },
  });
  assert.throws(() => validateAuthorityFrame(getter));
  const proxy = new Proxy(frame.binding, {
    getPrototypeOf() {
      calls++;
      throw Error("trap");
    },
  });
  assert.throws(() => validateAuthorityFrame({ ...frame, binding: proxy }));
  assert.equal(calls, 0);
});

for (const mode of ["unhooked", "plain"])
  test(
    "relay construction refuses a genuine " +
      mode +
      " Store before Owner callbacks",
    async (t) => {
      const f = await fixture(t, {
        serviceOnly: true,
        ...(mode === "unhooked"
          ? { unhooked: true }
          : { hook: () => ({ kind: "allow" }) }),
      });
      let calls = 0;
      f.setVerify(() => {
        calls++;
      });
      assert.throws(
        () =>
          createManagedAuthorityRelay({
            store: f.store,
            tracker: f.tracker,
            owner: f.owner,
            domain: f.domain,
            approvals: f.approvals,
            service: f.service,
          }),
        { code: "AUTHORITY_CHANGED" },
      );
      assert.equal(calls, 0);
      f.setVerify(() => {});
    },
  );

test("exact branded hook binds once; double binding and closed hook cannot reopen or fall back allow", async (t) => {
  const f = await fixture(t);
  assert.throws(
    () =>
      createManagedAuthorityRelay({
        store: f.store,
        tracker: f.tracker,
        owner: f.owner,
        domain: f.domain,
        approvals: f.approvals,
        service: f.service,
      }),
    { code: "AUTHORITY_CHANGED" },
  );
  await f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 });
  await f.relay.close();
  await f.store.transact((s) => {
    s.projects[0].appId = "closed-switch";
  });
  assert.deepEqual(f.store.snapshot().managedAuthorityFence, {
    blockedProjectIds: ["p"],
    allBlocked: false,
  });
  assert.throws(() =>
    createManagedAuthorityRelay({
      store: f.store,
      tracker: f.tracker,
      owner: f.owner,
      domain: f.domain,
      approvals: f.approvals,
      service: f.service,
    }),
  );
});

test("same hook captured by a second Store is permanently ambiguous, not a reusable constructor capability", async (t) => {
  assert.equal(typeof relayModule.createManagedAuthorityRelayHook, "function");
  const hook = relayModule.createManagedAuthorityRelayHook();
  const f = await fixture(t, { serviceOnly: true, hook });
  const other = new Store(join(f.base, "hook-copy.json"), {
    beforeCommit: hook,
  });
  await other.load();
  await other.transact((s) => {
    s.events.push({ kind: "legacy-unbound" });
  });
  assert.throws(
    () =>
      createManagedAuthorityRelay({
        store: f.store,
        tracker: f.tracker,
        owner: f.owner,
        domain: f.domain,
        approvals: f.approvals,
        service: f.service,
      }),
    { code: "AUTHORITY_CHANGED" },
  );
});

test("constructor reentry cannot bind the reserved hook twice", async (t) => {
  const f = await fixture(t, { serviceOnly: true });
  let armed = true,
    nested;
  const input = {
    store: f.store,
    tracker: f.tracker,
    owner: f.owner,
    domain: f.domain,
    approvals: f.approvals,
    service: f.service,
  };
  f.setVerify(() => {
    if (armed) {
      armed = false;
      try {
        createManagedAuthorityRelay(input);
        nested = "accepted";
      } catch (e) {
        nested = e.code;
      }
    }
  });
  const relay = createManagedAuthorityRelay(input);
  f.setVerify(() => {});
  try {
    assert.equal(nested, "AUTHORITY_CHANGED");
    const attachment = await relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 1,
    });
    assert.equal(
      relay.assertCurrent(attachment).liveEligibility,
      "unqualified",
    );
  } finally {
    await relay.close();
  }
});

test("foreign-module hook cannot satisfy the actual relay module constructor association", async (t) => {
  const foreign = await import(
    "../src/managed-authority-relay.mjs?foreign-hook-scope"
  );
  const f = await fixture(t, {
    serviceOnly: true,
    hook: foreign.createManagedAuthorityRelayHook(),
  });
  assert.throws(
    () =>
      createManagedAuthorityRelay({
        store: f.store,
        tracker: f.tracker,
        owner: f.owner,
        domain: f.domain,
        approvals: f.approvals,
        service: f.service,
      }),
    { code: "AUTHORITY_CHANGED" },
  );
});

test("hook reuse during a constructor callback breaks binding permanently and still persists deny", async (t) => {
  const f = await fixture(t, { serviceOnly: true });
  let armed = true;
  f.setVerify(() => {
    if (armed) {
      armed = false;
      new Store(join(f.base, "reentrant-store.json"), { beforeCommit: f.hook });
    }
  });
  try {
    assert.throws(
      () =>
        createManagedAuthorityRelay({
          store: f.store,
          tracker: f.tracker,
          owner: f.owner,
          domain: f.domain,
          approvals: f.approvals,
          service: f.service,
        }),
      { code: "AUTHORITY_CHANGED" },
    );
  } finally {
    f.setVerify(() => {});
  }
  await f.store.transact((s) => {
    s.projects[0].ownerId = "new";
  });
  assert.deepEqual(f.store.snapshot().managedAuthorityFence, {
    blockedProjectIds: ["p"],
    allBlocked: false,
  });
  assert.throws(() =>
    createManagedAuthorityRelay({
      store: f.store,
      tracker: f.tracker,
      owner: f.owner,
      domain: f.domain,
      approvals: f.approvals,
      service: f.service,
    }),
  );
});

test("retirement reentry while capturing the original Tracker proof cannot publish a not-yet-posted attachment", async (t) => {
  const f = await fixture(t),
    capture = f.tracker.capture;
  f.tracker.capture = (projectId) => {
    const proof = capture(projectId);
    void f.relay.retireApproval({
      approvalId: "approval",
      reason: "authority_changed",
    });
    return proof;
  };
  await assert.rejects(
    f.relay.attach({ approvalProof: f.proof, authorizationVersion: 1 }),
    {
      code: "AUTHORITY_CHANGED",
    },
  );
  assert.equal((await f.command("snapshot")).active, 0);
  assert.throws(() => f.approvals.assertCurrent(f.proof), {
    code: "AUTHORITY_CHANGED",
  });
});

test("trusted attachment keeps approval revision7 independent from actual enrollment version3", async (t) => {
  const f = await fixture(t, { approvalRevision: 7 });
  assert.equal(f.approvals.assertCurrent(f.proof).approvalRevision, 7);
  const attachment = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 3,
  });
  assert.equal(
    await f.relay.attach({ approvalProof: f.proof, authorizationVersion: 3 }),
    attachment,
  );
  await assert.rejects(
    f.relay.attach({ approvalProof: f.proof, authorizationVersion: 7 }),
  );
  assert.equal(
    f.relay.assertCurrent(attachment).liveEligibility,
    "unqualified",
  );
  const e = await f.service.control("managedEnroll", {
    ...enrollment(f),
    authorizationVersion: 3,
  });
  await assert.rejects(
    f.service.control("managedDispatch", {
      ...input(f, e.enrollmentId),
      authorizationVersion: 7,
    }),
  );
  await f.service.control("managedDispatch", {
    ...input(f, e.enrollmentId),
    authorizationVersion: 3,
  });
  await waitFor(f, (s) => s.submits === 1);
});

test("trusted attachment requires an explicit positive authorization version without coercion", async (t) => {
  const f = await fixture(t);
  let callbacks = 0;
  f.setVerify(() => {
    callbacks++;
  });
  for (const v of [undefined, 0, -1, 3.5, "3", {}, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(
      f.relay.attach({ approvalProof: f.proof, authorizationVersion: v }),
    );
  assert.equal(callbacks, 0);
  f.setVerify(() => {});
});

for (const mutation of ["value mutation", "accessor replacement"])
  test(
    "attach captures caller fields before Owner reentry: " + mutation,
    async (t) => {
      const f = await fixture(t, { approvalRevision: 7 });
      const args = { approvalProof: f.proof, authorizationVersion: 3 };
      let armed = true,
        verifications = 0,
        versionGets = 0,
        proofGets = 0;
      f.setVerify(() => {
        verifications++;
        if (!armed) return;
        armed = false;
        if (mutation === "value mutation") {
          args.authorizationVersion = 7;
          args.approvalProof = {};
        } else {
          Object.defineProperty(args, "authorizationVersion", {
            enumerable: true,
            configurable: true,
            get() {
              versionGets++;
              return 7;
            },
          });
          Object.defineProperty(args, "approvalProof", {
            enumerable: true,
            configurable: true,
            get() {
              proofGets++;
              throw Error("synthetic late proof accessor");
            },
          });
        }
      });
      const opening = f.relay.attach(args);
      const duplicate = f.relay.attach({
        approvalProof: f.proof,
        authorizationVersion: 3,
      });
      const [attachment, joined] = await Promise.all([opening, duplicate]);
      f.setVerify(() => {});
      assert.ok(verifications > 0);
      assert.equal(versionGets, 0);
      assert.equal(proofGets, 0);
      assert.equal(joined, attachment);
      assert.equal(
        await f.relay.attach({
          approvalProof: f.proof,
          authorizationVersion: 3,
        }),
        attachment,
      );
      await assert.rejects(
        f.relay.attach({ approvalProof: f.proof, authorizationVersion: 7 }),
      );
      // Assert what the actual child received, not merely the parent's record:
      // only the originally captured version3 can enroll in real temp SQLite.
      const e = await f.service.control("managedEnroll", {
        ...enrollment(f),
        authorizationVersion: 3,
      });
      assert.ok(e.enrollmentId);
      await assert.rejects(
        f.service.control("managedEnroll", {
          ...enrollment(f),
          authorizationVersion: 7,
        }),
      );
    },
  );

test("A3 passive attachment association requires exact relay Owner/domain and immutable profile/workspace", async (t) => {
  const f = await fixture(t);
  const attachment = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 3,
  });
  const input = {
    relay: f.relay,
    attachment,
    owner: f.owner,
    domain: f.domain,
    profile: f.profiles.get("profile"),
    profileId: "profile",
    profileRevision: 1,
    contractVersion: "contract-v1",
    costApprovalId: "cost-local-ref",
    workspaceRealpath: f.workspace,
  };
  let callbacks = 0;
  f.setVerify(() => {
    callbacks++;
  });
  assert.equal(
    relayModule.assertManagedAuthorityAttachmentAssociation(input),
    undefined,
  );
  assert.equal(callbacks, 0);
  for (const patch of [
    { relay: { ...f.relay } },
    { attachment: {} },
    { owner: {} },
    { domain: {} },
    { profile: { ...input.profile } },
    { profileId: "foreign" },
    { profileRevision: 2 },
    { workspaceRealpath: f.base },
  ])
    assert.throws(
      () =>
        relayModule.assertManagedAuthorityAttachmentAssociation({
          ...input,
          ...patch,
        }),
      (e) => e.code === "AUTHORITY_CHANGED",
    );
  const getter = { ...input };
  Object.defineProperty(getter, "owner", {
    get() {
      throw Error("must not run");
    },
    enumerable: true,
  });
  assert.throws(
    () => relayModule.assertManagedAuthorityAttachmentAssociation(getter),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
  assert.equal(callbacks, 0);
  await f.relay.retire({ attachment, reason: "operator_stop" });
  assert.throws(
    () => relayModule.assertManagedAuthorityAttachmentAssociation(input),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
});

// B private association producer only; synthetic local metadata/owned fixture
// forks. These snapshots do not qualify operator/source/auth or live execution.
test("B attachment claim captures exact original fork binding with approval revision independent from authorization version", async (t) => {
  const f = await fixture(t, { approvalRevision: 7 });
  let ack;
  const observe = (m) => {
    if (
      m?.channel === AUTHORITY_CHANNEL &&
      m.action === "attach" &&
      m.ok === true
    )
      ack = m;
  };
  f.child.on("message", observe);
  t.after(() => f.child.off("message", observe));
  const attachment = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 3,
  });
  assert.equal(typeof relayModule.claimManagedAuthorityAttachment, "function");
  const claim = relayModule.claimManagedAuthorityAttachment({
    relay: f.relay,
    attachment,
    service: f.service,
  });
  assert.ok(Object.isFrozen(claim));
  assert.ok(Object.isFrozen(claim.assertCurrent));
  assert.deepEqual(Object.keys(claim).sort(), [
    "assertCurrent",
    "attachmentId",
    "binding",
    "bootId",
  ]);
  assert.equal(claim.bootId, claimContextAuthorityService(f.service).bootId);
  assert.equal(claim.attachmentId, ack.attachmentId);
  assert.deepEqual(claim.binding, {
    approvalId: "approval",
    approvalRevision: 7,
    scope: { projectId: "p", channelId: "private:chat", agentId: "owner" },
    actorId: "human",
    endpoint: {
      endpointId: "endpoint-local-ref",
      appId: "app",
      brand: "feishu",
      ownerId: "human",
    },
    sourceAudience: { externalChatId: "chat", chatType: "p2p" },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: f.workspace,
    profileId: "profile",
    profileRevision: 1,
    contractVersion: "contract-v1",
    costApprovalId: "cost-local-ref",
    authorizationVersion: 3,
  });
  assert.equal(claim.assertCurrent(), undefined);
  assert.throws(() => {
    claim.binding.scope.channelId = "private:foreign";
  }, TypeError);
  assert.equal(
    relayModule.claimManagedAuthorityAttachment({
      relay: f.relay,
      attachment,
      service: f.service,
    }),
    claim,
  );
  assert.equal(f.relay.claimManagedAuthorityAttachment, undefined);
  assert.equal((await f.command("snapshot")).submits, 0);
});
test("B attachment claim refuses exact-service mismatches copied proofs and foreign actual relays", async (t) => {
  const f = await fixture(t),
    other = await fixture(t);
  const attachment = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  for (const patch of [
    { relay: { ...f.relay } },
    { relay: other.relay },
    { attachment: {} },
    { attachment: { ...attachment } },
    { service: { ...f.service } },
    { service: other.service },
  ])
    assert.throws(
      () =>
        relayModule.claimManagedAuthorityAttachment({
          relay: f.relay,
          attachment,
          service: f.service,
          ...patch,
        }),
      (e) => e.code === "AUTHORITY_CHANGED",
    );
  assert.equal((await f.command("snapshot")).submits, 0);
  assert.equal((await other.command("snapshot")).submits, 0);
});
test("B attachment claim rejects getter Proxy and extra input without running unknown accessors", async (t) => {
  const f = await fixture(t),
    attachment = await f.relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 1,
    });
  let getters = 0;
  const input = { relay: f.relay, attachment, service: f.service },
    getter = { ...input };
  Object.defineProperty(getter, "service", {
    enumerable: true,
    get() {
      getters++;
      throw Error("PRIVATE");
    },
  });
  for (const bad of [
    getter,
    { ...input, extra: true },
    new Proxy(input, {
      get() {
        getters++;
        throw Error("PRIVATE");
      },
    }),
  ])
    assert.throws(
      () => relayModule.claimManagedAuthorityAttachment(bad),
      (e) => e.code === "AUTHORITY_CHANGED",
    );
  assert.equal(getters, 0);
});
test("B attachment claim module provenance refuses a foreign module even with same original objects", async (t) => {
  const f = await fixture(t),
    attachment = await f.relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 1,
    }),
    foreign = await import(
      "../src/managed-authority-relay.mjs?foreign-B-attachment"
    );
  assert.throws(
    () =>
      foreign.claimManagedAuthorityAttachment({
        relay: f.relay,
        attachment,
        service: f.service,
      }),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
});
test("B attachment identity snapshot never survives retirement or close as current permission", async (t) => {
  const f = await fixture(t),
    attachment = await f.relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 1,
    }),
    input = { relay: f.relay, attachment, service: f.service },
    claim = relayModule.claimManagedAuthorityAttachment(input);
  await f.relay.retire({ attachment, reason: "operator_stop" });
  assert.throws(
    () => claim.assertCurrent(),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
  assert.throws(
    () => relayModule.claimManagedAuthorityAttachment(input),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
  await f.relay.close();
  assert.throws(
    () => claim.assertCurrent.call({}, {}),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
  assert.equal(claim.binding.scope.channelId, "private:chat");
});
test("B attachment claim fences synchronous close callback before publishing a captured handle", async (t) => {
  const f = await fixture(t),
    attachment = await f.relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 1,
    });
  let armed = true;
  f.setVerify(() => {
    if (armed) {
      armed = false;
      void f.relay.close();
    }
  });
  assert.throws(
    () =>
      relayModule.claimManagedAuthorityAttachment({
        relay: f.relay,
        attachment,
        service: f.service,
      }),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
  f.setVerify(() => {});
  await f.relay.close();
  assert.equal(f.child.exitCode, 0);
});
test("B attachment captured current check fences its own close callback after an earlier successful claim", async (t) => {
  const f = await fixture(t),
    attachment = await f.relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 1,
    }),
    claim = relayModule.claimManagedAuthorityAttachment({
      relay: f.relay,
      attachment,
      service: f.service,
    });
  let armed = true;
  f.setVerify(() => {
    if (armed) {
      armed = false;
      void f.relay.close();
    }
  });
  assert.throws(
    () => claim.assertCurrent(),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
  f.setVerify(() => {});
  await f.relay.close();
  assert.equal(f.child.exitCode, 0);
});
test("B attachment claim captures descriptor values before verifier callback mutates caller input", async (t) => {
  const f = await fixture(t),
    attachment = await f.relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 1,
    }),
    input = { relay: f.relay, attachment, service: f.service };
  f.setVerify(() => {
    input.relay = {};
    input.attachment = {};
    input.service = {};
  });
  const claim = relayModule.claimManagedAuthorityAttachment(input);
  f.setVerify(() => {});
  assert.equal(claim.binding.scope.channelId, "private:chat");
  assert.equal(claim.assertCurrent(), undefined);
  assert.throws(
    () => relayModule.claimManagedAuthorityAttachment(input),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
});
test("B attachment claim observes synchronous retirement callback before returning a handle", async (t) => {
  const f = await fixture(t),
    attachment = await f.relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 1,
    });
  let armed = true,
    retiring;
  f.setVerify(() => {
    if (armed) {
      armed = false;
      retiring = f.relay.retire({ attachment, reason: "operator_stop" });
    }
  });
  assert.throws(
    () =>
      relayModule.claimManagedAuthorityAttachment({
        relay: f.relay,
        attachment,
        service: f.service,
      }),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
  f.setVerify(() => {});
  await retiring;
  assert.throws(
    () => f.relay.assertCurrent(attachment),
    (e) => e.code === "AUTHORITY_CHANGED",
  );
});

function forkActivation(f, check = () => {}) {
  const port = processModule.claimContextManagedRouteService(f.service);
  return {
    port,
    open: async () => {
      const attachment = await f.relay.attach({
        approvalProof: f.proof,
        authorizationVersion: 3,
      });
      return port.inspect(
        { relay: f.relay, attachment, activationId: "activation" },
        check,
      );
    },
  };
}
test("B fork producer claims only actual factory service and actual original attachment association", async (t) => {
  const f = await fixture(t);
  assert.equal(
    typeof processModule.claimContextManagedRouteService,
    "function",
  );
  const { port, open } = forkActivation(f),
    packet = await open();
  assert.ok(Object.isFrozen(port));
  assert.ok(Object.isFrozen(packet));
  assert.ok(Object.isFrozen(packet.association));
  assert.throws(
    () => processModule.claimContextManagedRouteService({ ...f.service }),
    (e) => e.code === "context_control_failed",
  );
  const result = await packet.decision;
  assert.equal(result.snapshot.counts.messages, 0);
  assert.deepEqual(await packet.completion, result);
  assert.throws(
    () => port.enrollFresh({ ...packet.association }),
    (e) => e.code === "activation_unconfirmed",
  );
  await assert.rejects(f.service.control("managedRouteInspect", {}));
});
test("B fork producer real default worker keeps auth unavailable despite valid local fixture attachment", async (t) => {
  const f = await fixture(t, { realWorker: true }),
    attachment = await f.relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 3,
    });
  await f.service.control("registerAgent", {
    projectId: "p",
    agentId: "owner",
  });
  await f.service.control("registerChannel", {
    ...f.record.scope,
    kind: "private",
    mainAgentId: "owner",
  });
  const port = processModule.claimContextManagedRouteService(f.service),
    p = port.inspect(
      { relay: f.relay, attachment, activationId: "activation" },
      () => {},
    );
  await p.decision;
  const enrollment = port.enrollFresh(p.association);
  await assert.rejects(
    enrollment.decision,
    (e) => e.code === "policy_unavailable",
  );
  await assert.rejects(
    enrollment.completion,
    (e) => e.code === "policy_unavailable",
  );
  const sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  t.after(() => sql.close());
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});
test("B fork producer rejects foreign owned service association before any private source invocation", async (t) => {
  const f = await fixture(t),
    other = await fixture(t),
    attachment = await f.relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 3,
    });
  const port = processModule.claimContextManagedRouteService(other.service),
    packet = port.inspect(
      { relay: f.relay, attachment, activationId: "activation" },
      () => {},
    );
  await assert.rejects(
    packet.decision,
    (e) => e.code === "authorization_changed",
  );
  await assert.rejects(
    packet.completion,
    (e) => e.code === "authorization_changed",
  );
  assert.equal((await f.command("snapshot")).submits, 0);
  assert.equal((await other.command("snapshot")).submits, 0);
});
test("B fork producer late actual receipt is retained as fact but cannot enable final enrollment", async (t) => {
  const f = await fixture(t);
  await f.command("holdRoute");
  const { port, open } = forkActivation(f),
    packet = await open();
  await waitFor(f, (s) => s.routeQueued === 1);
  const actualNow = performance.now.bind(performance);
  t.mock.method(performance, "now", () => actualNow() + 5001);
  await f.command("releaseRoute");
  await assert.rejects(packet.decision, (e) => e.outcome === "outcome_unknown");
  t.mock.restoreAll();
  assert.equal((await packet.completion).snapshot.counts.messages, 0);
  assert.throws(
    () => port.enrollFresh(packet.association),
    (e) => e.code === "activation_unconfirmed",
  );
  assert.equal((await f.command("snapshot")).submits, 0);
});
test("B fork producer foreign malformed and stale replies cannot settle original packet before exact reply", async (t) => {
  const f = await fixture(t);
  await f.command("holdRoute");
  const { open } = forkActivation(f),
    packet = await open();
  await waitFor(f, (s) => s.routeQueued === 1);
  let settled = false;
  packet.completion.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await f.command("badRoute");
  assert.equal(settled, false);
  await f.command("releaseRoute");
  assert.equal((await packet.decision).snapshot.counts.messages, 0);
  assert.equal(settled, true);
});
test("B fork producer two source packets share one actual fixture thread and never resend duplicates or conflicts", async (t) => {
  const f = await fixture(t),
    { port, open } = forkActivation(f),
    packet = await open();
  await packet.decision;
  await port.enrollFresh(packet.association).decision;
  const source = {
      sourceKey: "source-one",
      body: " first exact ",
      references: [],
    },
    one = port.dispatchPilot(packet.association, source, () => {});
  await one.decision;
  await waitFor(f, (s) => s.submits === 1);
  await f.command("complete");
  assert.equal(
    port.dispatchPilot(packet.association, { ...source }, () => {}),
    one,
  );
  assert.throws(
    () =>
      port.dispatchPilot(
        packet.association,
        { ...source, body: "conflict" },
        () => {},
      ),
    (e) => e.code === "admission_conflict",
  );
  const two = port.dispatchPilot(
    packet.association,
    { sourceKey: "source-two", body: " second exact ", references: [] },
    () => {},
  );
  await two.decision;
  await waitFor(f, (s) => s.submits === 2);
  await f.command("complete");
  assert.throws(
    () =>
      port.dispatchPilot(
        packet.association,
        { sourceKey: "third", body: "third", references: [] },
        () => {},
      ),
    (e) => e.code === "dispatch_budget",
  );
  const sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  t.after(() => sql.close());
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    2,
  );
  assert.equal(
    sql
      .prepare("SELECT count(*) n FROM managed_receipts WHERE kind='contract'")
      .get().n,
    1,
  );
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_results").get().n,
    2,
  );
  assert.equal((await f.command("snapshot")).opens, 1);
});
test("B fork producer refuses missing per-source check before any new canonical invocation", async (t) => {
  const f = await fixture(t),
    { port, open } = forkActivation(f),
    packet = await open();
  await packet.decision;
  await port.enrollFresh(packet.association).decision;
  assert.throws(
    () =>
      port.dispatchPilot(packet.association, {
        sourceKey: "unchecked",
        body: "unchecked",
        references: [],
      }),
    (e) => e.code === "activation_unconfirmed",
  );
  const sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  t.after(() => sql.close());
  assert.equal(sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
});
test("B fork producer shares immutable receipt facts between decision and completion observers", async (t) => {
  const f = await fixture(t),
    { open } = forkActivation(f),
    packet = await open(),
    fact = await packet.completion;
  assert.ok(Object.isFrozen(fact));
  assert.ok(Object.isFrozen(fact.snapshot.counts));
  assert.throws(() => {
    fact.snapshot.counts.messages = 99;
  }, TypeError);
  assert.equal((await packet.decision).snapshot.counts.messages, 0);
});
test("B fork producer original activation deadline cannot restart at final enrollment", async (t) => {
  const f = await fixture(t),
    { port, open } = forkActivation(f),
    packet = await open();
  await packet.decision;
  const actualNow = performance.now.bind(performance);
  t.mock.method(performance, "now", () => actualNow() + 5001);
  assert.throws(
    () => port.enrollFresh(packet.association),
    (e) => e.code === "activation_unconfirmed",
  );
  t.mock.restoreAll();
  assert.throws(
    () => port.enrollFresh(packet.association),
    (e) => e.code === "activation_unconfirmed",
  );
  const sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  t.after(() => sql.close());
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});
test("B fork producer consumes rejected async source guard and cannot retry it with a new callback", async (t) => {
  const f = await fixture(t),
    { port, open } = forkActivation(f),
    packet = await open();
  await packet.decision;
  await port.enrollFresh(packet.association).decision;
  const unhandled = [],
    listener = (e) => unhandled.push(e);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  const source = { sourceKey: "async", body: "fixture", references: [] };
  const sent = port.dispatchPilot(packet.association, source, () =>
    Promise.reject(Error("PRIVATE_FIXTURE")),
  );
  await assert.rejects(
    sent.decision,
    (e) => e.code === "activation_unconfirmed",
  );
  await assert.rejects(
    sent.completion,
    (e) => e.code === "activation_unconfirmed",
  );
  await tick();
  assert.deepEqual(unhandled, []);
  assert.equal(
    port.dispatchPilot(packet.association, source, () => {}),
    sent,
  );
  const sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  t.after(() => sql.close());
  assert.equal(sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
});
test("B fork producer source callback retirement fences captured post and retains only failed original packet", async (t) => {
  const f = await fixture(t),
    { port, open } = forkActivation(f),
    packet = await open();
  await packet.decision;
  await port.enrollFresh(packet.association).decision;
  let retiring;
  const source = { sourceKey: "retired", body: "fixture", references: [] },
    sent = port.dispatchPilot(packet.association, source, () => {
      retiring = f.relay.retireApproval({
        approvalId: "approval",
        reason: "operator_stop",
      });
    });
  await assert.rejects(
    sent.decision,
    (e) => e.code === "authorization_changed",
  );
  await assert.rejects(sent.completion, (e) => e.outcome === "not_submitted");
  await retiring;
  const sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  t.after(() => sql.close());
  assert.equal(sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
  assert.equal(
    port.dispatchPilot(packet.association, source, () => {}),
    sent,
  );
});
test("B fork producer captures source before callback mutations and reentrant duplicates share one packet", async (t) => {
  const f = await fixture(t),
    { port, open } = forkActivation(f),
    packet = await open();
  await packet.decision;
  await port.enrollFresh(packet.association).decision;
  const source = {
    sourceKey: "capture",
    body: " original source ",
    references: [],
  };
  let nested,
    armed = true;
  const sent = port.dispatchPilot(packet.association, source, () => {
    if (armed) {
      armed = false;
      nested = port.dispatchPilot(packet.association, { ...source }, () => {});
      source.body = "foreign";
      source.references.push({});
    }
  });
  assert.equal(nested, sent);
  await sent.decision;
  await waitFor(f, (s) => s.submits === 1);
  const sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  t.after(() => sql.close());
  assert.equal(
    sql.prepare("SELECT body FROM messages").get().body,
    " original source ",
  );
  assert.equal(sql.prepare("SELECT count(*) n FROM messages").get().n, 1);
});
test("B readonly fork lookup recovers deliberately lost committed reply without a second admission or submit", async (t) => {
  const f = await fixture(t),
    { port, open } = forkActivation(f),
    activation = await open();
  await activation.decision;
  await port.enrollFresh(activation.association).decision;
  assert.equal(typeof port.lookupPilotDispatch, "function");
  await f.command("holdDispatchRoute");
  const source = {
      sourceKey: "lost",
      body: " original lost reply ",
      references: [],
    },
    sent = port.dispatchPilot(activation.association, source, () => {});
  await waitFor(f, (s) => s.routeQueued === 1 && s.submits === 1);
  await f.command("loseDispatchReply");
  await assert.rejects(sent.decision, (e) => e.outcome === "outcome_unknown");
  await assert.rejects(sent.completion, (e) => e.outcome === "outcome_unknown");
  assert.equal(typeof port.lookupPilotDispatch, "function");
  const query = port.lookupPilotDispatch(activation.association, "lost"),
    found = await query.decision;
  assert.deepEqual(await query.completion, found);
  const sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  t.after(() => sql.close());
  const row = sql
    .prepare(
      "SELECT id,message,task FROM managed_dispatches WHERE source_key=?",
    )
    .get("lost");
  assert.deepEqual(found, {
    dispatchId: row.id,
    messageId: row.message,
    taskId: row.task,
  });
  assert.deepEqual(Object.keys(found).sort(), [
    "dispatchId",
    "messageId",
    "taskId",
  ]);
  assert.equal(
    port.dispatchPilot(activation.association, source, () => {}),
    sent,
  );
  assert.equal(port.lookupPilotDispatch(activation.association, "lost"), query);
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
  assert.equal((await f.command("snapshot")).submits, 1);
  await f.command("complete");
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_results").get().n,
    1,
  );
});
test("B readonly fork lookup null after rolled-back intent never retries or resets either source slot", async (t) => {
  const f = await fixture(t),
    { port, open } = forkActivation(f),
    activation = await open();
  await activation.decision;
  await port.enrollFresh(activation.association).decision;
  const sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  t.after(() => sql.close());
  sql.exec(
    "CREATE TRIGGER fail_lookup_parent BEFORE INSERT ON managed_send_targets BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  const source = { sourceKey: "rolled-back", body: "fixture", references: [] },
    sent = port.dispatchPilot(activation.association, source, () => {});
  await assert.rejects(sent.decision, (e) => e.code === "store_unavailable");
  await assert.rejects(sent.completion);
  sql.exec("DROP TRIGGER fail_lookup_parent");
  assert.equal(
    await port.lookupPilotDispatch(activation.association, "rolled-back")
      .decision,
    null,
  );
  assert.equal(
    port.dispatchPilot(activation.association, source, () => {}),
    sent,
  );
  assert.throws(
    () => port.lookupPilotDispatch(activation.association, "unretained"),
    (e) => e.code === "activation_unconfirmed",
  );
  assert.throws(
    () => port.lookupPilotDispatch({}, "rolled-back"),
    (e) => e.code === "activation_unconfirmed",
  );
  assert.equal(sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
  assert.equal((await f.command("snapshot")).submits, 0);
  await port.dispatchPilot(
    activation.association,
    { sourceKey: "second", body: "second", references: [] },
    () => {},
  ).decision;
  await waitFor(f, (s) => s.submits === 1);
  assert.throws(
    () =>
      port.dispatchPilot(
        activation.association,
        { sourceKey: "third", body: "third", references: [] },
        () => {},
      ),
    (e) => e.code === "dispatch_budget",
  );
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
});
test("B readonly fork lookup refuses a new query after original authority retirement", async (t) => {
  const f = await fixture(t),
    { port, open } = forkActivation(f),
    activation = await open();
  await activation.decision;
  await port.enrollFresh(activation.association).decision;
  const sent = port.dispatchPilot(
    activation.association,
    { sourceKey: "old", body: "fixture", references: [] },
    () => {},
  );
  await sent.decision;
  await waitFor(f, (s) => s.submits === 1);
  await f.relay.retireApproval({
    approvalId: "approval",
    reason: "operator_stop",
  });
  const query = port.lookupPilotDispatch(activation.association, "old");
  await assert.rejects(
    query.decision,
    (e) => e.code === "authorization_changed",
  );
  await assert.rejects(query.completion, (e) => e.outcome === "not_submitted");
});

test("B readonly fork lookup admitted before retirement keeps late fact without reopening source admission", async (t) => {
  const f = await fixture(t),
    { port, open } = forkActivation(f),
    activation = await open();
  await activation.decision;
  await port.enrollFresh(activation.association).decision;
  const d = await port.dispatchPilot(
    activation.association,
    { sourceKey: "original", body: "fixture", references: [] },
    () => {},
  ).decision;
  await waitFor(f, (s) => s.submits === 1);
  await f.command("holdRoute");
  const query = port.lookupPilotDispatch(activation.association, "original");
  await waitFor(f, (s) => s.routeQueued === 1);
  await f.relay.retireApproval({
    approvalId: "approval",
    reason: "operator_stop",
  });
  await f.command("releaseRoute");
  await assert.rejects(query.decision, (e) => e.outcome === "outcome_unknown");
  assert.deepEqual(await query.completion, {
    dispatchId: d.dispatchId,
    messageId: d.messageId,
    taskId: d.taskId,
  });
  const newer = port.dispatchPilot(
    activation.association,
    { sourceKey: "newer", body: "newer", references: [] },
    () => {},
  );
  await assert.rejects(
    newer.decision,
    (e) => e.code === "authorization_changed",
  );
  await assert.rejects(newer.completion, (e) => e.outcome === "not_submitted");
  const sql = new DatabaseSync(join(f.base, "synthetic.sqlite"));
  t.after(() => sql.close());
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
  assert.equal((await f.command("snapshot")).submits, 1);
});

test('B passive attachment Store association requires the exact original Store and original service',async t=>{
  const f=await fixture(t),attachment=await f.relay.attach({approvalProof:f.proof,authorizationVersion:1});
  assert.equal(typeof relayModule.assertManagedAuthorityAttachmentStore,'function');
  const check=patch=>relayModule.assertManagedAuthorityAttachmentStore({relay:f.relay,attachment,service:f.service,store:f.store,...patch});
  assert.equal(check(),undefined);
  const foreign=new Store(join(f.base,'equal-foreign.json'));await foreign.load();
  const snapshot=f.store.snapshot();await foreign.transact(s=>{for(const k of Object.keys(s))delete s[k];Object.assign(s,snapshot);});
  assert.deepEqual(foreign.snapshot(),f.store.snapshot());
  for(const patch of [{store:foreign},{store:{...f.store}},{relay:{...f.relay}},{attachment:{}},{service:{...f.service}}])assert.throws(()=>check(patch),{code:'AUTHORITY_CHANGED'});
  const other=await import('../src/managed-authority-relay.mjs?foreign-store-assertion');
  assert.throws(()=>other.assertManagedAuthorityAttachmentStore({relay:f.relay,attachment,service:f.service,store:f.store}),{code:'AUTHORITY_CHANGED'});
  await f.relay.retire({attachment,reason:'operator_stop'});assert.throws(()=>check(),{code:'AUTHORITY_CHANGED'});
});
test('B attachment Store assertion is descriptor-safe and does not read Store or invoke current verifiers',async t=>{
  const f=await fixture(t),attachment=await f.relay.attach({approvalProof:f.proof,authorizationVersion:1});
  assert.equal(typeof relayModule.assertManagedAuthorityAttachmentStore,'function');
  let reads=0;const input={relay:f.relay,attachment,service:f.service,store:f.store};
  const snapshot=f.store.snapshot;f.store.snapshot=()=>{reads++;throw Error('must remain passive');};
  f.setVerify(()=>{reads++;throw Error('must remain passive');});
  try{
    assert.equal(relayModule.assertManagedAuthorityAttachmentStore(input),undefined);
    for(const key of Object.keys(input)){
      const bad={...input};Object.defineProperty(bad,key,{get(){reads++;throw Error('getter must not run');},enumerable:true});
      assert.throws(()=>relayModule.assertManagedAuthorityAttachmentStore(bad),{code:'AUTHORITY_CHANGED'});
    }
    assert.throws(()=>relayModule.assertManagedAuthorityAttachmentStore(new Proxy(input,{get(){reads++;throw Error('proxy');}})),{code:'AUTHORITY_CHANGED'});
    assert.equal(reads,0);
  }finally{f.store.snapshot=snapshot;f.setVerify(()=>{});}
});

for (const outcome of ["success", "failure"])
  test(`explicit retirement ${outcome} persistence remains owned through relay close after ACK`, async (t) => {
    let armed = false,
      enteredResolve,
      releaseResolve;
    const entered = new Promise((r) => {
      enteredResolve = r;
    });
    const release = new Promise((r) => {
      releaseResolve = r;
    });
    const f = await fixture(t, {
      ...(outcome === "failure" ? { closeFailure: "DURABILITY_UNKNOWN" } : {}),
      writeGate: {
        runWrite(fn) {
          if (!armed) return fn();
          armed = false;
          enteredResolve();
          return release.then(() => {
            if (outcome === "failure")
              throw Error("synthetic retirement persistence failure");
            return fn();
          });
        },
      },
    });
    const attachment = await f.relay.attach({
      approvalProof: f.proof,
      authorizationVersion: 1,
    });
    armed = true;
    const retiring = f.relay.retire({ attachment, reason: "operator_stop" });
    void retiring.catch(() => {});
    let closing,
      settled = false;
    try {
      await entered; // Core persistence can start only AFTER the actual retirement ACK.
      closing = f.relay.close();
      void closing.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      // Actual child closure is insufficient while this parent Store job is held.
      await f.service.close();
      await claimContextAuthorityService(f.service).physical;
      for (let i = 0; i < 12; i++) await Promise.resolve();
      assert.equal(
        settled,
        false,
        "child physical close must not release pending retirement persistence",
      );
    } finally {
      releaseResolve();
      await retiring.catch(() => {});
      await closing?.catch(() => {});
    }
    if (outcome === "failure") {
      await assert.rejects(retiring, { code: "DURABILITY_UNKNOWN" });
      await assert.rejects(closing, { code: "DURABILITY_UNKNOWN" });
      assert.equal(f.store.snapshot().managedAuthorityFence, undefined);
    } else {
      await closing;
      assert.deepEqual(f.store.snapshot().managedAuthorityFence, {
        blockedProjectIds: ["p"],
        allBlocked: false,
      });
      const disk = JSON.parse(await readFile(f.store.file, "utf8"));
      assert.deepEqual(disk.managedAuthorityFence, {
        blockedProjectIds: ["p"],
        allBlocked: false,
      });
    }
  });

test("relay close refuses a new explicit retirement write after closure", async (t) => {
  let writes = 0;
  const f = await fixture(t, {
    writeGate: {
      runWrite(fn) {
        writes++;
        return fn();
      },
    },
  });
  const attachment = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  await f.relay.close();
  const before = writes;
  await assert.rejects(
    f.relay.retire({ attachment, reason: "operator_stop" }),
    { code: "AUTHORITY_CHANGED" },
  );
  assert.equal(writes, before);
  assert.equal(f.store.snapshot().managedAuthorityFence, undefined);
});

test("explicit retirement is registered before reentrant close and close keeps one join", async (t) => {
  let closing, duplicate;
  const f = await fixture(t, {
    onRetire(relay) {
      closing = relay.close();
      duplicate = relay.close();
    },
  });
  const attachment = await f.relay.attach({
    approvalProof: f.proof,
    authorizationVersion: 1,
  });
  const retiring = f.relay.retire({ attachment, reason: "operator_stop" });
  assert.ok(
    closing,
    "actual A1 retirement callback reentered close synchronously",
  );
  assert.equal(closing, duplicate);
  await closing;
  await retiring;
  const disk = JSON.parse(await readFile(f.store.file, "utf8"));
  assert.deepEqual(disk.managedAuthorityFence, {
    blockedProjectIds: ["p"],
    allBlocked: false,
  });
  assert.equal(f.child.exitCode, 0);
});

test("original outbound lineage stores late admission fact before publishing completion", async (t) => {
  const f = await fixture(t);
  const { port, open } = forkActivation(f),
    activation = await open();
  await activation.decision;
  await port.enrollFresh(activation.association).decision;
  await f.command("holdRoute");
  const sourceKey = " " + "界".repeat(170) + " ",
    args = {
      service: f.service,
      routeAssociation: activation.association,
      sourceKey,
    };
  const promiseIds = new WeakMap();
  let completionId, observedAtResolution, readAtResolution;
  const hook = createHook({
    init(id, type, _, resource) {
      if (type === "PROMISE") promiseIds.set(resource, id);
    },
    promiseResolve(id) {
      if (id === completionId && readAtResolution)
        observedAtResolution = readAtResolution();
    },
  }).enable();
  t.after(() => hook.disable());
  const flight = port.dispatchPilot(
    activation.association,
    { sourceKey, body: "fixture", references: [] },
    () => {},
  );
  completionId = promiseIds.get(flight.completion);
  assert.equal(typeof completionId, "number");
  await waitFor(f, (s) => s.routeQueued === 1);
  assert.equal(
    typeof processModule.claimContextManagedOutboundSource,
    "function",
  );
  const source = processModule.claimContextManagedOutboundSource(args);
  const read = () =>
    processModule.readContextManagedOutboundSource({
      service: f.service,
      source,
    });
  readAtResolution = read;
  assert.equal(read().state, "pending");
  assert.equal(read().sourceKey, sourceKey);
  for (const invalid of [
    sourceKey.trim(),
    "",
    " ",
    "\tkey",
    "key\u0085",
    "\uD800",
    "界".repeat(171),
  ])
    assert.throws(
      () =>
        processModule.claimContextManagedOutboundSource({
          ...args,
          sourceKey: invalid,
        }),
      { code: "activation_unconfirmed" },
    );

  assert.equal(read().binding.scope.channelId, "private:chat");
  assert.equal(read().activationId, "activation");
  assert.deepEqual(Object.keys(source), []);
  assert.throws(() =>
    processModule.readContextManagedOutboundSource({
      service: f.service,
      source: {},
    }),
  );
  assert.throws(() =>
    processModule.claimContextManagedOutboundSource({
      ...args,
      service: { ...f.service },
    }),
  );
  assert.throws(() =>
    processModule.claimContextManagedOutboundSource({
      ...args,
      routeAssociation: {},
    }),
  );
  let readGetter = false;
  const bad = { ...args };
  Object.defineProperty(bad, "sourceKey", {
    get() {
      readGetter = true;
      return sourceKey;
    },
  });
  assert.throws(() => processModule.claimContextManagedOutboundSource(bad));
  assert.equal(readGetter, false);

  const actualNow = performance.now.bind(performance);
  const clock = t.mock.method(performance, "now", () => actualNow() + 5001);
  try {
    const checkedCompletion = flight.completion.then((mapping) => {
      const fact = read();
      assert.equal(fact.state, "admitted");
      assert.equal(fact.admission.dispatchId, mapping.dispatchId);
      assert.equal(fact.admission.messageId, mapping.messageId);
      assert.equal(fact.admission.taskId, mapping.taskId);
    });
    await f.command("releaseRoute");
    await assert.rejects(flight.decision, { outcome: "outcome_unknown" });
    await checkedCompletion;
    assert.equal(observedAtResolution?.state, "admitted");
    assert.equal(observedAtResolution.admission, await flight.completion);
  } finally {
    clock.mock.restore();
  }
  await f.relay.retireApproval({
    approvalId: "approval",
    reason: "operator_stop",
  });
  assert.throws(() => processModule.claimContextManagedOutboundSource(args), {
    code: "authorization_changed",
  });
  assert.equal(read().state, "admitted");
});

test("original outbound lineage preserves unknown when the admitted fork receipt is lost", async (t) => {
  const f = await fixture(t);
  const { port, open } = forkActivation(f),
    activation = await open();
  await activation.decision;
  await port.enrollFresh(activation.association).decision;
  await f.command("holdDispatchRoute");
  const sourceKey = "outbound-response-lost";
  const args = {
    service: f.service,
    routeAssociation: activation.association,
    sourceKey,
  };
  const flight = port.dispatchPilot(
    activation.association,
    { sourceKey, body: "fixture", references: [] },
    () => {},
  );
  await waitFor(f, (s) => s.routeQueued === 1 && s.submits === 1);
  const source = processModule.claimContextManagedOutboundSource(args);
  await f.command("loseDispatchReply");
  await assert.rejects(flight.decision, { outcome: "outcome_unknown" });
  await assert.rejects(flight.completion, { outcome: "outcome_unknown" });
  const readArgs = { service: f.service, source };
  assert.equal(
    processModule.readContextManagedOutboundSource(readArgs).state,
    "outcome_unknown",
  );
  assert.throws(() => processModule.claimContextManagedOutboundSource(args), {
    outcome: "outcome_unknown",
  });
  const lookup = await port.lookupPilotDispatch(
    activation.association,
    sourceKey,
  ).decision;
  assert.ok(lookup.dispatchId);
  assert.equal(
    processModule.readContextManagedOutboundSource(readArgs).admission,
    null,
  );
  assert.throws(() => processModule.claimContextManagedOutboundSource(args), {
    outcome: "outcome_unknown",
  });
  const foreign = await import(
    "../src/context-process.mjs?outbound-source-foreign"
  );
  assert.throws(() => foreign.readContextManagedOutboundSource(readArgs));
  await f.command("complete");
  assert.equal((await f.command("snapshot")).submits, 1);
});
