import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import {
  acquirePluginOwner,
  retainOwnerForCompletion,
  assertOwnerCompletionRetained,
} from "../src/plugin-owner.mjs";
const unavailable = { code: "owner_completion_unavailable" };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise(
        (_, reject) =>
          (timer = setTimeout(() => reject(Error("test deadline")), 4000)),
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const turn = () => new Promise((r) => setImmediate(r));
const hooks = () => ({
  stopAdmission() {},
  async drainOwnedWork() {},
  async stopWsAndConfirm() {},
  async persistFinalFacts() {},
  async sealAndDrain() {},
  assertReleaseReady() {},
});
async function fixture(t, onVerify = () => {}) {
  const base = await mkdtemp(join(tmpdir(), "owner-completion-"));
  t.after(() => rm(base, { force: true, recursive: true }));
  const namespace = join(base, "namespace"),
    actual = join(base, "actual"),
    platform = {},
    migration = {};
  const r = createOwnerDomainResolver({
    verifyPlatformEvidence: (p) => {
      onVerify();
      return p === platform;
    },
    verifyMigrationEvidence: (p) => p === migration,
  });
  const domain = await r.resolveOwnerDomain({
    namespaceOwnerRoot: namespace,
    stateDirectory: actual,
  });
  const qualification = r.qualifyOwnerDomain({
    domain,
    platformEvidence: platform,
    migrationEvidence: migration,
  });
  return {
    namespace,
    actual,
    domain,
    acquire: (shutdown = hooks()) =>
      acquirePluginOwner({ domain, qualification, shutdown }),
  };
}
async function child(t, f, kind, extra = {}) {
  const p = fork(
    new URL("fixtures/plugin-owner-peer.mjs", import.meta.url),
    [],
    { env: {}, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  const exited = deferred(),
    messages = [],
    waiters = [];
  let bytes = 0;
  p.once("exit", (code, signal) => {
    exited.resolve({ code, signal });
    for (const w of waiters.splice(0))
      w.reject(Error("peer exited before response"));
  });
  p.on("error", (e) => {
    for (const w of waiters.splice(0)) w.reject(e);
  });
  p.on("message", (m) => {
    if (JSON.stringify(m).length > 1024 || messages.length >= 64)
      throw Error("fixture frame bound");
    const w = waiters.shift();
    if (w) w.resolve(m);
    else messages.push(m);
  });
  for (const stream of [p.stdout, p.stderr])
    stream.on("data", (b) => {
      bytes += b.length;
      if (bytes > 16384) p.kill("SIGKILL");
    });
  const next = () =>
    bounded(
      messages.length
        ? Promise.resolve(messages.shift())
        : new Promise((resolve, reject) => waiters.push({ resolve, reject })),
    );
  const send = (command) => p.send({ command });
  t.after(async () => {
    if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
    await bounded(exited.promise);
  });
  p.send({
    namespace: f.namespace,
    actual: f.actual,
    completionKind: kind,
    capture: true,
    ...extra,
  });
  assert.equal((await next()).type, "ready");
  send("acquire");
  assert.equal((await next()).status, "owned");
  return { p, send, next, exited: exited.promise };
}
test("active opaque pin admits before fake commit and survives normal drain until durable barrier", async (t) => {
  const f = await fixture(t),
    commit = deferred(),
    order = [],
    shutdown = hooks();
  // These are explicit fake commit/WS ports, not real credential durability.
  shutdown.stopAdmission = () => {
    order.push("stop");
  };
  shutdown.drainOwnedWork = async () => {
    order.push("work");
  };
  shutdown.sealAndDrain = async () => {
    order.push("seal");
  };
  const owner = await f.acquire(shutdown),
    pin = retainOwnerForCompletion(owner, commit.promise);
  t.after(async () => {
    commit.resolve();
    await owner.close();
  });
  assert.equal(Object.isFrozen(pin), true);
  assert.deepEqual(Object.keys(pin), []);
  assertOwnerCompletionRetained(pin);
  const closing = owner.close();
  assert.equal(order[0], "stop");
  assert.equal(owner.close(), closing);
  await turn();
  assertOwnerCompletionRetained(pin);
  assert.equal(order.includes("seal"), false);
  assert.throws(() => owner.assertActive(), { code: "owner_not_active" });
  assert.throws(() => retainOwnerForCompletion(owner, new Promise(() => {})), {
    code: "owner_not_active",
  });
  await assert.rejects(f.acquire(), { code: "owner_busy" });
  commit.resolve();
  await bounded(closing);
  assert.deepEqual(order, ["stop", "work", "seal"]);
  assert.throws(() => assertOwnerCompletionRetained(pin), unavailable);
  const successor = await f.acquire();
  await successor.close();
});
test("all admitted pins must succeed before seal, and settled pins cannot authorize metadata", async (t) => {
  const f = await fixture(t),
    a = deferred(),
    b = deferred();
  let sealed = false;
  const shutdown = hooks();
  shutdown.sealAndDrain = async () => {
    sealed = true;
  };
  const owner = await f.acquire(shutdown),
    first = retainOwnerForCompletion(owner, a.promise),
    second = retainOwnerForCompletion(owner, b.promise);
  t.after(async () => {
    a.resolve();
    b.resolve();
    await owner.close();
  });
  const closing = owner.close();
  a.resolve();
  await turn();
  assert.throws(() => assertOwnerCompletionRetained(first), unavailable);
  assertOwnerCompletionRetained(second);
  assert.equal(sealed, false);
  b.resolve();
  await bounded(closing);
  assert.equal(sealed, true);
});
test("pin is exact module/owner provenance, never a copy or another owner override", async (t) => {
  const f = await fixture(t),
    g = await fixture(t),
    a = deferred(),
    b = deferred();
  const owner = await f.acquire(),
    other = await g.acquire();
  const pin = retainOwnerForCompletion(owner, a.promise),
    otherPin = retainOwnerForCompletion(other, b.promise);
  t.after(async () => {
    a.resolve();
    b.resolve();
    await Promise.all([owner.close(), other.close()]);
  });
  for (const fake of [
    {},
    { ...pin },
    { owner: other, pin },
    JSON.parse(JSON.stringify(pin)),
  ])
    assert.throws(() => assertOwnerCompletionRetained(fake), unavailable);
  assert.throws(
    () => retainOwnerForCompletion({ ...owner }, a.promise),
    unavailable,
  );
  const foreign = await import("../src/plugin-owner.mjs?completion-foreign");
  assert.throws(() => foreign.assertOwnerCompletionRetained(pin), unavailable);
  assert.throws(
    () => foreign.retainOwnerForCompletion(owner, a.promise),
    unavailable,
  );
  a.resolve();
  await turn();
  assert.throws(() => assertOwnerCompletionRetained(pin), unavailable);
  assertOwnerCompletionRetained(otherPin);
});
for (const action of ["beginDrain", "close"])
  test(`qualification ${action} reentry cannot admit a completion pin`, async (t) => {
    let onCheck = () => {};
    const f = await fixture(t, () => onCheck()),
      done = deferred();
    const owner = await f.acquire();
    t.after(() => owner.close());
    onCheck = () => {
      owner[action]();
    };
    assert.throws(() => retainOwnerForCompletion(owner, done.promise), {
      code: "owner_not_active",
    });
    done.resolve();
    onCheck = () => {};
    await owner.close();
  });
test("seal/release stages never admit new pins or accept settled proof", async (t) => {
  const f = await fixture(t),
    commit = deferred(),
    shutdown = hooks();
  let owner, pin;
  shutdown.sealAndDrain = async () => {
    assert.throws(
      () => retainOwnerForCompletion(owner, new Promise(() => {})),
      { code: "owner_not_active" },
    );
    assert.throws(() => assertOwnerCompletionRetained(pin), unavailable);
  };
  owner = await f.acquire(shutdown);
  pin = retainOwnerForCompletion(owner, commit.promise);
  commit.resolve();
  await owner.close();
  assert.throws(() => retainOwnerForCompletion(owner, Promise.resolve()), {
    code: "owner_not_active",
  });
  assert.throws(() => assertOwnerCompletionRetained(pin), unavailable);
});
for (const kind of [
  "reject",
  "unknown",
  "never",
  "invalid",
  "getter-throw",
  "native-getter-reject",
  "then-getter-drain",
  "then-close",
  "sync-resolve",
])
  test(`child ${kind} completion retains owner safely until actual process death`, async (t) => {
    const f = await fixture(t),
      peer = await child(t, f, kind);
    peer.send("retain");
    const registered = await peer.next();
    assert.equal(
      registered.type,
      [
        "invalid",
        "getter-throw",
        "then-getter-drain",
        "then-close",
        "sync-resolve",
      ].includes(kind)
        ? "pin_refused"
        : "pin_retained",
    );
    peer.send("assert-retention");
    const state = await peer.next();
    assert.equal(state.type, kind === "never" ? "pin_valid" : "pin_invalid");
    peer.send("assert");
    assert.equal(
      (await peer.next()).type,
      kind === "never" ? "active" : "inactive",
    );
    peer.send("begin-close");
    assert.equal((await peer.next()).type, "close_started");
    if (kind !== "never")
      assert.equal((await peer.next()).type, "close_failed");
    await assert.rejects(f.acquire(), { code: "owner_busy" });
    peer.p.kill("SIGKILL");
    assert.equal((await bounded(peer.exited)).signal, "SIGKILL");
    const successor = await f.acquire();
    await successor.close();
  });
for (const command of ["error", "loss-before-event"])
  test(`${command} cannot attest held ownership even with an admitted pending pin`, async (t) => {
    const f = await fixture(t),
      peer = await child(t, f, "never");
    peer.send("retain");
    assert.equal((await peer.next()).type, "pin_retained");
    peer.send(command);
    assert.equal(
      (await peer.next()).type,
      command === "error" ? "injected" : "pin_invalid_before_close",
    );
    peer.send("assert-retention");
    assert.equal((await peer.next()).type, "pin_invalid");
    peer.send("begin-close");
    assert.equal((await peer.next()).type, "close_started");
    assert.equal((await peer.next()).type, "close_failed");
  });

test("deferred custom thenable pin can finish its fake commit in normal drain", async (t) => {
  const f = await fixture(t),
    commit = deferred(),
    owner = await f.acquire();
  const pin = retainOwnerForCompletion(owner, {
    then(resolve, reject) {
      return commit.promise.then(resolve, reject);
    },
  });
  t.after(async () => {
    commit.resolve();
    await owner.close();
  });
  const closing = owner.close();
  await turn();
  assertOwnerCompletionRetained(pin);
  commit.resolve();
  await bounded(closing);
  assert.throws(() => assertOwnerCompletionRetained(pin), unavailable);
});

test("loss detected during close keeps the public cleanup-unconfirmed refusal", async (t) => {
  const f = await fixture(t),
    peer = await child(t, f, "loss-in-drain");
  peer.send("retain");
  assert.equal((await peer.next()).type, "pin_retained");
  peer.send("begin-close");
  assert.equal((await peer.next()).type, "close_started");
  assert.deepEqual(await peer.next(), {
    type: "close_failed",
    code: "owner_cleanup_unconfirmed",
  });
});

test("failed owned-work drain is not normal draining for an admitted pin", async (t) => {
  const f = await fixture(t),
    peer = await child(t, f, "never", { failHook: "drainOwnedWork" });
  peer.send("retain");
  assert.equal((await peer.next()).type, "pin_retained");
  peer.send("begin-close");
  assert.equal((await peer.next()).type, "close_started");
  assert.equal((await peer.next()).type, "close_failed");
  peer.send("assert-retention");
  assert.equal((await peer.next()).type, "pin_invalid");
  await assert.rejects(f.acquire(), { code: "owner_busy" });
});
