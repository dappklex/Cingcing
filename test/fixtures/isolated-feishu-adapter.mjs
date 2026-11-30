// Synthetic composition fixture only: actual Worker/AsyncResource/registry, no
// actual Credentials/Owner/Runtime or pinned-SDK source qualification.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { WSClient, LoggerLevel } from "@larksuiteoapi/node-sdk";
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";
import { createPluginWsRegistry } from "../../src/plugin-ws-registry.mjs";
import { runFeishuWsWorker } from "../../src/feishu-ws-worker.mjs";

const P = Promise,
  then = P.prototype.then,
  apply = Reflect.apply;
const holder = Object.freeze(
  Object.defineProperty(Object.create(null), Symbol.species, { value: P }),
);
export function deferred(value) {
  let resolve, reject;
  const promise = new P((a, b) => {
    resolve = a;
    reject = b;
  });
  Object.defineProperty(promise, "constructor", { value: holder });
  void apply(then, promise, [() => {}, () => {}]);
  return { promise, resolve, reject, value };
}
export function owned(value) {
  const d = deferred();
  d.resolve(value);
  return d.promise;
}
export const tick = () => new P((r) => setImmediate(r));
export async function until(fn, label = "fixture signal") {
  const end = Date.now() + 6000;
  while (!fn()) {
    assert(Date.now() < end, label);
    await new P((r) => setTimeout(r, 2));
  }
}
const rawDefault = {
  event_id: "e",
  sender: {
    sender_type: "user",
    sender_id: { open_id: "owner", user_id: null, union_id: null },
  },
  message: {
    message_id: "m",
    chat_id: "chat",
    chat_type: "p2p",
    message_type: "text",
    content: '{"text":"synthetic"}',
    parent_id: "parent",
    root_id: "root",
    thread_id: "thread",
  },
};
if (!isMainThread) {
  const gate = new Int32Array(workerData.gate),
    scenario = workerData.scenario;
  const eventSeq = new Set();
  const wire = {
    on: (...a) => parentPort.on(...a),
    close: () => parentPort.close(),
    postMessage(encoded) {
      const f = JSON.parse(encoded);
      if (f.type === "canonical-event") {
        eventSeq.add(f.seq);
        Atomics.add(gate, 6, 1);
      }
      if (scenario === "foreign" && f.type === "canonical-event")
        f.generation++;
      if (scenario === "invalid-disconnect" && f.type === "health")
        f.payload.lastDisconnect = {
          reason: "socket_closed",
          at: 1,
          lastPingAt: null,
          lastPongAt: null,
          watchdogElapsedMs: null,
          watchdogWallElapsedMs: null,
          upstream: "PRIVATE",
        };
      if (
        scenario === "withheld-refresh" &&
        f.type === "health" &&
        f.payload.requestId
      )
        return;
      parentPort.postMessage(JSON.stringify(f));
    },
  };
  parentPort.on("message", (encoded) => {
    const f = JSON.parse(encoded);
    if (f.type === "start") {
      Atomics.add(gate, 5, 1);
      if (f.payload.appSecret === "FAKE-SECRET") Atomics.store(gate, 13, 1);
    }
    if (f.type === "ack") {
      Atomics.add(gate, 2, 1);
      Atomics.store(gate, 7, f.payload.seq);
      if (eventSeq.delete(f.payload.seq)) Atomics.add(gate, 4, 1);
    }
  });
  const sdk = {
    EventDispatcher: class {
      register(h) {
        this.h = h;
        return this;
      }
    },
    Client: class {
      constructor() {
        Atomics.add(gate, 12, 1);
        throw Error("parent REST must not be in worker");
      }
    },
    WSClient: class {
      constructor(o) {
        this.o = o;
        this.state = "connecting";
        Atomics.add(gate, 10, 1);
      }
      getConnectionStatus() {
        return {
          state: [this.state, "idle", "failed", "unknown", "reconnecting"][
            Atomics.load(gate, 1)
          ],
          reconnectAttempts: 3,
          lastConnectTime: 12,
          nextConnectTime: 34,
          appSecret: "PRIVATE-IGNORED",
        };
      }
      async start({ eventDispatcher }) {
        if (scenario === "slow-ready") await new Promise(r => setTimeout(r, 11000));
        this.state = "connected";
        this.o.onReady();
        if (scenario === "nonfatal") this.o.logger.error("PRIVATE-IGNORED");
        let last = 0,
          stopped = false;
        const loop = async () => {
          while (!stopped) {
            const current = Atomics.load(gate, 0);
            if (current === last) await Atomics.waitAsync(gate, 0, last).value;
            if (stopped) return;
            if (scenario === "post-ready-terminal" && Atomics.load(gate, 8)) {
              this.state = "failed";
              this.o.onError(new Error("Synthetic reconnect exhaustion"));
              return;
            }
            const n = Atomics.load(gate, 0);
            if (n <= last) continue;
            last = n;
            const step = workerData.rawSteps?.[n - 1];
            const raw = structuredClone(step ?? workerData.raw ?? rawDefault);
            if (!step) {
              raw.event_id += String(n);
              raw.message.message_id += String(n);
            }
            if (scenario === "burst")
              for (let i = 0; i < 129; i++) {
                try {
                  eventDispatcher.h["im.message.receive_v1"]({
                    ...raw,
                    event_id: `burst${i}`,
                    message: { ...raw.message, message_id: `burst${i}` },
                  });
                } catch {
                  break;
                }
              }
            else {
              const response = eventDispatcher.h["im.message.receive_v1"](raw);
              if (workerData.countEventResponses)
                void Promise.resolve(response).then(
                  () => Atomics.add(gate, 9, 1),
                  () => Atomics.add(gate, 9, -1),
                );
            }
          }
        };
        this.stop = () => {
          stopped = true;
          Atomics.add(gate, 0, 1);
          Atomics.notify(gate, 0);
        };
        void loop().catch(() => {});
      }
      close() {
        this.stop?.();
        this.state = "idle";
        Atomics.add(gate, 11, 1);
      }
    },
  };
  if (["sdk-handshake-recovery", "sdk-slow-retry"].includes(scenario)) {
    // Keep the installed SDK's start, retry timer, callbacks and status flags.
    // Only config retrieval and socket I/O are replaced.
    sdk.WSClient = class extends WSClient {
      constructor(options) {
        super({ ...options, onReady: () => {
          if (this.getConnectionStatus().state === "reconnecting") Atomics.store(gate, 15, 1);
          options.onReady();
        } });
        if (scenario === "sdk-slow-retry") Math.random = () => 0.625;
        this.wsConfig.updateWs({ reconnectNonce: scenario === "sdk-slow-retry" ? 321 : 0, reconnectInterval: 1 });
        this.attempts = 0;
      }
      async pullConnectConfig() { return { ok: true }; }
      async connect() {
        if (scenario === "sdk-slow-retry") await new Promise(r => setTimeout(r, 15500));
        if (++this.attempts === 1) return false;
        this.wsConfig.setWSInstance(Object.assign(new EventEmitter(), { readyState: 1, terminate() {} }));
        return true;
      }
      communicate() {}
    };
  }
  if (scenario === "sdk-silent-handshake") {
    // A local peer accepts the first upgrade without answering. The same SDK
    // then retries against a normal ws server, with no Feishu HTTP or socket I/O.
    const server = createServer();
    const { WebSocketServer } = await import("ws");
    const sockets = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) => {
      const attempt = Atomics.add(gate, 14, 1) + 1;
      socket.on("error", () => {});
      if (attempt === 1) {
        socket.on("end", () => socket.destroy());
        socket.resume();
      } else {
        sockets.handleUpgrade(request, socket, head, () => {});
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    sdk.WSClient = class extends WSClient {
      constructor(options) {
        // Accelerate the real SDK's optional watchdog when enabled.
        super({ ...options, handshakeTimeoutMs: options.handshakeTimeoutMs ? 100 : undefined });
      }
      async pullConnectConfig() {
        this.wsConfig.updateWs({
          connectUrl: `ws://127.0.0.1:${server.address().port}/ws`,
          reconnectNonce: 0,
          reconnectInterval: 1,
          pingInterval: 60_000,
        });
        return { ok: true };
      }
    };
  }
  if (scenario.startsWith("sdk-heartbeat-")) {
    sdk.LoggerLevel = LoggerLevel;
    Math.random = () => 0.75;
    sdk.WSClient = class extends WSClient {
      constructor(options) {
        super({
          ...options,
          wsConfig: { ...options.wsConfig, pingTimeout: 0.3 },
          onReady: () => {
            options.onReady();
            if (["sdk-heartbeat-delay", "sdk-heartbeat-queued-pong"].includes(scenario)) {
              setTimeout(() => {
                Atomics.store(gate, 14, 1);
                Atomics.wait(gate, 15, 0, 650);
              }, 60);
            }
          },
        });
      }
      async pullConnectConfig() {
        this.wsConfig.updateWs({
          connectUrl: `ws://127.0.0.1:${workerData.heartbeatPort}/ws`,
          serviceId: 1,
          reconnectNonce: 2000,
          reconnectInterval: 1000,
          pingInterval: 3000,
        });
        return { ok: true };
      }
    };
  }
  runFeishuWsWorker({ port: wire, sdk });
}

export async function fixture(t, options = {}) {
  let create;
  try {
    create = (await import("../../src/feishu-isolated.mjs"))
      .createIsolatedFeishuAdapter;
  } catch (e) {
    if (
      e.code !== "ERR_MODULE_NOT_FOUND" ||
      !e.message.includes("feishu-isolated.mjs")
    )
      throw e;
  }
  assert.equal(typeof create, "function", "Task4 factory must exist");
  const als = new AsyncLocalStorage(),
    resource = new AsyncResource("isolated-parent-clean");
  const run = AsyncResource.prototype.runInAsyncScope;
  const enter = (fn) => apply(run, resource, [fn]);
  const gate = new Int32Array(new SharedArrayBuffer(64)),
    pending = new Set(),
    records = [],
    calls = [],
    contexts = [],
    messages = [],
    health = [],
    errors = [];
  const counts = {
    clients: 0,
    parentWS: 0,
    workers: 0,
    prepares: 0,
    starts: 0,
    requests: 0,
    observes: 0,
  };
  const controls = options.controls ?? [],
    termination = deferred(),
    termEntered = deferred(),
    exit = deferred();
  const registry = createPluginWsRegistry();
  const state = {
    active: true,
    secret: options.secret ?? "FAKE-SECRET",
    prepareGate: options.prepareGate,
    identityGate: options.identityGate,
    requestGate: null,
    requestPort: null,
    assertHook: null,
    parent: null,
  };
  const sdk = {
    AppType: { SelfBuild: 0 },
    Client: class {
      constructor(config) {
        counts.clients++;
        state.parent = this;
        state.clientOptions = config;
        const api = (name, value) => (payload) => {
          calls.push([name, payload]);
          return owned(typeof value === "function" ? value(payload) : value);
        };
        this.request = (payload) => {
          if (options.identity) return options.identity();
          calls.push(["identity", payload]);
          return (
            state.identityGate?.promise ??
            owned({ code: 0, bot: { open_id: "FAKE-BOT" } })
          );
        };
        this.im = {
          message: {
            create: api("send", {
              code: 0,
              data: { message_id: "FAKE-RECEIPT" },
            }),
            patch: api("patch", { code: 0 }),
            get: api("get", { code: 0, data: { items: [] } }),
            list: api("list", {
              code: 0,
              data: { items: [], has_more: false },
            }),
          },
          image: { create: api("image", { image_key: "image" }) },
          file: { create: api("file", { file_key: "file" }) },
        };
        this.docx = {
          document: {
            create: api("create-document", {
              code: 0,
              data: { document: { document_id: "doc_fake" } },
            }),
          },
          documentBlockDescendant: {
            create: api("write-document", { code: 0 }),
          },
        };
        this.drive = {
          permissionMember: {
            list: api("members", { code: 0, data: { items: [] } }),
            create: api("share", {
              code: 0,
              data: { member: { member_id: "owner", perm: "view" } },
            }),
          },
          meta: {
            batchQuery: api("metadata", {
              code: 0,
              data: {
                metas: [
                  {
                    doc_token: "doc_fake",
                    url: "https://example.feishu.cn/docx/doc_fake",
                  },
                ],
              },
            }),
          },
          fileComment: {
            batchQuery: api("comment", {
              code: 0,
              data: {
                items: [{ comment_id: "c", reply_list: { replies: [] } }],
              },
            }),
          },
          fileCommentReply: {
            list: api("replies", { code: 0, data: { items: [] } }),
            create: api("reply", { code: 0, data: { reply_id: "reply" } }),
          },
        };
      }
    },
    WSClient: class {
      constructor() {
        counts.parentWS++;
        throw Error("parent WS forbidden");
      }
    },
  };
  let pair, worker, nativeTerminate;
  const assertCurrent = () => {
    state.assertHook?.();
    if (!state.active) throw Error("FAKE scope retired");
  };
  function job(kind, fn, gate) {
    const d = deferred();
    const record = { kind, promise: d.promise };
    records.push(record);
    pending.add(d.promise);
    void apply(then, d.promise, [
      () => pending.delete(d.promise),
      () => pending.delete(d.promise),
    ]);
    const invoke = () => {
      try {
        assertCurrent();
        const original = fn();
        record.original = original;
        if (!original || !Object.hasOwn(original, "constructor"))
          throw Error("fixture requires private observable native handoff");
        void apply(then, original, [
          (raw) => d.resolve(raw),
          (e) => d.reject(e),
        ]);
      } catch (e) {
        record.unknown = true;
        d.reject(e);
      }
    };
    if (gate) void apply(then, gate.promise, [invoke, (e) => d.reject(e)]);
    else invoke();
    options.afterPort?.(kind, d.promise);
    return d.promise;
  }
  const use = Object.freeze({
    prepareRest(install) {
      counts.prepares++;
      return job(
        "prepare",
        () => {
          als.run("credential", () => install(state.secret));
          return owned();
        },
        state.prepareGate,
      );
    },
    startWs(botId) {
      counts.starts++;
      return job("start", () => {
        let original;
        als.run("credential", () => {
          original = pair.wsHost.start({
            appId: options.appId ?? "FAKE-APP",
            appSecret: state.secret,
            botId,
          });
        });
        const d = deferred();
        void apply(then, original, [() => d.resolve(), (e) => d.reject(e)]);
        return d.promise;
      });
    },
    request(invoke) {
      counts.requests++;
      if (state.requestPort) return state.requestPort(invoke);
      return job("request", invoke, state.requestGate);
    },
    observe(invoke) {
      counts.observes++;
      contexts.push(als.getStore());
      return job("observe", () => {
        options.onObserveInvoke?.(invoke);
        const original = invoke();
        options.onNormalizer?.(original);
        return original;
      });
    },
    enterParentCallback: enter,
    assertCurrent,
    beforeStartPost() {
      assert.equal(als.getStore(), "credential");
      options.beforeStartPost?.();
      assertCurrent();
    },
  });
  const callbacks = {
    onMessage(e) {
      messages.push(e);
      return options.onMessage
        ? options.onMessage(e)
        : owned({ status: "received" });
    },
    onHealth(h) {
      health.push(h);
      return options.onHealth ? options.onHealth(h) : undefined;
    },
    onError(e) {
      errors.push(e);
      return options.onError ? options.onError(e) : undefined;
    },
  };
  const config = {
    appId: options.appId ?? "FAKE-APP",
    runId: "isolated-test",
    generation: 7,
    callbacks,
    use,
    sdk: options.sdk ?? sdk,
    workerFactory(entry, opts) {
      counts.workers++;
      state.workerOptions = opts;
      state.workerEntry = entry;
      worker = new Worker(new URL(import.meta.url), {
        ...opts,
        workerData: {
          scenario: options.scenario ?? "normal",
          raw: options.raw,
          heartbeatPort: options.heartbeatPort,
          gate: gate.buffer,
        },
      });
      nativeTerminate = worker.terminate.bind(worker);
      worker.once("exit", (code) => exit.resolve(code));
      if (options.heldTermination)
        worker.terminate = () => {
          void nativeTerminate();
          termEntered.resolve();
          return termination.promise;
        };
      return worker;
    },
  };
  pair = create(config, options.adapterOptions);
  if (options.track !== false) registry.track(pair.wsHost);
  const f = {
    ...pair,
    config,
    create,
    use,
    als,
    gate,
    counts,
    state,
    calls,
    contexts,
    messages,
    health,
    errors,
    pending,
    records,
    registry,
    termination,
    termEntered,
    exit,
    get worker() {
      return worker;
    },
    emit() {
      Atomics.add(gate, 0, 1);
      Atomics.notify(gate, 0);
    },
    ackCount() {
      return Atomics.load(gate, 4);
    },
    revoke() {
      state.active = false;
    },
  };
  t?.after(async () => {
    state.assertHook = null;
    for (const c of controls) c.resolve(c.value);
    state.prepareGate?.resolve();
    state.identityGate?.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
    state.requestGate?.resolve();
    // Only this fixture's own physical Worker is terminated. This is cleanup,
    // never a replacement for the evidence assertions in the test body.
    await nativeTerminate?.();
    termination.resolve(0);
    await pair.connection.close().catch(() => {});
    await pair.wsHost.dispose();
    await Promise.all([...pending].map((p) => p.catch(() => {})));
    await tick();
    resource.emitDestroy();
  });
  return f;
}
