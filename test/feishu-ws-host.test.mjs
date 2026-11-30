import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFeishuWsHost } from "../src/feishu-ws-host.mjs";
const start = {
  appId: "fake-app",
  appSecret: "FAKE_SECRET_ONLY_IPC",
  botId: "fake-bot",
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
async function within(promise, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`deadline: ${label}`)), 3000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function fixture(t, scenario = "normal", extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ws-isolation-"));
  const gate = new Int32Array(new SharedArrayBuffer(8));
  let worker, originalTerminate;
  const events = [],
    faults = [];
  const event = deferred(),
    fault = deferred(),
    connecting = deferred();
  const { onEvent, onFault, onHealth, ...settings } = extra;
  const host = createFeishuWsHost({
    runId: "fake-run",
    generation: 7,
    onEvent: (e) => {
      events.push(e);
      event.resolve(e);
      return onEvent?.(e);
    },
    onFault: (f) => {
      faults.push(f);
      fault.resolve(f);
      return onFault?.(f);
    },
    onHealth: (h) => {
      if (h.state === "connecting") connecting.resolve(h);
      return onHealth?.(h);
    },
    startTimeoutMs: 1000,
    disposalTimeoutMs: 100,
    workerFactory: (entry, options) => {
      assert.deepEqual(options.env, {});
      assert.deepEqual(options.argv, []);
      worker = new Worker(
        new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
        {
          ...options,
          workerData: {
            scenario,
            marker: join(dir, "marker"),
            gate: gate.buffer,
          },
        },
      );
      originalTerminate = worker.terminate.bind(worker);
      if (scenario === "unknown-termination")
        worker.terminate = () => new Promise(() => {});
      if (scenario === "resolved-no-exit")
        worker.terminate = () => Promise.resolve(0);
      if (scenario === "exit-only")
        worker.terminate = () => {
          void originalTerminate();
          return new Promise(() => {});
        };
      return worker;
    },
    ...settings,
  });
  t.after(async () => {
    await originalTerminate?.();
    await host.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    host,
    releaseEvent() {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    },
    setHealthFailed() {
      Atomics.store(gate, 1, 1);
    },
    events,
    faults,
    ready: connecting.promise,
    event: event.promise,
    fault: fault.promise,
    dir,
    get worker() {
      return worker;
    },
  };
}

test("owned worker starts through private encoded IPC and only termination plus exit attests disposal", async (t) => {
  const f = await fixture(t, "held-event");
  await f.host.start(start);
  // Ready is not a canonical-event receipt: the fake SDK is still gated.
  assert.equal(f.events.length, 0);
  f.releaseEvent();
  const received = await within(f.event, "canonical event after ready");
  assert.equal(f.host.getHealthSnapshot().state, "connected");
  assert.equal(f.host.getHealthSnapshot().capabilities.cardEvents, false);
  assert.equal(f.host.getHealthSnapshot().capabilities.commentEvents, false);
  assert.equal(f.events.length, 1);
  assert.equal(received.text, "synthetic");
  assert.equal(received, f.events[0]);
  const result = await f.host.dispose();
  assert.equal(result.state, "disposed");
  assert.equal(result.grade, "isolated_worker_terminated");
  assert.equal(result.exitObserved, true);
  assert.equal(result.terminationConfirmed, true);
  assert.equal(f.worker.threadId, -1);
  assert.equal(
    JSON.stringify(f.host.getHealthSnapshot()).includes(start.appSecret),
    false,
  );
  assert.deepEqual(await f.host.dispose(), result);
});
for (const scenario of ["delayed", "never"])
  test(`${scenario} handshake cannot execute or publish after verified termination`, async (t) => {
    const f = await fixture(t, scenario);
    const opening = f.host.start(start);
    const rejected = assert.rejects(opening);
    await within(f.ready, "handshake entered");
    const proof = await f.host.dispose();
    await rejected;
    assert.equal(proof.state, "disposed");
    await delay(200);
    assert.equal(f.events.length, 0);
    await assert.rejects(
      readFile(join(f.dir, "marker")),
      (e) => e.code === "ENOENT",
    );
  });
for (const scenario of [
  "foreign",
  "stale",
  "oversized",
  "unknown",
  "object-frame",
  "deep",
  "credential-reply",
  "fake-disposed",
])
  test(`reject ${scenario} reply before canonical event publication`, async (t) => {
    const f = await fixture(t, scenario);
    await assert.rejects(f.host.start(start));
    assert.equal(f.events.length, 0);
    const proof = await f.host.dispose();
    assert.equal(proof.state, "disposed");
    assert.notEqual(f.host.getHealthSnapshot().faultCode, null);
  });
test("unknown termination retains the same owned worker and refuses a second spawn", async (t) => {
  const f = await fixture(t, "unknown-termination");
  await f.host.start(start);
  const proof = await f.host.dispose();
  assert.equal(proof.state, "cleanup_unconfirmed");
  assert.equal(proof.terminationConfirmed, false);
  assert.ok(f.worker.threadId > 0);
  await assert.rejects(
    f.host.start(start),
    (e) => e.code === "already_started",
  );
});
test("sender outstanding and receiver backlog quotas fail visibly closed", async (t) => {
  const f = await fixture(t, "burst");
  await assert.rejects(f.host.start(start));
  assert.ok(f.events.length < 300);
  assert.equal(f.host.getHealthSnapshot().faultCode, "overload");
  await f.host.dispose();
});
test("SDK logs/errors and extra status properties never escape into replies", async (t) => {
  const f = await fixture(t, "sdk-failure");
  await assert.rejects(f.host.start(start));
  assert.equal(f.host.getHealthSnapshot().faultCode, "sdk_failed");
  assert.equal(JSON.stringify(f.faults).includes(start.appSecret), false);
});
test("async observer rejection is consumed and closes the worker", async (t) => {
  const f = await fixture(t, "held-event", {
    onEvent: () => Promise.reject(new Error("synthetic")),
  });
  await f.host.start(start);
  f.releaseEvent();
  assert.equal(
    (await within(f.fault, "observer refusal")).code,
    "callback_failed",
  );
  assert.equal(f.host.getHealthSnapshot().faultCode, "callback_failed");
  assert.equal((await f.host.dispose()).state, "disposed");
});
test("unsupported worker host and invalid options are explicit typed refusals", async () => {
  assert.throws(
    () =>
      createFeishuWsHost({
        runId: "r",
        generation: 1,
        importPath: "untrusted",
      }),
    (e) => e.code === "invalid_options",
  );
  const h = createFeishuWsHost({
    runId: "r",
    generation: 1,
    workerFactory: () => {
      throw new Error("PRIVATE");
    },
  });
  await assert.rejects(
    h.start(start),
    (e) => e.code === "host_unavailable" && !e.message.includes("PRIVATE"),
  );
});

for (const scenario of ["resolved-no-exit", "exit-only"])
  test(`${scenario} alone cannot attest disposal`, async (t) => {
    const f = await fixture(t, scenario);
    await f.host.start(start);
    const p = await f.host.dispose();
    assert.equal(p.state, "cleanup_unconfirmed");
    assert.equal(p.exitObserved, scenario === "exit-only");
    assert.equal(p.terminationConfirmed, scenario === "resolved-no-exit");
  });
test("total encoded-byte quota bounds backlog independently of frame count", async (t) => {
  const f = await fixture(t, "byte-burst");
  await assert.rejects(f.host.start(start));
  assert.equal(f.host.getHealthSnapshot().faultCode, "overload");
  assert.ok(f.events.length < 40);
  await f.host.dispose();
});
test("unsupported asynchronous factory rejection is consumed without disposal claims", async () => {
  const h = createFeishuWsHost({
    runId: "r",
    generation: 1,
    workerFactory: () => Promise.reject(new Error("synthetic")),
  });
  await assert.rejects(h.start(start), (e) => e.code === "host_unavailable");
  assert.equal((await h.dispose()).state, "cleanup_unconfirmed");
});

test("an unsupported async factory's late owned handle is retained and terminated", async (t) => {
  let worker;
  const exited = deferred();
  const h = createFeishuWsHost({
    runId: "r",
    generation: 1,
    disposalTimeoutMs: 500,
    workerFactory: (_entry, options) => {
      worker = new Worker(
        new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
        { ...options, workerData: { scenario: "never" } },
      );
      worker.once("exit", exited.resolve);
      return Promise.resolve(worker);
    },
  });
  t.after(() => worker?.terminate());
  await assert.rejects(h.start(start), (e) => e.code === "host_unavailable");
  await within(exited.promise, "late owned worker exit");
  assert.equal((await h.dispose()).state, "disposed");
  assert.equal(worker.threadId, -1);
});

test("drained long-lived transport exceeds old lifetime frame and byte quotas", async (t) => {
  let done;
  const complete = new Promise((r) => (done = r));
  let count = 0;
  const f = await fixture(t, "drained", {
    onEvent: () => {
      if (++count === 400) done();
    },
  });
  await f.host.start(start);
  await within(complete, "400 drained events");
  assert.equal(count, 400);
  assert.equal(f.host.getHealthSnapshot().state, "connected");
});
test("health refresh correlates a new sample and cached reads keep sample sequence/time", async (t) => {
  const f = await fixture(t, "changing-health");
  await f.host.start(start);
  const old = f.host.getHealthSnapshot();
  f.setHealthFailed();
  const fresh = await f.host.refreshHealth({ timeoutMs: 500 });
  assert.equal(fresh.freshness, "refreshed");
  assert.equal(fresh.state, "failed");
  assert.ok(fresh.sequence > old.sequence);
  assert.ok(fresh.observedAt >= old.observedAt);
  assert.equal(f.host.getHealthSnapshot().freshness, "cached");
});
test("refresh timeout fences its late reply and cannot masquerade as a new sample", async (t) => {
  const f = await fixture(t, "refresh-late");
  await f.host.start(start);
  const before = f.host.getHealthSnapshot();
  await assert.rejects(
    f.host.refreshHealth({ timeoutMs: 10 }),
    (e) => e.code === "refresh_timeout",
  );
  await delay(150);
  assert.equal(f.host.getHealthSnapshot().sequence, before.sequence);
  assert.equal(f.host.getHealthSnapshot().observedAt, before.observedAt);
  assert.equal(f.host.getHealthSnapshot().freshness, "cached");
});

for (const scenario of ["refresh-stale", "refresh-foreign", "refresh-forged"])
  test(`${scenario} cannot satisfy a refresh request`, async (t) => {
    const f = await fixture(t, scenario);
    await f.host.start(start);
    await assert.rejects(
      f.host.refreshHealth({ timeoutMs: 500 }),
      (e) => e.code === "protocol_error",
    );
  });
test("one refresh in flight is bounded and dispose fences its late reply", async (t) => {
  const f = await fixture(t, "refresh-late");
  await f.host.start(start);
  const first = f.host.refreshHealth({ timeoutMs: 500 });
  const rejected = assert.rejects(first);
  await assert.rejects(
    f.host.refreshHealth(),
    (e) => e.code === "refresh_busy",
  );
  await f.host.dispose();
  await rejected;
  await assert.rejects(
    f.host.refreshHealth(),
    (e) => e.code === "session_unavailable",
  );
});
test("health coalescing cannot starve drained canonical traffic", async (t) => {
  let done,
    count = 0;
  const complete = new Promise((r) => (done = r));
  const f = await fixture(t, "health-burst-drained", {
    onEvent: () => {
      if (++count === 400) done();
    },
  });
  await f.host.start(start);
  await within(complete, "400 events amid health notifications");
  assert.equal(count, 400);
});

test("refresh has a strict typed boundary without reading accessor options", async (t) => {
  const f = await fixture(t);
  await f.host.start(start);
  let reads = 0;
  const accessor = Object.defineProperty({}, "timeoutMs", {
    enumerable: true,
    get() {
      reads++;
      throw new Error("untrusted");
    },
  });
  for (const input of [
    null,
    [],
    { requestId: "foreign" },
    accessor,
    { timeoutMs: 0 },
  ])
    await assert.rejects(
      async () => f.host.refreshHealth(input),
      (e) => e.code === "invalid_refresh",
    );
  assert.equal(reads, 0);
});

test("withheld refresh replies exhaust a bounded request ledger without creating more requests", async (t) => {
  const f = await fixture(t, "refresh-withheld");
  await f.host.start(start);
  const before = f.host.getHealthSnapshot();
  for (let i = 0; i < 16; i++)
    await assert.rejects(
      f.host.refreshHealth({ timeoutMs: 5 }),
      (e) => e.code === "refresh_timeout",
    );
  await assert.rejects(
    f.host.refreshHealth(),
    (e) => e.code === "refresh_capacity",
  );
  assert.equal(f.host.getHealthSnapshot().sequence, before.sequence);
  assert.equal(f.host.getHealthSnapshot().observedAt, before.observedAt);
  assert.equal((await f.host.dispose()).state, "disposed");
});

const claimHost = async () =>
  (await import("../src/feishu-ws-host.mjs")).claimFeishuWsHostForRegistry;
test("registry claim recognizes only same-module never-started factory hosts", async (t) => {
  const claim = await claimHost();
  assert.equal(typeof claim, "function");
  const f = await fixture(t),
    identity = Object.freeze(Object.create(null));
  for (const fake of [{}, { ...f.host }, Object.create(f.host)])
    assert.throws(
      () => claim(fake, identity),
      (e) => e.code === "host_claim_unavailable",
    );
  const foreign = await import(
    "../src/feishu-ws-host.mjs?foreign-registry-claim"
  );
  assert.throws(
    () =>
      claim(
        foreign.createFeishuWsHost({ runId: "other", generation: 1 }),
        identity,
      ),
    (e) => e.code === "host_claim_unavailable",
  );
  assert.throws(
    () => claim(f.host, null),
    (e) => e.code === "host_claim_unavailable",
  );
  const captured = claim(f.host, identity);
  assert.equal(Object.isFrozen(captured), true);
  assert.deepEqual(Object.keys(captured).sort(), [
    "dispose",
    "getDisposalEvidence",
  ]);
  assert.equal(claim(f.host, identity), captured);
  assert.throws(
    () => claim(f.host, {}),
    (e) => e.code === "host_claim_unavailable",
  );
  await f.host.start(start);
  assert.equal(claim(f.host, identity), captured); // Existing identity, no fresh authority.
  const proof = await captured.dispose();
  assert.equal(proof.grade, "isolated_worker_terminated");
  assert.equal(proof.exitObserved, true);
  assert.equal(proof.terminationConfirmed, true);
  assert.equal(claim(f.host, identity), captured);
});
test("first registry claim after start admission or startup fencing refuses", async (t) => {
  const claim = await claimHost();
  assert.equal(typeof claim, "function");
  const f = await fixture(t, "never");
  const opening = f.host.start(start);
  void opening.catch(() => {});
  assert.throws(
    () => claim(f.host, {}),
    (e) => e.code === "host_claim_unavailable",
  );
  await f.host.dispose();
  await assert.rejects(opening);
  const idle = createFeishuWsHost({ runId: "idle", generation: 1 });
  await idle.dispose();
  assert.throws(
    () => claim(idle, {}),
    (e) => e.code === "host_claim_unavailable",
  );
});
test("captured not_started disposal permanently fences startup without invented exit proof", async () => {
  const claim = await claimHost();
  assert.equal(typeof claim, "function");
  let spawns = 0;
  const host = createFeishuWsHost({
    runId: "unused",
    generation: 1,
    workerFactory() {
      spawns++;
      throw Error("must not spawn");
    },
  });
  const captured = claim(host, {});
  const proof = await captured.dispose();
  assert.equal(proof.state, "not_started");
  assert.equal(proof.grade, "unconfirmed");
  assert.equal(proof.exitObserved, false);
  assert.equal(proof.terminationConfirmed, false);
  await assert.rejects(host.start(start), (e) => e.code === "already_started");
  assert.equal(spawns, 0);
  assert.deepEqual(captured.getDisposalEvidence(), proof);
});

for (const kind of ["false-facade", "empty", "throw"])
  test(`start-admitted ${kind} factory cannot claim never-started cleanup`, async () => {
    const claim = await claimHost();
    const host = createFeishuWsHost({
      runId: "unconfirmed-factory",
      generation: 1,
      workerFactory() {
        if (kind === "throw") throw Error("PRIVATE");
        if (kind === "empty") return undefined;
        return { terminate: () => Promise.resolve(0) };
      },
    });
    const captured = claim(host, {});
    await assert.rejects(host.start(start), { code: "host_unavailable" });
    const proof = await captured.dispose();
    assert.equal(proof.state, "cleanup_unconfirmed");
    assert.equal(proof.grade, "unconfirmed");
    assert.equal(proof.exitObserved, false);
    assert.equal(proof.terminationConfirmed, false);
    await assert.rejects(host.start(start), { code: "already_started" });
  });
