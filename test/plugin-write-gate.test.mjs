import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core.mjs";
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const turn = () => new Promise((r) => setImmediate(r));
async function gate() {
  const m = await import("../src/plugin-write-gate.mjs").catch(() => ({}));
  assert.equal(typeof m.createPluginWriteGate, "function");
  return m.createPluginWriteGate();
}
async function temporary(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), "plugin-write-gate-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return join(dir, "state.json");
}
test("business drain is synchronous while owned final writes remain admitted until seal", async () => {
  const g = await gate();
  g.assertAdmission();
  g.beginDrain();
  assert.throws(() => g.assertAdmission(), { code: "writer_draining" });
  assert.equal(await g.runWrite(() => 42), 42);
  const sealed = g.sealAndDrain();
  assert.equal(g.isSealed(), true);
  assert.equal(g.sealAndDrain(), sealed);
  await assert.rejects(
    g.runWrite(() => {
      throw Error("must not run");
    }),
    { code: "writer_sealed" },
  );
  await sealed;
});
test("seal joins a write registered before synchronous reentrant seal and all pending writes", async () => {
  const g = await gate(),
    a = deferred(),
    b = deferred();
  let sealing,
    done = false;
  const first = g.runWrite(() => {
    sealing = g.sealAndDrain();
    return a.promise;
  });
  void sealing.then(() => (done = true));
  await turn();
  assert.equal(done, false);
  a.resolve();
  await Promise.all([first, sealing]);
  assert.equal(done, true);
  const h = await gate();
  const x = h.runWrite(() => a.promise),
    y = h.runWrite(() => b.promise);
  const both = h.sealAndDrain();
  let drained = false;
  void both.then(() => (drained = true));
  await x;
  await turn();
  assert.equal(drained, false);
  b.resolve();
  await Promise.all([y, both]);
  assert.equal(drained, true);
});
for (const mode of ["throw", "rejected", "then-getter", "then-reject"])
  test(`failed ${mode} write remains a sticky non-quiescent fact`, async () => {
    const g = await gate();
    const errors = [];
    const listener = (e) => errors.push(e);
    process.on("unhandledRejection", listener);
    try {
      await assert.rejects(
        g.runWrite(() => {
          if (mode === "throw") throw Error("PRIVATE");
          if (mode === "rejected") return Promise.reject(Error("PRIVATE"));
          if (mode === "then-getter")
            return Object.defineProperty({}, "then", {
              get() {
                throw Error("PRIVATE");
              },
            });
          return {
            then(_ok, no) {
              no(Error("PRIVATE"));
            },
          };
        }),
        { code: "writer_cleanup_unconfirmed" },
      );
      for (const check of [
        () => g.drain(),
        () => g.sealAndDrain(),
        () => g.drain(),
      ])
        await assert.rejects(check(), { code: "writer_cleanup_unconfirmed" });
      assert.equal(g.isSealed(), true);
      await turn();
      assert.deepEqual(errors, []);
    } finally {
      process.removeListener("unhandledRejection", listener);
    }
  });
test("real Store tracks queued callbacks through publication even when seal precedes their execution", async (t) => {
  const file = await temporary(t),
    g = await gate(),
    s = new Store(file, { writeGate: g });
  await s.load();
  const held = deferred(),
    entered = deferred(),
    published = [];
  s.subscribeCommitted(() => published.push(s.snapshot().events.length));
  const first = s.transact(async (d) => {
    entered.resolve();
    await held.promise;
    d.events.push({ id: "first" });
  });
  await entered.promise;
  const second = s.transact((d) => d.events.push({ id: "second" }));
  const sealing = g.sealAndDrain();
  await assert.rejects(
    s.transact((d) => d.events.push({ id: "late" })),
    { code: "writer_sealed" },
  );
  let done = false;
  void sealing.then(() => (done = true));
  await turn();
  assert.equal(done, false);
  held.resolve();
  await Promise.all([first, second, sealing]);
  assert.deepEqual(published, [1, 2]);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).events, [
    { id: "first" },
    { id: "second" },
  ]);
  await turn();
  assert.deepEqual(s.snapshot().events, [{ id: "first" }, { id: "second" }]);
});
for (const point of ["write", "fsync", "rename"])
  test(`real Store ${point} barrier remains owned until disk publication`, async (t) => {
    const file = await temporary(t),
      g = await gate(),
      s = new Store(file, { writeGate: g });
    await s.load();
    const entered = deferred(),
      resume = deferred();
    const originalOpen = fs.open,
      originalRename = fs.rename;
    if (point === "rename")
      fs.rename = async (...args) => {
        if (args[1] === file) {
          entered.resolve();
          await resume.promise;
        }
        return originalRename(...args);
      };
    else
      fs.open = async (...args) => {
        const h = await originalOpen(...args);
        if (args[0].startsWith(file + ".")) {
          const method = point === "write" ? "writeFile" : "sync",
            original = h[method].bind(h);
          h[method] = async (...a) => {
            entered.resolve();
            await resume.promise;
            return original(...a);
          };
        }
        return h;
      };
    syncBuiltinESMExports();
    t.after(() => {
      fs.open = originalOpen;
      fs.rename = originalRename;
      syncBuiltinESMExports();
      resume.resolve();
    });
    const writing = s.transact((d) => d.events.push({ id: point }));
    await entered.promise;
    const sealing = g.sealAndDrain();
    let done = false;
    void sealing.then(() => (done = true));
    await turn();
    assert.equal(done, false);
    assert.equal(s.snapshot().events.length, 0);
    resume.resolve();
    await Promise.all([writing, sealing]);
    assert.equal(done, true);
    assert.deepEqual(s.snapshot().events, [{ id: point }]);
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).events, [
      { id: point },
    ]);
  });
test("optional Store cleanup failure retains gate instead of translating rejection to drained", async (t) => {
  const file = await temporary(t),
    g = await gate(),
    s = new Store(file, { writeGate: g });
  await s.load();
  const original = fs.rename;
  fs.rename = async (...a) => {
    if (a[1] === file) throw Error("PRIVATE");
    return original(...a);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.rename = original;
    syncBuiltinESMExports();
  });
  await assert.rejects(
    s.transact((d) => d.events.push({ id: "failed" })),
    { code: "writer_cleanup_unconfirmed" },
  );
  assert.equal(s.snapshot().events.length, 0);
  await assert.rejects(g.sealAndDrain(), {
    code: "writer_cleanup_unconfirmed",
  });
});

test("post-publication callbacks cannot admit a late Store mutation after sealing", async (t) => {
  const file = await temporary(t),
    g = await gate(),
    s = new Store(file, { writeGate: g });
  await s.load();
  let late;
  s.subscribeCommitted(() => {
    late = s.transact((d) => d.events.push({ id: "late" }));
    void late.catch(() => {});
  });
  const writing = s.transact((d) => d.events.push({ id: "admitted" })),
    sealing = g.sealAndDrain();
  await Promise.all([writing, sealing]);
  await assert.rejects(late, { code: "writer_sealed" });
  assert.deepEqual(s.snapshot().events, [{ id: "admitted" }]);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).events, [
    { id: "admitted" },
  ]);
});

const bounded = async (p) => {
  let timer;
  try {
    return await Promise.race([
      p,
      new Promise((_, no) => {
        timer = setTimeout(() => no(Error("peer test deadline")), 6000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
const noopShutdown = () => ({
  stopAdmission() {},
  async drainOwnedWork() {},
  async stopWsAndConfirm() {},
  async persistFinalFacts() {},
  async sealAndDrain() {},
  assertReleaseReady() {},
});
async function composition(t, mode) {
  const { fork } = await import("node:child_process"),
    { createOwnerDomainResolver } = await import(
      "../src/plugin-owner-domain.mjs"
    ),
    { acquirePluginOwner } = await import("../src/plugin-owner.mjs");
  const base = await fs.mkdtemp(join(tmpdir(), "owner-physical-drain-")),
    namespace = join(base, "namespace"),
    actual = join(base, "actual");
  const platform = {},
    migration = {},
    resolver = createOwnerDomainResolver({
      verifyPlatformEvidence: (v) => v === platform,
      verifyMigrationEvidence: (v) => v === migration,
    });
  const domain = await resolver.resolveOwnerDomain({
      namespaceOwnerRoot: namespace,
      stateDirectory: actual,
    }),
    qualification = resolver.qualifyOwnerDomain({
      domain,
      platformEvidence: platform,
      migrationEvidence: migration,
    });
  const p = fork(
      new URL("fixtures/plugin-owner-drain-peer.mjs", import.meta.url),
      [],
      { env: {}, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] },
    ),
    exited = deferred(),
    queue = [],
    waiters = [];
  let bytes = 0,
    count = 0;
  p.once("exit", (code, signal) => {
    exited.resolve({ code, signal });
    for (const w of waiters.splice(0)) w.reject(Error("peer exited"));
  });
  p.on("message", (value) => {
    if (++count > 64 || Buffer.byteLength(JSON.stringify(value)) > 8192) {
      p.kill("SIGKILL");
      return;
    }
    const i = waiters.findIndex(
      (w) => w.type === value.type && (!w.stage || w.stage === value.stage),
    );
    if (i < 0) queue.push(value);
    else waiters.splice(i, 1)[0].resolve(value);
  });
  for (const stream of [p.stdout, p.stderr])
    stream.on("data", (b) => {
      bytes += b.length;
      if (bytes > 65536) p.kill("SIGKILL");
    });
  const take = (type, stage) => {
    const i = queue.findIndex(
      (v) => v.type === type && (!stage || v.stage === stage),
    );
    if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
    return bounded(
      new Promise((resolve, reject) =>
        waiters.push({ type, stage, resolve, reject }),
      ),
    );
  };
  t.after(async () => {
    if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
    await bounded(exited.promise);
    await fs.rm(base, { recursive: true, force: true });
  });
  p.send({ command: "init", mode, namespace, actual });
  await take("ready");
  return {
    p,
    take,
    exited,
    file: join(actual, "state.json"),
    send: (command) => p.send({ command }),
    contend: () =>
      acquirePluginOwner({ domain, qualification, shutdown: noopShutdown() }),
  };
}
test("actual child Owner holds reservations through queued Store work, actual worker exit, final facts and seal", async (t) => {
  const f = await composition(t, "normal");
  await assert.rejects(f.contend(), { code: "owner_busy" });
  f.send("close");
  await f.take("closing");
  await f.take("stage", "writes");
  f.send("facts");
  assert.equal((await f.take("facts")).admission, "writer_draining");
  await assert.rejects(f.contend(), { code: "owner_busy" });
  f.send("write-release");
  await f.take("released-write");
  await f.take("stage", "ws");
  await f.take("stage", "actual-worker-exit");
  f.send("facts");
  const held = await f.take("facts");
  assert.equal(held.evidence.exitObserved, true);
  assert.equal(held.evidence.terminationConfirmed, false);
  assert.equal(held.stopped, false);
  assert.equal(held.sealed, false);
  await assert.rejects(f.contend(), { code: "owner_busy" });
  f.send("termination-release");
  await f.take("released-termination");
  await f.take("closed");
  const successor = await f.contend();
  t.after(() => successor.close());
  f.send("late");
  assert.deepEqual(await f.take("late"), {
    type: "late",
    code: "writer_sealed",
    events: ["owned", "final"],
  });
  assert.deepEqual(JSON.parse(await fs.readFile(f.file, "utf8")).events, [
    { id: "owned" },
    { id: "final" },
  ]);
  await successor.close();
});
for (const mode of ["write-failed", "ws-failed"])
  test(`actual child ${mode} cannot release Owner; confirmed process death permits a successor`, async (t) => {
    const f = await composition(t, mode);
    f.send("close");
    await f.take("closing");
    await f.take("refused");
    await assert.rejects(f.contend(), { code: "owner_busy" });
    f.send("facts");
    const facts = await f.take("facts");
    assert.equal(facts.stopped, false);
    assert.equal(facts.sealed, false);
    f.p.kill("SIGKILL");
    const exit = await bounded(f.exited.promise);
    assert.equal(exit.signal, "SIGKILL");
    const successor = await f.contend();
    await successor.close();
  });

test("discarded late callbacks observe refused writes without leaking unhandled rejections", async (t) => {
  const file = await temporary(t),
    g = await gate(),
    s = new Store(file, { writeGate: g });
  await s.load();
  await g.sealAndDrain();
  const errors = [],
    listener = (e) => errors.push(e);
  process.on("unhandledRejection", listener);
  try {
    void g.runWrite(() => {});
    void s.transact((d) => d.events.push({ id: "late" }));
    await turn();
    await turn();
    assert.deepEqual(errors, []);
    assert.deepEqual(s.snapshot().events, []);
  } finally {
    process.removeListener("unhandledRejection", listener);
  }
});

test("seal tracks the returned write promise through deferred result assimilation", async () => {
  const g = await gate(),
    entered = deferred(),
    release = deferred();
  let reads = 0;
  const result = Object.defineProperty({}, "then", {
    get() {
      if (++reads === 1) return undefined;
      return (resolve) => {
        entered.resolve();
        void release.promise.then(() => resolve(42));
      };
    },
  });
  const writing = g.runWrite(() => result);
  await entered.promise;
  const sealing = g.sealAndDrain();
  let done = false;
  void sealing.then(() => (done = true));
  await turn();
  assert.equal(done, false);
  release.resolve();
  assert.equal(await writing, 42);
  await sealing;
  assert.equal(done, true);
});
