import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import * as hosts from "../src/feishu-ws-host.mjs";
import { createPluginWsRegistry } from "../src/plugin-ws-registry.mjs";
const input = {
  appId: "fake-app",
  botId: "fake-bot",
  appSecret: "FAKE_SECRET_ONLY_IPC",
};
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
// Fixture-only producer, not the unimplemented Task4/5 production normalizer.
// Own rejection at controlled creation, before callback/result code can run.
const fixturePromise = Promise,
  fixtureThen = Promise.prototype.then,
  fixtureApply = Reflect.apply;
function fixtureOwnedPromise() {
  let resolve,
    reject,
    rejected = 0;
  const promise = new fixturePromise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const holder = Object.freeze(
    Object.defineProperty(Object.create(null), Symbol.species, {
      value: fixturePromise,
    }),
  );
  Object.defineProperty(promise, "constructor", {
    value: holder,
    writable: false,
    configurable: false,
  });
  fixtureApply(fixtureThen, promise, [
    () => {},
    () => {
      rejected++;
    },
  ]);
  return { promise, holder, resolve, reject, rejected: () => rejected };
}
async function ownershipChild(preowned) {
  const hostUrl = new URL("../src/feishu-ws-host.mjs", import.meta.url).href;
  const workerUrl = new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url)
    .href;
  const source = `
    import {Worker} from 'node:worker_threads';
    import {AsyncResource} from 'node:async_hooks';
    import {createFeishuWsAsyncHost} from '${hostUrl}';
    const P=Promise, then=P.prototype.then, apply=Reflect.apply;
    const resource=new AsyncResource('producer-contract-clean'), run=AsyncResource.prototype.runInAsyncScope;
    const gate=new Int32Array(new SharedArrayBuffer(64));
    let worker, notify, producerRejected=0, constructorReads=0;
    const fault=new P(r=>notify=r);
    const host=createFeishuWsAsyncHost({runId:'producer-contract',generation:1,
      enterParentCallback:fn=>apply(run,resource,[fn]),beforeStartPost(){},beforeAcknowledge(){},
      startTimeoutMs:2000,disposalTimeoutMs:100,
      onHealth:()=>P.resolve(),
      onFault(value){console.log(JSON.stringify({notice:value.code}));notify();return P.resolve();},
      onEvent(){
        const original=P.reject(new Error('UNOWNED_PRODUCER_REJECTION_SENTINEL'));
        if (${preowned}) apply(then,original,[()=>{},()=>{producerRejected++;}]);
        Object.defineProperty(original,'constructor',{configurable:false,get(){constructorReads++;throw Error('POISONED_CONSTRUCTOR_SENTINEL');}});
        return original;
      },
      workerFactory(entry,opts){worker=new Worker(new URL('${workerUrl}'),{...opts,workerData:{scenario:'held-event',gate:gate.buffer}});return worker;}
    });
    try {
      await host.start({appId:'fake-app',appSecret:'FAKE_SECRET_ONLY_IPC',botId:'fake-bot'});
      Atomics.store(gate,0,1);Atomics.notify(gate,0);await fault;
      const proof=await host.dispose();
      await new P(r=>setImmediate(r));await new P(r=>setImmediate(r));
      console.log(JSON.stringify({eventAcks:Atomics.load(gate,4),fault:host.getHealthSnapshot().faultCode,
        sdkState:host.getHealthSnapshot().sdkState,producerRejected,constructorReads,threadId:worker.threadId,proof}));
    } finally {await worker?.terminate();resource.emitDestroy();}
  `;
  try {
    const r = await promisify(execFile)(
      process.execPath,
      [
        "--unhandled-rejections=strict",
        "--input-type=module",
        "--eval",
        source,
      ],
      { env: {}, timeout: 5000, maxBuffer: 65536 },
    );
    return { exitCode: 0, ...r };
  } catch (e) {
    if (e.code !== 1) throw e;
    return { exitCode: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

const tick = () => new Promise((r) => setImmediate(r));
async function until(check) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "fixture barrier deadline");
    await new Promise((r) => setTimeout(r, 2));
  }
}
async function fixture(t, extra = {}) {
  assert.equal(typeof hosts.createFeishuWsAsyncHost, "function");
  const als = new AsyncLocalStorage(),
    resource = new AsyncResource("ws-parent-clean");
  const apply = Reflect.apply,
    run = AsyncResource.prototype.runInAsyncScope;
  const enter = (fn) => apply(run, resource, [fn]);
  const gate = new Int32Array(new SharedArrayBuffer(64));
  const event = deferred(),
    fault = deferred();
  const pending = new Set(),
    contexts = [],
    faults = [],
    rawContexts = [];
  let worker, terminate;
  const {
    scenario = "held-event",
    onEvent = () => Promise.resolve(),
    onCard,
    onComment,
    onHealth = () => Promise.resolve(),
    onFault = () => Promise.resolve(),
    termination,
    onWorker,
    trackCallbacks = true,
    ...settings
  } = extra;
  const observe = (fn, ...args) => {
    contexts.push(als.getStore());
    const p = fn(...args); // Return the original, without async wrapping/assimilation.
    if (trackCallbacks && p instanceof Promise) {
      pending.add(p);
      Promise.prototype.then.call(
        p,
        () => pending.delete(p),
        () => pending.delete(p),
      );
    }
    return p;
  };
  const host = hosts.createFeishuWsAsyncHost({
    runId: "async-run",
    generation: 7,
    enterParentCallback: enter,
    beforeStartPost() {
      assert.equal(als.getStore(), "credential-init");
    },
    beforeAcknowledge() {
      contexts.push(als.getStore());
    },
    startTimeoutMs: 2000,
    disposalTimeoutMs: 50,
    callbackTimeoutMs: 1000,
    onEvent(e) {
      event.resolve(e);
      return observe(onEvent, e);
    },
    ...(onCard && { onCard: (e, deadline) => observe(onCard, e, deadline) }),
    ...(onComment && { onComment: (e) => observe(onComment, e) }),
    onHealth(h) {
      return observe(onHealth, h);
    },
    onFault(f) {
      faults.push(f);
      fault.resolve(f);
      return observe(onFault, f);
    },
    workerFactory(_entry, opts) {
      worker = new Worker(
        new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
        { ...opts, workerData: { scenario, gate: gate.buffer } },
      );
      worker.on("message", () => rawContexts.push(als.getStore()));
      terminate = worker.terminate.bind(worker);
      if (termination === "exit-only")
        worker.terminate = () => {
          void terminate();
          return new Promise(() => {});
        };
      if (termination === "no-exit")
        worker.terminate = () => Promise.resolve(0);
      onWorker?.(worker);
      return worker;
    },
    ...settings,
  });
  t.after(async () => {
    await terminate?.();
    await host.dispose();
    assert.equal(
      pending.size,
      0,
      "fixture must finish original callbacks before resource destruction",
    );
    resource.emitDestroy();
  });
  return {
    host,
    gate,
    rawContexts,
    event: event.promise,
    fault: fault.promise,
    faults,
    contexts,
    als,
    pending,
    start() {
      return als.run("credential-init", () => host.start(input));
    },
    release() {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    },
    eventAckCount() {
      return Atomics.load(gate, 4);
    },
    finishPhysical() {
      return terminate();
    },
    get worker() {
      return worker;
    },
  };
}
test("ready slot holds the original FIFO and deadline while health advances", async (t) => {
  const entered = [], hold = deferred();
  let cardDeadline;
  const f = await fixture(t, {
    scenario: "control-pre-ready",
    onCard(card, deadline) {
      entered.push(card.eventId);
      cardDeadline = deadline;
      return hold.promise;
    },
    onComment(comment) {
      entered.push(comment.eventId);
      return Promise.resolve();
    },
    onEvent(message) {
      entered.push(message.eventId);
      return Promise.resolve();
    },
  });
  const publish = hosts.holdFeishuWsIngressForReadySlot(f.host, () => {});
  assert.throws(() => hosts.holdFeishuWsIngressForReadySlot(f.host, () => {}), {
    code: "ready_slot_unavailable",
  });
  try {
    await f.start();
    assert.equal(Atomics.load(f.gate, 12), 1);
    assert.deepEqual(entered, []);
    assert.equal(f.eventAckCount(), 0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const publishedAt = performance.now();
    publish();
    assert.throws(publish, { code: "ready_slot_unavailable" });
    await until(() => entered.length === 1);
    assert.deepEqual(entered, ["card-event-1"]);
    assert.ok(cardDeadline < publishedAt + 970, "held time counts toward the original observer budget");
    assert.equal(f.eventAckCount(), 0);
    hold.resolve();
    await until(() => f.eventAckCount() === 3);
    assert.deepEqual(entered, ["card-event-1", "comment-event-1", "e"]);
  } finally {
    hold.resolve();
  }
});

test("ready slot refusal before the connected health ACK permanently fences its host", async (t) => {
  const f = await fixture(t);
  const publish = hosts.holdFeishuWsIngressForReadySlot(f.host, () => {});
  assert.throws(publish, { code: "ready_slot_unavailable" });
  await assert.rejects(f.start(), { code: "already_started" });
  assert.equal((await f.host.dispose()).state, "not_started");
  assert.equal(f.worker, undefined);
});

for (const stop of ["close", "expires", "retire before entry"])
  test(`ready slot ${stop} never enters or credits an unentered frame`, async (t) => {
    let entered = 0, current = true;
    const f = await fixture(t, {
      scenario: "control-pre-ready",
      ...(stop === "expires" && { callbackTimeoutMs: 100 }),
      onCard() {
        entered++;
        return Promise.resolve();
      },
    });
    const publish = hosts.holdFeishuWsIngressForReadySlot(f.host, () => {
      if (!current) throw Error("fixture retirement");
    });
    await f.start();
    if (stop === "expires") assert.equal((await f.fault).code, "callback_timeout");
    if (stop === "retire before entry") {
      publish();
      current = false;
      await until(() => f.host.getDisposalEvidence().state === "disposed");
    }
    assert.equal((await f.host.dispose()).grade, "isolated_worker_terminated");
    assert.throws(publish, { code: "ready_slot_unavailable" });
    assert.equal(entered, 0);
    assert.equal(f.eventAckCount(), 0);
  });

test("ready slot keeps the shared budget when startup events fill it", async (t) => {
  let entered = 0;
  const f = await fixture(t, {
    scenario: "control-pre-ready-overload",
    onCard() {
      entered++;
      return Promise.resolve();
    },
    onComment() {
      entered++;
      return Promise.resolve();
    },
  });
  const publish = hosts.holdFeishuWsIngressForReadySlot(f.host, () => {});
  await assert.rejects(f.start(), { code: "overload" });
  assert.equal((await f.fault).code, "overload");
  assert.equal((await f.host.dispose()).grade, "isolated_worker_terminated");
  assert.throws(publish, { code: "ready_slot_unavailable" });
  assert.equal(entered, 0);
  assert.equal(f.eventAckCount(), 0);
});

test("ready slot close discards queued frames while an entered original remains pending", async (t) => {
  const hold = deferred(), entered = [];
  const f = await fixture(t, {
    scenario: "control-pre-ready",
    onCard(card) {
      entered.push(card.eventId);
      return hold.promise;
    },
    onComment(comment) {
      entered.push(comment.eventId);
      return Promise.resolve();
    },
    onEvent(event) {
      entered.push(event.eventId);
      return Promise.resolve();
    },
  });
  try {
    const publish = hosts.holdFeishuWsIngressForReadySlot(f.host, () => {});
    await f.start();
    publish();
    await until(() => f.pending.size === 1);
    assert.equal((await f.host.dispose()).grade, "isolated_worker_terminated");
    assert.equal(f.pending.size, 1);
    hold.resolve();
    await until(() => f.pending.size === 0);
    assert.deepEqual(entered, ["card-event-1"]);
    assert.equal(f.eventAckCount(), 0);
  } finally {
    hold.resolve();
  }
});

test("native async observer withholds exact event ACK until original void completion", async (t) => {
  const hold = deferred(),
    f = await fixture(t, { onEvent: () => hold.promise });
  await f.start();
  f.release();
  await f.event;
  await tick();
  assert.equal(f.eventAckCount(), 0);
  assert.equal(f.pending.size, 1);
  hold.resolve();
  await until(() => f.eventAckCount() === 1);
  assert.ok(f.contexts.every((x) => x === undefined));
  assert.equal((await f.host.dispose()).state, "disposed");
});
test("independent observation lane completes readiness while early canonical callback is held", async (t) => {
  const hold = deferred(),
    f = await fixture(t, {
      scenario: "async-early",
      onEvent: () => hold.promise,
    });
  const ready = f.start();
  await f.event;
  assert.equal((await ready).state, "connected");
  assert.equal(f.eventAckCount(), 0);
  hold.resolve();
  await until(() => f.eventAckCount() === 1);
});
test("native fulfilled nonvoid is rejected before mutable then assimilation", async (t) => {
  let calls = 0;
  const value = {},
    p = Promise.resolve(value);
  value.then = (resolve) => {
    calls++;
    resolve();
  };
  const f = await fixture(t, { onEvent: () => p });
  await f.start();
  f.release();
  assert.equal((await f.fault).code, "callback_failed");
  assert.equal(calls, 0);
  assert.equal(f.eventAckCount(), 0);
});
test("real registry claims async factory host before start and refuses copied hosts", async (t) => {
  const f = await fixture(t),
    r = createPluginWsRegistry();
  assert.throws(() => r.track({ ...f.host }), {
    code: "host_claim_unavailable",
  });
  r.track(f.host);
  await f.start();
  await r.stopAndConfirm();
  assert.equal(r.isStopped(), true);
});

for (const [name, fn] of [
  ["sync void", () => undefined],
  ["raw object", () => ({})],
  [
    "thenable",
    () => ({
      then() {
        throw Error("must not adopt");
      },
    }),
  ],
  [
    "throw",
    () => {
      throw Error("PRIVATE");
    },
  ],
  ["native reject", () => Promise.reject(Error("PRIVATE"))],
])
  test(`${name} observer refuses with fixed failure and no event credit`, async (t) => {
    const f = await fixture(t, { onEvent: fn });
    await f.start();
    f.release();
    assert.equal((await f.fault).code, "callback_failed");
    await f.host.dispose();
    assert.equal(f.eventAckCount(), 0);
    assert.equal(f.faults.length, 1);
    assert.ok(!JSON.stringify(f.faults).includes("PRIVATE"));
  });
test("shadowing then getter on native rejection is never read", async (t) => {
  let reads = 0;
  const p = Promise.reject(Error("PRIVATE"));
  Object.defineProperty(p, "then", {
    get() {
      reads++;
      throw Error("PRIVATE");
    },
  });
  // Attach before a turn so the deliberately rejected fixture is owned.
  Promise.prototype.then.call(
    p,
    () => {},
    () => {},
  );
  const f = await fixture(t, { onEvent: () => p });
  await f.start();
  f.release();
  assert.equal((await f.fault).code, "callback_failed");
  assert.equal(reads, 0);
});
test("400 events drain without lifetime credit cutoff and callbacks escape actual init ALS", async (t) => {
  let n = 0;
  const f = await fixture(t, {
    scenario: "health-burst-drained",
    onEvent: () => {
      n++;
      return Promise.resolve();
    },
  });
  await f.start();
  await until(() => f.eventAckCount() === 400);
  assert.equal(n, 400);
  assert.ok(f.rawContexts.includes("credential-init"));
  assert.ok(f.contexts.every((x) => x === undefined));
});
for (const scenario of ["async-count", "async-bytes"])
  test(`${scenario} exact pending boundary preserves single entered callback`, async (t) => {
    const hold = deferred();
    let entered = 0;
    const f = await fixture(t, {
      scenario,
      onEvent: () => {
        entered++;
        return hold.promise;
      },
    });
    await f.start();
    await f.event;
    await until(
      () => Atomics.load(f.gate, 6) === (scenario === "async-count" ? 128 : 3),
    );
    assert.equal(entered, 1);
    hold.resolve();
    await until(
      () => f.eventAckCount() === (scenario === "async-count" ? 128 : 3),
    );
    assert.equal(f.faults.length, 0);
  });
for (const scenario of ["async-count-plus", "async-bytes-plus"])
  test(`${scenario} over budget fences despite held ordinary callback`, async (t) => {
    const hold = deferred();
    let entered = 0;
    const f = await fixture(t, {
      scenario,
      onEvent: () => {
        entered++;
        return hold.promise;
      },
    });
    await f.start();
    assert.equal((await f.fault).code, "overload");
    assert.equal(entered, 1);
    assert.equal((await f.host.dispose()).state, "disposed");
    assert.equal(f.pending.size, 1);
    hold.resolve();
    await until(() => f.pending.size === 0);
    assert.equal(f.eventAckCount(), 0);
  });
for (const result of [
  "object",
  "thenable",
  "async",
  "reject",
  "throw",
  "close",
])
  test(`before start ${result} cannot post secret or escape admission`, async (t) => {
    let f;
    f = await fixture(t, {
      termination: "no-exit",
      beforeStartPost() {
        assert.equal(f.als.getStore(), "credential-init");
        if (result === "close") {
          void f.host.dispose();
          return;
        }
        if (result === "throw") throw Error("PRIVATE");
        if (result === "thenable")
          return {
            then() {
              throw Error("must not assimilate");
            },
          };
        if (result === "async") return Promise.resolve();
        if (result === "reject") return Promise.reject(Error("PRIVATE"));
        return {};
      },
    });
    await assert.rejects(f.start(), {
      code: result === "close" ? "disposed" : "host_unavailable",
    });
    await until(() => Atomics.load(f.gate, 11) >= 3);
    assert.equal(Atomics.load(f.gate, 5), 0);
    assert.equal(f.host.getDisposalEvidence().terminationConfirmed, true);
    assert.equal(f.host.getDisposalEvidence().exitObserved, false);
  });
test("before ACK reentrant close fences actual credit despite successful void callback", async (t) => {
  let armed = false,
    f;
  f = await fixture(t, {
    termination: "no-exit",
    beforeAcknowledge() {
      if (armed) void f.host.dispose();
    },
  });
  await f.start();
  armed = true;
  f.release();
  await f.event;
  await until(() => f.host.getDisposalEvidence().terminationConfirmed);
  assert.equal(f.eventAckCount(), 0);
  assert.equal(f.host.getHealthSnapshot().sdkState, "connected");
});
test("callback deadline retains original work beyond physical WS disposal and refuses late publication", async (t) => {
  const hold = deferred(),
    f = await fixture(t, { onEvent: () => hold.promise });
  await f.start();
  const before = f.host.getHealthSnapshot();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.release();
  await f.event;
  t.mock.timers.tick(1000);
  assert.equal((await f.fault).code, "callback_timeout");
  assert.equal((await f.host.dispose()).state, "disposed");
  assert.equal(f.pending.size, 1);
  assert.equal(f.host.getHealthSnapshot().sdkState, "connected");
  t.mock.timers.reset();
  hold.resolve();
  await until(() => f.pending.size === 0);
  await tick();
  assert.equal(f.eventAckCount(), 0);
  assert.equal(f.host.getHealthSnapshot().observedAt, before.observedAt);
});
for (const termination of ["exit-only", "no-exit"])
  test(`${termination} cannot fake both physical WS receipts`, async (t) => {
    const f = await fixture(t, { termination });
    await f.start();
    const p = await f.host.dispose();
    assert.equal(p.state, "cleanup_unconfirmed");
    assert.equal(p.exitObserved, termination === "exit-only");
    assert.equal(p.terminationConfirmed, termination === "no-exit");
  });
test("foreign future sequence and host-only timeout code cannot be worker notifications", async (t) => {
  const f = await fixture(t, { scenario: "async-future" });
  await f.start();
  assert.equal((await f.fault).code, "protocol_error");
  assert.equal(f.eventAckCount(), 0);
  const g = await fixture(t, { scenario: "async-host-only-fault" });
  await assert.rejects(g.start(), { code: "protocol_error" });
});
test("strict constructor rejects missing ports, public flags and accessor fields without reading them", () => {
  const resource = new AsyncResource("strict-clean"),
    enter = (fn) => resource.runInAsyncScope(fn);
  const base = {
    runId: "r",
    generation: 1,
    onEvent: () => Promise.resolve(),
    enterParentCallback: enter,
    beforeStartPost() {},
    beforeAcknowledge() {},
  };
  for (const key of [
    "onEvent",
    "enterParentCallback",
    "beforeStartPost",
    "beforeAcknowledge",
  ]) {
    const o = { ...base };
    delete o[key];
    assert.throws(() => hosts.createFeishuWsAsyncHost(o), {
      code: "invalid_options",
    });
  }
  for (const callbackTimeoutMs of [4, 60001, 1.5])
    assert.throws(
      () => hosts.createFeishuWsAsyncHost({ ...base, callbackTimeoutMs }),
      { code: "invalid_options" },
    );
  let reads = 0;
  const o = { ...base };
  Object.defineProperty(o, "onHealth", {
    enumerable: true,
    get() {
      reads++;
    },
  });
  assert.throws(() => hosts.createFeishuWsAsyncHost(o), {
    code: "invalid_options",
  });
  assert.equal(reads, 0);
  assert.throws(() => hosts.createFeishuWsHost({ ...base }), {
    code: "invalid_options",
  });
  resource.emitDestroy();
});

test("listener-registration close skips the later start guard and never posts secret", async (t) => {
  let f,
    guards = 0;
  f = await fixture(t, {
    termination: "no-exit",
    beforeStartPost() {
      guards++;
    },
    onWorker(w) {
      const on = w.on;
      let once = false;
      w.on = function (name, fn) {
        const result = Reflect.apply(on, this, [name, fn]);
        if (name === "message" && !once) {
          once = true;
          void f.host.dispose();
        }
        return result;
      };
    },
  });
  await assert.rejects(f.start(), { code: "disposed" });
  await until(() => Atomics.load(f.gate, 11) >= 3);
  assert.equal(guards, 0);
  assert.equal(Atomics.load(f.gate, 5), 0);
});
test("native observer constructor reentry closes before exact ACK without adopting fulfilled data", async (t) => {
  let f,
    reads = 0;
  const hold = deferred();
  Object.defineProperty(hold.promise, "constructor", {
    configurable: true,
    get() {
      reads++;
      void f.host.dispose();
      return Promise;
    },
  });
  f = await fixture(t, { trackCallbacks: false, onEvent: () => hold.promise });
  await f.start();
  f.release();
  await f.event;
  await until(() => reads === 1);
  hold.resolve();
  await tick();
  assert.equal(f.eventAckCount(), 0);
  assert.equal((await f.host.dispose()).state, "disposed");
});
test("one retained terminal notification cannot block WS close behind a pending canonical callback", async (t) => {
  const hold = deferred(),
    notification = deferred();
  let f;
  f = await fixture(t, {
    onEvent: () => hold.promise,
    onFault: () => notification.promise,
  });
  await f.start();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.release();
  await f.event;
  t.mock.timers.tick(1000);
  await f.fault;
  assert.equal(f.faults.length, 1);
  assert.equal((await f.host.dispose()).state, "disposed");
  assert.equal(f.pending.size, 2);
  t.mock.timers.reset();
  hold.resolve();
  notification.resolve();
  await until(() => f.pending.size === 0);
  assert.equal(f.eventAckCount(), 0);
  assert.equal(f.faults.length, 1);
});
test("unsupported native async factory retains late physical handle and drains in clean context", async (t) => {
  const als = new AsyncLocalStorage(),
    resource = new AsyncResource("late-clean"),
    late = deferred(),
    exited = deferred(),
    contexts = [];
  const run = AsyncResource.prototype.runInAsyncScope,
    apply = Reflect.apply;
  Object.defineProperty(late.promise, "constructor", {
    get() {
      contexts.push(als.getStore());
      return Promise;
    },
  });
  let w, terminate;
  const h = hosts.createFeishuWsAsyncHost({
    runId: "late",
    generation: 1,
    onEvent: () => Promise.resolve(),
    enterParentCallback: (fn) => apply(run, resource, [fn]),
    beforeStartPost() {},
    beforeAcknowledge() {},
    workerFactory() {
      w = new Worker(
        new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
        { workerData: { scenario: "never" }, env: {}, execArgv: [] },
      );
      w.once("exit", exited.resolve);
      terminate = w.terminate.bind(w);
      w.terminate = function () {
        contexts.push(als.getStore());
        return terminate();
      };
      return late.promise;
    },
    disposalTimeoutMs: 100,
  });
  t.after(async () => {
    await terminate?.();
    await h.dispose();
    resource.emitDestroy();
  });
  await assert.rejects(
    als.run("credential-init", () => h.start(input)),
    { code: "host_unavailable" },
  );
  assert.equal((await h.dispose()).state, "cleanup_unconfirmed");
  late.resolve(w);
  await until(() => w.threadId === -1);
  await exited.promise;
  assert.equal(h.getDisposalEvidence().state, "disposed");
  assert.ok(contexts.every((x) => x === undefined));
});

test("start watchdog and physical cleanup remain in clean context when born in init ALS", async (t) => {
  const connecting = deferred();
  const f = await fixture(t, {
    scenario: "never",
    onHealth: () => {
      connecting.resolve();
      return Promise.resolve();
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ready = f.start(),
    rejected = assert.rejects(ready, { code: "start_timeout" });
  await connecting.promise;
  await tick();
  t.mock.timers.tick(2000);
  await rejected;
  assert.equal((await f.fault).code, "start_timeout");
  await f.host.dispose();
  t.mock.timers.reset();
  assert.ok(f.contexts.every((x) => x === undefined));
});
test("refresh deadline from contaminated caller cannot publish late samples", async (t) => {
  const f = await fixture(t, { scenario: "refresh-late" });
  await f.start();
  const before = f.host.getHealthSnapshot();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = f.als.run("credential-refresh", () =>
    f.host.refreshHealth({ timeoutMs: 10 }),
  );
  const rejected = assert.rejects(waiting, { code: "refresh_timeout" });
  t.mock.timers.tick(10);
  await rejected;
  t.mock.timers.reset();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(f.host.getHealthSnapshot().observedAt, before.observedAt);
  assert.equal(f.host.getHealthSnapshot().sequence, before.sequence);
  assert.ok(f.contexts.every((x) => x === undefined));
});
test("new host native termination promise cannot be replaced by a successful thenable", async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    onWorker(w) {
      w.terminate = () => ({
        then(resolve) {
          calls++;
          resolve(0);
        },
      });
    },
  });
  await f.start();
  const p = await f.host.dispose();
  assert.equal(p.state, "cleanup_unconfirmed");
  assert.equal(p.terminationConfirmed, false);
  assert.equal(calls, 0);
});
test("unknown cleanup retains actual exit observation until physical worker close", async (t) => {
  const f = await fixture(t, { termination: "no-exit" });
  await f.start();
  assert.equal((await f.host.dispose()).state, "cleanup_unconfirmed");
  assert.equal(f.host.getDisposalEvidence().exitObserved, false);
  await f.finishPhysical();
  assert.equal(f.host.getDisposalEvidence().exitObserved, true);
  assert.equal(f.host.getDisposalEvidence().state, "disposed");
});
for (const scenario of [
  "foreign",
  "stale",
  "oversized",
  "object-frame",
  "unknown",
  "deep",
  "credential-reply",
  "fake-disposed",
])
  test(`async ${scenario} cannot publish before validation`, async (t) => {
    const f = await fixture(t, { scenario });
    await assert.rejects(f.start());
    assert.equal(Atomics.load(f.gate, 6), 0);
    assert.equal(f.eventAckCount(), 0);
    assert.equal((await f.host.dispose()).state, "disposed");
    assert.ok(f.contexts.every((x) => x === undefined));
  });
for (const kind of ["throw", "async", "object"])
  test(`before ACK ${kind} refuses without credit and drains native rejection`, async (t) => {
    let armed = false;
    const f = await fixture(t, {
      beforeAcknowledge() {
        if (!armed) return;
        if (kind === "throw") throw Error("PRIVATE");
        if (kind === "async") return Promise.reject(Error("PRIVATE"));
        return {};
      },
    });
    await f.start();
    armed = true;
    f.release();
    assert.equal((await f.fault).code, "callback_failed");
    assert.equal(f.eventAckCount(), 0);
  });

for (const [scenario, code] of [
  ["async-worker-error", "worker_failed"],
  ["async-worker-exit", "worker_exit"],
  ["async-stdout", "overload"],
])
  test(`${scenario} notification enters captured clean context`, async (t) => {
    const f = await fixture(t, { scenario });
    const ready = f.start();
    const refused = assert.rejects(ready);
    assert.equal((await f.fault).code, code);
    await refused;
    assert.ok(f.contexts.every((x) => x === undefined));
    assert.equal((await f.host.dispose()).state, "disposed");
  });
test("reentrant physical termination shares one closing job and actual captured Worker", async (t) => {
  let f,
    calls = 0;
  f = await fixture(t, {
    onWorker(w) {
      const raw = w.terminate.bind(w);
      w.terminate = () => {
        calls++;
        if (calls === 1) void f.host.dispose();
        return raw();
      };
    },
  });
  await f.start();
  const p = await f.host.dispose();
  assert.equal(p.state, "disposed");
  assert.equal(calls, 1);
});

test("discarded new-host public rejections stay private without changing awaited errors", async () => {
  const moduleUrl = new URL("../src/feishu-ws-host.mjs", import.meta.url).href;
  const code = `import {AsyncResource} from 'node:async_hooks';import {createFeishuWsAsyncHost} from '${moduleUrl}';
 const r=new AsyncResource('clean'); const h=createFeishuWsAsyncHost({runId:'r',generation:1,onEvent:()=>Promise.resolve(),enterParentCallback:fn=>r.runInAsyncScope(fn),beforeStartPost(){},beforeAcknowledge(){}});
 void h.refreshHealth({timeoutMs:0});void h.start({});setTimeout(()=>r.emitDestroy(),10);`;
  const result = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "--eval", code],
    { timeout: 3000, maxBuffer: 65536, env: {} },
  );
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "");
});

test("invalid refresh correlation fences immediately despite a held observation lane", async (t) => {
  const hold = deferred(),
    f = await fixture(t, {
      scenario: "async-forged-queued",
      onHealth: () => hold.promise,
    });
  const rejected = assert.rejects(f.start());
  try {
    assert.equal((await f.fault).code, "protocol_error");
    await rejected;
  } finally {
    hold.resolve();
    await until(() => f.pending.size === 0);
  }
});
test("installed health observer synchronous void is a callback failure", async (t) => {
  const f = await fixture(t, { onHealth: () => undefined });
  await assert.rejects(f.start(), { code: "callback_failed" });
  assert.equal(f.eventAckCount(), 0);
});
test("installed nonfatal observation also requires a native void promise", async (t) => {
  const f = await fixture(t, {
    scenario: "async-nonfatal",
    onFault: () => undefined,
  });
  const opening = f.start();
  const rejected = assert.rejects(opening, { code: "callback_failed" });
  await until(() => f.faults.some((f) => f.code === "callback_failed"));
  await rejected;
  assert.equal(f.faults.filter((f) => f.code === "callback_failed").length, 1);
});

test("initial secret and exact ACK use captured native post without Worker property reentry", async (t) => {
  let reads = 0;
  const f = await fixture(t, {
    onWorker(w) {
      Object.defineProperty(w, "postMessage", {
        get() {
          reads++;
          throw Error("must not read mutable post method");
        },
      });
    },
  });
  await f.start();
  f.release();
  await until(() => f.eventAckCount() === 1);
  assert.equal(Atomics.load(f.gate, 5), 1);
  assert.equal((await f.host.dispose()).state, "disposed");
  assert.equal(reads, 0);
});

test("producer contract: unsupported unowned poisoned native rejects in the standalone child", async () => {
  // Counterexample to the old guarantee, not a supported-host success. No
  // parent/child global unhandled listener swallows it: Node must exit1.
  const result = await ownershipChild(false);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /UNOWNED_PRODUCER_REJECTION_SENTINEL/);
  assert.match(result.stdout, /"notice":"callback_failed"/);
});
test("producer contract: preowned then-poisoned source refuses with no new unhandled or ACK", async () => {
  const result = await ownershipChild(true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  const lines = result.stdout
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  assert.deepEqual(lines[0], { notice: "callback_failed" });
  const last = lines.at(-1);
  assert.equal(last.fault, "callback_failed");
  assert.equal(last.eventAcks, 0);
  assert.equal(last.producerRejected, 1);
  assert.equal(last.constructorReads, 1);
  assert.equal(last.sdkState, "connected");
  assert.equal(last.proof.state, "disposed");
  assert.equal(last.proof.grade, "isolated_worker_terminated");
  assert.equal(last.proof.exitObserved, true);
  assert.equal(last.proof.terminationConfirmed, true);
  assert.equal(last.threadId, -1);
  // These are WS physical facts only. The unchanged source branch retains its
  // unknown original record when observer installation fails; no inspection API
  // or fabricated parent-settlement field is introduced for this regression.
});
test("producer contract: fixture-owned void stays observable after constructor/species mutation attempts", async (t) => {
  const owned = fixtureOwnedPromise();
  let invoked = 0,
    poisonReads = 0;
  const f = await fixture(t, {
    onEvent() {
      invoked++;
      assert.equal(Reflect.set(owned.promise, "constructor", {}), false);
      assert.equal(
        Reflect.defineProperty(owned.promise, "constructor", {
          get() {
            poisonReads++;
            throw Error("PRIVATE");
          },
        }),
        false,
      );
      assert.equal(
        Reflect.set(
          owned.holder,
          Symbol.species,
          class {
            constructor() {
              throw Error("PRIVATE");
            }
          },
        ),
        false,
      );
      return owned.promise;
    },
  });
  await f.start();
  f.release();
  await f.event;
  assert.equal(f.eventAckCount(), 0);
  owned.resolve();
  await until(() => f.eventAckCount() === 1);
  assert.equal(invoked, 1);
  assert.equal(poisonReads, 0);
  assert.equal(owned.rejected(), 0);
});
test("producer contract: fixture-owned reject has source ownership and fixed consumer refusal", async (t) => {
  const owned = fixtureOwnedPromise(),
    f = await fixture(t, { onEvent: () => owned.promise });
  await f.start();
  f.release();
  await f.event;
  owned.reject(Error("OWNED_SYNTHETIC_REJECTION"));
  assert.equal((await f.fault).code, "callback_failed");
  await f.host.dispose();
  assert.equal(owned.rejected(), 1);
  assert.equal(f.eventAckCount(), 0);
});
test("producer contract: fixture-owned mutable nonvoid cannot resolve to void", async (t) => {
  const owned = fixtureOwnedPromise(),
    receipt = {};
  let thenCalls = 0;
  owned.resolve(receipt);
  receipt.then = (resolve) => {
    thenCalls++;
    resolve();
  };
  const f = await fixture(t, { onEvent: () => owned.promise });
  await f.start();
  f.release();
  assert.equal((await f.fault).code, "callback_failed");
  assert.equal(thenCalls, 0);
  assert.equal(f.eventAckCount(), 0);
});

test("actual Worker acknowledges the card to SDK while parent holds shared event credit", async (t) => {
  const held = deferred(),
    events = [];
  const f = await fixture(t, {
    scenario: "control-parity",
    startTimeoutMs: 6000,
    callbackTimeoutMs: 4000,
    onCard(e) {
      events.push(["card", e]);
      return held.promise;
    },
    onComment(e) {
      events.push(["comment", e]);
      return Promise.resolve();
    },
    onEvent(e) {
      events.push(["message", e]);
      return Promise.resolve();
    },
  });
  try {
    await f.start();
    await until(() => Atomics.load(f.gate, 12) !== 0);
    assert.equal(Atomics.load(f.gate, 12), 1);
    await until(() => events.length > 0);
    assert.deepEqual(events, [
      [
        "card",
        {
          eventId: "card-event-1",
          actorId: "owner",
          chatId: "card-chat",
          messageId: "card-message",
          value: { projectId: "project", decisionId: "decision", version: 3 },
          formValue: { answer_0: "original multiline\nanswer", choice_1: "2" },
        },
      ],
    ]);
    assert.equal(Atomics.load(f.gate, 4), 0);
    assert.equal(f.host.getHealthSnapshot().capabilities.cardEvents, true);
    assert.equal(f.host.getHealthSnapshot().capabilities.commentEvents, true);
  } finally {
    held.resolve();
  }
  await until(() => Atomics.load(f.gate, 4) === 3);
  assert.deepEqual(
    events.map(([kind]) => kind),
    ["card", "comment", "message"],
  );
  assert.deepEqual(events[1][1], {
    eventId: "comment-event-1",
    actorId: "owner",
    fileToken: "doc-token",
    fileType: "docx",
    commentId: "comment-1",
    replyId: "reply-1",
    isMentioned: true,
  });
  assert.equal(events[2][1].messageId, "m");
});

test("actual Worker mixed controls cannot exceed the shared credit cap", async (t) => {
  const held = deferred(),
    calls = [];
  const f = await fixture(t, {
    scenario: "control-overload",
    startTimeoutMs: 6000,
    callbackTimeoutMs: 4000,
    onCard() {
      calls.push("card");
      return held.promise;
    },
    onComment() {
      calls.push("comment");
      return Promise.resolve();
    },
    onEvent() {
      calls.push("message");
      return Promise.resolve();
    },
  });
  try {
    await f.start();
    assert.equal((await f.fault).code, "overload");
    assert.deepEqual(calls, ["card"]);
    assert.equal(Atomics.load(f.gate, 4), 0);
  } finally {
    held.resolve();
  }
});

for (const scenario of [
  "control-foreign-generation",
  "control-invalid-form",
  "control-not-selected",
])
  test(`async host refuses ${scenario} before either control consumer`, async (t) => {
    const calls = [];
    const f = await fixture(t, {
      scenario,
      startTimeoutMs: 6000,
      ...(scenario !== "control-not-selected" && {
        onCard() {
          calls.push("card");
          return Promise.resolve();
        },
      }),
      onComment() {
        calls.push("comment");
        return Promise.resolve();
      },
    });
    await assert.rejects(f.start(), { code: "protocol_error" });
    assert.deepEqual(calls, []);
    assert.equal(Atomics.load(f.gate, 4), 0);
  });

test("repeated scheduled retry reports on a stalled startup cannot renew the hard limit or publish a slot", { timeout: 5000 }, async t => {
  let reports = 0;
  const f = await fixture(t, {
    scenario: "scheduled-stall", startTimeoutMs: 700, startupRetryLimitMs: 1000,
    onHealth(h) {
      if (h.nextConnectTime !== null && h.nextConnectTime !== undefined) reports++;
      return Promise.resolve();
    },
  });
  await assert.rejects(f.start(), { code: "start_timeout" });
  assert.ok(reports >= 2);
  assert.equal(f.host.getHealthSnapshot().faultCode, "start_timeout");
  assert.equal(f.eventAckCount(), 0);
});
