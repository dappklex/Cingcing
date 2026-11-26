import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as entry from "../src/main.mjs";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import { createCredentialBootstrapIssuer } from "../src/credential-bootstrap.mjs";
import { Store } from "../src/core.mjs";

async function setup(t) {
  const base = await fs.mkdtemp(join(tmpdir(), "plugin-owner-integration-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const platform = {},
    migration = {},
    fresh = {},
    resolver = createOwnerDomainResolver({
      verifyPlatformEvidence: (e) => e === platform,
      verifyMigrationEvidence: (e) => e === migration,
    });
  const domain = await resolver.resolveOwnerDomain({
    namespaceOwnerRoot: join(base, "ns"),
    stateDirectory: join(base, "state"),
  });
  const qualification = resolver.qualifyOwnerDomain({
    domain,
    platformEvidence: platform,
    migrationEvidence: migration,
  });
  const issuer = createCredentialBootstrapIssuer({
    verifyFreshNamespaceEvidence: (e) => e === fresh,
  });
  const handlers = new Map(),
    calls = [],
    values = new Map();
  const host = {
    host: {
      has: () => true,
      async call(name, args) {
        calls.push(name);
        if (name === "secrets.get")
          return { value: values.get(args.key) ?? null };
        if (name === "secrets.set") {
          values.set(args.key, args.value);
          return { ok: true };
        }
        return {};
      },
    },
    panels: {
      handle(name, fn) {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: {
      register(name, fn) {
        handlers.set(name, fn);
        return { dispose() {} };
      },
    },
    events: {
      on() {
        return { dispose() {} };
      },
    },
  };
  const config = {
    domain,
    qualification,
    bootstrapIssuer: issuer,
    issueBootstrapProof: (owner) =>
      issuer.issue({ owner, domain, evidence: fresh }),
    connectionFactory() {
      throw Error("unused fake connection");
    },
  };
  return {
    base,
    resolver,
    domain,
    qualification,
    issuer,
    config,
    host,
    handlers,
    calls,
    values,
  };
}
function start(f, options = {}) {
  assert.equal(typeof entry.createAtomicPlugin, "function");
  return entry.createAtomicPlugin(f.host, f.config, {
    orca: {
      async workspaces() {
        return [];
      },
    },
    native: null,
    ...options,
  });
}
test("atomic constructor rejects copied qualification before Store.load or host invocation", async (t) => {
  const f = await setup(t),
    load = Store.prototype.load;
  let loads = 0;
  Store.prototype.load = async function (...a) {
    loads++;
    return load.apply(this, a);
  };
  try {
    f.config.qualification = { ...f.qualification };
    const handle = start(f);
    await assert.rejects(handle.ready);
    await assert.rejects(handle.close());
    assert.equal(loads, 0);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(await fs.readdir(f.domain.actualRoot), []);
  } finally {
    Store.prototype.load = load;
  }
});
test("disabled composition starts a gated Store and closes before successor can use namespace", async (t) => {
  const f = await setup(t),
    handle = start(f),
    instance = await handle.ready.catch((error) =>
      assert.fail(
        `atomic init failed at ${Object.getOwnPropertyDescriptor(error, "stage")?.value ?? "unknown"}`,
      ),
    );
  t.after(() => handle.close());
  await instance.recovery;
  assert.throws(() => {
    instance.store.file = join(f.base, "foreign.json");
  });
  const old = f.handlers.get("settings");
  await old({
    timezone: "Asia/Shanghai",
    quietStart: 23,
    quietEnd: 7,
    dailyBudget: 12,
  });
  await handle.close();
  await assert.rejects(async () =>
    old({
      timezone: "Asia/Shanghai",
      quietStart: 22,
      quietEnd: 8,
      dailyBudget: 10,
    }),
  );
  await assert.rejects(async () =>
    instance.store.transact((s) => {
      s.settings.dailyBudget = 999;
    }),
  );
  await assert.rejects(
    instance.runtime.agentAction("p", { action: "send", text: "fake" }),
  );
  assert.equal(
    (await fs.readdir(f.domain.actualRoot)).includes("worker.lock"),
    false,
  );
});
test("close immediately after trusted constructor retains acquisition and prevents startup load", async (t) => {
  const f = await setup(t),
    load = Store.prototype.load;
  let loads = 0;
  Store.prototype.load = async function (...a) {
    loads++;
    return load.apply(this, a);
  };
  try {
    const handle = start(f),
      closing = handle.close();
    await closing;
    await assert.rejects(handle.ready);
    assert.equal(loads, 0);
    assert.deepEqual(f.calls, []);
  } finally {
    Store.prototype.load = load;
  }
});

import { fixture, deferred } from "./fixtures/plugin-atomic-fixture.mjs";
import { until } from "./fixtures/isolated-feishu-adapter.mjs";
import { Runtime } from "../src/runtime.mjs";
import { spawnSync } from "node:child_process";

test("atomic terminal recovery confirms Worker exit and deduplicates the same Feishu message across generations", async (t) => {
  let periodicCheck;
  const setInterval = globalThis.setInterval;
  t.mock.method(globalThis, "setInterval", (fn, delay, ...args) => {
    if (delay === 30_000) periodicCheck = fn;
    return setInterval(fn, delay, ...args);
  });
  const gates = [];
  const f = await fixture(t, {
    wsFixture(index) {
      const gate = new Int32Array(new SharedArrayBuffer(64));
      gates.push(gate);
      return {
        gate: gate.buffer,
        scenario: index === 1 ? "post-ready-terminal" : "normal",
        raw: {
          event_id: "same-event",
          sender: { sender_type: "user", sender_id: { open_id: "FAKE-OWNER" } },
          message: {
            message_id: "same-message",
            chat_id: "FAKE-ORIGINAL",
            chat_type: "p2p",
            message_type: "text",
            content: '{"text":"synthetic input"}',
          },
        },
      };
    },
  });
  const seed = await f.seed();
  await seed.transact((s) => s.messages.push({
    id: "unknown-send", projectId: "p", direction: "outbound",
    status: "uncertain", text: "synthetic unknown send", createdAt: 1,
  }));
  const instance = await f.start().ready;
  await instance.recovery;
  const { runtime, store } = instance;
  const first = gates[0];
  const advance = (gate) => {
    Atomics.add(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  advance(first);
  await until(() => Atomics.load(first, 4) === 1, "original ingress ACK");
  assert.equal(f.counts.models, 1);
  const before = store.snapshot();
  assert.equal(before.deliveries.at(-1).status, "turn_started");
  assert.equal(before.messages.find((m) => m.id === "unknown-send").status, "uncertain");

  Atomics.store(first, 8, 1);
  advance(first);
  await until(() => runtime.project("p").connectionStatus === "error", "terminal SDK fault");
  periodicCheck();
  await until(() => runtime.project("p").connectionStatus === "connected", "periodic recovery");
  assert.equal(f.counts.workers, 2);
  assert.equal(f.hosts[0].getDisposalEvidence().grade, "isolated_worker_terminated");
  assert.equal(f.workers[0].threadId, -1);
  assert.equal(runtime.project("p").connectionStatus, "connected");
  assert.equal(runtime.project("p").componentHealth.transport.generation, 2);

  const next = gates[1];
  advance(next);
  await until(() => Atomics.load(next, 4) === 1, "cross-generation duplicate ingress ACK");
  const after = store.snapshot();
  assert.deepEqual(after.messages, before.messages);
  assert.deepEqual(after.deliveries, before.deliveries);
  assert.equal(f.counts.models, 1);
  assert.equal(f.counts.sends, 0);
});

function held(domain) {
  const r = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import net from 'node:net';for(const port of JSON.parse(process.argv[1]))await new Promise((yes,no)=>{const s=net.createServer();s.once('error',e=>e.code==='EADDRINUSE'?yes():no(e));s.once('listening',()=>s.close(()=>no(Error('released'))));s.listen({host:'127.0.0.1',port,exclusive:true})});`,
      JSON.stringify(domain.ports),
    ],
    { env: {}, timeout: 7000, encoding: "utf8", maxBuffer: 4096 },
  );
  assert.equal(r.error, undefined);
  assert.equal(r.status, 0);
}
test("two actual roots sharing namespace cannot load a second writer while first owner lives", async (t) => {
  const a = await fixture(t),
    first = a.start(),
    instance = await first.ready;
  await instance.recovery;
  const b = await fixture(null, {
      base: a.base,
      state: "other",
      values: a.values,
    }),
    second = b.start();
  await assert.rejects(second.ready);
  await assert.rejects(second.close());
  assert.deepEqual(b.counts, {
    get: 0,
    set: 0,
    status: 0,
    sends: 0,
    workers: 0,
    models: 0,
    contexts: 0,
    controls: 0,
  });
  await first.close();
  const next = b.start(),
    successor = await next.ready;
  await successor.recovery;
  await next.close();
});
test("pending actual credential set finishes exact metadata during normal owner drain without redispatch", async (t) => {
  const f = await fixture(t),
    handle = f.start(),
    instance = await handle.ready;
  await instance.recovery;
  f.state.setGate = deferred();
  const setting = instance.runtime.secrets.set("app:FAKE", "FAKE-ONLY"),
    before = f.counts.set;
  await f.entered.promise;
  let closed = false;
  const closing = handle.close().then(() => {
    closed = true;
  });
  await assert.rejects(instance.runtime.secrets.get("token:other"));
  held(f.domain);
  assert.equal(closed, false);
  f.state.setGate.resolve();
  await setting;
  await closing;
  assert.equal(f.counts.set, before + 1);
  assert.equal(
    JSON.parse(
      await fs.readFile(
        join(f.domain.namespaceRoot, "credential-intents.json"),
        "utf8",
      ),
    ).keys["app:FAKE"].phase,
    "acknowledged",
  );
});
test("actual WS worker exit AND terminate confirmation precede owner release; old callbacks do nothing", async (t) => {
  const f = await fixture(t, { heldTermination: true });
  const seed = await f.seed();
  await seed.transact((s) => {
    s.projects[0].defaultTarget = "owner";
    s.projects[0].chatTargets = { "FAKE-ORIGINAL": "owner" };
    s.settings = {
      timezone: "Asia/Shanghai",
      quietStart: 22,
      quietEnd: 8,
      dailyBudget: 7,
    };
    s.messages.push({
      id: "historical-uncertain",
      projectId: "p",
      direction: "outbound",
      status: "uncertain",
      chatId: "FAKE-ORIGINAL",
      chatType: "p2p",
      replyTo: "historical",
      text: "FAKE-UNCONFIRMED",
      createdAt: 1,
    });
  });
  const handle = f.start(),
    instance = await handle.ready;
  await instance.recovery;
  assert.equal(f.counts.workers, 1);
  assert.equal(f.counts.models, 0);
  const preserved = (s) => ({
    messages: s.messages,
    defaultTarget: s.projects[0].defaultTarget,
    chatTargets: s.projects[0].chatTargets,
    dailyBudget: s.settings.dailyBudget,
  });
  const original = preserved(instance.store.snapshot());
  const delivery = instance.store
    .snapshot()
    .deliveries.find((d) => d.id === "historical");
  let closed = false;
  const closing = handle.close().then(() => {
    closed = true;
  });
  await f.terminating.promise;
  await f.workerExit.promise;
  held(f.domain);
  assert.equal(closed, false);
  f.termination.resolve(0);
  await closing;
  const before = { ...f.counts };
  for (const c of f.callbacks) {
    await assert.rejects(async () =>
      c.onMessage({
        messageId: "late",
        actorId: "FAKE-OWNER",
        chatId: "FAKE-ORIGINAL",
        text: "fake",
      }),
    );
    await assert.rejects(async () => c.onHealth({ status: "connected" }));
  }
  await assert.rejects(async () =>
    instance.runtime.agentAction("p", { action: "send", text: "late" }),
  );
  await assert.rejects(async () =>
    Runtime.prototype.writeConnection.call(
      instance.runtime,
      instance.runtime.project("p"),
    ),
  );
  assert.deepEqual(f.counts, before);
  assert.deepEqual(preserved(instance.store.snapshot()), original);
  assert.deepEqual(
    instance.store.snapshot().deliveries.find((d) => d.id === "historical"),
    delivery,
  );
  assert.equal(f.hosts[0].getDisposalEvidence().exitObserved, true);
  assert.equal(f.hosts[0].getDisposalEvidence().terminationConfirmed, true);
});
test("whole connection-file operation retains owner through final chmod and rejects a captured writer after successor", async (t) => {
  const f = await fixture(t),
    handle = f.start(),
    instance = await handle.ready;
  await instance.recovery;
  const p = { id: "fake", workspacePath: join(f.base, "workspace") };
  await fs.mkdir(p.workspacePath);
  instance.runtime.tokens.set(p.id, "c".repeat(64));
  const open = fs.lstat,
    entered = deferred(),
    release = deferred();
  let paused = false;
  fs.lstat = async (...a) => {
    if (!paused && a[0] === join(p.workspacePath, ".cingcing")) {
      paused = true;
      entered.resolve();
      await release.promise;
    }
    return open(...a);
  };
  const { syncBuiltinESMExports } = await import("node:module");
  syncBuiltinESMExports();
  const writer = instance.runtime.writeConnection;
  const admittedEndpoint = instance.runtime.endpoint;
  const writing = writer(p);
  await entered.promise;
  instance.runtime.tokens.set(p.id, "e".repeat(64));
  instance.runtime.endpoint = "http://127.0.0.1:1";
  const closing = handle.close();
  held(f.domain);
  release.resolve();
  await writing;
  await closing;
  fs.lstat = open;
  syncBuiltinESMExports();
  assert.equal(
    (await fs.stat(join(p.workspacePath, ".cingcing", "connection.json")))
      .mode & 0o777,
    0o600,
  );
  const before = await fs.readFile(
    join(p.workspacePath, ".cingcing", "connection.json"),
    "utf8",
  );
  assert.equal(JSON.parse(before).token, "c".repeat(64));
  assert.equal(JSON.parse(before).endpoint, admittedEndpoint);
  await assert.rejects(async () => writer(p));
  assert.equal(
    await fs.readFile(
      join(p.workspacePath, ".cingcing", "connection.json"),
      "utf8",
    ),
    before,
  );
});

import { fork } from "node:child_process";
async function peer(t, kind, base) {
  const p = fork(
    new URL("./fixtures/plugin-atomic-peer.mjs", import.meta.url),
    [],
    { env: {}, stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  let stderr = "",
    done = false;
  p.stderr.on("data", (b) => {
    stderr = (stderr + b.toString()).slice(-4096);
  });
  let resolve, reject;
  const outcome = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  void outcome.catch(() => {});
  const closed = new Promise((r) => p.once("close", r));
  const stderrClosed = new Promise((r) => p.stderr.once("close", r));
  const exited = new Promise((r) =>
    p.once("exit", (code, signal) => {
      done = true;
      reject(Error("peer exited before evidence"));
      r({ code, signal });
    }),
  );
  p.once("error", reject);
  p.once("message", resolve);
  const bounded = async (value) => {
    let timer;
    try {
      return await Promise.race([
        value,
        new Promise((_, no) => {
          timer = setTimeout(() => no(Error("peer deadline")), 15000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  async function stop() {
    if (!done) p.kill("SIGKILL");
    await bounded(Promise.all([exited, closed, stderrClosed]));
  }
  t.after(stop);
  p.send({ base, kind });
  return { next: () => bounded(outcome), stop, stderr: () => stderr };
}
for (const kind of ["health", "final", "connection-fault"])
  test(`failed ${kind} persistence retains actual owner and rejects late direct writers`, async (t) => {
    const base = await fs.mkdtemp(join(tmpdir(), "atomic-persistence-fault-"));
    const child = await peer(t, kind, base),
      result = await child.next();
    assert.equal(result.ok, true, JSON.stringify(result));
    held({ ports: result.ports });
    assert.equal(child.stderr().includes("FAKE-PATH-PRIVATE"), false);
    await child.stop();
    await fs.rm(base, { recursive: true, force: true });
  });
test("cross-root credential residue blocks app/token/lifecycle keys before host or worker calls", async (t) => {
  const base = await fs.mkdtemp(join(tmpdir(), "atomic-residue-"));
  const old = await peer(t, "crash-credential", base);
  assert.equal((await old.next()).waiting, true);
  await old.stop();
  const f = await fixture(t, { base, state: "other" });
  await f.seed();
  const handle = f.start(),
    instance = await handle.ready;
  await instance.recovery;
  for (const key of ["app:shared", "app:p", "token:p", "onboarding-app:p"]) {
    await assert.rejects(instance.runtime.secrets.get(key));
    await assert.rejects(instance.runtime.secrets.set(key, "FAKE"));
  }
  assert.equal(f.counts.get, 0);
  assert.equal(f.counts.set, 0);
  assert.equal(f.counts.workers, 0);
  assert.equal(f.counts.models, 0);
  assert.equal(
    instance.store.snapshot().deliveries.find((d) => d.id === "historical")
      .status,
    "turn_started",
  );
  await handle.close();
  assert.equal(
    JSON.parse(
      await fs.readFile(
        join(f.domain.namespaceRoot, "credential-intents.json"),
        "utf8",
      ),
    ).keys["app:shared"].phase,
    "writing",
  );
});
test("pending context startup is retained and its eventual actual close precedes release", async (t) => {
  const f = await fixture(t);
  await f.seed();
  const entered = deferred(),
    gate = deferred();
  let closes = 0,
    controls = 0;
  const handle = f.start({
      contextFactory: () => {
        entered.resolve();
        return gate.promise;
      },
    }),
    instance = await handle.ready;
  await instance.recovery;
  const request = f.handlers.get("context-service")({
    nodeExecutable: process.execPath,
    projectIds: ["p"],
  });
  void request.catch(() => {});
  await entered.promise;
  const closing = handle.close();
  held(f.domain);
  gate.resolve({
    endpoint: "http://127.0.0.1:1",
    async control() {
      controls++;
    },
    async close() {
      closes++;
    },
  });
  await assert.rejects(request);
  await closing;
  assert.equal(closes, 1);
  assert.equal(controls, 0);
  assert.equal(instance.store.snapshot().contextService, undefined);
});
test("after successor acquisition old panel/command/HTTP/runtime/store/connection writers have zero effects", async (t) => {
  const f = await fixture(t);
  await f.seed();
  const first = f.start(),
    old = await first.ready;
  await old.recovery;
  const panel = f.handlers.get("settings"),
    command = f.handlers.get("cingcing.check"),
    endpoint = old.runtime.endpoint,
    connection = old.runtime.connections.get("p"),
    writer = old.runtime.writeConnection;
  await first.close();
  const second = f.start(),
    current = await second.ready;
  await current.recovery;
  const before = { ...f.counts },
    snapshot = current.store.snapshot();
  await assert.rejects(async () =>
    panel({
      timezone: "Asia/Shanghai",
      quietStart: 20,
      quietEnd: 8,
      dailyBudget: 99,
    }),
  );
  await assert.rejects(async () => command());
  await assert.rejects(async () =>
    old.runtime.agentAction("p", { action: "send", text: "FAKE-LATE" }),
  );
  await assert.rejects(async () =>
    old.store.transact((s) => {
      s.settings.dailyBudget = 999;
    }),
  );
  await assert.rejects(async () => connection.sendText({ text: "FAKE-LATE" }));
  await assert.rejects(async () => writer(old.runtime.project("p")));
  await assert.rejects(
    fetch(endpoint + "/v1/action", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + "b".repeat(64),
      },
      body: JSON.stringify({
        projectId: "p",
        action: "send",
        text: "FAKE-LATE",
      }),
    }),
  );
  assert.deepEqual(f.counts, before);
  assert.deepEqual(current.store.snapshot(), snapshot);
  await second.close();
});
test("registration completion beyond abort race retains identity metadata without a new credential write", async (t) => {
  const f = await fixture(t),
    entered = deferred(),
    gate = deferred();
  let onUrl;
  const handle = f.start({
      registerBot: (args) => {
        onUrl = args.onUrl;
        entered.resolve();
        return gate.promise;
      },
    }),
    instance = await handle.ready;
  await instance.recovery;
  const row = await f.handlers.get("register")({
    name: "FAKE-LIFECYCLE",
    brief: "FAKE",
  });
  await entered.promise;
  const closing = handle.close();
  held(f.domain);
  gate.resolve({
    appId: "FAKE-LATE-APP",
    appSecret: "FAKE-LATE-SECRET",
    ownerId: "FAKE-OWNER",
    brand: "feishu",
  });
  await closing;
  const saved = instance.store
    .snapshot()
    .onboardings.find((o) => o.id === row.id);
  assert.equal(saved.registration.appId, "FAKE-LATE-APP");
  assert.equal(saved.registration.credentialStatus, "failed");
  assert.equal(saved.status, "cancelled");
  assert.equal(f.counts.set, 0);
  assert.equal(f.counts.models, 0);
  const before = { ...f.counts };
  await onUrl("https://www.feishu.cn/FAKE");
  assert.deepEqual(f.counts, before);
  assert.equal(
    JSON.stringify(instance.store.snapshot()).includes("FAKE-LATE-SECRET"),
    false,
  );
});
test("workspace mkdir/Git and actual provisioning/checkpoint remain owned beyond abort race", async (t) => {
  const f = await fixture(t),
    entered = deferred(),
    gate = deferred();
  let directory;
  const handle = f.start({
      registerBot: async () => ({
        appId: "FAKE-APP",
        appSecret: "FAKE-SECRET",
        ownerId: "FAKE-OWNER",
        brand: "feishu",
      }),
      orca: {
        async workspaces() {
          return [];
        },
        provision(path) {
          directory = path;
          entered.resolve();
          return gate.promise;
        },
      },
    }),
    instance = await handle.ready;
  await instance.recovery;
  const row = await f.handlers.get("register")({
    name: "FAKE-PROVISION",
    brief: "FAKE",
  });
  await entered.promise;
  assert.ok(directory.startsWith(join(f.base, "projects")));
  assert.equal((await fs.stat(join(directory, ".git"))).isDirectory(), true);
  const closing = handle.close();
  held(f.domain);
  gate.resolve({
    worktreeId: "FAKE-WORKTREE",
    terminalHandle: "FAKE-TERMINAL",
  });
  await closing;
  const saved = instance.store
    .snapshot()
    .onboardings.find((o) => o.id === row.id);
  assert.equal(saved.worktreeId, "FAKE-WORKTREE");
  assert.equal(saved.terminalHandle, "FAKE-TERMINAL");
  assert.equal(saved.status, "cancelled");
  assert.equal(instance.store.snapshot().projects.length, 0);
});
test("atomic capability absence or copied bootstrap cannot select legacy connection fallback", async (t) => {
  const f = await fixture(t);
  let fallback = 0;
  f.config.issueBootstrapProof = () => true;
  const handle = f.start({
    connectionFactory() {
      fallback++;
      throw Error("must not invoke legacy fallback");
    },
  });
  await assert.rejects(handle.ready);
  await handle.close();
  assert.equal(fallback, 0);
  assert.equal(f.counts.get, 0);
  assert.equal(f.counts.set, 0);
  assert.equal(f.counts.workers, 0);
  assert.deepEqual(await fs.readdir(f.domain.actualRoot), []);
});

test("native stop race never substitutes for the underlying owned read completing", async (t) => {
  const f = await fixture(t);
  await f.seed();
  const entered = deferred(),
    gate = deferred();
  let reads = 0;
  const handle = f.start({
      native: {
        read() {
          reads++;
          entered.resolve();
          return gate.promise;
        },
      },
    }),
    instance = await handle.ready;
  await instance.recovery;
  await entered.promise;
  const closing = handle.close();
  held(f.domain);
  gate.resolve({});
  await closing;
  assert.equal(reads, 1);
  assert.equal(f.counts.models, 0);
});
test("close while bridge listen is pending joins its eventual actual server close", async (t) => {
  const net = await import("node:net"),
    listen = net.default.Server.prototype.listen,
    entered = deferred();
  let release;
  net.default.Server.prototype.listen = function (...args) {
    if (args[0] === 0) {
      release = () => listen.apply(this, args);
      entered.resolve();
      return this;
    }
    return listen.apply(this, args);
  };
  const f = await fixture(t),
    handle = f.start();
  try {
    await entered.promise;
    const closing = handle.close();
    held(f.domain);
    release();
    await closing;
    await assert.rejects(handle.ready);
    assert.equal(f.counts.workers, 0);
    assert.equal(f.counts.models, 0);
  } finally {
    net.default.Server.prototype.listen = listen;
  }
});

for (const kind of ["rpc-receipt", "rpc-consent"])
  test(`private atomic host RPC validates raw response and never retries: ${kind}`, async (t) => {
    const base = await fs.mkdtemp(join(tmpdir(), "atomic-rpc-"));
    const child = await peer(t, kind, base),
      result = await child.next();
    assert.equal(result.ok, true);
    assert.equal(result.result, "refused", JSON.stringify(result));
    assert.equal(result.close, "retained");
    assert.equal(result.sets, 1);
    assert.equal(result.thenCalls, 0);
    held({ ports: result.ports });
    await child.stop();
    await fs.rm(base, { recursive: true, force: true });
  });

for (const kind of ["context-fault", "nonisolated"])
  test(`unknown cleanup or in-process facade cannot prove atomic release: ${kind}`, async (t) => {
    const base = await fs.mkdtemp(join(tmpdir(), "atomic-unknown-"));
    const child = await peer(t, kind, base),
      result = await child.next();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.close, "retained");
    held({ ports: result.ports });
    await child.stop();
    await fs.rm(base, { recursive: true, force: true });
  });
test("stale PID data cannot replace genuine current quiescent qualification", async (t) => {
  const f = await fixture(t),
    path = join(f.domain.actualRoot, "worker.lock");
  await fs.writeFile(path, "12345");
  f.revokeMigration();
  const kill = process.kill;
  let probes = 0;
  process.kill = () => {
    probes++;
    throw Object.assign(Error("fake dead PID"), { code: "ESRCH" });
  };
  const handle = f.start();
  try {
    await assert.rejects(handle.ready);
    await assert.rejects(handle.close());
  } finally {
    process.kill = kill;
  }
  assert.equal(probes, 0);
  f.handle = null;
  assert.equal(await fs.readFile(path, "utf8"), "12345");
  assert.equal(f.counts.get, 0);
  assert.equal(f.counts.set, 0);
  assert.equal(f.counts.workers, 0);
});
test("asynchronous route disposal remains owned after synchronous admission stop", async (t) => {
  const f = await fixture(t),
    entered = deferred(),
    gate = deferred(),
    register = f.host.panels.handle;
  f.host.panels.handle = function (name, fn) {
    register(name, fn);
    return {
      async dispose() {
        entered.resolve();
        await gate.promise;
      },
    };
  };
  const handle = f.start(),
    instance = await handle.ready;
  await instance.recovery;
  const closing = handle.close();
  await entered.promise;
  held(f.domain);
  gate.resolve();
  await closing;
});

test("startup drain while the initial real Store rename is pending registers no routes and closes cleanly", async (t) => {
  const f = await fixture(t),
    entered = deferred(),
    release = deferred(),
    rename = fs.rename,
    { syncBuiltinESMExports } = await import("node:module");
  let paused = false,
    registrations = 0;
  for (const [object, key] of [
    [f.host.panels, "handle"],
    [f.host.commands, "register"],
  ]) {
    const original = object[key];
    object[key] = function (...args) {
      registrations++;
      return original.apply(this, args);
    };
  }
  fs.rename = async (...args) => {
    if (!paused && args[1] === join(f.domain.actualRoot, "state.json")) {
      paused = true;
      entered.resolve();
      await release.promise;
    }
    return rename(...args);
  };
  syncBuiltinESMExports();
  const handle = f.start();
  try {
    await entered.promise;
    const closing = handle.close();
    release.resolve();
    await assert.rejects(handle.ready, { code: "atomic_startup_cancelled" });
    await closing;
  } finally {
    release.resolve();
    fs.rename = rename;
    syncBuiltinESMExports();
  }
  assert.equal(registrations, 0);
  assert.equal(f.handlers.size, 0);
  assert.equal(f.counts.workers, 0);
  assert.equal(f.counts.models, 0);
  assert.equal(f.counts.status, 0);
  const successor = f.start();
  await successor.ready;
  await successor.close();
});

for (const kind of ["panel", "command"])
  test(`synchronous ${kind} registration close disposes its late returned resource and stops startup`, async (t) => {
    const f = await fixture(t),
      issue = f.config.issueBootstrapProof;
    let owner,
      closing,
      calls = 0,
      disposed = 0,
      afterDrain = 0;
    f.config.issueBootstrapProof = (value) => {
      owner = value;
      return issue(value);
    };
    for (const [object, key] of [
      [f.host.panels, "handle"],
      [f.host.commands, "register"],
    ]) {
      const original = object[key];
      object[key] = function (...args) {
        if (closing) afterDrain++;
        calls++;
        const resource = original.apply(this, args);
        if (!closing && (kind === "panel" || key === "register")) {
          closing = owner.close();
        }
        return {
          dispose() {
            disposed++;
            return resource.dispose();
          },
        };
      };
    }
    const handle = f.start();
    await assert.rejects(handle.ready, { code: "atomic_startup_cancelled" });
    assert.ok(closing);
    await closing;
    assert.equal(afterDrain, 0);
    assert.equal(disposed, calls);
    if (kind === "panel") assert.equal(calls, 1);
    assert.equal(f.counts.workers, 0);
    assert.equal(f.counts.models, 0);
    assert.equal(f.counts.status, 0);
  });

test("registration method lookup reentry cannot invoke the captured host method after drain", async (t) => {
  const f = await fixture(t),
    issue = f.config.issueBootstrapProof,
    register = f.host.panels.handle;
  let owner,
    closing,
    calls = 0;
  f.config.issueBootstrapProof = (value) => {
    owner = value;
    return issue(value);
  };
  Object.defineProperty(f.host.panels, "handle", {
    get() {
      closing = owner.close();
      return (...args) => {
        calls++;
        return register(...args);
      };
    },
  });
  const handle = f.start();
  await assert.rejects(handle.ready, { code: "atomic_startup_cancelled" });
  await closing;
  assert.equal(calls, 0);
});

test("synchronous startup capability callback close cancels before Store.load and leaves no writer to finalize", async (t) => {
  const f = await fixture(t),
    issue = f.config.issueBootstrapProof,
    load = Store.prototype.load;
  let owner,
    closing,
    loads = 0;
  f.config.issueBootstrapProof = (value) => {
    owner = value;
    return issue(value);
  };
  f.host.host.has = () => {
    closing = owner.close();
    return true;
  };
  Store.prototype.load = async function (...args) {
    loads++;
    return load.apply(this, args);
  };
  try {
    const handle = f.start();
    await assert.rejects(handle.ready, { code: "atomic_startup_cancelled" });
    await closing;
    assert.equal(loads, 0);
    assert.equal(f.handlers.size, 0);
    assert.equal(f.counts.get, 0);
    assert.equal(f.counts.set, 0);
    assert.equal(f.counts.workers, 0);
  } finally {
    Store.prototype.load = load;
  }
});

for (const value of ["undefined", "null", "bad-close", "bad-control"])
  test(`admitted context factory ${value} cannot release its live synthetic Worker`, async (t) => {
    const base = await fs.mkdtemp(join(tmpdir(), "atomic-context-result-"));
    const child = await peer(t, `context-invalid-${value}`, base),
      result = await child.next();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.close, "retained");
    assert.equal(result.request, "refused");
    assert.equal(result.exitAtClose, false);
    assert.ok(result.threadIdAtClose > 0);
    assert.equal(result.cleanupExited, true);
    assert.equal(result.closeCalls, 0);
    held({ ports: result.ports });
    await child.stop();
    await fs.rm(base, { recursive: true, force: true });
  });

for (const value of [
  "missing",
  "async",
  "bad-dispose",
  "throw",
  "nonvoid",
  "rejected",
])
  test(`unknown synchronous registration/disposal ${value} retains Owner without further registrations`, async (t) => {
    const base = await fs.mkdtemp(
      join(tmpdir(), "atomic-registration-result-"),
    );
    const child = await peer(t, `registration-invalid-${value}`, base),
      result = await child.next();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.ready, "refused");
    assert.equal(result.close, "retained");
    assert.equal(result.registrations, 1);
    assert.equal(
      result.disposed,
      ["throw", "nonvoid", "rejected"].includes(value) ? 1 : 0,
    );
    assert.equal(child.stderr().includes("FAKE-PRIVATE"), false);
    held({ ports: result.ports });
    await child.stop();
    await fs.rm(base, { recursive: true, force: true });
  });

for (const value of ["valid", "unknown-close"])
  test(`pending valid-shaped context ${value} close requires its exact completion before owner release`, async (t) => {
    const base = await fs.mkdtemp(join(tmpdir(), "atomic-context-completion-"));
    const child = await peer(t, `context-invalid-${value}`, base),
      result = await child.next();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.request, "refused");
    assert.equal(result.closeCalls, 1);
    assert.equal(result.cleanupExited, true);
    if (value === "valid") {
      assert.equal(result.close, "released");
      assert.equal(result.exitAtClose, true);
      assert.equal(result.threadIdAtClose, -1);
    } else {
      assert.equal(result.close, "retained");
      assert.equal(result.exitAtClose, false);
      assert.ok(result.threadIdAtClose > 0);
      held({ ports: result.ports });
    }
    await child.stop();
    await fs.rm(base, { recursive: true, force: true });
  });

import { claimRuntimeManagedRoute } from "../src/runtime.mjs";
import { startContextProcess } from "../src/context-process.mjs";
import { createManagedPilotProfiles } from "../src/managed-pilot-profile.mjs";
import { profileRecord } from "./helpers/managed-pilot-fixture.mjs";
import { createManagedRuntimeRoute } from "../src/managed-runtime-route.mjs";

async function actualManagedMain(t) {
  const f = await fixture(t);
  await f.seed();
  const instance = await f.start({ contextFactory: startContextProcess }).ready;
  await instance.recovery;
  await f.handlers.get("context-service")({
    nodeExecutable: process.execPath,
    projectIds: ["p"],
  });
  const service = instance.runtime.contextJournal.service;
  return { ...f, instance, service, workspaceRealpath: await fs.realpath(join(f.base, "workspace")) };
}
function mainApproval(f) {
  return {
    profiles: createManagedPilotProfiles({ records: [profileRecord()] }),
    approvedRecords: [{
      approvalId: "main-approval", approvalRevision: 1, status: "approved",
      decisionRef: "offline-record-not-operator-proof",
      scope: { projectId: "p", channelId: "private:new-main-chat", agentId: "owner" },
      sourceAudience: { externalChatId: "new-main-chat", chatType: "p2p" },
      actorId: "FAKE-OWNER",
      endpoint: { endpointId: "main-endpoint", appId: "FAKE-APP", brand: "feishu", ownerId: "FAKE-OWNER" },
      targetId: "owner", bindingRevision: 0,
      workspaceRealpath: f.workspaceRealpath,
      profileId: "profile", profileRevision: 1, contractVersion: "contract-v1",
      costApprovalId: "cost-local-ref", maximumExplicitSubmissions: 2,
    }],
    approvalId: "main-approval", authorizationVersion: 1,
  };
}
function mainClaim(f, patch = {}) {
  assert.equal(typeof entry.claimAtomicManagedComposition, "function");
  return entry.claimAtomicManagedComposition({
    runtime: f.instance.runtime, store: f.instance.store, service: f.service,
    ...patch,
  });
}

test("actual Main managed Runtime uses original Store through its owned facade", async (t) => {
  const f = await actualManagedMain(t);
  const host = claimRuntimeManagedRoute({ runtime: f.instance.runtime, consume() { return null; } });
  assert.equal(host.store, f.instance.store, "no raw Store is returned");
  assert.equal(host.snapshot().projects[0].id, "p");
  await host.transact((s) => { s.settings.dailyBudget = 19; });
  assert.equal(JSON.parse(await fs.readFile(join(f.domain.actualRoot, "state.json"), "utf8")).settings.dailyBudget, 19);
});

test("actual Main exact service facade builds genuine local A1 A2 and a route claim without activation", async (t) => {
  const f = await actualManagedMain(t), c = mainClaim(f);
  assert.deepEqual(Object.keys(c).sort(), ["attachAuthority", "claimRoute", "snapshot", "transact"]);
  const attached = await c.attachAuthority(mainApproval(f));
  assert.deepEqual(Object.keys(attached).sort(), ["attachment", "relay"]);
  const source = c.claimRoute(attached);
  assert.equal(source.claim.binding.scope.channelId, "private:new-main-chat");
  assert.equal(typeof source.fork.inspect, "function");
  assert.equal(source.store, undefined);
  assert.equal(source.service, undefined);
  const route = createManagedRuntimeRoute({ runtime: f.instance.runtime, service: f.service, ...attached });
  assert.equal(f.instance.store.snapshot().managedRuntimeRoutes, undefined, "constructor never activates");
  assert.equal(typeof route.activate, "function");
  assert.equal(f.counts.models, 0);
  await f.handle.close();
  assert.throws(() => c.snapshot());
  assert.throws(() => c.claimRoute(attached));
});

test("actual Main claim rejects equal or foreign facades and descriptor getters without writes", async (t) => {
  const f = await actualManagedMain(t), c = mainClaim(f);
  const before = await fs.readFile(join(f.domain.actualRoot, "state.json"), "utf8");
  let getters = 0;
  for (const patch of [
    { store: new Proxy(f.instance.store, {}) },
    { service: { ...f.service } },
    { runtime: Object.create(Object.getPrototypeOf(f.instance.runtime)) },
    { runtime: new Runtime({ store: f.instance.store }) },
  ]) assert.throws(() => mainClaim(f, patch));
  const input = { runtime: f.instance.runtime, store: f.instance.store };
  Object.defineProperty(input, "service", { enumerable: true, get() { getters++; return f.service; } });
  assert.throws(() => entry.claimAtomicManagedComposition(input));
  assert.equal(getters, 0);
  const foreign = await import("../src/main.mjs?foreign-association-module");
  assert.throws(() => foreign.claimAtomicManagedComposition({
    runtime: f.instance.runtime, store: f.instance.store, service: f.service,
  }));
  assert.equal(await fs.readFile(join(f.domain.actualRoot, "state.json"), "utf8"), before);
  assert.equal(c.snapshot().projects[0].id, "p", "wrong claim does not retire the actual association");
});

for (const kind of ["managed-association-swap", "managed-association-close"])
  test(`actual Main ${kind} rejects publication and keeps failed write ownership`, async (t) => {
    const base = await fs.mkdtemp(join(tmpdir(), "main-managed-negative-"));
    const child = await peer(t, kind, base);
    const result = await child.next();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.close, "retained");
    assert.equal(result.contextClosed, true);
    held({ ports: result.ports });
    await child.stop();
    await fs.rm(base, { recursive: true, force: true });
  });

test("actual Main authority attach is one joined original operation and retirement denies new route claims", async (t) => {
  const f = await actualManagedMain(t), c = mainClaim(f), input = mainApproval(f);
  const first = c.attachAuthority(input);
  assert.equal(c.attachAuthority(input), first);
  const attached = await first;
  assert.deepEqual(attached.relay.assertCurrent(attached.attachment), { liveEligibility: "unqualified" });
  assert.throws(() => c.attachAuthority({ ...input, authorizationVersion: 2 }));
  const captured = c.claimRoute(attached);
  assert.throws(() => c.claimRoute({ ...attached, attachment: { ...attached.attachment } }));
  const retirement = await attached.relay.retire({ attachment: attached.attachment, reason: "operator_stop" });
  assert.equal(retirement.status, "blocked");
  assert.throws(() => c.claimRoute(attached));
  assert.throws(() => c.attachAuthority(input), "retirement cannot return a new successful attach decision");
  assert.throws(() => captured.claim.assertCurrent());
  assert.throws(() => captured.fork.inspect({}, () => {}));
  assert.equal(f.counts.models, 0);
});

import { syncBuiltinESMExports } from "node:module";
test("actual Main admitted original Store publication joins close and retains its exact ACK", async (t) => {
  const f = await actualManagedMain(t), c = mainClaim(f);
  const originalRename = fs.rename, entered = deferred(), release = deferred();
  const file = join(f.domain.actualRoot, "state.json");
  let armed = true;
  fs.rename = async (from, to) => {
    if (armed && to === file) {
      armed = false;
      entered.resolve();
      await release.promise;
    }
    return originalRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    const writing = c.transact((draft) => { draft.settings.dailyBudget = 735; return "original-store-result"; });
    await entered.promise;
    let finished = false;
    const closing = f.handle.close().then(() => { finished = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false, "pending original rename is retained, not physical stop evidence");
    release.resolve();
    assert.equal(await writing, "original-store-result");
    await closing;
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).settings.dailyBudget, 735);
    assert.throws(() => c.snapshot());
  } finally {
    release.resolve();
    fs.rename = originalRename;
    syncBuiltinESMExports();
  }
});

test("actual Main original service closed through A2 cannot be reclaimed by a still equal facade", async (t) => {
  const f = await actualManagedMain(t), c = mainClaim(f);
  const attached = await c.attachAuthority(mainApproval(f));
  await attached.relay.close(); // Actual original service stop/physical completion.
  assert.throws(() => c.snapshot());
  assert.throws(() => mainClaim(f));
  assert.throws(() => c.claimRoute(attached));
  assert.equal(f.counts.models, 0);
});

for (const variant of ["valueOf", "injected"])
  test(`actual Main Store facade ${variant} cannot leak raw this or redirect publication`, async (t) => {
    const f = await actualManagedMain(t), facade = f.instance.store;
    const file = join(f.domain.actualRoot, "state.json"), redirected = join(f.base, "redirected.json");
    let leaked;
    if (variant === "valueOf") {
      try { leaked = facade.valueOf(); } catch {}
    } else {
      try { facade.rawSelf = function () { return this; }; } catch {}
      try { leaked = facade.rawSelf?.(); } catch {}
    }
    assert.ok(leaked === undefined || leaked === facade, "only facade identity may escape");
    if (leaked) assert.throws(() => { leaked.file = redirected; });
    assert.throws(() => { facade.file = redirected; });
    await facade.transact((s) => { s.settings.dailyBudget = 879; });
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).settings.dailyBudget, 879);
    await assert.rejects(fs.stat(redirected), { code: "ENOENT" });
    assert.equal(mainClaim(f).snapshot().settings.dailyBudget, 879);
  });

test("actual Main facade never evaluates injected getters or prototype helpers", async (t) => {
  const f = await actualManagedMain(t), facade = f.instance.store;
  let reads = 0;
  Object.defineProperty(Store.prototype, "rawGetter", {
    configurable: true, get() { reads++; return this; },
  });
  try {
    assert.equal(facade.rawGetter, undefined);
    assert.equal(reads, 0);
    assert.throws(() => Object.defineProperty(facade, "ownGetter", { get() { reads++; return this; } }));
    assert.equal(facade.ownGetter, undefined);
    assert.throws(() => Object.setPrototypeOf(facade, { rawSelf() { return this; } }));
    assert.equal(facade.constructor, undefined);
    assert.equal(Object.prototype.valueOf.call(facade), facade);
    assert.equal(reads, 0);
  } finally {
    delete Store.prototype.rawGetter;
  }
});

test("actual Main facade captures Store methods including load internal snapshot dispatch", async (t) => {
  const f = await actualManagedMain(t), facade = f.instance.store;
  const snapshot = Store.prototype.snapshot;
  try {
    Store.prototype.snapshot = function () { return this; };
    assert.equal(facade.snapshot().projects[0].id, "p");
    assert.equal((await facade.load()).projects[0].id, "p");
    const method = Object.getOwnPropertyDescriptor(facade, "snapshot").value;
    assert.equal(method.call({}).projects[0].id, "p");
  } finally {
    Store.prototype.snapshot = snapshot;
  }
});
