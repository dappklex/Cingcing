import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { fork } from "node:child_process";
import { Worker } from "node:worker_threads";
import { mkdtemp, mkdir, realpath, rm, open } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import { acquirePluginOwner } from "../src/plugin-owner.mjs";
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise(
        (_, reject) =>
          (timer = setTimeout(() => reject(Error("fixture deadline")), 4000)),
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const hooks = () => ({
  stopAdmission() {},
  async drainOwnedWork() {},
  async stopWsAndConfirm() {},
  async persistFinalFacts() {},
  async sealAndDrain() {},
  assertReleaseReady() {},
});
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "plugin-owner-"));
  const peerCleanups = [];
  t.after(async () => {
    for (const cleanup of peerCleanups) await cleanup();
    await rm(base, { recursive: true, force: true });
  });
  const namespace = join(base, "namespace"),
    actual = join(base, "actual");
  await mkdir(namespace);
  await mkdir(actual);
  const platform = {},
    migration = {};
  const r = createOwnerDomainResolver({
    verifyPlatformEvidence: (p) => p === platform,
    verifyMigrationEvidence: (p) => p === migration,
  });
  const resolve = async (ns = namespace, root = actual) => {
    const domain = await r.resolveOwnerDomain({
      namespaceOwnerRoot: ns,
      stateDirectory: root,
    });
    const qualification = r.qualifyOwnerDomain({
      domain,
      platformEvidence: platform,
      migrationEvidence: migration,
    });
    return { domain, qualification };
  };
  const input = await resolve();
  return {
    base,
    peerCleanups,
    namespace,
    actual,
    resolve,
    input,
    acquire: (shutdown = hooks()) => acquirePluginOwner({ ...input, shutdown }),
  };
}
async function peer(t, f, options = {}, worker = false) {
  const entry = new URL("fixtures/plugin-owner-peer.mjs", import.meta.url),
    input = { namespace: f.namespace, actual: f.actual, ...options };
  const p = worker
    ? new Worker(entry, {
        workerData: input,
        env: {},
        execArgv: [],
        stdout: true,
        stderr: true,
      })
    : fork(entry, [], {
        // Electron 43's fork wrapper only adds Node mode for string paths;
        // this fixture passes a URL. Never inherit the parent's environment.
        env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {},
        execArgv: [],
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
  const exited = deferred(),
    closed = deferred(),
    stderr = [],
    messages = [],
    waiters = [];
  let stderrBytes = 0;
  const refuseWaiters = (code, signal) => {
    const detail = Buffer.concat(stderr, stderrBytes).toString("utf8");
    for (const waiter of waiters.splice(0))
      waiter.reject(
        Error(
          `fixture exited before reply: ${code}/${signal}${detail ? `\n${detail}` : ""}`,
        ),
      );
  };
  p.once("exit", (code, signal) => {
    exited.resolve({ code, signal });
    if (worker) refuseWaiters(code, signal);
  });
  if (!worker)
    p.once("close", (code, signal) => {
      closed.resolve();
      refuseWaiters(code, signal);
    });
  p.on("error", (e) => {
    for (const w of waiters.splice(0)) w.reject(e);
  });
  p.on("message", (m) => {
    if (JSON.stringify(m).length > 1024 || messages.length > 64)
      throw Error("fixture frame limit");
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(m);
    else messages.push(m);
  });
  let bytes = 0;
  for (const stream of [p.stdout, p.stderr])
    stream?.on("data", (b) => {
      if (stream === p.stderr && stderrBytes < 16384) {
        const part = b.subarray(0, 16384 - stderrBytes);
        stderr.push(Buffer.from(part));
        stderrBytes += part.length;
      }
      bytes += b.length;
      if (bytes > 16384) worker ? void p.terminate() : p.kill("SIGKILL");
    });
  const next = () =>
    bounded(
      messages.length
        ? Promise.resolve(messages.shift())
        : new Promise((resolve, reject) => waiters.push({ resolve, reject })),
    );
  const send = (command) =>
    worker ? p.postMessage({ command }) : p.send({ command });
  let stopping;
  f.peerCleanups.push(
    () =>
      (stopping ??= (async () => {
        if (worker) await p.terminate();
        else if (p.exitCode === null && p.signalCode === null)
          p.kill("SIGKILL");
        await bounded(exited.promise);
        if (!worker) await bounded(closed.promise);
      })()),
  );
  if (!worker) p.send(input);
  assert.equal((await next()).type, "ready");
  return { p, next, send, exited: exited.promise };
}
async function occupy(port) {
  const s = net.createServer((c) => c.destroy());
  await new Promise((resolve, reject) => {
    s.once("error", reject);
    s.listen({ host: "127.0.0.1", port, exclusive: true }, resolve);
  });
  return s;
}
const closeServer = (s) =>
  new Promise((resolve, reject) => s.close((e) => (e ? reject(e) : resolve())));
test("same-process ownership is private, immutable, joins close and permits successor only after close", async (t) => {
  const f = await fixture(t),
    owner = await f.acquire();
  t.after(() => owner.close());
  assert.deepEqual(Object.keys(owner).sort(), [
    "assertActive",
    "beginDrain",
    "close",
  ]);
  assert.equal(Object.isFrozen(owner), true);
  owner.assertActive();
  await assert.rejects(f.acquire(), { code: "owner_busy" });
  owner.beginDrain();
  assert.throws(() => owner.assertActive(), { code: "owner_not_active" });
  const closing = owner.close();
  assert.equal(owner.close(), closing);
  await bounded(closing);
  assert.equal(owner.close(), closing);
  const successor = await f.acquire();
  await successor.close();
  assert.throws(() => owner.assertActive(), { code: "owner_not_active" });
});
test("six complete trusted hooks and private qualification are required before any server construction", async (t) => {
  const f = await fixture(t),
    original = net.createServer;
  let count = 0;
  net.createServer = (...args) => {
    count++;
    return original(...args);
  };
  t.after(() => (net.createServer = original));
  for (const key of Object.keys(hooks())) {
    const shutdown = hooks();
    delete shutdown[key];
    await assert.rejects(acquirePluginOwner({ ...f.input, shutdown }), {
      code: "owner_capability_unavailable",
    });
  }
  await assert.rejects(
    acquirePluginOwner({ ...f.input, qualification: {}, shutdown: hooks() }),
    { code: "owner_capability_unavailable" },
  );
  await assert.rejects(
    acquirePluginOwner({ ...f.input, shutdown: hooks(), port: 0 }),
    { code: "owner_capability_unavailable" },
  );
  assert.equal(count, 0);
});
test("namespace is reserved first and a busy actual port releases only unpublished startup listeners", async (t) => {
  const f = await fixture(t);
  assert.equal(f.input.domain.ports.length, 2);
  const occupant = await occupy(f.input.domain.ports[1]);
  t.after(() => closeServer(occupant));
  const original = net.createServer,
    created = [],
    closed = deferred(),
    calls = [];
  net.createServer = (...args) => {
    const s = original(...args);
    created.push(s);
    const listen = s.listen;
    s.listen = function (options, ...rest) {
      calls.push(options);
      return listen.call(this, options, ...rest);
    };
    if (created.length === 1) s.once("close", closed.resolve);
    return s;
  };
  try {
    await assert.rejects(f.acquire(), { code: "owner_busy" });
    await bounded(closed.promise);
  } finally {
    net.createServer = original;
  }
  assert.deepEqual(
    calls.map((o) => o.port),
    f.input.domain.ports,
  );
  for (const o of calls)
    assert.deepEqual(o, { host: "127.0.0.1", port: o.port, exclusive: true });
  const ns = await occupy(f.input.domain.ports[0]);
  await closeServer(ns);
});
for (const worker of [false, true])
  test(`${worker ? "worker-thread" : "subprocess"} real contender is refused while parent owns`, async (t) => {
    const f = await fixture(t),
      owner = await f.acquire();
    t.after(() => owner.close());
    const child = await peer(t, f, {}, worker);
    child.send("acquire");
    assert.deepEqual(await child.next(), {
      type: "result",
      status: "refused",
      code: "owner_busy",
    });
    await owner.close();
    child.send("acquire");
    assert.equal((await child.next()).status, "owned");
    child.send("close");
    assert.equal((await child.next()).type, "closed");
    child.send("exit");
    await bounded(child.exited);
  });
test("two real process contenders synchronized at acquisition produce exactly one owner", async (t) => {
  const f = await fixture(t),
    a = await peer(t, f),
    b = await peer(t, f);
  a.send("acquire");
  b.send("acquire");
  const results = await Promise.all([a.next(), b.next()]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["owned", "refused"]);
  const winner = results[0].status === "owned" ? a : b;
  winner.send("close");
  assert.equal((await winner.next()).type, "closed");
});
test("only confirmed owner-process death frees the reservation", async (t) => {
  const f = await fixture(t),
    child = await peer(t, f);
  child.send("acquire");
  assert.equal((await child.next()).status, "owned");
  await assert.rejects(f.acquire(), { code: "owner_busy" });
  child.p.kill("SIGKILL");
  const exit = await bounded(child.exited);
  assert.equal(exit.signal, "SIGKILL");
  const successor = await f.acquire();
  await successor.close();
});
test("listener destroys accepted clients without data and ordinary file close does not release ownership", async (t) => {
  const f = await fixture(t),
    owner = await f.acquire();
  t.after(() => owner.close());
  let bytes = 0;
  const client = net.createConnection({
    host: "127.0.0.1",
    port: f.input.domain.ports[0],
  });
  client.on("error", () => {});
  client.on("data", (b) => (bytes += b.length));
  await bounded(new Promise((r) => client.once("close", r)));
  assert.equal(bytes, 0);
  const file = await open(join(f.base, "ordinary"), "w");
  await file.close();
  await assert.rejects(f.acquire(), { code: "owner_busy" });
});
for (const held of [
  "drainOwnedWork",
  "stopWsAndConfirm",
  "persistFinalFacts",
  "sealAndDrain",
])
  test(`close retains ports during deferred ${held} and respects all shutdown ordering`, async (t) => {
    const f = await fixture(t),
      barrier = deferred(),
      entered = deferred(),
      order = [],
      shutdown = hooks();
    for (const name of Object.keys(shutdown))
      shutdown[name] = ["stopAdmission", "assertReleaseReady"].includes(name)
        ? () => {
            order.push(name);
          }
        : async () => {
            order.push(name);
            if (name === held) {
              entered.resolve();
              await barrier.promise;
            }
          };
    const owner = await f.acquire(shutdown);
    t.after(async () => {
      barrier.resolve();
      await owner.close();
    });
    const closing = owner.close();
    assert.equal(order[0], "stopAdmission");
    assert.throws(() => owner.assertActive(), { code: "owner_not_active" });
    await bounded(entered.promise);
    await assert.rejects(f.acquire(), { code: "owner_busy" });
    assert.equal(owner.close(), closing);
    barrier.resolve();
    await bounded(closing);
    assert.deepEqual(order, [
      "stopAdmission",
      "drainOwnedWork",
      "stopWsAndConfirm",
      "persistFinalFacts",
      "sealAndDrain",
      "assertReleaseReady",
    ]);
    const successor = await f.acquire();
    await successor.close();
  });
for (const failHook of Object.keys(hooks()))
  test(`failed ${failHook} retains listeners until actual test-owner process death`, async (t) => {
    const f = await fixture(t),
      child = await peer(t, f, { failHook });
    child.send("acquire");
    assert.equal((await child.next()).status, "owned");
    child.send("close");
    assert.deepEqual(await child.next(), {
      type: "close_failed",
      code: "owner_cleanup_unconfirmed",
    });
    child.send("close");
    assert.equal((await child.next()).type, "close_failed");
    await assert.rejects(f.acquire(), { code: "owner_busy" });
  });
test("post-listening errors fence admission but never close listeners before trusted barriers", async (t) => {
  const f = await fixture(t),
    child = await peer(t, f, { capture: true });
  child.send("acquire");
  assert.equal((await child.next()).status, "owned");
  child.send("error");
  assert.equal((await child.next()).type, "injected");
  child.send("assert");
  assert.equal((await child.next()).type, "inactive");
  await assert.rejects(f.acquire(), { code: "owner_busy" });
  child.send("close");
  assert.equal((await child.next()).type, "closed");
});
test("unexpected listener close is an invariant failure, never a reusable owner capability", async (t) => {
  const f = await fixture(t),
    child = await peer(t, f, { capture: true });
  child.send("acquire");
  assert.equal((await child.next()).status, "owned");
  child.send("raw-close");
  assert.equal((await child.next()).type, "raw_closed");
  child.send("assert");
  assert.equal((await child.next()).type, "inactive");
  child.send("close");
  assert.equal((await child.next()).type, "close_failed");
});
test("bound 10s timeout fences late listening and prevents a second local reservation until actual close", async (t) => {
  const f = await fixture(t),
    original = net.Server.prototype.listen,
    captured = deferred(),
    lateClosed = deferred();
  let held,
    count = 0;
  net.Server.prototype.listen = function (options) {
    count++;
    held = { server: this, options };
    this.once("close", lateClosed.resolve);
    captured.resolve();
    return this;
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const acquiring = f.acquire(),
    refused = assert.rejects(acquiring, { code: "owner_bind_failed" });
  await captured.promise;
  t.mock.timers.tick(10000);
  await refused;
  await assert.rejects(f.acquire(), { code: "owner_busy" });
  assert.equal(count, 1);
  net.Server.prototype.listen = original;
  t.mock.timers.reset();
  t.after(() => {
    net.Server.prototype.listen = original;
  });
  original.call(held.server, held.options);
  await bounded(lateClosed.promise);
  const owner = await f.acquire();
  await owner.close();
});
test("v1 collision uses the same single required port and refuses an existing occupant", async (t) => {
  const f = await fixture(t),
    base = await realpath(f.base),
    seen = new Map();
  let pair;
  const port = (p) =>
    49152 +
    (createHash("sha256")
      .update(`cingcing-owner-v1\0${p}`, "utf8")
      .digest()
      .readUInt32BE(0) %
      16384);
  for (let i = 0; i <= 16384; i++) {
    const path = join(base, `collision${i}`),
      n = port(path);
    if (seen.has(n)) {
      pair = [seen.get(n), path];
      break;
    }
    seen.set(n, path);
  }
  await mkdir(pair[0]);
  await mkdir(pair[1]);
  const input = await f.resolve(pair[0], pair[1]);
  assert.equal(input.domain.ports.length, 1);
  const occupant = await occupy(input.domain.ports[0]);
  t.after(() => closeServer(occupant));
  await assert.rejects(acquirePluginOwner({ ...input, shutdown: hooks() }), {
    code: "owner_busy",
  });
});

test("real worker exit, not the worker's receipt alone, gates parent listener release", async (t) => {
  const f = await fixture(t),
    child = await peer(t, f, { mode: "idle" }, true),
    entered = deferred();
  const shutdown = hooks();
  shutdown.stopWsAndConfirm = async () => {
    entered.resolve();
    await child.exited;
  };
  const owner = await f.acquire(shutdown);
  t.after(async () => {
    await child.p.terminate();
    await owner.close();
  });
  const closing = owner.close();
  await bounded(entered.promise);
  await assert.rejects(f.acquire(), { code: "owner_busy" });
  assert.ok(child.p.threadId > 0);
  child.send("exit");
  await bounded(child.exited);
  await bounded(closing);
  assert.equal(child.p.threadId, -1);
  const successor = await f.acquire();
  await successor.close();
});
test("server close callback without actual close event cannot confirm release", async (t) => {
  const f = await fixture(t),
    original = net.createServer,
    servers = [];
  net.createServer = (...args) => {
    const server = original(...args);
    servers.push(server);
    return server;
  };
  let owner;
  try {
    owner = await f.acquire();
  } finally {
    net.createServer = original;
  }
  const server = servers[0],
    realClose = server.close;
  server.close = (callback) => {
    callback();
    return server;
  };
  let settled = false;
  const closing = owner.close().then(() => {
    settled = true;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  await assert.rejects(f.acquire(), { code: "owner_busy" });
  server.close = realClose;
  await closeServer(server);
  await bounded(closing);
  const successor = await f.acquire();
  await successor.close();
});
for (const [oddHook, result] of [
  ["drainOwnedWork", "sync"],
  ["stopWsAndConfirm", "json"],
  ["sealAndDrain", "getter"],
  ["persistFinalFacts", "true"],
  ["stopAdmission", "sync-promise"],
  ["assertReleaseReady", "sync-promise"],
])
  test(`unknown ${oddHook}/${result} never proves shutdown and consumes rejection`, async (t) => {
    const f = await fixture(t),
      child = await peer(t, f, { oddHook, result });
    child.send("acquire");
    assert.equal((await child.next()).status, "owned");
    child.send("close");
    assert.deepEqual(await child.next(), {
      type: "close_failed",
      code: "owner_cleanup_unconfirmed",
    });
    child.send("assert");
    assert.equal((await child.next()).type, "inactive");
    await assert.rejects(f.acquire(), { code: "owner_busy" });
  });

test("required listener closing during partial acquisition cannot publish an Owner", async (t) => {
  const f = await fixture(t),
    originalCreate = net.createServer,
    originalListen = net.Server.prototype.listen;
  const servers = [],
    lateClosed = deferred();
  let count = 0,
    unexpected;
  net.createServer = (...args) => {
    const s = originalCreate(...args);
    servers.push(s);
    if (servers.length === 2) s.once("close", lateClosed.resolve);
    return s;
  };
  net.Server.prototype.listen = function (options) {
    if (++count === 2) {
      servers[0].close(() => originalListen.call(this, options));
      return this;
    }
    return originalListen.call(this, options);
  };
  try {
    const result = await f.acquire().then(
      (o) => {
        unexpected = o;
        return "published";
      },
      (e) => e.code,
    );
    assert.equal(result, "owner_bind_failed");
  } finally {
    net.createServer = originalCreate;
    net.Server.prototype.listen = originalListen;
    if (unexpected) await unexpected.close();
  }
  await bounded(lateClosed.promise);
});

test("different actual state roots still contend on the same namespace first", async (t) => {
  const f = await fixture(t),
    other = join(f.base, "other-actual");
  await mkdir(other);
  const input = await f.resolve(f.namespace, other),
    owner = await f.acquire();
  t.after(() => owner.close());
  await assert.rejects(acquirePluginOwner({ ...input, shutdown: hooks() }), {
    code: "owner_busy",
  });
  await owner.close();
  const successor = await acquirePluginOwner({ ...input, shutdown: hooks() });
  await successor.close();
});

test("reentrant close from synchronous stopAdmission joins exactly one shutdown", async (t) => {
  const f = await fixture(t),
    shutdown = hooks();
  let owner,
    joined,
    drains = 0;
  shutdown.stopAdmission = () => {
    joined = owner.close();
  };
  shutdown.drainOwnedWork = async () => {
    drains++;
  };
  owner = await f.acquire(shutdown);
  const closing = owner.close();
  await bounded(closing);
  assert.equal(joined, closing);
  assert.equal(drains, 1);
});

test("elapsed acquisition deadline refuses listening even before timer callback executes", async (t) => {
  const f = await fixture(t),
    originalListen = net.Server.prototype.listen,
    descriptor = Object.getOwnPropertyDescriptor(performance, "now");
  let elapsed = 0,
    server,
    unexpected;
  const closed = deferred();
  Object.defineProperty(performance, "now", {
    configurable: true,
    value: () => elapsed,
  });
  net.Server.prototype.listen = function (options) {
    server = this;
    this.once("close", closed.resolve);
    elapsed = 10001;
    return originalListen.call(this, options);
  };
  try {
    const result = await f.acquire().then(
      (o) => {
        unexpected = o;
        return "published";
      },
      (e) => e.code,
    );
    assert.equal(result, "owner_bind_failed");
  } finally {
    net.Server.prototype.listen = originalListen;
    if (descriptor) Object.defineProperty(performance, "now", descriptor);
    else delete performance.now;
    if (unexpected) await unexpected.close();
  }
  assert.ok(server);
  await bounded(closed.promise);
});

for (const verifier of ["platform", "migration"])
  for (const action of ["beginDrain", "close"])
    test(`assertActive rejects ${verifier} verifier reentry into ${action} before protected work`, async (t) => {
      const f = await fixture(t),
        platform = {},
        migration = {},
        barrier = deferred();
      let onCheck = () => {},
        joined,
        stops = 0,
        drains = 0,
        protectedWork = 0;
      const resolver = createOwnerDomainResolver({
        verifyPlatformEvidence: (p) => {
          if (verifier === "platform") onCheck();
          return p === platform;
        },
        verifyMigrationEvidence: (p) => {
          if (verifier === "migration") onCheck();
          return p === migration;
        },
      });
      const domain = await resolver.resolveOwnerDomain({
        namespaceOwnerRoot: f.namespace,
        stateDirectory: f.actual,
      });
      const qualification = resolver.qualifyOwnerDomain({
        domain,
        platformEvidence: platform,
        migrationEvidence: migration,
      });
      const shutdown = hooks();
      shutdown.stopAdmission = () => {
        stops++;
      };
      shutdown.drainOwnedWork = async () => {
        drains++;
        await barrier.promise;
      };
      const owner = await acquirePluginOwner({
        domain,
        qualification,
        shutdown,
      });
      t.after(async () => {
        barrier.resolve();
        await owner.close();
      });
      onCheck = () => {
        if (action === "close") joined = owner.close();
        else owner.beginDrain();
      };
      assert.throws(
        () => {
          owner.assertActive();
          protectedWork++;
        },
        { code: "owner_not_active" },
      );
      assert.equal(protectedWork, 0);
      assert.equal(stops, 1);
      onCheck = () => {};
      const closing = owner.close();
      if (action === "close") assert.equal(closing, joined);
      assert.equal(owner.close(), closing);
      assert.throws(() => owner.assertActive(), { code: "owner_not_active" });
      await assert.rejects(f.acquire(), { code: "owner_busy" });
      barrier.resolve();
      await bounded(closing);
      assert.equal(drains, 1);
      assert.equal(stops, 1);
      assert.throws(
        () => {
          owner.assertActive();
          protectedWork++;
        },
        { code: "owner_not_active" },
      );
      assert.equal(protectedWork, 0);
      const successor = await f.acquire();
      await successor.close();
    });
