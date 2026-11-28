import test from "node:test";
import assert from "node:assert/strict";
import * as module from "../src/runtime.mjs";
import { fixture, deferred } from "./fixtures/credential-boundary.mjs";
import { fixture as atomicFixture } from "./fixtures/plugin-atomic-fixture.mjs";

const unavailable = { code: "transport_attempt_unavailable" };
const identity = (runtime, attempt) =>
  module.runtimeWsAttemptIdentity({ runtime, attempt });
const current = (runtime, attempt) =>
  module.assertRuntimeWsAttemptCurrent({ runtime, attempt });
async function setup(t, { publishConnection, connectResult, closeResult, transport } = {}) {
  assert.equal(typeof module.runtimeWsAttemptIdentity, "function");
  assert.equal(typeof module.assertRuntimeWsAttemptCurrent, "function");
  const f = await fixture(null),
    releases = [];
  t.after(async () => {
    for (const release of releases) release.resolve();
    snapshotFails = false;
    await f.cleanup();
  });
  const callbacks = [],
    events = [],
    pending = new Set();
  let readBarrier,
    factoryBarrier,
    connectBarrier,
    closeBarrier,
    snapshotFails = false;
  const snapshot = f.store.snapshot.bind(f.store);
  f.store.snapshot = () => {
    if (snapshotFails) throw new Error("FAKE private snapshot failure");
    return snapshot();
  };
  await f.store.transact((s) => {
    s.projects[0].introductionEstablished = true;
    s.deliveries.push({
      id: "past",
      projectId: "p",
      kind: "bootstrap",
      status: "turn_started",
      createdAt: 1,
      text: "FAKE",
    });
  });
  const runtime = new module.Runtime({
    store: f.store,
    secrets: {
      async get(key) {
        events.push(["get", key]);
        if (key === "app:p" && readBarrier) {
          const b = readBarrier;
          readBarrier = null;
          b.entered.resolve();
          await b.release.promise;
        }
        return f.values.get(key) ?? null;
      },
      async set(key, value) {
        f.values.set(key, value);
      },
    },
    orca: {
      async send() {
        events.push(["agent"]);
        return { status: "turn_started" };
      },
    },
    native: null,
    async connectionFactory(c) {
      callbacks.push(c);
      events.push(["factory"]);
      if (factoryBarrier) {
        const b = factoryBarrier;
        factoryBarrier = null;
        b.entered.resolve();
        await b.release.promise;
      }
      return {
        async connect() {
          events.push(["connect", c.attempt]);
          if (connectBarrier) {
            const b = connectBarrier;
            connectBarrier = null;
            b.entered.resolve();
            await b.release.promise;
          }
          return connectResult?.(c);
        },
        async close() {
          events.push(["close", c.attempt]);
          if (closeBarrier) {
            const b = closeBarrier;
            closeBarrier = null;
            b.entered.resolve();
            await b.release.promise;
          }
          return closeResult?.(c);
        },
        async sendText() {
          events.push(["text"]);
          return { messageId: "FAKE" };
        },
        ...transport?.(c),
      };
    },
  });
  runtime.endpoint = "http://127.0.0.1:1";
  function run(fn) {
    f.owner.assertActive();
    const promise = Promise.resolve(fn());
    pending.add(promise);
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    );
    return promise;
  }
  const control = module.attachRuntimeOwnership(runtime, {
    ...(publishConnection && { connectionFactory: runtime.connectionFactory, publishConnection }),
    assertAdmission: () => f.owner.assertActive(),
    run,
    receipt: (fn) => fn(),
    write: run,
    close: () => f.owner.close(),
  });
  f.shutdown.stopAdmission = () => control.stop();
  const originalDrain = f.shutdown.drainOwnedWork;
  f.shutdown.drainOwnedWork = async () => {
    await Promise.all([...pending].map((p) => p.catch(() => {})));
    await control.drain();
    await originalDrain();
  };
  const barrier = () => {
    const release = deferred();
    releases.push(release);
    return { entered: deferred(), release };
  };
  return {
    ...f,
    runtime,
    callbacks,
    events,
    snapshot,
    holdSet() {
      const b = barrier(),
        original = runtime.secrets.set;
      runtime.secrets.set = async (key, value) => {
        runtime.secrets.set = original;
        b.entered.resolve();
        await b.release.promise;
        return original(key, value);
      };
      return b;
    },
    holdRead() {
      return (readBarrier = barrier());
    },
    holdFactory() {
      return (factoryBarrier = barrier());
    },
    holdClose() {
      return (closeBarrier = barrier());
    },
    holdConnect() {
      return (connectBarrier = barrier());
    },
    failSnapshot(value) {
      snapshotFails = value;
    },
  };
}
const noFactory = (f) => assert.equal(f.callbacks.length, 0);

test("ready slot publication follows the actual connected commit and refuses a retired exact slot", async (t) => {
  let f, checkSlot, published = 0;
  f = await setup(t, {
    publishConnection(connection, attempt, assertPublished, assertSlot) {
      assertPublished();
      assert.equal(f.snapshot().projects[0].connectionStatus, "connected");
      assert.equal(f.snapshot().projects[0].componentHealth.transport.generation, 1);
      assert.equal(attempt, f.callbacks[0].attempt);
      assert.equal(connection, f.runtime.connections.get("p"));
      published++;
      checkSlot = assertSlot;
    },
  });
  await f.runtime.connect("p");
  assert.equal(published, 1);
  checkSlot();
  const paused = f.runtime.setStatus("p", "paused");
  assert.throws(checkSlot, unavailable);
  await paused;
});

test("automatic recheck repairs a disposed startup timeout once without changing delivery receipts", async (t) => {
  const attempts = [];
  const f = await setup(t, {
    publishConnection() {},
    transport: () => ({ getHealthSnapshot: () => ({ state: "connected", capability: "available" }) }),
    connectResult(c) {
      attempts.push(c.attempt);
      if (attempts.length === 1)
        throw Object.assign(new Error(), { connectionFault: "WS_START_TIMEOUT" });
    },
  });
  await assert.rejects(f.runtime.connect("p"), { connectionFault: "WS_START_TIMEOUT" });
  assert.equal(f.runtime.project("p").componentHealth.transport.fault.code, "WS_START_TIMEOUT");
  await f.store.transact((s) => {
    s.projects[0].introductionEstablished = false;
    s.messages.push({ id: "old-send", projectId: "p", direction: "outbound", status: "uncertain" });
    s.messages.push({ id: "old-receipt", projectId: "p", direction: "outbound", status: "sent", feishuId: "original-id" });
    s.messages.push({ id: "queued-send", projectId: "p", direction: "outbound", status: "queued" });
  });
  const before = f.snapshot();
  const barrier = f.holdConnect();
  const recovery = f.runtime.recheckTransport();
  await barrier.entered.promise;
  const duplicate = f.runtime.recheckTransport();
  barrier.release.resolve();
  await Promise.all([recovery, duplicate]);
  const after = f.snapshot();
  assert.equal(f.runtime.project("p").connectionStatus, "connected");
  assert.equal(after.projects[0].componentHealth.transport.generation, 2);
  assert.deepEqual(after.messages, before.messages);
  assert.deepEqual(after.deliveries, before.deliveries);
  assert.equal(after.projects[0].introductionEstablished, false);
  assert.deepEqual(f.events.filter(([kind]) => ["connect", "close", "text", "agent"].includes(kind)), [
    ["connect", attempts[0]], ["close", attempts[0]], ["connect", attempts[1]],
  ]);
});

test("recheck after a sleep-like gap leaves an SDK retry in charge and only replaces a terminal generation", async (t) => {
  const samples = [];
  let now = 1_000_000;
  const f = await setup(t, {
    publishConnection() {},
    transport() {
      const sample = { state: "connected", sdkState: "connected", capability: "available", faultCode: null };
      samples.push(sample);
      return {
        getHealthSnapshot: () => ({ ...sample }),
        async refreshHealth() { return { ...sample }; },
      };
    },
  });
  f.runtime.clock = () => now;
  await f.runtime.connect("p");
  await f.runtime.recheckTransport();
  // The cached transition missed the drop while the process was asleep.
  Object.assign(samples[0], { state: "reconnecting", sdkState: "reconnecting", nextConnectTime: now + 1 });
  now += 700_000;
  await f.runtime.recheckTransport();
  assert.equal(f.callbacks.length, 1, "an overdue schedule is still SDK-owned");
  Object.assign(samples[0], { state: "blocked", faultCode: "sdk_failed" });
  const old = f.callbacks[0].attempt;
  await f.runtime.recheckTransport();
  const next = f.callbacks[1].attempt;
  assert.equal(f.runtime.project("p").connectionStatus, "connected");
  assert.deepEqual(f.events.filter(([kind]) => kind === "connect" || kind === "close"), [
    ["connect", old], ["close", old], ["connect", next],
  ]);
  assert.throws(() => current(f.runtime, old), unavailable);
  Object.assign(samples[1], { state: "blocked", faultCode: "sdk_failed" });
  now += 90_000;
  await f.runtime.recheckTransport();
  assert.equal(f.callbacks.length, 2, "a second failure before verified stability stays blocked");
});

test("a slot disposed by the host's callback deadline is replaced like a terminal sdk fault, in generation, bounded, and a callback failure is never a replacement", async (t) => {
  const samples = [];
  let now = 1_000_000;
  const f = await setup(t, {
    publishConnection() {},
    transport() {
      const sample = { state: "connected", sdkState: "connected", capability: "available", faultCode: null };
      samples.push(sample);
      return {
        getHealthSnapshot: () => ({ ...sample }),
        async refreshHealth() { return { ...sample }; },
      };
    },
  });
  f.runtime.clock = () => now;
  await f.runtime.connect("p");
  // The host fenced itself on its callback deadline and disposed its worker:
  // nothing acknowledges such a callback and no reply leaves through it, so
  // the periodic check owns the replacement, exactly as for sdk_failed.
  Object.assign(samples[0], { state: "blocked", faultCode: "callback_timeout" });
  const old = f.callbacks[0].attempt;
  now += 60_000;
  await f.runtime.recheckTransport();
  assert.equal(f.callbacks.length, 2, "the disposed slot is replaced");
  assert.equal(f.runtime.project("p").connectionStatus, "connected");
  assert.throws(() => current(f.runtime, old), unavailable);
  // A callback that merely failed is a live callback's business, never a
  // replacement: the slot keeps serving.
  Object.assign(samples[1], { state: "blocked", faultCode: "callback_failed" });
  now += 60_000;
  await f.runtime.recheckTransport();
  assert.equal(f.callbacks.length, 2, "a callback_failed slot is never replaced");
  // Bounded: three starts per window, then the check stops replacing.
  const clearStability = async () => {
    now += 60_000;
    await f.runtime.recheckTransport();
    now += 60_000;
    await f.runtime.recheckTransport();
  };
  // The spent probe only clears through a stable connected window, so the
  // slot the first replacement left — the one this test kept flipping —
  // returns to health before the bound is exercised.
  Object.assign(samples[1], { state: "connected", sdkState: "connected", faultCode: null });
  await clearStability();
  Object.assign(samples[1], { state: "blocked", faultCode: "callback_timeout" });
  now += 60_000;
  await f.runtime.recheckTransport();
  assert.equal(f.callbacks.length, 3, "second replacement within the window");
  await clearStability();
  Object.assign(samples[2], { state: "blocked", faultCode: "callback_timeout" });
  now += 60_000;
  await f.runtime.recheckTransport();
  assert.equal(f.callbacks.length, 4, "third replacement within the window");
  await clearStability();
  Object.assign(samples[3], { state: "blocked", faultCode: "callback_timeout" });
  now += 60_000;
  await f.runtime.recheckTransport();
  assert.equal(f.callbacks.length, 4, "the probe cap holds: no fourth start");
});

test("startup timeout with unconfirmed disposal cannot start a successor", async (t) => {
  const f = await setup(t, {
    publishConnection() {},
    connectResult() {
      throw Object.assign(new Error(), { connectionFault: "WS_START_TIMEOUT" });
    },
    closeResult() { throw new Error("no physical stop receipt"); },
  });
  await assert.rejects(f.runtime.connect("p"), { connectionFault: "WS_START_TIMEOUT" });
  assert.equal(f.runtime.project("p").componentHealth.transport.fault.code, "WS_DISPOSAL_UNCONFIRMED");
  await f.runtime.recheckTransport();
  assert.equal(f.callbacks.length, 1);
});

test("pause revokes a recheck waiting for health without waiting for the socket poll", async (t) => {
  const entered = deferred(), release = deferred();
  t.after(() => release.resolve());
  let state = "connected";
  const f = await setup(t, {
    publishConnection() {},
    transport() {
      return {
        getHealthSnapshot: () => ({ state, capability: "available" }),
        async refreshHealth() {
          entered.resolve();
          await release.promise;
          return { state: "blocked", faultCode: "sdk_failed" };
        },
      };
    },
  });
  await f.runtime.connect("p");
  state = "reconnecting";
  const aging = f.runtime.recheckTransport();
  await entered.promise;
  await f.runtime.setStatus("p", "paused");
  release.resolve();
  await aging;
  assert.equal(f.runtime.project("p").status, "paused");
  assert.equal(f.callbacks.length, 1);
});

test("ready slot commit observer retirement cannot publish its superseded slot", async (t) => {
  let releases = 0, paused;
  const f = await setup(t, { publishConnection() { releases++; } });
  const unsubscribe = f.store.subscribeCommitted(() => {
    if (paused || f.snapshot().projects[0].connectionStatus !== "connected") return;
    paused = f.runtime.setStatus("p", "paused");
  });
  try {
    await assert.rejects(f.runtime.connect("p"), unavailable);
    assert.ok(paused);
    await paused;
    assert.equal(releases, 0);
    assert.equal(f.snapshot().projects[0].status, "paused");
  } finally {
    unsubscribe();
  }
});

test("owned pending-to-published attempt has frozen exact identity and health does not retire it", async (t) => {
  const f = await setup(t),
    b = f.holdConnect();
  const run = f.runtime.connect("p");
  await b.entered.promise;
  const attempt = f.callbacks[0].attempt;
  assert.deepEqual(identity(f.runtime, attempt), {
    projectId: "p",
    appId: "fake-app",
    generation: 1,
  });
  assert(Object.isFrozen(identity(f.runtime, attempt)));
  assert.equal(current(f.runtime, attempt), undefined);
  b.release.resolve();
  await run;
  await f.callbacks[0].onHealth({ status: "connected" });
  current(f.runtime, attempt);
  assert.equal(f.snapshot().deliveries[0].status, "turn_started");
  assert.equal(f.events.filter((e) => e[0] === "agent").length, 0);
});

test("report notice final clock reentry cannot send on a retired owned attempt", async (t) => {
  const f = await setup(t);
  await f.runtime.connect("p");
  const attempt = f.callbacks.at(-1).attempt;
  const now = Date.UTC(2026, 10, 21, 12);
  f.runtime.clock = () => now;
  f.runtime.orca.send = async () => {
    throw new Error("unknown wake acceptance");
  };
  await f.store.transact((s) => {
    s.projects[0].nextReportAt = now;
    s.settings = { timezone: "UTC", dndUntil: now + 60_000 };
  });
  await f.runtime.tick();
  const fault = f.snapshot().deliveries.find((d) => d.reportFault);
  const notice = () =>
    f.snapshot().messages.find((m) => m.kind === "report-fault-notice");
  assert.equal(fault.status, "uncertain");
  assert.equal(notice().status, "queued");
  await f.store.transact((s) => {
    delete s.settings.dndUntil;
  });

  const connection = f.runtime.connections.get("p");
  const sendText = connection.sendText;
  const count = () => f.events.filter(([kind]) => kind === "text").length;
  const before = count();
  let armed = false;
  let paused;
  Object.defineProperty(connection, "sendText", {
    get() {
      armed = true; // Trigger from the clock after the captured method lookup.
      return sendText;
    },
  });
  f.runtime.clock = () => {
    if (armed && !paused) {
      paused = f.runtime.setStatus("p", "paused");
      assert.throws(() => current(f.runtime, attempt), unavailable);
    }
    return now;
  };
  await f.runtime.flush();
  assert.ok(paused);
  await paused;
  assert.equal(count(), before);
  assert.equal(notice().status, "cancelled");
  assert.equal(notice().externalId, undefined);
  assert.deepEqual(
    f.snapshot().deliveries.find((d) => d.id === fault.id),
    fault,
  );
});

for (const status of ["paused", "archived"]) {
  test(`${status} retires a published attempt synchronously and active creates distinct identity`, async (t) => {
    const f = await setup(t);
    await f.runtime.connect("p");
    const old = f.callbacks[0].attempt;
    const pause = f.runtime.setStatus("p", status);
    assert.throws(() => current(f.runtime, old), unavailable);
    await pause;
    await f.runtime.setStatus("p", "active");
    const fresh = f.callbacks.at(-1).attempt;
    assert.notEqual(fresh, old);
    current(f.runtime, fresh);
    assert.throws(() => identity(f.runtime, old), unavailable);
  });
  test(`${status} during pending app identity prevents factory and queued connect resurrection`, async (t) => {
    const f = await setup(t),
      b = f.holdRead();
    const run = f.runtime.connect("p");
    void run.catch(() => {});
    await b.entered.promise;
    const pause = f.runtime.setStatus("p", status);
    b.release.resolve();
    await assert.rejects(run, unavailable);
    await pause;
    noFactory(f);
  });
}

for (const operation of ["rebind", "replacement", "close"]) {
  test(`${operation} retires pending factory attempt before any subsequent native connect`, async (t) => {
    const f = await setup(t),
      b = f.holdFactory();
    const run = f.runtime.connect("p");
    void run.catch(() => {});
    await b.entered.promise;
    const old = f.callbacks[0].attempt;
    let next;
    if (operation === "rebind") next = f.runtime.rebind("p", "FAKE-OTHER");
    if (operation === "replacement") next = f.runtime.connect("p");
    if (operation === "close") next = f.runtime.close();
    assert.throws(() => current(f.runtime, old), unavailable);
    b.release.resolve();
    await assert.rejects(run);
    await next;
    assert.equal(
      f.events.filter((e) => e[0] === "connect").length,
      operation === "replacement" ? 1 : 0,
    );
    if (operation === "replacement")
      current(f.runtime, f.callbacks.at(-1).attempt);
  });
}

for (const cancel of ["paused", "rebind", "close"]) {
  test(`queued startup cannot mint a fresh token after ${cancel}`, async (t) => {
    const f = await setup(t),
      held = deferred(),
      entered = deferred();
    const blocker = f.runtime.serial(async () => {
      entered.resolve();
      await held.promise;
    });
    await entered.promise;
    const run = f.runtime.start();
    void run.catch(() => {});
    const next =
      cancel === "rebind"
        ? f.runtime.rebind("p", "FAKE-OTHER")
        : cancel === "close"
          ? f.runtime.close()
          : f.runtime.setStatus("p", cancel);
    held.resolve();
    await blocker;
    await run.catch(() => {});
    await next;
    noFactory(f);
  });
}

test("queued older connect loses its original intent; invalid requests do not retire current", async (t) => {
  const f = await setup(t);
  await f.runtime.connect("p");
  const old = f.callbacks[0].attempt;
  await assert.rejects(f.runtime.setStatus("p", "bogus"));
  await assert.rejects(f.runtime.rebind("p", ""));
  await assert.rejects(f.runtime.connect("missing"));
  current(f.runtime, old);
  const held = deferred(),
    entered = deferred();
  const blocker = f.runtime.serial(async () => {
    entered.resolve();
    await held.promise;
  });
  await entered.promise;
  const run = f.runtime.connect("p");
  void run.catch(() => {});
  const cancel = f.runtime.rebind("p", "FAKE-NEXT");
  held.resolve();
  await blocker;
  await assert.rejects(run, unavailable);
  await cancel;
  assert.equal(f.callbacks.length, 1);
});

test("committed generation ABA invalidates before transaction resolution; metadata preserves identity", async (t) => {
  const f = await setup(t);
  await f.runtime.connect("p");
  const attempt = f.callbacks[0].attempt;
  await f.store.transact((s) => {
    s.projects[0].lastError = "FAKE";
  });
  current(f.runtime, attempt);
  let observed = false;
  const off = f.store.subscribeCommitted(() => {
    assert.throws(() => current(f.runtime, attempt), unavailable);
    observed = true;
  });
  await f.store.transact((s) => {
    s.projects[0].componentHealth.transport.generation = 2;
  });
  assert(observed);
  off();
  await f.store.transact((s) => {
    s.projects[0].componentHealth.transport.generation = 1;
  });
  assert.throws(() => current(f.runtime, attempt), unavailable);
});

test("committed observer failure is sticky and assertions never read Store or call accessors", async (t) => {
  const f = await setup(t);
  await f.runtime.connect("p");
  const attempt = f.callbacks[0].attempt;
  f.failSnapshot(true);
  current(f.runtime, attempt);
  identity(f.runtime, attempt);
  await f.store.transact((s) => {
    s.projects[0].lastError = "FAKE";
  });
  assert.throws(() => current(f.runtime, attempt), unavailable);
  f.failSnapshot(false);
  await f.store.transact((s) => {
    s.projects[0].lastError = null;
  });
  assert.throws(() => current(f.runtime, attempt), unavailable);
});

test("fake, clone, proxy, getter, foreign issuer, foreign Runtime, and legacy attempts refuse passively", async (t) => {
  const f = await setup(t);
  await f.runtime.connect("p");
  const attempt = f.callbacks[0].attempt;
  let traps = 0;
  const proxy = new Proxy(attempt, {
    get() {
      traps++;
      throw Error("FAKE");
    },
    getPrototypeOf() {
      traps++;
      throw Error("FAKE");
    },
  });
  for (const bad of [{}, { ...attempt }, proxy, Promise.resolve(attempt), null])
    assert.throws(() => current(f.runtime, bad), unavailable);
  const getter = { runtime: f.runtime };
  Object.defineProperty(getter, "attempt", {
    get() {
      traps++;
      throw Error("FAKE");
    },
  });
  assert.throws(
    () => module.assertRuntimeWsAttemptCurrent(getter),
    unavailable,
  );
  assert.throws(
    () =>
      module.assertRuntimeWsAttemptCurrent(
        new Proxy(
          {},
          {
            ownKeys() {
              traps++;
              throw Error("FAKE");
            },
          },
        ),
      ),
    unavailable,
  );
  assert.throws(() => current(new Proxy(f.runtime, {}), attempt), unavailable);
  assert.throws(() => current({}, attempt), unavailable);
  const foreign = await import("../src/runtime.mjs?foreign-attempt-test");
  assert.throws(
    () =>
      foreign.assertRuntimeWsAttemptCurrent({ runtime: f.runtime, attempt }),
    unavailable,
  );
  const legacy = new module.Runtime({});
  assert.throws(() => current(legacy, attempt), unavailable);
  assert.equal(traps, 0);
});

test("startNow and direct connectNow issue owned attempts; fresh bind keeps its initial intent", async (t) => {
  const f = await setup(t);
  await f.runtime.startNow();
  current(f.runtime, f.callbacks[0].attempt);
  await f.runtime.connectNow("p");
  current(f.runtime, f.callbacks[1].attempt);
  await f.runtime.bind({
    id: "new",
    name: "Fake New",
    workspacePath: f.base,
    worktreeId: "w-new",
    terminalHandle: "new-terminal",
    appId: "fake-new-app",
    appSecret: "FAKE-SECRET",
    ownerId: "fake-owner",
    introductionEstablished: true,
  });
  const c = f.callbacks.at(-1);
  assert.deepEqual(identity(f.runtime, c.attempt), {
    projectId: "new",
    appId: "fake-new-app",
    generation: 1,
  });
});

test("retired queued startup does not begin token preparation", async (t) => {
  const f = await setup(t),
    held = deferred(),
    entered = deferred();
  const blocker = f.runtime.serial(async () => {
    entered.resolve();
    await held.promise;
  });
  await entered.promise;
  const run = f.runtime.start();
  const pause = f.runtime.setStatus("p", "paused");
  held.resolve();
  await blocker;
  await run;
  await pause;
  assert.equal(f.events.filter((e) => e[0] === "get").length, 0);
  noFactory(f);
});

test("retirement at connect completion cannot start bootstrap or flush from an old intent", async (t) => {
  const f = await setup(t);
  const original = f.runtime.connectNow.bind(f.runtime);
  let pause;
  f.runtime.connectNow = async (...args) => {
    await original(...args);
    pause = f.runtime.setStatus("p", "paused");
  };
  await f.store.transact((s) => {
    s.deliveries = [];
    s.projects[0].bootstrapStatus = "queued";
  });
  await assert.rejects(f.runtime.connect("p"), unavailable);
  await pause;
  assert.equal(f.events.filter((e) => e[0] === "agent").length, 0);
  assert.equal(f.snapshot().deliveries.length, 0);
});

test("failed admitted factory retires its issued attempt", async (t) => {
  const f = await setup(t),
    b = f.holdFactory();
  const run = f.runtime.connect("p");
  void run.catch(() => {});
  await b.entered.promise;
  const attempt = f.callbacks[0].attempt;
  b.release.reject(new Error("FAKE factory failure"));
  await assert.rejects(run);
  assert.throws(() => current(f.runtime, attempt), unavailable);
});

test("bind initial intent is retired during its first secret await before any project/factory publication", async (t) => {
  const f = await setup(t),
    b = f.holdSet();
  const run = f.runtime.bind({
    id: "new",
    name: "Fake New",
    workspacePath: f.base,
    worktreeId: "new-worktree",
    terminalHandle: "new-terminal",
    appId: "fake-new-app",
    appSecret: "FAKE-SECRET",
    ownerId: "fake-owner",
  });
  void run.catch(() => {});
  await b.entered.promise;
  const close = f.runtime.close();
  b.release.resolve();
  await assert.rejects(run);
  await close;
  assert.equal(f.snapshot().projects.length, 1);
  noFactory(f);
});

test("same-target rebind retires without reconnect; duplicate bind and other project operations cannot grant a token", async (t) => {
  const f = await setup(t);
  await f.runtime.connect("p");
  const attempt = f.callbacks[0].attempt;
  await assert.rejects(
    f.runtime.bind({
      id: "p",
      name: "Duplicate",
      workspacePath: f.base,
      worktreeId: "other",
      terminalHandle: "t",
      appId: "fake-app",
      appSecret: "FAKE-SECRET",
      ownerId: "fake-owner",
    }),
  );
  current(f.runtime, attempt);
  const run = f.runtime.rebind("p", "t");
  assert.throws(() => current(f.runtime, attempt), unavailable);
  await run;
  assert.equal(f.callbacks.length, 1);
});

test("attempt does not survive app association change and cannot be used by another actual attached Runtime", async (t) => {
  const f = await setup(t);
  await f.runtime.connect("p");
  const attempt = f.callbacks[0].attempt;
  const other = new module.Runtime({ store: f.store });
  let control;
  control = module.attachRuntimeOwnership(other, {
    assertAdmission: () => f.owner.assertActive(),
    run: (fn) => fn(),
    receipt: (fn) => fn(),
    write: (fn) => fn(),
    async close() {
      control.stop();
      await control.drain();
    },
  });
  assert.throws(() => current(other, attempt), unavailable);
  await other.close();
  await f.store.transact((s) => {
    s.projects[0].appId = "fake-changed";
  });
  assert.throws(() => current(f.runtime, attempt), unavailable);
  await f.store.transact((s) => {
    s.projects[0].appId = "fake-app";
  });
  assert.throws(() => current(f.runtime, attempt), unavailable);
});

test("initial connect preserves historical accepted/uncertain origins, choices and reporting budget", async (t) => {
  const f = await setup(t);
  await f.store.transact((s) => {
    s.projects[0].defaultTarget = "owner";
    s.projects[0].chatTargets = { "FAKE-CHAT": "owner" };
    s.projects[0].progressDailyBudget = 12;
    s.deliveries[0].source = {
      chatId: "FAKE-ORIGIN",
      chatType: "p2p",
      actorId: "fake-owner",
    };
    s.deliveries[0].target = {
      id: "owner",
      terminalHandle: "t",
      worktreeId: "w",
      workspacePath: f.base,
      harness: "codex",
    };
    s.deliveries.push({
      ...s.deliveries[0],
      id: "uncertain",
      kind: "message",
      status: "uncertain",
    });
  });
  const before = f.snapshot();
  await f.runtime.connect("p");
  const after = f.snapshot();
  assert.deepEqual(after.deliveries, before.deliveries);
  for (const key of ["defaultTarget", "chatTargets", "progressDailyBudget"])
    assert.deepEqual(after.projects[0][key], before.projects[0][key]);
  assert.equal(f.events.filter((e) => e[0] === "agent").length, 0);
});

test("existing disabled Main binds current Runtime generation privately and pause refuses its captured use synchronously", async (t) => {
  const f = await atomicFixture(t);
  await f.seed();
  const h = f.start(),
    live = await h.ready;
  await live.recovery;
  assert.equal(f.callbacks.length, 1);
  const configured = f.callbacks[0];
  assert.equal(configured.appId, "FAKE-APP");
  assert.equal(
    configured.generation,
    live.runtime.project("p").componentHealth.transport.generation,
  );
  assert.equal(configured.generation, 1);
  assert.equal(Object.hasOwn(configured, "attempt"), false);
  assert.equal(configured.use.assertCurrent(), undefined);
  const pause = live.runtime.setStatus("p", "paused");
  assert.throws(() => configured.use.assertCurrent());
  await pause;
  await h.close();
  assert.equal(f.counts.models, 0);
  assert.equal(f.counts.workers, 1);
});

test("already-aborted or refused direct initialization cannot retire a live connection intent", async (t) => {
  const f = await setup(t);
  await f.runtime.connect("p");
  const attempt = f.callbacks[0].attempt;
  await assert.rejects(
    f.runtime.connectNow("p", { signal: AbortSignal.abort() }),
  );
  current(f.runtime, attempt);
  await assert.rejects(
    f.runtime.connectNow("p", {
      check() {
        throw Error("FAKE source refused");
      },
    }),
  );
  current(f.runtime, attempt);
  assert.equal(f.callbacks.length, 1);
});

for (const stage of ["factory", "handshake"])
  for (const result of ["fulfilled", "rejected"]) {
    test(`stale direct ${stage} ${result} cannot erase a published successor or its health`, async (t) => {
      const f = await setup(t),
        b = stage === "factory" ? f.holdFactory() : f.holdConnect();
      const a = f.runtime.connectNow("p");
      void a.catch(() => {});
      await b.entered.promise;
      const old = f.callbacks[0].attempt;
      await f.runtime.connectNow("p");
      const newer = f.callbacks.at(-1).attempt,
        connection = f.runtime.connections.get("p");
      current(f.runtime, newer);
      const health = f.snapshot().projects[0].componentHealth;
      if (result === "fulfilled") b.release.resolve();
      else b.release.reject(Error("FAKE old allocation failed"));
      await assert.rejects(a);
      assert.equal(f.runtime.connections.get("p"), connection);
      assert.equal(f.runtime.unreadyProjects.has("p"), false);
      current(f.runtime, newer);
      assert.deepEqual(f.snapshot().projects[0].componentHealth, health);
      assert.equal(
        f.events.filter((e) => e[0] === "close" && e[1] === newer).length,
        0,
      );
      assert.equal(
        f.events.filter((e) => e[0] === "close" && e[1] === old).length,
        stage === "handshake"
          ? result === "fulfilled"
            ? 2
            : 1
          : result === "fulfilled"
            ? 1
            : 0,
      );
    });
  }

test("failed current connect diagnostic rechecks its exact intent inside later Store publication", async (t) => {
  const f = await setup(t),
    b = f.holdFactory(),
    entered = deferred(),
    publish = deferred();
  const mark = f.runtime.markError.bind(f.runtime);
  f.runtime.markError = (...args) => {
    entered.resolve();
    return publish.promise.then(() => mark(...args));
  };
  const a = f.runtime.connectNow("p");
  void a.catch(() => {});
  await b.entered.promise;
  b.release.reject(Error("FAKE current failure"));
  await entered.promise;
  await f.runtime.connectNow("p");
  const newer = f.callbacks.at(-1).attempt,
    connection = f.runtime.connections.get("p");
  const healthy = f.snapshot().projects[0].componentHealth;
  publish.resolve();
  await assert.rejects(a);
  assert.equal(f.runtime.connections.get("p"), connection);
  assert.equal(f.runtime.unreadyProjects.has("p"), false);
  current(f.runtime, newer);
  assert.deepEqual(f.snapshot().projects[0].componentHealth, healthy);
});

test("stale initial bind cannot publish outer initialization diagnostics over a successful direct successor", async (t) => {
  const f = await setup(t),
    b = f.holdFactory();
  const a = f.runtime.bind({
    id: "new",
    name: "Fake New",
    workspacePath: f.base,
    worktreeId: "new-worktree",
    terminalHandle: "new-terminal",
    appId: "fake-new-app",
    appSecret: "FAKE-SECRET",
    ownerId: "fake-owner",
    introductionEstablished: true,
  });
  void a.catch(() => {});
  await b.entered.promise;
  await f.runtime.connectNow("new");
  const newer = f.callbacks.at(-1).attempt,
    connection = f.runtime.connections.get("new");
  const health = f
    .snapshot()
    .projects.find((p) => p.id === "new").componentHealth;
  b.release.resolve();
  await a.catch(() => {});
  assert.deepEqual(
    f.snapshot().projects.find((p) => p.id === "new").componentHealth,
    health,
  );
  assert.equal(f.runtime.connections.get("new"), connection);
  current(f.runtime, newer);
  assert.equal(f.runtime.unreadyProjects.has("new"), false);
});

test("initialization source cancellation retires its published token before waiting for actual close", async (t) => {
  const f = await setup(t),
    b = f.holdClose();
  const connect = f.runtime.connectNow.bind(f.runtime);
  f.runtime.connectNow = async (...args) => {
    await connect(...args);
    await f.store.transact((s) => {
      s.projects.find((p) => p.id === "p").status = "paused";
    });
  };
  const run = f.runtime.bind(
    {
      id: "new",
      name: "Fake New",
      workspacePath: f.base,
      worktreeId: "new-worktree",
      terminalHandle: "new-terminal",
      appId: "fake-new-app",
      appSecret: "FAKE-SECRET",
      ownerId: "fake-owner",
      introductionEstablished: true,
    },
    { sourceProjectId: "p" },
  );
  void run.catch(() => {});
  await b.entered.promise;
  const token = f.callbacks[0].attempt;
  try {
    assert.throws(() => current(f.runtime, token), unavailable);
  } finally {
    b.release.resolve();
  }
  await assert.rejects(run, { code: "ONBOARDING_SOURCE_INACTIVE" });
  assert.equal(
    f.snapshot().projects.find((p) => p.id === "new").status,
    "paused",
  );
});

for (const action of ["paused", "archived", "rebind", "close"])
  test(`failure projection is retired by later ${action} even with no live intent`, async (t) => {
    const f = await setup(t),
      b = f.holdFactory(),
      entered = deferred(),
      publish = deferred();
    const mark = f.runtime.markError.bind(f.runtime);
    f.runtime.markError = (...args) => {
      entered.resolve();
      return publish.promise.then(() => mark(...args));
    };
    const a = f.runtime.connectNow("p");
    void a.catch(() => {});
    await b.entered.promise;
    b.release.reject(Error("FAKE current failure"));
    await entered.promise;
    let closing;
    if (action === "close") closing = f.runtime.close();
    else if (action === "rebind") await f.runtime.rebind("p", "t");
    else await f.runtime.setStatus("p", action);
    const before = f.snapshot().projects[0];
    publish.resolve();
    await assert.rejects(a);
    await closing;
    assert.deepEqual(f.snapshot().projects[0], before);
  });

for (const action of ["paused", "rebind"])
  test(`outer bind failure cannot publish after later ${action} with an empty intent map`, async (t) => {
    const f = await setup(t),
      b = f.holdFactory(),
      entered = deferred(),
      publish = deferred();
    const mark = f.runtime.markError.bind(f.runtime);
    f.runtime.markError = (...args) => {
      if (args[0] === "new" && !args[2]?.stage) {
        entered.resolve();
        return publish.promise.then(() => mark(...args));
      }
      return mark(...args);
    };
    const a = f.runtime.bind({
      id: "new",
      name: "Fake New",
      workspacePath: f.base,
      worktreeId: "new-worktree",
      terminalHandle: "new-terminal",
      appId: "fake-new-app",
      appSecret: "FAKE-SECRET",
      ownerId: "fake-owner",
      introductionEstablished: true,
    });
    void a.catch(() => {});
    await b.entered.promise;
    b.release.reject(Error("FAKE current bind failure"));
    await entered.promise;
    if (action === "paused") await f.runtime.setStatusNow("new", "paused");
    else await f.runtime.rebindNow("new", "new-terminal");
    const before = f.snapshot().projects.find((p) => p.id === "new");
    publish.resolve();
    await assert.rejects(a);
    assert.deepEqual(
      f.snapshot().projects.find((p) => p.id === "new"),
      before,
    );
  });

test("pending bind cancellation facts are retired by a later same-target rebind", async (t) => {
  const f = await setup(t),
    b = f.holdClose(),
    connect = f.runtime.connectNow.bind(f.runtime);
  f.runtime.connectNow = async (...args) => {
    await connect(...args);
    await f.store.transact((s) => {
      s.projects.find((p) => p.id === "p").status = "paused";
    });
  };
  const a = f.runtime.bind(
    {
      id: "new",
      name: "Fake New",
      workspacePath: f.base,
      worktreeId: "new-worktree",
      terminalHandle: "new-terminal",
      appId: "fake-new-app",
      appSecret: "FAKE-SECRET",
      ownerId: "fake-owner",
      introductionEstablished: true,
    },
    { sourceProjectId: "p" },
  );
  void a.catch(() => {});
  await b.entered.promise;
  await f.runtime.rebindNow("new", "new-terminal");
  const before = f.snapshot().projects.find((p) => p.id === "new");
  b.release.resolve();
  await assert.rejects(a, { code: "ONBOARDING_SOURCE_INACTIVE" });
  assert.deepEqual(
    f.snapshot().projects.find((p) => p.id === "new"),
    before,
  );
});

test("exact current failure still publishes after invalid operations that retire nothing", async (t) => {
  const f = await setup(t),
    b = f.holdFactory(),
    entered = deferred(),
    publish = deferred();
  const mark = f.runtime.markError.bind(f.runtime);
  f.runtime.markError = (...args) => {
    entered.resolve();
    return publish.promise.then(() => mark(...args));
  };
  const a = f.runtime.connectNow("p");
  void a.catch(() => {});
  await b.entered.promise;
  b.release.reject(Error("FAKE current failure"));
  await entered.promise;
  await assert.rejects(f.runtime.setStatus("p", "invalid"));
  await assert.rejects(f.runtime.rebind("p", ""));
  await assert.rejects(f.runtime.connect("missing"));
  publish.resolve();
  await assert.rejects(a);
  const p = f.snapshot().projects[0];
  assert.equal(p.connectionStatus, "error");
  assert.equal(p.componentHealth.transport.state, "blocked");
  assert.equal(p.componentHealth.transport.fault.code, "CONNECT_FAILED");
});
