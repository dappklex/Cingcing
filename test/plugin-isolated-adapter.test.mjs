// Actual disabled Main/Runtime/Owner/Credentials; external transport is synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify, types } from "node:util";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHook } from "node:async_hooks";
import { Worker } from "node:worker_threads";
import * as main from "../src/main.mjs";
import { Runtime, attachRuntimeOwnership, claimRuntimeManagedRoute } from "../src/runtime.mjs";
import { acquirePluginOwner } from "../src/plugin-owner.mjs";
import { createProject } from "../src/core.mjs";
import { fixture, deferred } from "./fixtures/plugin-atomic-fixture.mjs";
import { wakeFixtureWorker } from "./fixtures/isolated-feishu-ingress.mjs";
const connectedHealthAckIndex = 8;
const workerSource = `
import {parentPort,workerData} from 'node:worker_threads';
import {runFeishuWsWorker} from '${new URL("../src/feishu-ws-worker.mjs", import.meta.url).href}';
import {createFixtureIngressCursor,fixtureWakeIndex,wakeFixtureWorker} from '${new URL("./fixtures/isolated-feishu-ingress.mjs", import.meta.url).href}';
const gate=new Int32Array(workerData.gate), eventSeq=new Set(), connectedHealthSeq=new Set();
const wire={on:(...a)=>parentPort.on(...a),close:()=>parentPort.close(),postMessage(encoded){const frame=JSON.parse(encoded);if(['canonical-event','card-event','comment-event'].includes(frame.type)){eventSeq.add(frame.seq);Atomics.add(gate,6,1);}if(frame.type==='health'&&frame.payload.state==='connected')connectedHealthSeq.add(frame.seq);parentPort.postMessage(encoded);}};
parentPort.on('message',encoded=>{const f=JSON.parse(encoded);if(f.type==='start')Atomics.add(gate,5,1);if(f.type==='ack'){if(eventSeq.delete(f.payload.seq))Atomics.add(gate,4,1);if(connectedHealthSeq.delete(f.payload.seq))Atomics.add(gate,${connectedHealthAckIndex},1);}});
const sdk={EventDispatcher:class{register(h){this.h=h;return this;}},Client:class{constructor(){throw Error('no worker business REST');}},WSClient:class{
constructor(o){this.o=o;this.state='connecting';}
getConnectionStatus(){return {state:this.state};}
start({eventDispatcher}){let stopped=false,health=0,fault=0;
const takeInput=createFixtureIngressCursor(gate,workerData.allocatedAt);
const emit=(n=1)=>{
const event=workerData.controlEvents?.[n-1];
if(!event||event.type==='im.message.receive_v1'){
  const result=eventDispatcher.h['im.message.receive_v1'](structuredClone(event?.raw??workerData.raw));
  void Promise.resolve(result).then(()=>Atomics.or(gate,13,1<<(n-1)),()=>{});
  return;
}
const ack=eventDispatcher.h[event.type]?.(structuredClone(event.raw));
Atomics.store(gate,12,JSON.stringify(ack)==='{}'?1:-1);
};
if(workerData.early)emit();this.state='connected';this.o.onReady();
const loop=async()=>{while(!stopped){
const wake=Atomics.load(gate,fixtureWakeIndex);
const n=takeInput(),h=Atomics.load(gate,15),f=Atomics.load(gate,14);
if(n!==null)emit(n);
if(h!==health){health=h;this.o.onReconnected();}
if(f!==fault){fault=f;this.o.onError();}
if(!stopped)await Atomics.waitAsync(gate,fixtureWakeIndex,wake).value;
}};
this.stop=()=>{stopped=true;wakeFixtureWorker(gate);};void loop().catch(()=>{});}
close(){this.stop?.();this.state='idle';}
}};
runFeishuWsWorker({port:wire,sdk});
`;
const tick = () => new Promise((r) => setImmediate(r));
async function until(fn) {
  const deadline = Date.now() + 10000;
  while (!fn()) {
    assert(Date.now() < deadline, "actual integration barrier");
    await new Promise((r) => setTimeout(r, 2));
  }
}
const recordSuccessor = (trace, entry) => {
  if (trace.length < 32) trace.push(entry);
};
const diagnosticLabel = (v) =>
  typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/u.test(v) ? v : null;
function traceSuccessorObservers(callbacks, note) {
  const observed = { ...callbacks };
  const code = (error) =>
    error && !types.isProxy(error)
      ? diagnosticLabel(Object.getOwnPropertyDescriptor(error, "code")?.value)
      : null;
  for (const name of ["onHealth", "onCard", "onMessage", "onComment", "onError"]) {
    const original = callbacks[name];
    observed[name] = (...args) => {
      note({
        stage: "observer-entered",
        observer: name,
        status: diagnosticLabel(args[0]?.status),
        code: name === "onError" ? code(args[0]) : null,
      });
      let result;
      try {
        result = Reflect.apply(original, callbacks, args);
      } catch (error) {
        note({ stage: "observer-threw", observer: name, code: code(error) });
        throw error;
      }
      if (types.isPromise(result)) {
        try {
          void Reflect.apply(Promise.prototype.then, result, [
            () => note({ stage: "observer-fulfilled", observer: name }),
            (error) => note({ stage: "observer-rejected", observer: name, code: code(error) }),
          ]);
        } catch (error) {
          note({ stage: "observer-unobservable", observer: name, code: code(error) });
        }
      } else {
        note({ stage: "observer-returned", observer: name, void: result === undefined });
      }
      return result;
    };
  }
  return observed;
}
export async function integrated(t, settings = {}) {
  const controls = [];
  const f = await fixture(t, {
    base: settings.base,
    beforeCleanup() {
      for (const c of controls) c.resolve(c.value);
    },
  });
  f.controls = controls;
  const seed = await f.seed();
  f.seedStore = seed;
  await seed.transact((s) => {
    s.settings = {
      timezone: "UTC",
      quietStart: 22,
      quietEnd: 8,
      dailyBudget: 7,
    };
    s.projects[0].defaultTarget = "owner";
    s.projects[0].chatTargets = { "FAKE-ORIGINAL": "owner" };
    s.messages.push({
      id: "historical-uncertain",
      projectId: "p",
      direction: "outbound",
      kind: "message",
      purpose: "progress",
      status: "uncertain",
      text: "SYNTHETIC_UNCERTAIN",
      chatId: "FAKE-ORIGINAL",
      createdAt: 1,
    });
  });
  f.historical = seed
    .snapshot()
    .messages.find((m) => m.id === "historical-uncertain");
  const originalFactory = f.config.connectionFactory,
    originalCall = f.host.host.call;
  f.keys = [];
  f.host.host.call = function (name, args) {
    if (name === "secrets.get") {
      f.keys.push(args.key);
      if (f.secretGetGate) {
        const g = f.secretGetGate;
        f.secretGetEntered = true;
        return g.promise.then(() =>
          Reflect.apply(originalCall, this, [name, args]),
        );
      }
    }
    return Reflect.apply(originalCall, this, [name, args]);
  };
  f.gate = new Int32Array(new SharedArrayBuffer(64));
  f.pairs = [];
  f.configurations = [];
  f.rest = [];
  f.sdkClients = 0;
  f.identityGate = null;
  f.sendGate = null;
  f.identityHook = null;
  const sdk = {
    AppType: { SelfBuild: 0 },
    WSClient: class {
      constructor() {
        throw Error("parent WS forbidden");
      }
    },
    Client: class {
      constructor(options) {
        f.sdkClients++;
        f.parentClient = this;
        settings.constructHook?.(f);
        assert.equal(options.appSecret, "FAKE-APP-SECRET");
        this.request = (args) => {
          f.rest.push(["identity", args]);
          f.identityHook?.();
          return (
            f.identityGate?.promise ??
            Promise.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } })
          );
        };
        this.im = {
          message: {
            create: (args) => {
              f.rest.push(["send", args]);
              return (
                f.sendGate?.promise ??
                Promise.resolve({ code: 0, data: { message_id: "FAKE-SEND" } })
              );
            },
            get: (args) => {
              f.rest.push(["get", args]);
              return Promise.resolve({ code: 0, data: { items: [] } });
            },
            list: (args) => {
              f.rest.push(["list", args]);
              return Promise.resolve({
                code: 0,
                data: { items: [], has_more: false },
              });
            },
          },
        };
        settings.restSetup?.(this, options, f);
      }
    },
  };
  f.config.connectionFactory = (c) => {
    f.configurations.push(c);
    settings.inspectFactory?.(f, c);
    // RED baseline only: allow the existing reviewed Task6 fixture to finish
    // safely, then assert the missing real use/pair contract in each test body.
    if (!c.use) return originalFactory(c);
    const trace = c === f.configurations[0] ? settings.startupTrace : settings.successorTrace;
    const note = trace && ((entry) => recordSuccessor(trace, {
      generation: c.generation,
      ...entry,
      ...(settings.startupTrace === trace && {
        connectedHealthAcks: Atomics.load(f.gate, connectedHealthAckIndex),
      }),
    }));
    const pair = main.createIsolatedFeishuAdapter({
      ...c,
      ...(note && { callbacks: traceSuccessorObservers(c.callbacks, note) }),
      ...(settings.badEntry
        ? { use: { ...c.use, enterParentCallback: (fn) => fn() } }
        : {}),
      ...(settings.guardHook
        ? {
            use: {
              ...c.use,
              assertCurrent() {
                settings.guardHook(f);
                return c.use.assertCurrent();
              },
            },
          }
        : {}),
      ...(settings.guardReturn
        ? {
            use: {
              ...c.use,
              assertCurrent() {
                c.use.assertCurrent();
                return settings.guardReturn(f);
              },
            },
          }
        : {}),
      sdk,
      workerFactory(entry, opts) {
        f.counts.workers++;
        const gate = settings.splitWorkerGates && c.appId !== "FAKE-APP"
          ? new Int32Array(new SharedArrayBuffer(64))
          : f.gate;
        const allocatedAt = Atomics.load(gate, 0);
        note?.({ stage: "worker-allocated", inputCursor: allocatedAt });
        const w = new Worker(
          new URL("data:text/javascript," + encodeURIComponent(workerSource)),
          {
            ...opts,
            workerData: {
              gate: gate.buffer,
              allocatedAt,
              early: settings.early ?? false,
              controlEvents: settings.controlEvents,
              raw: {
                event_id: "actual-main",
                sender: {
                  sender_type: "user",
                  sender_id: {
                    open_id: "FAKE-OWNER",
                    user_id: null,
                    union_id: null,
                  },
                },
                message: {
                  message_id: "actual-input",
                  chat_id: "FAKE-CHAT",
                  chat_type: settings.group ? "group" : "p2p",
                  ...(settings.group && { mentions: [{ id: { open_id: "FAKE-BOT" } }] }),
                  message_type: settings.media ? "image" : "text",
                  content: settings.media
                    ? '{"image_key":"SYNTHETIC_NOT_DOWNLOADED"}'
                    : JSON.stringify({
                        text: settings.text ?? "synthetic actual Runtime input",
                      }),
                },
              },
            },
          },
        );
        f.workers.push(w);
        if (note) {
          w.on("message", (encoded) => {
            if (trace.length >= 32 || typeof encoded !== "string" || encoded.length > 1048576)
              return;
            try {
              const frame = JSON.parse(encoded);
              note({
                stage: "worker-frame",
                type: diagnosticLabel(frame.type),
                seq: Number.isSafeInteger(frame.seq) ? frame.seq : null,
                status: diagnosticLabel(frame.payload?.state),
                code: diagnosticLabel(frame.payload?.code),
              });
            } catch {
              note({ stage: "worker-frame-invalid" });
            }
          });
          w.once("exit", (exitCode) => note({ stage: "worker-exit", exitCode }));
        }
        settings.onWorker?.(f, w);
        return w;
      },
    });
    f.pairs.push(pair);
    return pair;
  };
  f.emit = () => {
    Atomics.add(f.gate, 0, 1);
    wakeFixtureWorker(f.gate);
  };
  f.notifyHealth = () => {
    Atomics.add(f.gate, 15, 1);
    wakeFixtureWorker(f.gate);
  };
  f.notifyFault = () => {
    Atomics.add(f.gate, 14, 1);
    wakeFixtureWorker(f.gate);
  };
  f.acks = () => Atomics.load(f.gate, 4);
  f.launch = async (overrides = {}) => {
    const h = f.start(overrides);
    const live = await h.ready;
    await live.recovery;
    assert(
      f.configurations[0]?.use,
      "actual Main must supply the trusted seven-port use",
    );
    return live;
  };
  return f;
}

// Standalone compatibility control: real temporary Owner/Store/Runtime,
// intentionally no Main/WS/SDK qualification claim for its simple fake factory.
async function standaloneBinding(t) {
  const f = await fixture(null),
    store = await f.seed();
  let control, owner;
  owner = await acquirePluginOwner({
    domain: f.domain,
    qualification: f.qualification,
    shutdown: {
      stopAdmission() {
        control?.stop();
      },
      async drainOwnedWork() {
        await control?.drain();
      },
      async stopWsAndConfirm() {},
      async persistFinalFacts() {},
      async sealAndDrain() {},
      assertReleaseReady() {},
    },
  });
  let reads = 0,
    factoryCalls = 0,
    configured;
  const factory = (input) => {
    factoryCalls++;
    configured = input;
    return { async connect() {}, async close() {} };
  };
  const runtime = new Runtime({
    store,
    secrets: {
      async get(key) {
        reads++;
        return f.values.get(key);
      },
    },
    orca: {},
    native: null,
    connectionFactory: factory,
  });
  const ports = {
    assertAdmission: () => owner.assertActive(),
    run: (fn) => {
      owner.assertActive();
      return fn();
    },
    receipt: (fn) => fn(),
    write: (fn) => fn(),
    close: () => owner.close(),
  };
  t.after(async () => {
    await owner.close();
    await rm(f.base, { recursive: true, force: true });
  });
  return {
    runtime,
    ports,
    factory,
    store,
    owner,
    attach(extra = {}) {
      control = attachRuntimeOwnership(runtime, { ...ports, ...extra });
      return control;
    },
    get reads() {
      return reads;
    },
    get factoryCalls() {
      return factoryCalls;
    },
    get configured() {
      return configured;
    },
  };
}
if (!process.argv.includes("task5-child")) {
  test("absent private producer preserves standalone owned Runtime app get and factory descriptor", async (t) => {
    const f = await standaloneBinding(t);
    f.attach();
    await f.runtime.connectNow("p");
    assert.equal(f.reads, 1);
    assert.equal(f.factoryCalls, 1);
    assert.equal(f.configured.appSecret, "FAKE-APP-SECRET");
  });
  for (const kind of ["mismatch", "undefined", "getter"])
    test(`invalid private attachment factory ${kind} refuses before ownership publication or app read`, async (t) => {
      const f = await standaloneBinding(t);
      let reads = 0;
      const ports = { ...f.ports };
      if (kind === "getter")
        Object.defineProperty(ports, "connectionFactory", {
          get() {
            reads++;
            return f.factory;
          },
        });
      else ports.connectionFactory = kind === "mismatch" ? () => {} : undefined;
      assert.throws(() => attachRuntimeOwnership(f.runtime, ports), {
        code: "transport_attempt_unavailable",
      });
      assert.equal(f.reads, 0);
      assert.equal(f.factoryCalls, 0);
      assert.equal(reads, 0);
    });
  test("Main named adapter export is source-selected, with no default activation", () => {
    assert.equal(typeof main.createIsolatedFeishuAdapter, "function");
  });

  test("actual owned Main uses one captured lease and actual pair, retaining historical origins and budgets", async (t) => {
    const f = await integrated(t);
    const before = f.values.get("app:p");
    const live = await f.launch();
    assert.equal(f.pairs.length, 1);
    assert.equal(f.sdkClients, 1);
    assert.equal(f.counts.workers, 1);
    assert.equal(f.keys.filter((k) => k === "app:p").length, 1);
    assert(!Object.hasOwn(f.configurations[0], "appSecret"));
    assert.deepEqual(
      Object.keys(f.configurations[0].use).sort(),
      [
        "assertCurrent",
        "beforeStartPost",
        "enterParentCallback",
        "observe",
        "prepareRest",
        "request",
        "startWs",
      ].sort(),
    );
    assert.equal(live.runtime.project("p").connectionStatus, "connected");
    assert.equal(f.counts.models, 0);
    assert.equal(f.rest.filter((r) => r[0] === "identity").length, 1);
    assert.equal(
      live.store.snapshot().deliveries.find((d) => d.id === "historical").source
        .chatId,
      "FAKE-ORIGINAL",
    );
    assert.equal(
      live.store.snapshot().deliveries.find((d) => d.id === "historical")
        .status,
      "turn_started",
    );
    assert.equal(before, f.values.get("app:p"));
    assert.deepEqual(
      live.store
        .snapshot()
        .messages.find((m) => m.id === "historical-uncertain"),
      f.historical,
    );
    assert.equal(live.store.snapshot().settings.dailyBudget, 7);
    assert.deepEqual(live.runtime.project("p").chatTargets, {
      "FAKE-ORIGINAL": "owner",
    });
    await f.handle.close();
    assert.equal(
      f.pairs[0].wsHost.getDisposalEvidence().grade,
      "isolated_worker_terminated",
    );
  });

  test("actual Runtime callback ACK waits for Agent submission receipt and stays deduplicated", async (t) => {
    const f = await integrated(t),
      agent = deferred();
    f.controls.push(agent);
    const live = await f.launch({
      orca: {
        async workspaces() {
          return [];
        },
        send() {
          f.counts.models++;
          return agent.promise;
        },
      },
    });
    f.emit();
    await until(() => f.counts.models === 1);
    assert.equal(f.acks(), 0);
    agent.resolve({ status: "turn_started" });
    await until(() => f.acks() === 1);
    assert.equal(
      live.store.snapshot().deliveries.filter((d) => d.kind === "message")
        .length,
      1,
    );
    assert.equal(f.counts.models, 1);
  });

  test("identity await revoked by pause cannot post credentials or publish a Worker", async (t) => {
    const f = await integrated(t);
    const identity = deferred();
    f.controls.push(identity);
    f.identityGate = identity;
    const handle = f.start(),
      live = await handle.ready;
    await until(() => f.configurations.length === 1);
    assert(f.configurations[0].use, "actual Main seven-port contract");
    await until(() => f.rest.some((r) => r[0] === "identity"));
    const pause = live.runtime.setStatus("p", "paused");
    identity.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
    await pause;
    await live.recovery;
    assert.equal(f.counts.workers, 0);
    assert.equal(f.counts.models, 0);
    assert.equal(live.runtime.project("p").status, "paused");
  });

  test(
    "early actual canonical callback queued on Runtime.serial cannot deadlock credential readiness",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t, { early: true });
      const live = await f.launch();
      await until(() => f.acks() === 1);
      assert.equal(live.runtime.project("p").connectionStatus, "connected");
      assert.equal(f.counts.models, 1);
      assert.equal(f.counts.workers, 1);
    },
  );

  test("first owner text crosses the isolated worker and is acknowledged during a fresh bootstrap", { timeout: 15000 }, async (t) => {
    const f = await integrated(t, { early: true });
    await f.seedStore.transact((s) => {
      s.projects = [];
      s.deliveries = [];
      s.messages = [];
    });
    const bootstrap = deferred();
    f.controls.push(bootstrap);
    const workspacePath = join(f.base, "workspace");
    const prompts = [];
    const live = await f.start({
      orca: {
        async workspaces() { return [{ id: "w", path: workspacePath, hostId: "local" }]; },
        async terminals() { return [{ handle: "t", worktreeId: "w", agentIdentity: "codex" }]; },
        async send(_, text) {
          prompts.push(text);
          f.counts.models++;
          return f.counts.models === 1 ? bootstrap.promise : { status: "input_accepted" };
        },
      },
    }).ready;
    await live.recovery;
    const binding = f.handlers.get("bind")({
      name: "Fresh",
      workspacePath,
      worktreeId: "w",
      terminalHandle: "t",
      appId: "FAKE-APP",
      appSecret: "FAKE-APP-SECRET",
      ownerId: "FAKE-OWNER",
    });
    try {
      await until(() => f.counts.models === 1 && f.acks() === 1);
      const deliveries = live.store.snapshot().deliveries;
      assert.equal(deliveries.find((d) => d.kind === "bootstrap").status, "sending");
      assert.equal(deliveries.find((d) => d.kind === "message").status, "queued");
      assert.match(prompts[0], /你已成为项目负责人/);
      assert.doesNotMatch(prompts[0], /synthetic actual Runtime input/);
      f.emit();
      await until(() => f.acks() === 2);
      assert.equal(live.store.snapshot().deliveries.length, 2);
      assert.equal(f.counts.models, 1);
    } finally {
      bootstrap.resolve({ status: "input_accepted" });
      await binding;
    }
    assert.equal(f.counts.models, 2);
    assert.equal(live.store.snapshot().deliveries.find((d) => d.kind === "message").status, "input_accepted");
  });

  test("pre-ready group IM acquires the genuine original managed source after slot publication", { timeout: 15000 }, async (t) => {
    const startupTrace = [];
    const f = await integrated(t, { early: true, group: true, startupTrace });
    const identity = deferred();
    f.controls.push(identity);
    f.identityGate = identity;
    await f.seedStore.transact((s) => s.projects[0].allowedChatIds.push("FAKE-CHAT"));
    const { runtime, store, recovery } = await f.start().ready;
    const observed = [];
    const route = claimRuntimeManagedRoute({
      runtime,
      async consume(proof, projectId, event) {
        assert.equal(projectId, "p");
        assert.equal(store.snapshot().projects[0].connectionStatus, "connected");
        const original = route.fence({
          scope: { projectId, channelId: "group:FAKE-CHAT" },
          endpoint: { appId: "FAKE-APP" },
          sourceAudience: { externalChatId: "FAKE-CHAT" },
        }).readSource(proof);
        original.assertCurrent();
        assert.deepEqual(original.event, event);
        observed.push(original.event.messageId);
        return { status: "received" };
      },
    });
    identity.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
    await recovery;
    await until(() => f.acks() === 1);
    const frame = startupTrace.find((entry) => entry.type === "canonical-event");
    assert.equal(frame?.generation, 1);
    assert.equal(frame?.connectedHealthAcks, 0);
    assert.deepEqual(observed, ["actual-input"]);
    assert.equal(f.acks(), 1);
    assert.equal(f.counts.models, 0);
    assert.deepEqual(f.rest.map(([kind]) => kind), ["identity"]);
  });

  test(
    "negative inherited-credential ALS control fails even after short admission returns",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t, { badEntry: true });
      const live = await f.launch();
      assert.notEqual(live.runtime.project("p").connectionStatus, "connected");
      assert.equal(f.counts.models, 0);
      assert.equal(f.counts.workers, 1);
      await f.handle.close();
      assert.equal(
        f.pairs[0].wsHost.getDisposalEvidence().grade,
        "isolated_worker_terminated",
      );
    },
  );

  test(
    "actual Runtime callback raw mutable receipt is rejected before any parent resolver assimilates then",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t),
        live = await f.launch();
      let thenCalls = 0;
      const raw = { status: "received" },
        original = Promise.resolve(raw);
      Reflect.apply(Promise.prototype.then, original, [() => {}, () => {}]);
      raw.then = (resolve) => {
        thenCalls++;
        resolve({ status: "received" });
      };
      live.runtime.incoming = () => original;
      f.emit();
      await until(
        () =>
          f.acks() > 0 ||
          f.pairs[0].wsHost.getHealthSnapshot().state !== "connected",
      );
      assert.equal(thenCalls, 0);
      assert.equal(f.acks(), 0);
      assert.equal(f.counts.models, 0);
    },
  );

  test(
    "later health, canonical and terminal SDK notifications verify the same real lease in clean jobs",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t);
      const live = await f.launch();
      const c = f.configurations[0];
      await tick();
      const sequence = f.pairs[0].wsHost.getHealthSnapshot().sequence;
      f.notifyHealth();
      await until(
        () => f.pairs[0].wsHost.getHealthSnapshot().sequence > sequence,
      );
      assert.equal(live.runtime.project("p").connectionStatus, "connected");
      f.emit();
      await until(() => f.acks() === 1);
      assert.equal(f.counts.models, 1);
      f.notifyFault();
      await until(
        () => f.pairs[0].wsHost.getHealthSnapshot().state !== "connected",
      );
      assert.equal(f.keys.filter((k) => k === "app:p").length, 1);
      assert.equal(f.counts.workers, 1);
      await assert.rejects(
        live.runtime.connections
          .get("p")
          .sendText({ receiveId: "FAKE-OWNER", text: "late" }),
      );
    },
  );

  test("actual prepublication Runtime health/error no-op is exact synchronous void, not a simulated callback", async (t) => {
    let samples;
    const f = await integrated(t, {
      inspectFactory(f, c) {
        samples = [
          c.callbacks.onHealth({ status: "connected" }),
          c.callbacks.onError({ code: "EVENT_ERROR" }),
        ];
      },
    });
    await f.launch();
    assert.deepEqual(samples, [undefined, undefined]);
    assert.equal(f.counts.models, 0);
  });

  test("two real v2 sequences of one message ID receive two flow credits but submit one original task", async (t) => {
    const f = await integrated(t),
      live = await f.launch();
    f.emit();
    await until(() => f.acks() === 1);
    const delivery = live.store
      .snapshot()
      .deliveries.find((d) => d.kind === "message");
    f.emit();
    await until(() => f.acks() === 2);
    assert.equal(f.counts.models, 1);
    assert.deepEqual(
      live.store.snapshot().deliveries.filter((d) => d.kind === "message"),
      [delivery],
    );
  });

  test("true synchronous nested get, verify and withValue remain refused in actual admission", async (t) => {
    const f = await integrated(t);
    const h = f.start(),
      live = await h.ready;
    let nested = [],
      callbackCount = 0;
    f.identityHook = () => {
      const use = f.configurations[0].use;
      nested = [
        live.runtime.secrets.get("app:p"),
        use.observe(() => {
          callbackCount++;
          return Promise.resolve();
        }),
        use.request(() => {
          callbackCount++;
          return Promise.resolve({ code: 0 });
        }),
      ];
      for (const p of nested) void p.catch(() => {});
    };
    await live.recovery;
    assert.equal(nested.length, 3);
    for (const p of nested) await assert.rejects(p);
    assert.equal(callbackCount, 0);
    assert.equal(f.keys.filter((k) => k === "app:p").length, 1);
    assert.equal(live.runtime.project("p").connectionStatus, "connected");
  });

  test(
    "real namespace admission queued behind get times out before SDK and closes with exact no-dispatch proof",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t),
        live = await f.launch(),
        gate = deferred();
      f.controls.push(gate);
      f.secretGetGate = gate;
      const blocking = live.runtime.secrets.get("token:p");
      await until(() => f.secretGetEntered);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const send = live.runtime.connections.get("p").sendText({
        receiveId: "FAKE-OWNER",
        text: "expired",
        uuid: "expired-once",
      });
      void send.catch(() => {});
      await tick();
      await tick();
      t.mock.timers.tick(20000);
      await assert.rejects(send, { code: "TIMEOUT" });
      assert.equal(f.rest.filter((r) => r[0] === "send").length, 0);
      gate.resolve();
      await blocking;
      await tick();
      await tick();
      t.mock.timers.reset();
      await f.handle.close();
      assert.equal(f.rest.filter((r) => r[0] === "send").length, 0);
    },
  );

  test(
    "actual in-flight REST receipt persists through normal Owner drain before source/lease/context release",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t),
        live = await f.launch(),
        receipt = deferred();
      f.controls.push(receipt);
      f.sendGate = receipt;
      const action = live.runtime.agentAction("p", {
        action: "send",
        text: "SYNTHETIC_RECEIPT",
        urgency: "urgent",
      });
      void action.catch(() => {});
      await until(() => f.rest.some((r) => r[0] === "send"));
      let closed = false;
      const closing = f.handle.close().then(() => {
        closed = true;
      });
      void closing.catch(() => {});
      await f.pairs[0].wsHost.dispose();
      assert.equal(closed, false);
      assert.equal(f.workers[0].threadId, -1);
      receipt.resolve({ code: 0, data: { message_id: "ACTUAL_LATE_RECEIPT" } });
      await action;
      await closing;
      const saved = live.store
        .snapshot()
        .messages.find((m) => m.text === "SYNTHETIC_RECEIPT");
      assert.equal(saved.status, "sent");
      assert.equal(saved.externalId, "ACTUAL_LATE_RECEIPT");
      assert.equal(f.rest.filter((r) => r[0] === "send").length, 1);
    },
  );

  for (const trigger of ["command", "auto"]) {
    test(`owned binding follow (${trigger}) drains through a fresh Feishu generation`, { timeout: 15000 }, async (t) => {
      const rawMessage = (id, text, actorId = "FAKE-OWNER") => ({
        type: "im.message.receive_v1",
        raw: {
          event_id: "binding-event-" + id,
          sender: { sender_type: "user", sender_id: { open_id: actorId } },
          message: {
            message_id: "binding-input-" + id,
            chat_id: "FAKE-PRIVATE",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text }),
          },
        },
      });
      const rebind = rawMessage("first", "/rebind");
      const fresh = rawMessage("fresh", "SYNTHETIC_FRESH");
      const foreign = rawMessage("foreign", "FOREIGN_PROJECT", "OTHER-OWNER");
      const f = await integrated(t, {
        splitWorkerGates: true,
        controlEvents: trigger === "command"
          ? [rebind, foreign, fresh, rebind, fresh, fresh]
          : [fresh],
      });
      const otherWorkspace = join(f.domain.actualRoot, "other-project");
      await mkdir(otherWorkspace);
      f.values.set("app:q", "FAKE-APP-SECRET");
      f.values.set("token:q", "c".repeat(64));
      await f.seedStore.transact((s) => {
        s.projects.push(createProject({
          id: "q", name: "other", workspacePath: otherWorkspace,
          worktreeId: "q-worktree", terminalHandle: "q-terminal",
          appId: "OTHER-APP", ownerId: "OTHER-OWNER",
          introductionEstablished: true, bootstrapStatus: "delivered",
        }));
        s.deliveries.push({
          ...s.deliveries.find((d) => d.id === "historical"),
          id: "historical-uncertain-model",
          kind: "message",
          status: "uncertain",
        });
      });
      const model = [];
      const census = deferred();
      const readiness = deferred();
      f.controls.push(census, readiness);
      let censusEntered = false;
      let stale = false;
      const live = await f.launch({
        native: {},
        orca: {
          async terminals(p) {
            return [{
              handle: p.id === "p" && stale ? "successor" : p.terminalHandle,
              worktreeId: p.worktreeId, worktreePath: p.workspacePath,
              agentIdentity: p.harness, executionHostId: "local",
              connected: true, writable: true, ptyId: "pty", incarnationId: "inc",
            }];
          },
          async listWorkerTerminals() {
            if (stale && trigger === "command" && !censusEntered) {
              censusEntered = true;
              await census.promise;
            }
            return { workerTerminals: new Set(), autoAllowed: true };
          },
          async send(p, text) {
            model.push({ terminal: p.terminalHandle, text });
            return { status: "turn_started" };
          },
        },
      });
      const old = live.runtime.connections.get("p");
      const original = f.configurations[0];
      const otherConnection = live.runtime.connections.get("q");
      const identityRequests = () => f.rest.filter(([operation]) => operation === "identity").length;
      const initialRequests = identityRequests();
      await live.runtime.syncNative();
      f.identityGate = readiness;
      stale = true;
      if (trigger === "command") {
        f.emit();
        await until(() => censusEntered);
        f.emit();
        await until(() => Atomics.load(f.gate, 6) === 2);
        f.emit();
        await until(() => Atomics.load(f.gate, 6) === 3);
        census.resolve();
      } else {
        const now = Date.now();
        live.runtime.clock = () => now;
        await live.runtime.syncNative();
        live.runtime.clock = () => now + 120_001;
        await live.runtime.syncNative();
      }
      const state = () => live.store.snapshot();
      const project = () => state().projects[0];
      const notice = () => state().messages.find((m) => m.id.endsWith(":notice"));
      await until(() => project().terminalHandle === "successor");
      assert.throws(() => original.use.assertCurrent());
      await assert.rejects(old.sendText({ receiveId: "FAKE-OWNER", text: "late" }));
      await assert.rejects(async () => original.callbacks.onMessage({
        actorId: "FAKE-OWNER", chatId: "FAKE-PRIVATE", chatType: "p2p",
        messageId: "binding-input-late", messageType: "text", text: "LATE",
      }));
      await until(() => project().componentHealth.transport.generation === 2 ||
        ["sent", "uncertain"].includes(notice()?.status));
      assert.equal(project().componentHealth.transport.generation, 2);
      await until(() => identityRequests() === initialRequests + 1);
      assert.deepEqual(model, []);
      assert.equal(notice().status, "queued");
      if (trigger === "command") {
        assert.equal(state().messages.filter((m) => m.source?.messageId === "binding-input-fresh").length, 1);
        assert.equal(state().deliveries.find((d) => d.source?.messageId === "binding-input-fresh")?.status, "queued");
        assert.equal(Atomics.load(f.gate, 13) & 5, 0, "the retired generation sent no SDK success");
      }
      readiness.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
      await until(() => notice()?.status === "sent");
      assert.equal(state().events.filter((e) => e.kind === "binding-followed").length, 1);
      assert.equal(project().bindingRevision, 1);
      assert.equal(state().messages.filter((m) => m.text === "/rebind").length,
        trigger === "command" ? 1 : 0);
      assert.ok(!state().messages.some((m) => m.source?.messageId === "binding-input-late"));
      const bootstrap = state().deliveries.filter((d) => d.kind === "bootstrap" && d.id !== "historical");
      assert.deepEqual(bootstrap.map((d) => d.status), ["turn_started"]);
      if (trigger === "command") {
        // The command itself committed at retirement as well. Redelivery on
        // the new generation acknowledges its original dedupe key.
        f.emit();
        await until(() => (Atomics.load(f.gate, 13) & 8) === 8);
      }
      f.emit();
      await until(() => state().deliveries.some((d) =>
        d.source?.messageId === "binding-input-fresh" && d.status === "turn_started"));
      if (trigger === "command") {
        await until(() => (Atomics.load(f.gate, 13) & 16) === 16);
        f.emit();
        await until(() => (Atomics.load(f.gate, 13) & 32) === 32);
        assert.equal(state().events.filter((e) => e.kind === "binding-followed").length, 1);
        assert.equal(state().messages.filter((m) => m.text === "/rebind").length, 1);
        assert.equal(state().messages.filter((m) => m.source?.messageId === "binding-input-fresh").length, 1);
      }
      const delivery = state().deliveries.find((d) => d.source?.messageId === "binding-input-fresh");
      assert.deepEqual(model.map((m) => m.terminal), ["successor", "successor"]);
      await live.runtime.agentAction("p", { action: "send", replyTo: delivery.id, text: "SYNTHETIC_REPLY" });
      const sends = f.rest.filter(([operation]) => operation === "send").map(([, payload]) => payload.data);
      assert.equal(sends.filter((p) => p.uuid === notice().id).length, 1);
      assert.deepEqual(sends.filter((p) => JSON.parse(p.content).text.includes("SYNTHETIC_REPLY")).map((p) => p.receive_id), ["FAKE-PRIVATE"]);
      assert.deepEqual(state().messages.find((m) => m.id === f.historical.id), f.historical);
      assert.equal(state().deliveries.find((d) => d.id === "historical-uncertain-model").status, "uncertain");
      assert.equal(live.runtime.connections.get("q"), otherConnection);
      assert.ok(!state().messages.some((m) =>
        m.source?.messageId === "binding-input-foreign" ||
        (m.projectId === "q" && m.direction === "inbound")));
    });
  }

  test("unreadable suspended Claude ledger refuses /rebind without closing ingress", async (t) => {
    const f = await integrated(t, { text: "/rebind" });
    await writeFile(join(f.domain.actualRoot, "managed-claude.sqlite"), "not a database");
    f.config.managedClaudeRouting = {
      projects: [{ projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" }],
      profile: {},
    };
    const live = await f.launch();
    const connection = live.runtime.connections.get("p");
    const warnings = [];
    t.mock.method(console, "warn", (text) => warnings.push(text));
    for (let attempt = 0; attempt < 2; attempt++)
      assert.deepEqual(await live.runtime.resolveBindingFollow("p", { trigger: "auto" }), {
        status: "refused", code: "binding_follow_ownership_unavailable",
      });
    f.emit();
    await until(() =>
      connection.getHealthSnapshot().state === "blocked" ||
      f.rest.some(([operation]) => operation === "send"),
    );
    assert.equal(connection.getHealthSnapshot().state, "connected");
    assert.equal(live.store.snapshot().projects[0].terminalHandle, "t");
    assert.equal(f.counts.models, 0);
    assert.match(JSON.parse(f.rest.find(([op]) => op === "send")[1].data.content).text, /无法确认.*归属.*未更换/u);
    assert.equal(warnings.filter((text) => /无法确认.*归属/u.test(text)).length, 1);
    await until(() => (Atomics.load(f.gate, 13) & 1) === 1);
  });

  for (const transition of ["paused", "archived", "rebind", "replace"])
    test(
      `valid ${transition} retires captured pair synchronously before queued Runtime work`,
      { timeout: 15000 },
      async (t) => {
        const f = await integrated(t),
          live = await f.launch(),
          held = deferred();
        f.controls.push(held);
        const old = live.runtime.connections.get("p"),
          use = f.configurations[0].use;
        const blocker = live.runtime.serial(() => held.promise);
        const changing =
          transition === "rebind"
            ? live.runtime.rebind("p", "new-terminal")
            : transition === "replace"
              ? live.runtime.connect("p")
              : live.runtime.setStatus("p", transition);
        void changing.catch(() => {});
        assert.throws(() => use.assertCurrent());
        await assert.rejects(
          old.sendText({ receiveId: "FAKE-OWNER", text: "stale" }),
        );
        held.resolve();
        await blocker;
        await changing;
        assert.equal(f.rest.filter((r) => r[0] === "send").length, 0);
        if (transition !== "replace") assert.equal(f.counts.workers, 1);
        else assert.equal(f.counts.workers, 2);
      },
    );

  test(
    "app update initiation retires exact app scope but token update cannot infer app association",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t),
        live = await f.launch(),
        old = live.runtime.connections.get("p");
      const use = f.configurations[0].use;
      await live.runtime.secrets.set("token:p", "c".repeat(64));
      assert.equal(use.assertCurrent(), undefined);
      const changing = live.runtime.secrets.set("app:p", "FAKE-UPDATED-SECRET");
      assert.throws(() => use.assertCurrent());
      await assert.rejects(
        old.sendText({ receiveId: "FAKE-OWNER", text: "stale" }),
      );
      await changing;
      assert.equal(f.counts.workers, 1);
      assert.equal(f.rest.filter((r) => r[0] === "send").length, 0);
    },
  );

  test(
    "clean callback resource is destroyed once only after whole parent work and actual WS cleanup",
    { timeout: 15000 },
    async (t) => {
      let id,
        destroyed = 0;
      const hook = createHook({
        init(n, type) {
          if (type === "cingcing-owned-ws-parent") id = n;
        },
        destroy(n) {
          if (n === id) destroyed++;
        },
      });
      hook.enable();
      t.after(() => hook.disable());
      const f = await integrated(t),
        live = await f.launch(),
        held = deferred();
      f.controls.push(held);
      let entered = 0;
      live.runtime.incoming = () => {
        entered++;
        return held.promise;
      };
      f.emit();
      await until(() => entered === 1);
      let closed = false;
      const closing = f.handle.close().then(() => {
        closed = true;
      });
      void closing.catch(() => {});
      await f.pairs[0].wsHost.dispose();
      await tick();
      assert.equal(closed, false);
      assert.equal(destroyed, 0);
      assert.equal(f.workers[0].threadId, -1);
      held.resolve({ status: "received" });
      await closing;
      await tick();
      assert.equal(destroyed, 1);
      assert.equal(f.acks(), 0);
      const before = { ...f.counts };
      await assert.rejects(async () =>
        f.configurations[0].callbacks.onMessage({}),
      );
      await assert.rejects(async () =>
        f.configurations[0].use.observe(() => Promise.resolve()),
      );
      assert.deepEqual(f.counts, before);
      assert.equal(destroyed, 1);
    },
  );

  test("actual disabled Main refuses snapshot observer injection and keeps original tracker usable", async (t) => {
    const f = await integrated(t), live = await f.launch();
    const snapshot = live.store.snapshot;
    assert.throws(() => { live.store.snapshot = () => { throw Error("SYNTHETIC_OBSERVER_FAILURE"); }; });
    assert.equal(live.store.snapshot, snapshot);
    await live.store.transact((s) => { s.projects[0].ownerId = "FAKE-OTHER"; });
    await live.store.transact((s) => { s.projects[0].ownerId = "FAKE-OWNER"; });
    await f.handle.close();
    assert.equal(live.store.snapshot().projects[0].ownerId, "FAKE-OWNER");
    assert.equal(f.pairs[0].wsHost.getDisposalEvidence().grade, "isolated_worker_terminated");
    assert.equal(f.counts.models, 0);
  });

  for (const mode of [
    "sdk-void",
    "sdk-thrown-poison",
    "sdk-returned-poison",
    "runtime-void",
    "runtime-poison",
    "constructor-throw",
    "guard-work",
  ])
    test(
      `actual disabled Main retains Owner and context for ${mode} independently of WS exit`,
      { timeout: 20000 },
      async () => {
        const base = await mkdtemp(join(tmpdir(), "cingcing-task5-retention-"));
        const code = `
import assert from 'node:assert/strict';
import {createHook} from 'node:async_hooks';
import {Worker} from 'node:worker_threads';
import {integrated} from ${JSON.stringify(import.meta.url)};
import {acquirePluginOwner} from ${JSON.stringify(new URL("../src/plugin-owner.mjs", import.meta.url).href)};
const mode=${JSON.stringify(mode)},base=${JSON.stringify(base)};
let resourceId,destroyed=0;
const hook=createHook({init(id,type){if(type==='cingcing-owned-ws-parent')resourceId=id;},destroy(id){if(id===resourceId)destroyed++;}});hook.enable();
let sdkChild,guardArmed=false;
const guardOriginal=Promise.resolve();Reflect.apply(Promise.prototype.then,guardOriginal,[()=>{},()=>{}]);
const f=await integrated(null,{base,guardReturn:mode==='guard-work'?()=>{if(guardArmed){guardArmed=false;return guardOriginal;}}:undefined,constructHook:mode==='constructor-throw'?()=>{sdkChild=new Worker('require("node:worker_threads").parentPort.on("message",()=>{});',{eval:true,env:{},execArgv:[]});throw Error('SYNTHETIC_CONSTRUCTOR_THROW');}:undefined}),live=await f.launch();
const until=async fn=>{const end=Date.now()+10000;while(!fn()){assert(Date.now()<end);await new Promise(r=>setTimeout(r,2));}};
const original=Promise.reject(Error('SYNTHETIC_PRIVATE_ORIGINAL'));
Reflect.apply(Promise.prototype.then,original,[()=>{},()=>{}]);
Object.defineProperty(original,'constructor',{get(){throw Error('SYNTHETIC_POISON');}});
let calls=0,publicCode;
if(mode.startsWith('sdk-')){
 f.parentClient.im.message.create=()=>{calls++;if(mode==='sdk-void')return undefined;if(mode==='sdk-thrown-poison')throw original;return original;};
 try{await live.runtime.connections.get('p').sendText({receiveId:'FAKE-OWNER',text:'once'});}catch(e){publicCode=e.code;}
 assert.equal(calls,1);
}else if(mode.startsWith('runtime-')){
 live.runtime.incoming=()=>{calls++;return mode==='runtime-void'?undefined:original;};f.emit();
 await until(()=>calls===1&&f.pairs[0].wsHost.getHealthSnapshot().state!=='connected');
}else if(mode==='guard-work'){guardArmed=true;f.emit();await until(()=>f.pairs[0].wsHost.getHealthSnapshot().state!=='connected');
}
await f.pairs[0].wsHost.dispose();
if(mode!=='constructor-throw')assert.equal(f.workers[0].threadId,-1);
const physical=f.pairs[0].wsHost.getDisposalEvidence();
if(mode==='constructor-throw'){assert.equal(physical.state,'not_started');assert(sdkChild.threadId>0);}else assert.equal(physical.grade,'isolated_worker_terminated');
await assert.rejects(f.handle.close(),{code:'owner_cleanup_unconfirmed'});
let contenderError;
try{await acquirePluginOwner({domain:f.domain,qualification:f.qualification,shutdown:{stopAdmission(){},async drainOwnedWork(){},async stopWsAndConfirm(){},async persistFinalFacts(){},async sealAndDrain(){},assertReleaseReady(){}}});}catch(e){contenderError=e.code;}
assert.equal(contenderError,'owner_busy');
await new Promise(r=>setImmediate(r));assert.equal(destroyed,0);
console.log(JSON.stringify({mode,publicCode,calls,contenderError,destroyed,eventAcks:f.acks(),grade:physical.grade}));
// Explicitly stop only this test's SDK child; it does not clear the latch.
if(sdkChild){await sdkChild.terminate();await assert.rejects(f.handle.close());}
// Only whole termination of this synthetic child releases its retained Owner.
process.exit(0);
`;
        try {
          const result = await promisify(execFile)(
            process.execPath,
            ["--input-type=module", "--eval", code, "--", "task5-child"],
            {
              env: {},
              timeout: 16000,
              killSignal: "SIGKILL",
              maxBuffer: 65536,
            },
          );
          assert(!result.stderr.includes("SYNTHETIC_PRIVATE"));
          const resultLine = JSON.parse(
            result.stdout.trim().split("\n").at(-1),
          );
          assert.equal(resultLine.mode, mode);
          assert.equal(resultLine.contenderError, "owner_busy");
          assert.equal(resultLine.destroyed, 0);
          assert.equal(resultLine.eventAcks, 0);
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      },
    );

  test("matched attachment factory is captured once and later port-field replacement cannot choose another producer", async (t) => {
    const f = await standaloneBinding(t),
      ports = { ...f.ports, connectionFactory: f.factory };
    let replacement = 0;
    const control = attachRuntimeOwnership(f.runtime, ports);
    ports.connectionFactory = () => {
      replacement++;
      throw Error("must not choose replacement");
    };
    await f.runtime.connectNow("p");
    assert.equal(f.reads, 0);
    assert.equal(f.factoryCalls, 1);
    assert.equal(replacement, 0);
    assert.equal(Object.hasOwn(f.configured, "appSecret"), false);
    control.stop();
    await control.drain();
  });

  for (const text of ["plain input", "/sessions", "/clear", "/new", "/owner"])
    test(
      `queued real ${text} refuses after original owner ABA without Agent/control/selection mutations`,
      { timeout: 15000 },
      async (t) => {
        const f = await integrated(t, { text }),
          held = deferred();
        f.controls.push(held);
        let effects = 0;
        const live = await f.launch({
          orca: {
            async workspaces() {
              return [];
            },
            async send() {
              effects++;
              return { status: "turn_started" };
            },
            async command() {
              effects++;
              return { status: "input_accepted" };
            },
            async targets() {
              effects++;
              return [];
            },
          },
        });
        const blocking = live.runtime.serial(() => held.promise),
          tail = live.runtime.tail;
        f.emit();
        await until(() => live.runtime.tail !== tail);
        await tick();
        await tick();
        await live.store.transact((s) => {
          s.projects[0].ownerId = "FAKE-OTHER";
        });
        await live.store.transact((s) => {
          s.projects[0].ownerId = "FAKE-OWNER";
        });
        held.resolve();
        await blocking;
        await f.handle.close();
        assert.equal(effects, 0);
        assert.equal(f.acks(), 0);
        assert.equal(
          live.store
            .snapshot()
            .messages.filter((m) => m.direction === "inbound").length,
          0,
        );
        assert.deepEqual(live.runtime.project("p").chatTargets, {
          "FAKE-ORIGINAL": "owner",
        });
      },
    );

  test(
    "queued actual media is refused after pause without download, notice or Agent submission",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t, { media: true }),
        live = await f.launch(),
        held = deferred();
      f.controls.push(held);
      const blocking = live.runtime.serial(() => held.promise),
        tail = live.runtime.tail;
      f.emit();
      await until(() => live.runtime.tail !== tail);
      await tick();
      await tick();
      const pause = live.runtime.setStatus("p", "paused");
      held.resolve();
      await blocking;
      await pause;
      await f.handle.close();
      assert.equal(
        live.store.snapshot().messages.filter((m) => m.kind === "inbound-media")
          .length,
        0,
      );
      assert.equal(f.rest.filter((r) => r[0] === "send").length, 0);
      assert.equal(f.counts.models, 0);
      assert.equal(f.acks(), 0);
    },
  );

  test(
    "retirement during sync zero-resource pair factory retains the exact unused handle without faulting normal close",
    { timeout: 15000 },
    async (t) => {
      let live, pause;
      const f = await integrated(t, {
        inspectFactory() {
          pause = live.runtime.setStatus("p", "paused");
        },
      });
      const h = f.start();
      live = await h.ready;
      await live.recovery;
      await pause;
      await h.close();
      assert.equal(f.sdkClients, 0);
      assert.equal(f.counts.workers, 0);
      assert.equal(
        f.pairs[0].wsHost.getDisposalEvidence().state,
        "not_started",
      );
      assert.equal(live.runtime.project("p").status, "paused");
    },
  );

  test(
    "old captured callbacks and direct diagnostic facade remain fenced after actual same-domain successor",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t),
        old = await f.launch(),
        configured = f.configurations[0],
        connection = old.runtime.connections.get("p");
      await f.handle.close();
      const next = await f.launch(),
        before = JSON.stringify(next.store.snapshot()),
        calls = f.rest.length,
        models = f.counts.models;
      for (const invoke of [
        () => configured.callbacks.onMessage({}),
        () => configured.callbacks.onCard({ chatId: "stale" }),
        () => configured.callbacks.onComment({}),
        () => configured.callbacks.onHealth({ status: "connected" }),
        () => configured.callbacks.onError({ code: "EVENT_ERROR" }),
        () => configured.use.observe(() => Promise.resolve()),
        () => connection.client.im.message.get({ path: { message_id: "old" } }),
        () =>
          connection.call("inbox-message", () =>
            connection.client.im.message.get({ path: { message_id: "old" } }),
          ),
      ])
        await assert.rejects(async () => invoke());
      assert.equal(JSON.stringify(next.store.snapshot()), before);
      assert.equal(f.rest.length, calls);
      assert.equal(f.counts.models, models);
      assert.equal(f.workers[0].threadId, -1);
      assert.equal(f.counts.workers, 2);
    },
  );
  test("exact project token does not relax the existing ambiguous active app refusal", async (t) => {
    const f = await integrated(t);
    await f.seedStore.transact((s) =>
      s.projects.push(
        createProject({
          id: "q",
          name: "Fake peer",
          appId: "FAKE-APP",
          ownerId: "FAKE-OWNER",
          workspacePath: join(f.base, "peer"),
          worktreeId: "q",
          terminalHandle: "q",
          introductionEstablished: true,
        }),
      ),
    );
    f.values.set("app:q", "FAKE-APP-SECRET");
    f.values.set("token:q", "d".repeat(64));
    const h = f.start(),
      live = await h.ready;
    await live.recovery;
    assert.equal(f.configurations.length, 0);
    assert.equal(f.sdkClients, 0);
    assert.equal(f.counts.workers, 0);
    assert.equal(f.counts.models, 0);
  });
  test(
    "actual final observation guard pause completes known refusal and normal Owner close",
    { timeout: 20000 },
    async () => {
      const base = await mkdtemp(
        join(tmpdir(), "cingcing-task5-guard-refusal-"),
      );
      const code = `
import assert from 'node:assert/strict';
import {integrated} from ${JSON.stringify(import.meta.url)};
let live,pause,refuse=false,entered=0;
const f=await integrated(null,{base:${JSON.stringify(base)},guardHook(){if(refuse){refuse=false;pause=live.runtime.setStatus('p','paused');void pause.catch(()=>{});}}});
live=await f.launch();
const incoming=live.runtime.incoming;
live.runtime.incoming=(...args)=>{entered++;return Reflect.apply(incoming,live.runtime,args);};
refuse=true;f.emit();
const deadline=Date.now()+5000;while(!pause){assert(Date.now()<deadline);await new Promise(r=>setTimeout(r,2));}
await pause;const physical=await f.pairs[0].wsHost.dispose();await f.handle.close();
assert.equal(entered,0);assert.equal(f.acks(),0);assert.equal(live.runtime.project('p').status,'paused');
console.log(JSON.stringify({entered,acks:f.acks(),status:live.runtime.project('p').status,grade:physical.grade}));
`;
      try {
        const result = await promisify(execFile)(
          process.execPath,
          ["--input-type=module", "--eval", code, "--", "task5-child"],
          { env: {}, timeout: 16000, killSignal: "SIGKILL", maxBuffer: 65536 },
        );
        const actual = JSON.parse(result.stdout.trim().split("\n").at(-1));
        assert.equal(actual.entered, 0);
        assert.equal(actual.acks, 0);
        assert.equal(actual.status, "paused");
        assert.equal(actual.grade, "isolated_worker_terminated");
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    },
  );

  test(
    "retired actual callback cannot dispatch later context controls or append stale diagnostics",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t),
        held = deferred(),
        calls = [];
      f.controls.push(held);
      const live = await f.launch({
        contextFactory: async () => ({
          endpoint: "http://127.0.0.1:1",
          async control(op) {
            calls.push(op);
            if (calls.length === 1) await held.promise;
            return { messageId: "SYNTHETIC-CONTEXT", taskId: "SYNTHETIC-TASK" };
          },
          async close() {},
        }),
      });
      await f.handlers.get("context-service")({
        nodeExecutable: process.execPath,
        projectIds: ["p"],
      });
      f.emit();
      await until(() => calls.length === 1);
      const pause = live.runtime.setStatus("p", "paused");
      held.resolve();
      await pause;
      await f.handle.close();
      assert.deepEqual(calls, ["registerAgent"]);
      assert.equal(f.counts.models, 0);
      assert.equal(f.acks(), 0);
      const item = live.store
        .snapshot()
        .deliveries.find((d) => d.source?.messageId === "actual-input");
      assert(item);
      assert.equal(item.contextError, undefined);
      assert.equal(item.contextNoticeSent, undefined);
    },
  );
  for (const transition of ["close"])
    test(
      `actual Worker construction ${transition} reentry prevents the initial secret post`,
      { timeout: 15000 },
      async (t) => {
        let live, retiring;
        const f = await integrated(t, {
          onWorker() {
            retiring =
              transition === "pause"
                ? live.runtime.setStatus("p", "paused")
                : f.handle.close();
            void retiring.catch(() => {});
          },
        });
        const h = f.start();
        live = await h.ready;
        await live.recovery;
        assert(retiring);
        await retiring;
        await h.close();
        assert.equal(f.counts.workers, 1);
        assert.equal(Atomics.load(f.gate, 5), 0);
        assert.equal(f.counts.models, 0);
        assert.equal(f.acks(), 0);
        assert.equal(f.workers[0].threadId, -1);
        const proof = f.pairs[0].wsHost.getDisposalEvidence();
        assert.equal(proof.grade, "isolated_worker_terminated");
        assert.equal(proof.exitObserved, true);
        assert.equal(proof.terminationConfirmed, true);
      },
    );

  test(
    "actual Worker construction pause reentry retains unknown admitted startup without a secret post",
    { timeout: 20000 },
    async () => {
      const base = await mkdtemp(
        join(tmpdir(), "cingcing-task5-worker-reentry-"),
      );
      const code = `
import assert from 'node:assert/strict';
import {integrated} from ${JSON.stringify(import.meta.url)};
import {acquirePluginOwner} from ${JSON.stringify(new URL("../src/plugin-owner.mjs", import.meta.url).href)};
let live,retiring;
const f=await integrated(null,{base:${JSON.stringify(base)},onWorker(){retiring=live.runtime.setStatus('p','paused');void retiring.catch(()=>{});}});
const h=f.start();live=await h.ready;await live.recovery;
assert(retiring);await assert.rejects(retiring,{code:'atomic_cleanup_unconfirmed'});
const proof=await f.pairs[0].wsHost.dispose();
assert.equal(Atomics.load(f.gate,5),0);assert.equal(f.counts.models,0);assert.equal(f.acks(),0);assert.equal(f.workers[0].threadId,-1);
assert.equal(proof.grade,'isolated_worker_terminated');assert(proof.exitObserved&&proof.terminationConfirmed);
await assert.rejects(h.close(),{code:'owner_cleanup_unconfirmed'});
await assert.rejects(acquirePluginOwner({domain:f.domain,qualification:f.qualification,shutdown:{stopAdmission(){},async drainOwnedWork(){},async stopWsAndConfirm(){},async persistFinalFacts(){},async sealAndDrain(){},assertReleaseReady(){}}}),{code:'owner_busy'});
console.log(JSON.stringify({posts:Atomics.load(f.gate,5),grade:proof.grade,retained:true}));
process.exit(0);
`;
      try {
        const result = await promisify(execFile)(
          process.execPath,
          ["--input-type=module", "--eval", code, "--", "task5-child"],
          { env: {}, timeout: 16000, killSignal: "SIGKILL", maxBuffer: 65536 },
        );
        assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").at(-1)), {
          posts: 0,
          grade: "isolated_worker_terminated",
          retained: true,
        });
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    },
  );
  for (const heldStage of ["create", "metadata", "link"])
    test(
      `source A retirement ${heldStage === "link" ? "preserves entered B link receipt" : "stops later B document REST"} at ${heldStage} await`,
      { timeout: 20000 },
      async (t) => {
        const held = deferred(),
          stages = [];
        const response = (stage) => ({
          code: 0,
          data:
            stage === "create"
              ? { document: { document_id: "SYNTHETIC-DOC" } }
              : stage === "members"
                ? {
                    items: [
                      {
                        member_type: "openid",
                        member_id: "FAKE-OWNER",
                        perm: "view",
                        type: "user",
                      },
                    ],
                  }
                : stage === "link"
                  ? { message_id: "SYNTHETIC-LATE-LINK" }
                  : stage === "metadata"
                    ? {
                        metas: [
                          {
                            doc_token: "SYNTHETIC-DOC",
                            url: "https://example.feishu.cn/docx/SYNTHETIC-DOC",
                          },
                        ],
                      }
                    : {},
        });
        const f = await integrated(t, {
          splitWorkerGates: true,
          restSetup(client, options, f) {
            if (options.appId !== "FAKE-B-APP") return;
            const call = (stage) => {
              stages.push(stage);
              return stage === heldStage
                ? held.promise
                : Promise.resolve(response(stage));
            };
            client.im.message.create = (args) => {
              f.rest.push(["send", args]);
              return call("link");
            };
            client.docx = {
              document: { create: () => call("create") },
              documentBlockDescendant: { create: () => call("write") },
            };
            client.drive = {
              permissionMember: {
                list: () => call("members"),
                create: () => call("share"),
              },
              meta: { batchQuery: () => call("metadata") },
            };
          },
        });
        f.controls.push(held);
        await mkdir(join(f.base, "peer"));
        await f.seedStore.transact((s) => {
          s.projects.push(
            createProject({
              id: "q",
              name: "Fake B",
              appId: "FAKE-B-APP",
              ownerId: "FAKE-OWNER",
              workspacePath: join(f.base, "peer"),
              worktreeId: "q",
              terminalHandle: "qt",
              introductionEstablished: true,
              bootstrapStatus: "delivered",
            }),
          );
        });
        f.values.set("app:q", "FAKE-APP-SECRET");
        f.values.set("token:q", "d".repeat(64));
        const live = await f.launch();
        assert.equal(f.counts.workers, 2);
        const bUse = f.configurations.find((c) => c.appId === "FAKE-B-APP").use;
        await live.store.transact((s) =>
          s.messages.push({
            id: "queued-B-document",
            projectId: "q",
            direction: "outbound",
            kind: "document",
            purpose: "report",
            title: "Synthetic B",
            markdown: "SYNTHETIC_BODY",
            ownerId: "FAKE-OWNER",
            status: "queued",
            urgency: "urgent",
            createdAt: 1,
          }),
        );
        f.emit();
        await until(() => stages.includes(heldStage));
        const pause = live.runtime.setStatus("p", "paused");
        void pause.catch(() => {});
        assert.equal(bUse.assertCurrent(), undefined);
        held.resolve(response(heldStage));
        await pause;
        await f.handle.close();
        assert.deepEqual(
          stages,
          heldStage === "create"
            ? ["create"]
            : heldStage === "metadata"
              ? ["create", "write", "members", "metadata"]
              : ["create", "write", "members", "metadata", "link"],
        );
        assert.equal(
          f.rest.filter((r) => r[0] === "send").length,
          heldStage === "link" ? 1 : 0,
          "no new B link dispatch after source A retirement",
        );
        const m = live.store
          .snapshot()
          .messages.find((m) => m.id === "queued-B-document");
        if (heldStage !== "create")
          assert.equal(
            m.document.url,
            "https://example.feishu.cn/docx/SYNTHETIC-DOC",
            "exact entered metadata receipt survives",
          );
        if (heldStage === "link") {
          assert.equal(m.status, "sent");
          assert.equal(m.externalId, "SYNTHETIC-LATE-LINK");
        }
        assert.equal(f.acks(), 0);
        assert.equal(live.runtime.project("p").status, "paused");
      },
    );

  test(
    "context failure draft queued behind retirement cannot write or enqueue its notice",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t),
        context = deferred(),
        prior = deferred(),
        priorEntered = deferred(),
        queued = deferred();
      f.controls.push(context, prior);
      let calls = 0;
      const live = await f.launch({
        contextFactory: async () => ({
          endpoint: "http://127.0.0.1:1",
          async control() {
            calls++;
            await context.promise;
          },
          async close() {},
        }),
      });
      await f.handlers.get("context-service")({
        nodeExecutable: process.execPath,
        projectIds: ["p"],
      });
      f.emit();
      await until(() => calls === 1);
      const preceding = live.store.transact(async (s) => {
        priorEntered.resolve();
        await prior.promise;
        s.projects[0].ownerId = "FAKE-REVOKED";
      });
      await priorEntered.promise;
      const change = live.runtime.change;
      live.runtime.change = function (fn) {
        const result = Reflect.apply(change, this, [fn]);
        queued.resolve();
        return result;
      };
      context.reject(Error("SYNTHETIC_CONTEXT_FAILURE"));
      await queued.promise;
      prior.resolve();
      await preceding;
      await f.handle.close();
      const state = live.store.snapshot(),
        item = state.deliveries.find(
          (d) => d.source?.messageId === "actual-input",
        );
      assert(item);
      assert.equal(item.contextError, undefined);
      assert.equal(item.contextNoticeSent, undefined);
      assert.equal(
        state.messages.filter(
          (m) => m.direction === "outbound" && m.purpose === "reply",
        ).length,
        0,
      );
      assert.equal(f.acks(), 0);
      assert.equal(f.counts.models, 0);
    },
  );

  test(
    "current context failure still persists its bounded diagnostic and exactly one notice",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t),
        live = await f.launch({
          contextFactory: async () => ({
            endpoint: "http://127.0.0.1:1",
            async control() {
              throw Error("SYNTHETIC_CONTEXT_FAILURE");
            },
            async close() {},
          }),
        });
      await f.handlers.get("context-service")({
        nodeExecutable: process.execPath,
        projectIds: ["p"],
      });
      f.emit();
      await until(() => f.acks() === 1);
      await f.handle.close();
      const s = live.store.snapshot(),
        item = s.deliveries.find((d) => d.source?.messageId === "actual-input");
      assert.equal(item.status, "queued");
      assert.equal(item.contextNoticeSent, true);
      assert.equal(typeof item.contextError, "string");
      assert.equal(
        s.messages.filter(
          (m) => m.direction === "outbound" && m.purpose === "reply",
        ).length,
        1,
      );
      assert.equal(f.rest.filter((r) => r[0] === "send").length, 1);
      assert.equal(f.counts.models, 0);
    },
  );
  test(
    "context notice queued behind a later retirement preserves prior diagnostic but creates no reply",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t),
        context = deferred(),
        prior = deferred(),
        queued = deferred();
      f.controls.push(context, prior);
      const live = await f.launch({
        contextFactory: async () => ({
          endpoint: "http://127.0.0.1:1",
          async control() {
            await context.promise;
          },
          async close() {},
        }),
      });
      await f.handlers.get("context-service")({
        nodeExecutable: process.execPath,
        projectIds: ["p"],
      });
      const notice = live.runtime.sessionNotice;
      let preceding;
      live.runtime.sessionNotice = function (...args) {
        preceding = live.store.transact(async (s) => {
          await prior.promise;
          s.projects[0].ownerId = "FAKE-REVOKED";
        });
        const result = Reflect.apply(notice, this, args);
        queued.resolve();
        return result;
      };
      f.emit();
      context.reject(Error("SYNTHETIC_CONTEXT_FAILURE"));
      await queued.promise;
      prior.resolve();
      await preceding;
      await f.handle.close();
      const s = live.store.snapshot(),
        item = s.deliveries.find((d) => d.source?.messageId === "actual-input");
      assert.equal(
        typeof item.contextError,
        "string",
        "earlier admitted diagnostic is preserved",
      );
      assert.equal(
        s.messages.filter(
          (m) => m.direction === "outbound" && m.purpose === "reply",
        ).length,
        0,
      );
      assert.equal(f.rest.filter((r) => r[0] === "send").length, 0);
      assert.equal(f.acks(), 0);
    },
  );
}

const sdkCard = (overrides = {}) => ({
  type: "card.action.trigger",
  raw: {
    event_id: "control-sdk-card",
    operator: { open_id: "FAKE-OWNER" },
    context: { open_chat_id: "FAKE-CHAT", open_message_id: "issued-card" },
    action: {
      value: {
        projectId: "p",
        decisionId: "original-decision",
        version: 1,
        choice: "a",
      },
    },
    ...overrides,
  },
});
const sdkComment = {
  type: "drive.notice.comment_add_v1",
  raw: {
    event_id: "control-sdk-comment",
    comment_id: "original-comment",
    reply_id: "original-reply",
    notice_meta: {
      from_user_id: { open_id: "FAKE-OWNER" },
      file_token: "original-document",
      file_type: "docx",
      is_mentioned: true,
    },
  },
};
const documentResponse = {
  code: 0,
  data: {
    items: [{ comment_id: "original-comment", reply_list: { replies: [] } }],
  },
};
function controlRest(client, _options, f) {
  client.im.message.patch = (payload) => {
    f.rest.push(["update", payload]);
    return Promise.resolve({ code: 0 });
  };
  client.drive = {
    fileComment: {
      batchQuery(payload) {
        f.rest.push(["comment-read", payload]);
        return f.commentRead?.promise ?? Promise.resolve(documentResponse);
      },
    },
    fileCommentReply: {
      create(payload) {
        f.rest.push(["comment-reply", payload]);
        return Promise.resolve({ code: 0, data: { reply_id: "sent-reply" } });
      },
    },
  };
}
async function seedControlCard(f, fields = {}) {
  await f.seedStore.transact((s) => {
    s.decisions.push({
      id: "original-decision",
      projectId: "p",
      version: 1,
      status: "pending",
      title: "Original card",
      context: "Synthetic context",
      options: [{ id: "a", label: "A" }],
      messageId: "issued-card",
      chatId: "FAKE-CHAT",
      chatType: "p2p",
      createdAt: 1,
      expiresAt: Date.now() + 60000,
      ...fields,
    });
  });
}

if (!process.argv.includes("task5-child")) {
  test(
    "owned card arriving before the connected health ACK resolves on its original generation",
    { timeout: 15000 },
    async (t) => {
      const startupTrace = [];
      const f = await integrated(t, {
        early: true,
        controlEvents: [sdkCard()],
        restSetup: controlRest,
        startupTrace,
      });
      await seedControlCard(f);
      const live = await f.launch();
      const { wsHost } = f.pairs[0];
      await until(() => f.acks() === 1 || wsHost.getHealthSnapshot().faultCode !== null);
      if (wsHost.getHealthSnapshot().faultCode) {
        await until(() => wsHost.getDisposalEvidence().grade === "isolated_worker_terminated");
      }
      const state = live.store.snapshot();
      const decisionStatus = state.decisions[0].status;
      const runtimeSlot = live.runtime.connections.get("p")?.getConnectionSnapshot();
      const cardFrame = startupTrace.find((entry) => entry.type === "card-event");
      const markers = state.events.filter((event) => event.id === "p:card:control-sdk-card").length;
      t.diagnostic(JSON.stringify({
        startupTrace,
        sdkCardAck: Atomics.load(f.gate, 12),
        eventAcks: f.acks(),
        connectedHealthAcks: Atomics.load(f.gate, connectedHealthAckIndex),
        fault: wsHost.getHealthSnapshot().faultCode,
        disposal: wsHost.getDisposalEvidence(),
        decisionStatus,
        markers,
        runtimeSlotGeneration: runtimeSlot?.generation ?? null,
        projectConnectionStatus: state.projects[0].connectionStatus,
        rest: f.rest.map(([kind]) => kind),
        syntheticAgentCalls: f.counts.models,
      }));
      assert.equal(f.workers.length, 1);
      assert.equal(cardFrame?.generation, 1);
      assert.equal(cardFrame?.connectedHealthAcks, 0);
      assert.equal(Atomics.load(f.gate, 12), 1, "SDK card ACK was immediate");
      assert.equal(decisionStatus, "resolved", "eligible startup card must survive until Runtime publishes its original slot");
      assert.equal(markers, 1);
      assert.equal(f.acks(), 1);
      assert.equal(Atomics.load(f.gate, connectedHealthAckIndex), 1);
      assert.equal(runtimeSlot?.generation, 1);
      assert.equal(wsHost.getHealthSnapshot().faultCode, null);
    },
  );

  test("pre-ready card is fenced by retirement during the original ready commit", { timeout: 15000 }, async (t) => {
    const f = await integrated(t, { early: true, controlEvents: [sdkCard()], restSetup: controlRest });
    await seedControlCard(f);
    const identity = deferred();
    f.identityGate = identity;
    f.controls.push(identity);
    const { runtime, store, recovery } = await f.start().ready;
    let paused;
    const unsubscribe = store.subscribeCommitted(() => {
      if (paused || store.snapshot().projects[0].connectionStatus !== "connected") return;
      paused = runtime.setStatus("p", "paused");
      void paused.catch(() => {});
    });
    try {
      identity.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
      await recovery;
      assert.ok(paused, "ready commit reached the retirement barrier");
      await paused;
      assert.equal(Atomics.load(f.gate, 12), 1);
      assert.equal(f.acks(), 0);
      assert.equal(store.snapshot().decisions[0].status, "pending");
      assert.equal(store.snapshot().events.some((e) => e.id === "p:card:control-sdk-card"), false);
      assert.equal(f.counts.models, 0);
      assert.deepEqual(f.rest.map(([kind]) => kind), ["identity"]);
      await f.handle.close();
      assert.equal(f.workers[0].threadId, -1);
      assert.equal(f.pairs[0].wsHost.getDisposalEvidence().grade, "isolated_worker_terminated");
    } finally {
      unsubscribe();
    }
  });

  test(
    "owned control ingress applies original card and replies to the original document alongside IM",
    { timeout: 30000 },
    async (t) => {
      const f = await integrated(t, {
        controlEvents: [
          sdkCard({ operator: { open_id: "FOREIGN-ACTOR" } }),
          sdkCard({
            event_id: "unverified-sdk-card",
            context: { open_chat_id: "FAKE-CHAT", open_message_id: "foreign-card" },
          }),
          sdkCard(),
          sdkCard(),
          sdkCard({ event_id: "old-sdk-card" }),
          sdkComment,
        ],
        restSetup: controlRest,
      });
      await seedControlCard(f);
      const live = await f.launch();
      assert.equal(
        f.pairs[0].wsHost.getHealthSnapshot().capabilities.cardEvents,
        true,
      );
      assert.equal(
        f.pairs[0].wsHost.getHealthSnapshot().capabilities.commentEvents,
        true,
      );
      for (let seq = 1; seq <= 6; seq++) {
        f.emit();
        await until(() => f.acks() === seq);
        if (seq === 2) {
          assert.equal(live.store.snapshot().decisions[0].status, "pending");
          assert.equal(f.counts.models, 0);
          const calls = f.rest.filter(([kind]) => kind === "send");
          assert.equal(calls.length, 1);
          assert.equal(calls[0][1].data.receive_id, "FAKE-OWNER");
          assert.match(calls[0][1].data.content, /无法核对原卡片.*本次点击未执行/u);
        }
      }
      const s = live.store.snapshot();
      const card = s.decisions.find((d) => d.id === "original-decision");
      assert.equal(card.status, "resolved");
      assert.equal(card.resolvedBy, "FAKE-OWNER");
      assert.equal(card.choice, "a");
      assert.deepEqual(f.rest.filter(([kind]) => kind === "send").map(([, p]) =>
        JSON.parse(p.data.content).text), [
        "无法核对原卡片，本次点击未执行。请以项目中的最新记录为准。\n\n【IDLE】",
        "这张卡片的选择已保存，本次点击未更改原选择，无需再次点击。\n\n【IDLE】",
      ]);
      assert.ok(s.events.some((e) => e.id === "p:card:control-sdk-card"));
      const doc = s.deliveries.find(
        (d) => d.source?.source?.kind === "comment",
      );
      assert.equal(doc.source.chatId, undefined);
      assert.equal(doc.source.source.replyId, "original-reply");
      assert.equal(doc.status, "turn_started");
      await live.runtime.agentAction("p", {
        action: "reply-comment",
        text: "synthetic document reply",
        commentEventId: "control-sdk-comment",
      });
      assert.deepEqual(
        f.rest.find(([kind]) => kind === "comment-reply")?.[1].path,
        { file_token: "original-document", comment_id: "original-comment" },
      );
      f.emit();
      await until(() => f.acks() === 7);
      assert.equal(f.counts.models, 3);
      assert.equal(f.workers.length, 1);
    },
  );

  test(
    "owned control ingress refuses a queued card draft after original authority revocation",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t, {
        controlEvents: [sdkCard()],
        restSetup: controlRest,
      });
      await seedControlCard(f);
      const live = await f.launch();
      assert.equal(
        f.pairs[0].wsHost.getHealthSnapshot().capabilities.cardEvents,
        true,
      );
      const prior = deferred(),
        entered = deferred(),
        queued = deferred();
      f.controls.push(prior);
      const replacing = live.store.transact(async (s) => {
        entered.resolve();
        await prior.promise;
        s.projects[0].allowedChatIds.push("UNRELATED-ALLOWLIST-CHANGE");
      });
      await entered.promise;
      const change = live.runtime.change;
      live.runtime.change = function (fn) {
        const result = Reflect.apply(change, this, [fn]);
        queued.resolve();
        return result;
      };
      f.emit();
      await queued.promise;
      prior.resolve();
      await replacing;
      await f.handle.close();
      const state = live.store.snapshot();
      assert.equal(state.decisions[0].status, "pending");
      assert.equal(state.events.length, 0);
      assert.deepEqual(
        f.rest.map(([kind]) => kind),
        ["identity"],
      );
      assert.equal(f.counts.models, 0);
      assert.equal(f.acks(), 0);
    },
  );

  test(
    "owned control draft cannot publish when its clock retires the source during mutation",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t, {
        controlEvents: [sdkCard()],
        restSetup: controlRest,
      });
      await seedControlCard(f);
      const live = await f.launch();
      const retired = deferred();
      let inDraft = false, paused;
      const change = live.runtime.change;
      live.runtime.change = function (fn) {
        return Reflect.apply(change, this, [(draft) => {
          inDraft = true;
          try {
            return fn(draft);
          } finally {
            inDraft = false;
          }
        }]);
      };
      live.runtime.clock = () => {
        if (inDraft && !paused) {
          paused = live.runtime.setStatus("p", "paused");
          retired.resolve();
        }
        return Date.now();
      };
      f.emit();
      await retired.promise;
      await paused;
      await f.handle.close();
      const state = live.store.snapshot();
      assert.equal(state.projects[0].status, "paused");
      assert.equal(state.decisions[0].status, "pending");
      assert.deepEqual(state.events, []);
      assert.equal(state.deliveries.length, 1);
      assert.deepEqual(f.rest.map(([kind]) => kind), ["identity"]);
      assert.equal(f.counts.models, 0);
      assert.equal(f.acks(), 0);
    },
  );

  test(
    "owned control ingress retains entered doc read on close and refuses late continuation",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t, {
        controlEvents: [sdkComment],
        restSetup: controlRest,
      });
      const read = deferred();
      f.controls.push(read);
      f.commentRead = read;
      const live = await f.launch();
      assert.equal(
        f.pairs[0].wsHost.getHealthSnapshot().capabilities.commentEvents,
        true,
      );
      f.emit();
      await until(() => f.rest.some(([kind]) => kind === "comment-read"));
      let closed = false;
      const closing = f.handle.close();
      void closing.then(
        () => {
          closed = true;
        },
        () => {},
      );
      await until(() => f.workers[0].threadId === -1);
      assert.equal(closed, false);
      read.resolve(documentResponse);
      await closing;
      assert.equal(live.store.snapshot().deliveries.length, 1);
      assert.deepEqual(
        f.rest.map(([kind]) => kind),
        ["identity", "comment-read"],
      );
      assert.equal(f.counts.models, 0);
      assert.equal(f.acks(), 0);
    },
  );

  test(
    "owned control ingress after authority change cannot use held doc content as new input",
    { timeout: 15000 },
    async (t) => {
      const callbackSettled = deferred();
      const f = await integrated(t, {
        controlEvents: [sdkComment],
        restSetup: controlRest,
        inspectFactory(_f, configured) {
          const callback = configured.callbacks.onComment;
          configured.callbacks.onComment = (...args) => {
            const original = callback(...args);
            void Promise.prototype.then.call(
              original,
              callbackSettled.resolve,
              callbackSettled.resolve,
            );
            return original;
          };
        },
      });
      const read = deferred();
      f.controls.push(read);
      f.commentRead = read;
      const live = await f.launch();
      f.emit();
      await until(() => f.rest.some(([kind]) => kind === "comment-read"));
      await live.store.transact((s) => {
        s.projects[0].allowedChatIds.push("UNRELATED-ALLOWLIST-CHANGE");
      });
      read.resolve(documentResponse);
      await callbackSettled.promise;
      assert.equal(live.store.snapshot().deliveries.length, 1);
      assert.deepEqual(
        f.rest.map(([kind]) => kind),
        ["identity", "comment-read"],
      );
      assert.equal(f.counts.models, 0);
      assert.equal(f.acks(), 0);
    },
  );

  test(
    "owned control ingress applies a target picker and current-generation confirmation",
    { timeout: 15000 },
    async (t) => {
      const f = await integrated(t, {
        controlEvents: [sdkCard()],
        restSetup: controlRest,
      });
      const project = f.seedStore.snapshot().projects[0];
      const target = {
        id: "a",
        label: "original owner",
        terminalHandle: project.terminalHandle,
        workspacePath: project.workspacePath,
        worktreeId: project.worktreeId,
        harness: project.harness,
      };
      await f.seedStore.transact((s) => {
        s.projects[0].targets = [target];
        s.projects[0].chatTargets["FAKE-CHAT"] = "owner";
      });
      await seedControlCard(f, { kind: "target-picker", targets: [target] });
      const live = await f.launch({
        orca: {
          async workspaces() {
            return [];
          },
          async targets() {
            return [target];
          },
        },
      });
      f.emit();
      await until(() => f.acks() === 1);
      const state = live.store.snapshot();
      assert.equal(state.projects[0].chatTargets["FAKE-CHAT"], "owner");
      assert.equal(state.decisions[0].status, "resolved");
      assert.equal(state.decisions[0].choice, target.id);
      assert.equal(f.rest.filter(([kind]) => kind === "update").length, 1);
      assert.equal(f.rest.filter(([kind]) => kind === "send").length, 1);
    },
  );

  async function changingPicker(t, settings = {}) {
    const f = await integrated(t, {
      controlEvents: [sdkCard()],
      ...settings,
      restSetup(client, options, fixture) {
        controlRest(client, options, fixture);
        settings.restSetup?.(client, fixture);
      },
    });
    const project = f.seedStore.snapshot().projects[0];
    const target = {
      id: "a",
      label: "different target",
      terminalHandle: "FAKE-DIFFERENT-TARGET",
      workspacePath: project.workspacePath,
      worktreeId: project.worktreeId,
      harness: project.harness,
    };
    await seedControlCard(f, { kind: "target-picker", targets: [target] });
    const live = await f.launch({
      orca: {
        async workspaces() { return []; },
        async targets() { return [target]; },
      },
    });
    return { f, live, target };
  }

  test(
    "changed picker confirms once on the fresh generation after old physical exit",
    { timeout: 15000 },
    async (t) => {
      t.diagnostic("picker phase: starting original Main and Worker");
      const successorTrace = [];
      const { f, live, target } = await changingPicker(t, {
        successorTrace,
        restSetup(client, fixture) {
          const patch = client.im.message.patch;
          client.im.message.patch = (args) => {
            assert.equal(fixture.workers[0].threadId, -1);
            assert.equal(fixture.workers.length, 2);
            return patch(args);
          };
        },
      });
      const generation = live.runtime.getHealthSnapshot("p").transport.generation;
      t.diagnostic(`picker phase: original ready at generation ${generation}`);
      function publication() {
        const state = live.store.snapshot();
        const project = state.projects.find((item) => item.id === "p");
        const marker = state.decisions[0]?.pickerContinuation;
        const slot = live.runtime.connections.get("p")?.getConnectionSnapshot();
        return {
          projectGeneration: project.componentHealth?.transport?.generation ?? null,
          persistedTransport: project.componentHealth?.transport?.state ?? null,
          connectionStatus: project.connectionStatus,
          slotGeneration: slot?.generation ?? null,
          slotState: slot?.state ?? null,
          bindingRevision: project.bindingRevision ?? null,
          card: marker?.card ?? null,
          cardGeneration: marker?.cardGeneration ?? null,
          notice: marker?.notice ?? null,
          noticeGeneration: marker?.noticeGeneration ?? null,
        };
      }
      let lastPublication = JSON.stringify(publication());
      const unsubscribe = live.store.subscribeCommitted(() => {
        const state = publication();
        const fingerprint = JSON.stringify(state);
        if (fingerprint === lastPublication) return;
        lastPublication = fingerprint;
        recordSuccessor(successorTrace, { stage: "committed-runtime", ...state });
      });
      try {
        f.emit();
        await until(() => f.workers[0].threadId === -1);
        t.diagnostic("picker phase: original Worker physically exited");
        let state = live.store.snapshot();
        assert.equal(state.projects[0].chatTargets["FAKE-CHAT"], target.id);
        assert.equal(state.decisions[0].status, "resolved");
        assert.equal(state.decisions[0].pickerContinuation?.eventId, "control-sdk-card");
        t.diagnostic("picker phase: exact original marker committed");
        await until(() => live.store.snapshot().decisions[0].pickerContinuation.notice === "sent");
        state = live.store.snapshot();
        const marker = state.decisions[0].pickerContinuation;
        assert.equal(marker.card, "sent");
        assert.equal(marker.noticeMessageId, "FAKE-SEND");
        assert.equal(marker.bindingRevision, state.projects[0].bindingRevision);
        assert.equal(live.runtime.getHealthSnapshot("p").transport.generation, generation + 1);
        assert.deepEqual(f.rest.map(([kind]) => kind), ["identity", "identity", "update", "send"]);
        const sent = f.rest.at(-1)[1];
        assert.equal(sent.params.receive_id_type, "chat_id");
        assert.equal(sent.data.receive_id, "FAKE-CHAT");
        assert.equal(sent.data.uuid, marker.id);
        assert.equal(f.counts.models, 0);
      } finally {
        unsubscribe();
        t.diagnostic(JSON.stringify({
          phase: "picker before fixture teardown",
          workers: f.workers.length,
          oldExited: f.workers[0]?.threadId === -1,
          startPosts: Atomics.load(f.gate, 5),
          inputCounter: Atomics.load(f.gate, 0),
          rest: f.rest.slice(0, 16).map(([kind]) => kind),
          restCount: f.rest.length,
          runtime: publication(),
          successorTrace,
        }));
      }
      await f.handle.close();
      assert.equal(f.workers[1].threadId, -1);
    },
  );

  test(
    "changed picker keeps the original confirmation after its REST deadline and close",
    { timeout: 15000 },
    async (t) => {
      const requested = deferred(), receive = deferred();
      const { f, live } = await changingPicker(t, {
        restSetup(client, fixture) {
          const patch = client.im.message.patch;
          const send = client.im.message.create;
          client.im.message.patch = (args) => {
            // The fresh Worker has already connected. Leave existing startup
            // and host deadlines untouched and advance just the REST timer.
            t.mock.timers.enable({ apis: ["setTimeout"] });
            return patch(args);
          };
          client.im.message.create = (args) => {
            fixture.sendGate = receive;
            const original = send(args);
            requested.resolve();
            return original;
          };
        },
      });
      f.controls.push(receive);
      f.emit();
      await requested.promise;
      t.mock.timers.tick(20000);
      t.mock.timers.reset();
      await until(() => live.store.snapshot().decisions[0].pickerContinuation.notice === "uncertain");
      let drained = false;
      const closing = f.handle.close();
      void closing.then(() => { drained = true; }, () => {});
      await until(() => f.workers[1].threadId === -1);
      assert.equal(drained, false);
      receive.resolve({ code: 0, data: { message_id: "late-exact-picker-confirmation" } });
      await closing;
      const marker = live.store.snapshot().decisions[0].pickerContinuation;
      assert.equal(marker.notice, "sent");
      assert.equal(marker.noticeMessageId, "late-exact-picker-confirmation");
      assert.deepEqual(f.rest.map(([kind]) => kind), ["identity", "identity", "update", "send"]);
    },
  );

  for (const mode of ["fail", "replacement", "close", "ABA"]) {
    test(
      `changed picker after fresh-connect ${mode} issues no picker REST`,
      { timeout: 15000 },
      async (t) => {
        const entered = deferred(), identity = deferred();
        const { f, live } = await changingPicker(t, {
          restSetup(client, fixture) {
            if (fixture.sdkClients !== 2) return;
            const request = client.request;
            client.request = (args) => {
              fixture.identityGate = identity;
              const original = request(args);
              fixture.identityGate = null;
              entered.resolve();
              return original;
            };
          },
        });
        f.controls.push(identity);
        f.emit();
        await entered.promise;
        assert.equal(f.workers[0].threadId, -1);
        let finish;
        if (mode === "close") finish = f.handle.close();
        if (mode === "replacement") {
          finish = live.runtime.setStatus("p", "paused");
          void finish.catch(() => {});
        }
        if (mode === "ABA") {
          await live.store.transact((s) => s.projects[0].allowedChatIds.push("UNRELATED"));
          await live.store.transact((s) => s.projects[0].allowedChatIds.pop());
        }
        if (mode === "fail") identity.reject(Error("synthetic successor identity failure"));
        else identity.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
        if (finish) await finish;
        else await until(() => live.runtime.project("p").connectionStatus === "error" ||
          live.runtime.project("p").connectionStatus === "reconnecting");
        await f.handle.close();
        const marker = live.store.snapshot().decisions[0].pickerContinuation;
        assert.deepEqual([marker.card, marker.notice], ["pending", "pending"]);
        assert.deepEqual(f.rest.map(([kind]) => kind), ["identity", "identity"]);
      },
    );
  }

  test(
    "changed picker refuses dispatch when the final credential callback retires its generation",
    { timeout: 15000 },
    async (t) => {
      let live, paused;
      const retired = deferred();
      const fixture = await changingPicker(t, {
        guardHook() {
          if (paused || live?.store.snapshot().decisions[0].pickerContinuation?.card !== "sending")
            return;
          paused = live.runtime.setStatus("p", "paused");
          void paused.catch(() => {});
          retired.resolve();
        },
      });
      live = fixture.live;
      fixture.f.emit();
      await retired.promise;
      await paused;
      await until(() => live.store.snapshot().decisions[0].pickerContinuation.card === "not_sent");
      assert.deepEqual(fixture.f.rest.map(([kind]) => kind), ["identity", "identity"]);
      assert.equal(live.store.snapshot().decisions[0].pickerContinuation.notice, "pending");
    },
  );

  for (const closeDuringSend of [false, true])
    test(
      `owned control ingress submits native form values once ${closeDuringSend ? "and keeps entered receipt on close" : "and refreshes the original card"}`,
      { timeout: 15000 },
      async (t) => {
        const events = [
          sdkCard({
            action: {
              value: {
                projectId: "p",
                decisionId: "original-decision",
                version: 1,
              },
              form_value: { choice_0: "0", answer_1: "original free answer" },
            },
          }),
        ];
        const f = await integrated(t, {
          controlEvents: events,
          restSetup: controlRest,
        });
        const source = {
          id: "native-occurrence",
          callId: "native-call",
          sourceRowId: "native-row",
          questions: [
            { title: "Choose", options: ["First", "Second"] },
            { title: "Explain", options: [] },
          ],
        };
        const project = f.seedStore.snapshot().projects[0];
        const identity = "synthetic-native-identity";
        await seedControlCard(f, {
          questions: source.questions,
          native: {
            id: source.id,
            callId: source.callId,
            sourceRowId: source.sourceRowId,
            identity,
            binding: JSON.stringify([
              "p",
              project.workspacePath,
              project.worktreeId,
              project.terminalHandle,
              project.harness,
              project.bindingRevision ?? 0,
              null,
              null,
            ]),
          },
        });
        const original = deferred();
        f.controls.push(original);
        const calls = [];
        const live = await f.launch({
          native: {
            async read() {
              return {
                identity,
                complete: true,
                pending: [source],
                completions: [],
              };
            },
          },
          orca: {
            async workspaces() {
              return [];
            },
            send(target, text) {
              calls.push([target.terminalHandle, text]);
              return original.promise;
            },
          },
        });
        f.emit();
        await until(() => calls.length === 1);
        const closing = closeDuringSend ? f.handle.close() : null;
        if (closing) {
          let closed = false;
          void closing.then(
            () => {
              closed = true;
            },
            () => {},
          );
          await until(() => f.workers[0].threadId === -1);
          assert.equal(closed, false);
        }
        original.resolve({ status: "turn_started" });
        if (closing) await closing;
        else await until(() => f.acks() === 1);
        const state = live.store.snapshot();
        const nativeDelivery = state.deliveries.find(
          (d) => d.kind === "native-answer",
        );
        assert.equal(nativeDelivery.status, "turn_started");
        assert.equal(nativeDelivery.source.messageId, "issued-card");
        assert.deepEqual(state.decisions[0].answers, [
          "First",
          "original free answer",
        ]);
        assert.equal(calls.length, 1);
        assert.match(
          calls[0][1],
          /> Choose\n\nFirst\n\n> Explain\n\noriginal free answer/,
        );
        assert.equal(
          f.rest.filter(([kind]) => kind === "update").length,
          closing ? 0 : 1,
        );
      },
    );
}
