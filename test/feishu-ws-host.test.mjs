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
async function fixture(t, scenario = "normal", extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ws-isolation-"));
  let worker, originalTerminate;
  const events = [],
    faults = [];
  let connected;
  const ready = new Promise((r) => (connected = r));
  const host = createFeishuWsHost({
    runId: "fake-run",
    generation: 7,
    onEvent: (e) => events.push(e),
    onFault: (f) => faults.push(f),
    onHealth: (h) => {
      if (h.state === "connecting") connected();
    },
    startTimeoutMs: 1000,
    disposalTimeoutMs: 100,
    workerFactory: (entry, options) => {
      assert.deepEqual(options.env, {});
      assert.deepEqual(options.argv, []);
      worker = new Worker(
        new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
        { ...options, workerData: { scenario, marker: join(dir, "marker") } },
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
    ...extra,
  });
  t.after(async () => {
    await originalTerminate?.();
    await host.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    host,
    events,
    faults,
    ready,
    dir,
    get worker() {
      return worker;
    },
  };
}

test("owned worker starts through private encoded IPC and only termination plus exit attests disposal", async (t) => {
  const f = await fixture(t);
  await f.host.start(start);
  await delay(10);
  assert.equal(f.host.getHealthSnapshot().state, "connected");
  assert.equal(f.host.getHealthSnapshot().capabilities.cardEvents, false);
  assert.equal(f.host.getHealthSnapshot().capabilities.commentEvents, false);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].text, "synthetic");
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
    await f.ready;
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
test("sender lifetime and receiver backlog quotas fail visibly closed", async (t) => {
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
  const f = await fixture(t, "normal", {
    onEvent: () => Promise.reject(new Error("synthetic")),
  });
  await f.host.start(start);
  await delay(30);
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
  const h = createFeishuWsHost({
    runId: "r",
    generation: 1,
    disposalTimeoutMs: 500,
    workerFactory: (_entry, options) => {
      worker = new Worker(
        new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
        { ...options, workerData: { scenario: "never" } },
      );
      return Promise.resolve(worker);
    },
  });
  t.after(() => worker?.terminate());
  await assert.rejects(h.start(start), (e) => e.code === "host_unavailable");
  await delay(30);
  assert.equal((await h.dispose()).state, "disposed");
  assert.equal(worker.threadId, -1);
});
