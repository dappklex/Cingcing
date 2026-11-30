import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFeishuWsHost } from "../src/feishu-ws-host.mjs";
const start = {
  appId: "fake-app",
  appSecret: "FAKE_SECRET_ONLY_IPC",
  botId: "fake-bot",
};
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const turn = () => new Promise((r) => setImmediate(r));
async function bounded(p, label = "fixture") {
  let timer;
  try {
    return await Promise.race([
      p,
      new Promise((_, no) => {
        timer = setTimeout(() => no(Error(label + " deadline")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function registry() {
  const m = await import("../src/plugin-ws-registry.mjs").catch(() => ({}));
  assert.equal(typeof m.createPluginWsRegistry, "function");
  return m.createPluginWsRegistry();
}
async function fixture(
  t,
  scenario = "normal",
  termination = "normal",
  timeout = 1000,
) {
  const dir = await mkdtemp(join(tmpdir(), "owner-ws-registry-")),
    gate = new Int32Array(new SharedArrayBuffer(8)),
    exited = deferred(),
    releaseTermination = deferred(),
    handshake = deferred();
  let worker,
    terminate,
    spawns = 0;
  const host = createFeishuWsHost({
    runId: "test-registry",
    generation: 3,
    onHealth: (h) => {
      if (
        h.state === "connecting" &&
        (scenario !== "held-handshake" || h.sequence >= 2)
      )
        handshake.resolve();
    },
    startTimeoutMs: 2000,
    disposalTimeoutMs: timeout,
    workerFactory(entry, opts) {
      spawns++;
      worker = new Worker(
        new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
        {
          ...opts,
          workerData: {
            scenario,
            marker: join(dir, "marker"),
            gate: gate.buffer,
          },
        },
      );
      worker.once("exit", (code) => exited.resolve(code));
      terminate = worker.terminate.bind(worker);
      if (termination === "resolved-no-exit")
        worker.terminate = () => Promise.resolve(0);
      if (termination === "reject")
        worker.terminate = () => Promise.reject(Error("PRIVATE"));
      if (termination === "throw")
        worker.terminate = () => {
          throw Error("PRIVATE");
        };
      if (termination === "held")
        worker.terminate = () => {
          void terminate();
          return releaseTermination.promise;
        };
      return worker;
    },
  });
  t.after(async () => {
    releaseTermination.resolve(0);
    await terminate?.();
    await host.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    host,
    dir,
    exited,
    releaseTermination,
    handshake,
    releaseHandshake() {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    },
    get spawns() {
      return spawns;
    },
  };
}
test("only actual factory host before start is registrable and duplicates retain one captured identity", async (t) => {
  const r = await registry(),
    s = await registry(),
    f = await fixture(t);
  assert.throws(
    () =>
      r.track({
        dispose: async () => ({ state: "disposed" }),
        getDisposalEvidence: () => ({
          exitObserved: true,
          terminationConfirmed: true,
        }),
      }),
    { code: "host_claim_unavailable" },
  );
  assert.throws(() => r.track({ ...f.host }), {
    code: "host_claim_unavailable",
  });
  r.track(f.host);
  r.track(f.host);
  assert.throws(() => s.track(f.host), { code: "host_claim_unavailable" });
  await f.host.start(start);
  r.track(f.host);
  assert.throws(() => s.track(f.host), { code: "host_claim_unavailable" });
  assert.equal(f.spawns, 1);
  await r.stopAndConfirm();
  assert.equal(r.isStopped(), true);
  assert.equal(s.isStopped(), false);
});
test("new registry rejects start-admitted host without replacing or stopping it", async (t) => {
  const r = await registry(),
    f = await fixture(t, "never");
  const opening = f.host.start(start);
  void opening.catch(() => {});
  assert.throws(() => r.track(f.host), { code: "host_claim_unavailable" });
  assert.equal(f.spawns, 1);
  assert.equal(f.host.getDisposalEvidence().exitObserved, false);
  await f.host.dispose();
  await assert.rejects(opening);
});
test("never-started captured disposal fences startup and stop joins permanently", async (t) => {
  const r = await registry(),
    f = await fixture(t);
  r.track(f.host);
  const closing = r.stopAndConfirm();
  assert.equal(r.stopAndConfirm(), closing);
  assert.throws(() => r.track(f.host), { code: "ws_registry_draining" });
  await closing;
  assert.equal(r.isStopped(), true);
  const proof = f.host.getDisposalEvidence();
  assert.equal(proof.state, "not_started");
  assert.equal(proof.grade, "unconfirmed");
  await assert.rejects(f.host.start(start), { code: "already_started" });
  assert.equal(f.spawns, 0);
});
test("pending and active real workers all require both exit and termination fulfillment", async (t) => {
  const r = await registry(),
    a = await fixture(t),
    b = await fixture(t, "never", "held");
  r.track(a.host);
  r.track(b.host);
  await a.host.start(start);
  const opening = b.host.start(start);
  void opening.catch(() => {});
  const closing = r.stopAndConfirm();
  let done = false;
  void closing.then(() => (done = true));
  await bounded(b.exited.promise);
  await turn();
  assert.equal(done, false);
  assert.equal(r.isStopped(), false);
  const p = b.host.getDisposalEvidence();
  assert.equal(p.exitObserved, true);
  assert.equal(p.terminationConfirmed, false);
  b.releaseTermination.resolve(0);
  await bounded(closing);
  await assert.rejects(opening);
  assert.equal(r.isStopped(), true);
  assert.equal(
    a.host.getDisposalEvidence().grade,
    "isolated_worker_terminated",
  );
});
for (const kind of ["resolved-no-exit", "held", "reject", "throw"])
  test(`unconfirmed ${kind} retains registry failure despite fulfilled or rejected disposal`, async (t) => {
    const r = await registry(),
      f = await fixture(t, "normal", kind, 100);
    r.track(f.host);
    await f.host.start(start);
    const errors = [],
      listener = (e) => errors.push(e);
    process.on("unhandledRejection", listener);
    try {
      const closing = r.stopAndConfirm();
      await assert.rejects(closing, { code: "ws_cleanup_unconfirmed" });
      assert.equal(r.isStopped(), false);
      assert.equal(r.stopAndConfirm(), closing);
      if (kind === "held") {
        assert.equal(f.host.getDisposalEvidence().exitObserved, true);
        f.releaseTermination.resolve(0);
        await turn();
      }
      assert.throws(() => r.track(f.host), { code: "ws_registry_draining" });
      await turn();
      assert.deepEqual(errors, []);
    } finally {
      process.removeListener("unhandledRejection", listener);
    }
  });
for (const scenario of ["never", "held-handshake"])
  test(`verified termination prevents pending ${scenario} handshake publication`, async (t) => {
    const r = await registry(),
      f = await fixture(t, scenario);
    r.track(f.host);
    const opening = f.host.start(start);
    void opening.catch(() => {});
    await bounded(f.handshake.promise);
    await bounded(r.stopAndConfirm());
    await assert.rejects(opening);
    assert.equal(r.isStopped(), true);
    await bounded(f.exited.promise);
    f.releaseHandshake(); // Release only after real exit; no future JS may run.
    await assert.rejects(readFile(join(f.dir, "marker")), { code: "ENOENT" });
    await assert.rejects(f.host.start(start), { code: "already_started" });
    assert.equal(f.spawns, 1);
  });
test("already retired actual host remains registered until stop confirms its original worker", async (t) => {
  const r = await registry(),
    f = await fixture(t);
  r.track(f.host);
  await f.host.start(start);
  await f.host.dispose();
  r.track(f.host);
  await r.stopAndConfirm();
  assert.equal(r.isStopped(), true);
  assert.equal(f.spawns, 1);
});

test("unknown asynchronous factory cannot be reclassified as not_started or forgotten after late cleanup", async (t) => {
  const r = await registry(),
    late = deferred(),
    exited = deferred();
  let worker,
    spawns = 0;
  const host = createFeishuWsHost({
    runId: "late-factory",
    generation: 1,
    disposalTimeoutMs: 1000,
    workerFactory() {
      spawns++;
      return late.promise;
    },
  });
  t.after(async () => {
    await worker?.terminate();
    await host.dispose();
  });
  r.track(host);
  await assert.rejects(host.start(start), { code: "host_unavailable" });
  const closing = r.stopAndConfirm();
  await assert.rejects(closing, { code: "ws_cleanup_unconfirmed" });
  assert.equal(r.isStopped(), false);
  assert.equal(host.getDisposalEvidence().state, "cleanup_unconfirmed");
  worker = new Worker(
    new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
    {
      env: {},
      execArgv: [],
      stdout: true,
      stderr: true,
      workerData: { scenario: "never" },
    },
  );
  worker.once("exit", (code) => exited.resolve(code));
  late.resolve(worker);
  await bounded(exited.promise);
  await host.dispose();
  assert.equal(spawns, 1);
  assert.equal(r.isStopped(), false);
  assert.equal(r.stopAndConfirm(), closing);
  await assert.rejects(host.start(start), { code: "already_started" });
});
test("registration capacity refuses before claiming or starting an additional host", async () => {
  const r = await registry(),
    s = await registry();
  let spawns = 0;
  const make = () =>
    createFeishuWsHost({
      runId: "capacity",
      generation: 1,
      workerFactory() {
        spawns++;
        throw Error("PRIVATE");
      },
    });
  for (let i = 0; i < 1024; i++) r.track(make());
  const overflow = make();
  assert.throws(() => r.track(overflow), { code: "ws_registry_capacity" });
  s.track(overflow);
  await Promise.all([r.stopAndConfirm(), s.stopAndConfirm()]);
  assert.equal(spawns, 0);
  assert.equal(r.isStopped(), true);
});
test("track after draining refuses a fresh host before any worker or adoption", async (t) => {
  const r = await registry(),
    f = await fixture(t),
    other = await registry();
  const closing = r.stopAndConfirm();
  assert.throws(() => r.track(f.host), { code: "ws_registry_draining" });
  assert.equal(f.spawns, 0);
  other.track(f.host);
  await Promise.all([closing, other.stopAndConfirm()]);
  assert.equal(f.spawns, 0);
  await assert.rejects(f.host.start(start), { code: "already_started" });
});

test("stop publishes its single join before a trusted termination hook can synchronously reenter", async (t) => {
  const r = await registry();
  let worker,
    original,
    joined,
    once = false,
    calls = 0;
  const host = createFeishuWsHost({
    runId: "reentrant-stop",
    generation: 1,
    disposalTimeoutMs: 1000,
    workerFactory(entry, opts) {
      worker = new Worker(
        new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
        { ...opts, workerData: { scenario: "normal" } },
      );
      original = worker.terminate.bind(worker);
      worker.terminate = () => {
        calls++;
        if (!once) {
          once = true;
          joined = r.stopAndConfirm();
        }
        return original();
      };
      return worker;
    },
  });
  t.after(async () => {
    await original?.();
    await host.dispose();
  });
  r.track(host);
  await host.start(start);
  const closing = r.stopAndConfirm();
  assert.equal(joined, closing);
  await bounded(closing);
  assert.equal(calls, 1);
  assert.equal(r.isStopped(), true);
});

for (const kind of ["false-facade", "empty", "throw", "async-false-facade"])
  test(`registry retains start-admitted ${kind} uncertainty instead of accepting not_started`, async () => {
    const r = await registry(),
      host = createFeishuWsHost({
        runId: "unconfirmed-registry",
        generation: 1,
        workerFactory() {
          if (kind === "throw") throw Error("PRIVATE");
          if (kind === "empty") return undefined;
          if (kind === "async-false-facade") return Promise.resolve({});
          return { terminate: () => Promise.resolve(0) };
        },
      });
    r.track(host);
    await assert.rejects(host.start(start), { code: "host_unavailable" });
    const closing = r.stopAndConfirm();
    await assert.rejects(closing, { code: "ws_cleanup_unconfirmed" });
    assert.equal(r.isStopped(), false);
    assert.equal(r.stopAndConfirm(), closing);
    assert.throws(() => r.track(host), { code: "ws_registry_draining" });
  });
