import test from "node:test";
import assert from "node:assert/strict";
import { FeishuConnection } from "../src/feishu.mjs";
import { panelSnapshot } from "../src/panel-snapshot.mjs";
import { Runtime } from "../src/runtime.mjs";
import * as actual from "@larksuiteoapi/node-sdk";
const turn = () => new Promise((r) => setImmediate(r));
function fakeSdk() {
  let count = 0;
  return {
    get count() {
      return count;
    },
    AppType: { SelfBuild: 0 },
    Client: class {
      request = async () => ({ code: 0, bot: { open_id: "fake-bot" } });
    },
    EventDispatcher: class {
      register(h) {
        this.handlers = h;
        return this;
      }
    },
    WSClient: class {
      constructor(options) {
        this.options = options;
        this.state = "connecting";
        count++;
      }
      start({ eventDispatcher }) {
        this.dispatcher = eventDispatcher;
        this.state = "connected";
        this.options.onReady();
      }
      getConnectionStatus() {
        return {
          state: this.state,
          reconnectAttempts: 2,
          lastConnectTime: 100,
          nextConnectTime: 200,
          url: "SECRET",
          token: "SECRET",
        };
      }
      close() {
        this.state = "idle";
      }
    },
  };
}
function fakeStore() {
  let state = {
      version: 1,
      projects: [
        {
          id: "p",
          appId: "fake",
          ownerId: "owner",
          status: "active",
          introductionEstablished: true,
          allowedChatIds: [],
        },
      ],
      messages: [],
      deliveries: [],
      decisions: [],
      events: [],
    },
    tail = Promise.resolve();
  return {
    snapshot: () => structuredClone(state),
    drain: () => tail,
    transact(fn) {
      const pending = tail.then(async () => {
        const draft = structuredClone(state),
          r = await fn(draft);
        state = draft;
        return r;
      });
      tail = pending.catch(() => {});
      return pending;
    },
  };
}
async function fixture(t, actualDispatcher = false) {
  const sdk = fakeSdk(),
    store = fakeStore();
  if (actualDispatcher) sdk.EventDispatcher = actual.EventDispatcher;
  let adapter;
  let now = 1000;
  const runtime = new Runtime({
    store,
    clock: () => now,
    secrets: { get: async () => "fake-secret" },
    connectionFactory: (o) =>
      (adapter = new FeishuConnection({ ...o, sdk, clock: () => now })),
  });
  await runtime.connectNow("p");
  t.after(() => runtime.close());
  return {
    sdk,
    store,
    runtime,
    get adapter() {
      return adapter;
    },
    advance: () => {
      now += 1000;
    },
  };
}

test("recoverable SDK log error and actual valid pong leave an open transport connected", async (t) => {
  const f = await fixture(t);
  f.adapter.ws.options.logger.error("SECRET decode payload");
  await turn();
  await turn();
  await actual.WSClient.prototype.handleControlData.call(
    { logger: f.adapter.ws.options.logger, wsConfig: { updateWs() {} } },
    {
      headers: [{ key: "type", value: "pong" }],
      payload: new TextEncoder().encode(
        JSON.stringify({
          PingInterval: 120,
          ReconnectCount: -1,
          ReconnectInterval: 120,
          ReconnectNonce: 0,
        }),
      ),
    },
  );
  const p = f.runtime.project("p");
  assert.equal(p.connectionStatus, "connected");
  assert.equal(p.componentHealth.transport.state, "connected");
  assert.equal(p.componentHealth.ingress.fault.code, "WS_TRANSPORT_ERROR");
  assert.equal(f.sdk.count, 1);
  assert.equal(JSON.stringify(p.componentHealth).includes("SECRET"), false);
});

test("post-ready terminal SDK failure is blocked and never automatically replaced", async (t) => {
  const f = await fixture(t),
    ws = f.adapter.ws;
  ws.state = "failed";
  ws.options.onError(new Error("SECRET"));
  await turn();
  await turn();
  assert.equal(f.adapter.getHealthSnapshot().state, "blocked");
  assert.equal(f.runtime.project("p").connectionStatus, "error");
  assert.equal(f.runtime.getHealthSnapshot("p").transport.state, "blocked");
  await f.adapter.connect();
  assert.equal(f.adapter.ws, ws);
  assert.equal(f.sdk.count, 1);
  ws.state = "idle";
  assert.equal(f.runtime.getHealthSnapshot("p").transport.state, "unknown");
  assert.notEqual(f.runtime.project("p").connectionStatus, "connected");
});

test("installed SDK nonretryable reConnect reports failed without a real socket", async () => {
  let terminal = 0;
  const ws = new actual.WSClient({
    appId: "cli_0000000000000000",
    appSecret: "fake",
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
    onError: () => terminal++,
  });
  try {
    ws.hasEverConnected = true;
    ws.pullConnectConfig = async () => ({
      ok: false,
      retryable: false,
      error: "fake",
    });
    ws.wsConfig.updateWs({
      reconnectNonce: 0,
      reconnectInterval: 1,
      reconnectCount: -1,
    });
    await ws.reConnect();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(terminal, 1);
    assert.equal(ws.getConnectionStatus().state, "failed");
    assert.equal(ws.isConnecting, false);
  } finally {
    ws.close({ force: true });
  }
});

test("snapshot is synchronous bounded and quiet chat has no invented failure or event", async (t) => {
  const f = await fixture(t),
    h = f.adapter.getHealthSnapshot();
  assert.equal(h.state, "connected");
  assert.equal(h.lastCanonicalEventAt, null);
  assert.equal(h.reconnectAttempts, 2);
  assert.equal(h.lastConnectTime, 100);
  assert.equal(h.nextConnectTime, 200);
  assert.equal(h.then, undefined);
  assert.equal(JSON.stringify(h).includes("SECRET"), false);
  f.advance();
  assert.equal(f.runtime.getHealthSnapshot("p").ingress.state, "unknown");
  assert.equal(f.sdk.count, 1);
});

test("connected clears only owned same-generation transport faults and preserves business plus uncertain facts", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) =>
    s.messages.push({
      id: "out",
      projectId: "p",
      direction: "outbound",
      status: "uncertain",
      errorCode: "TIMEOUT",
      failedAt: 500,
    }),
  );
  f.runtime.incoming = async () => {
    throw new Error("SECRET handler");
  };
  f.adapter.dispatch("onMessage", { eventId: "fake" });
  await turn();
  await turn();
  f.adapter.ws.options.onReconnecting();
  await turn();
  await turn();
  f.adapter.ws.options.onReconnected();
  await turn();
  await turn();
  const p = f.runtime.project("p");
  assert.equal(p.componentHealth.ingress.fault.code, "HANDLER_FAILED");
  assert.equal(p.componentHealth.egress.uncertainCount, 1);
  assert.equal(p.componentHealth.egress.fault.code, "TIMEOUT");
  assert.equal(p.componentHealth.transport.fault, null);
  assert.ok(p.lastError);
  assert.equal(f.store.snapshot().messages[0].status, "uncertain");
});

test("old generation and paused/closed late callbacks cannot write current health", async (t) => {
  const f = await fixture(t),
    old = f.adapter,
    oldCallbacks = old.handlers;
  const first = f.runtime.getHealthSnapshot("p").transport.generation;
  await f.runtime.connectNow("p");
  const current = f.runtime.getHealthSnapshot("p").transport.generation;
  assert.ok(current > first);
  await oldCallbacks.onHealth({
    status: "error",
    generation: 1,
    errorCode: "WS_CONNECTION_FAILED",
  });
  await oldCallbacks.onError({
    stage: "transport",
    code: "WS_CONNECTION_FAILED",
  });
  assert.equal(f.runtime.getHealthSnapshot("p").transport.state, "connected");
  await f.runtime.setStatus("p", "paused");
  const before = JSON.stringify(f.store.snapshot());
  await f.adapter.handlers.onHealth({ status: "connected" });
  await f.adapter.handlers.onError({
    stage: "transport",
    code: "WS_CONNECTION_FAILED",
  });
  assert.equal(JSON.stringify(f.store.snapshot()), before);
  await f.runtime.close();
  assert.equal(f.runtime.getHealthSnapshot("p").transport.state, "closed");
});

test("factory without health capability is explicitly unknown with compatible legacy readiness", async (t) => {
  const store = fakeStore(),
    runtime = new Runtime({
      store,
      secrets: { get: async () => "fake" },
      connectionFactory: () => ({
        connect: async () => {},
        close: async () => {},
      }),
    });
  t.after(() => runtime.close());
  await runtime.connectNow("p");
  assert.equal(runtime.getHealthSnapshot("p").transport.state, "unknown");
  assert.equal(
    runtime.getHealthSnapshot("p").transport.capability,
    "unavailable",
  );
  assert.equal(runtime.project("p").connectionStatus, "connected");
});

test("invalid envelopes do not advance canonical event time; valid events do not claim coverage", async (t) => {
  const f = await fixture(t),
    ws = f.adapter.ws;
  ws.dispatcher.handlers["im.message.receive_v1"]({});
  await turn();
  assert.equal(f.adapter.getHealthSnapshot().lastCanonicalEventAt, null);
  ws.dispatcher.handlers["im.message.receive_v1"]({
    event_id: "event",
    sender: { sender_type: "user", sender_id: { open_id: "owner" } },
    message: {
      message_id: "message",
      chat_id: "chat",
      chat_type: "p2p",
      message_type: "text",
      content: '{"text":"synthetic"}',
    },
  });
  await turn();
  assert.equal(f.adapter.getHealthSnapshot().lastCanonicalEventAt, 1000);
  assert.notEqual(f.runtime.getHealthSnapshot("p").ingress.state, "covered");
});

test("a late identity response after close cannot construct a socket", async () => {
  const sdk = fakeSdk();
  let release;
  const gate = new Promise((r) => (release = r));
  sdk.Client = class {
    request = () => gate;
  };
  const c = new FeishuConnection({ appId: "fake", appSecret: "fake", sdk });
  const pending = c.connect();
  const rejected = assert.rejects(pending, (e) => e.code === "CANCELLED");
  await c.close();
  release({ code: 0, bot: { open_id: "bot" } });
  await rejected;
  assert.equal(sdk.count, 0);
  assert.equal(c.getHealthSnapshot().state, "closed");
});

test("SDK status overrides contradictory connected notices without clearing terminal fault", async (t) => {
  const f = await fixture(t),
    ws = f.adapter.ws;
  ws.state = "failed";
  ws.options.onError();
  await turn();
  await turn();
  ws.options.onReconnected();
  await turn();
  await turn();
  const p = f.runtime.project("p");
  assert.equal(p.connectionStatus, "error");
  assert.equal(p.componentHealth.transport.fault.code, "WS_CONNECTION_FAILED");
  assert.equal(f.store.snapshot().projects[0].connectionStatus, "error");
});

test("read-only display projection keeps ready and uncertain as separate facts", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.worker = { status: "ready" };
    s.messages.push({
      id: "out",
      projectId: "p",
      direction: "outbound",
      status: "uncertain",
      errorCode: "TIMEOUT",
      attemptedAt: 500,
    });
  });
  const before = JSON.stringify(f.store.snapshot());
  const state = f.runtime.healthSnapshot();
  assert.equal(state.worker.status, "ready");
  assert.equal(state.projects[0].componentHealth.egress.uncertainCount, 1);
  assert.equal(state.projects[0].componentHealth.egress.oldestUncertainAt, 500);
  assert.equal(state.projects[0].componentHealth.egress.fault.code, "TIMEOUT");
  assert.equal(JSON.stringify(f.store.snapshot()), before);
});

test("a saved connected label without a live handle is unknown after restart", async (t) => {
  const f = await fixture(t);
  const restarted = new Runtime({
    store: f.store,
    secrets: { get: async () => "fake" },
    connectionFactory: () => ({}),
  });
  assert.equal(restarted.getHealthSnapshot("p").transport.state, "unknown");
  assert.notEqual(restarted.project("p").connectionStatus, "connected");
});

for (const boundary of ["sdk", "factory"])
  test(`async or throwing ${boundary} snapshot is unavailable without leaking rejection`, async (t) => {
    const f = await fixture(t),
      unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));
    const bad = () =>
      Object.defineProperty(Promise.reject(new Error("SECRET fake")), "then", {
        get() {
          throw new Error("SECRET getter");
        },
      });
    if (boundary === "sdk") f.adapter.ws.getConnectionStatus = bad;
    else f.adapter.getHealthSnapshot = bad;
    assert.equal(
      f.runtime.getHealthSnapshot("p").transport.capability,
      "unavailable",
    );
    await turn();
    assert.deepEqual(unhandled, []);
  });

const diagnosticRaw = () => ({
  sender: { sender_type: "user", sender_id: { open_id: "owner" } },
  message: {
    message_id: "m",
    chat_id: "c",
    chat_type: "p2p",
    message_type: "text",
    content: '{"text":"PRIVATE_BODY"}',
  },
});
const sdkEnvelope = (event, event_type = "im.message.receive_v1") => ({
  schema: "2.0",
  header: { event_id: "event", event_type },
  event,
});
test("actual SDK dispatcher exposes sanitized parse diagnostics in Runtime ingress", async (t) => {
  const f = await fixture(t, true);
  const raw = diagnosticRaw();
  raw.message.PRIVATE_UNKNOWN_KEY = "PRIVATE_VALUE";
  await f.adapter.ws.dispatcher.invoke(sdkEnvelope(raw), { needCheck: false });
  await turn();
  await f.store.drain();
  const d = f.runtime.project("p").componentHealth.ingress.diagnostics;
  assert.equal(d.counters.message.seen, 1);
  assert.equal(d.counters.message.parse_rejected, 1);
  assert.deepEqual(
    { phase: d.last.phase, path: d.last.path, reason: d.last.reason },
    { phase: "parse_rejected", path: "message", reason: "unexpected_field" },
  );
  assert.equal(JSON.stringify(d).includes("PRIVATE"), false);
  assert.equal(
    f.runtime.project("p").componentHealth.transport.state,
    "connected",
  );
});
test("actual SDK dispatcher distinguishes ignored, parsed and asynchronous handler failure", async (t) => {
  const sdk = fakeSdk();
  sdk.EventDispatcher = actual.EventDispatcher;
  const errors = [];
  const c = new FeishuConnection({
    appId: "fake",
    appSecret: "PRIVATE",
    sdk,
    onMessage: async () => {
      throw Error("PRIVATE_HANDLER");
    },
    onError: (e) => errors.push(e),
  });
  t.after(() => c.close());
  await c.connect();
  await c.ws.dispatcher.invoke(
    sdkEnvelope({ sender: { sender_type: "app" } }),
    { needCheck: false },
  );
  await c.ws.dispatcher.invoke(sdkEnvelope(diagnosticRaw()), {
    needCheck: false,
  });
  await turn();
  const d = c.getHealthSnapshot().ingressDiagnostics;
  assert.equal(d.counters.message.ignored, 1);
  assert.equal(d.counters.message.parsed, 1);
  assert.equal(d.counters.message.handler_failed, 1);
  assert.equal(d.last.phase, "handler_failed");
  assert.equal(errors.at(-1).ingressDiagnostic.phase, "handler_failed");
  assert.equal(JSON.stringify(d).includes("PRIVATE"), false);
  assert.equal(typeof d.runtime.isWellFormed, "boolean");
  for (const type of ["card.action.trigger", "drive.notice.comment_add_v1"])
    await c.ws.dispatcher.invoke(sdkEnvelope({}, type), { needCheck: false });
  assert.equal(
    c.getHealthSnapshot().ingressDiagnostics.counters.card.parse_rejected,
    1,
  );
  assert.equal(
    c.getHealthSnapshot().ingressDiagnostics.counters.comment.parse_rejected,
    1,
  );
  const before = c.getHealthSnapshot().ingressDiagnostics;
  const old = c.ws.dispatcher;
  await c.close();
  await old.invoke(sdkEnvelope(diagnosticRaw()), { needCheck: false });
  assert.deepEqual(c.getHealthSnapshot().ingressDiagnostics, before);
});

test("Runtime caught handler rejection retains distinct sanitized ingress phase", async (t) => {
  const f = await fixture(t, true);
  f.runtime.incoming = async () => {
    throw Error("PRIVATE_HANDLER");
  };
  await f.adapter.ws.dispatcher.invoke(sdkEnvelope(diagnosticRaw()), {
    needCheck: false,
  });
  await turn();
  await f.store.drain();
  const h = f.runtime.project("p").componentHealth.ingress;
  assert.equal(h.diagnostics.counters.message.handler_failed, 1);
  assert.equal(h.diagnostics.last.phase, "handler_failed");
  assert.equal(h.fault.code, "HANDLER_FAILED");
  assert.equal(JSON.stringify(h).includes("PRIVATE"), false);
  f.adapter.ws.options.onReconnected();
  await f.store.drain();
  assert.equal(
    f.runtime.project("p").componentHealth.ingress.diagnostics.counters.message
      .handler_failed,
    1,
  );
  assert.equal(
    f.runtime.project("p").componentHealth.ingress.diagnostics.last.phase,
    "handler_failed",
  );
});

test("actual SDK sender metadata is discarded without changing canonical identity or diagnostics", async (t) => {
  const sdk = fakeSdk();
  sdk.EventDispatcher = actual.EventDispatcher;
  const events = [];
  const c = new FeishuConnection({
    appId: "fake",
    appSecret: "fake-secret",
    sdk,
    onMessage: (e) => events.push(e),
  });
  t.after(() => c.close());
  await c.connect();
  await c.ws.dispatcher.invoke(sdkEnvelope(diagnosticRaw()), {
    needCheck: false,
  });
  await turn();
  const enriched = diagnosticRaw();
  Object.assign(enriched.sender, {
    actorId: "PRIVATE_OTHER",
    senderType: "app",
    source: "PRIVATE_SOURCE",
    metadata: { resource: "PRIVATE_RESOURCE" },
  });
  await c.ws.dispatcher.invoke(sdkEnvelope(enriched), { needCheck: false });
  await turn();
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], events[0]);
  const d = c.getHealthSnapshot().ingressDiagnostics;
  assert.equal(d.counters.message.parsed, 2);
  assert.equal(d.counters.message.parse_rejected, 0);
  assert.equal(JSON.stringify(d).includes("PRIVATE"), false);
  assert.equal(JSON.stringify([events, d]).includes("PRIVATE_OTHER"), false);
  assert.equal(JSON.stringify([events, d]).includes("PRIVATE_RESOURCE"), false);
});

test("actual SDK sender-id detail survives Runtime and main panel projection without values", async (t) => {
  const f = await fixture(t, true),
    r = diagnosticRaw();
  r.sender.sender_id.union_id = {};
  await f.adapter.ws.dispatcher.invoke(sdkEnvelope(r), { needCheck: false });
  await turn();
  await f.store.drain();
  const d = f.runtime.project("p").componentHealth.ingress.diagnostics;
  assert.equal(d.last.path, "sender_id");
  assert.equal(d.last.reason, "invalid_type");
  assert.deepEqual(d.last.detail, { field: "union_id", type: "object" });
  assert.equal(d.counters.message.parsed, 0);
  assert.equal(d.counters.message.parse_rejected, 1);
  const view = panelSnapshot(f.runtime.healthSnapshot(f.store.snapshot()));
  assert.deepEqual(
    view.projects[0].componentHealth.ingress.diagnostics.last.detail,
    d.last.detail,
  );
  assert.equal(
    JSON.stringify(view.projects[0].componentHealth).includes("PRIVATE"),
    false,
  );
  assert.equal(
    f.runtime.project("p").componentHealth.transport.state,
    "connected",
  );
});

const ingressFault = (generation, code = "EVENT_ERROR") => ({
  stage: "ingress",
  code,
  generation,
  at: 1000,
});
async function savedIngressFailure(f, generation = 7) {
  await f.store.transact((s) => {
    const p = s.projects[0];
    p.componentHealth.transport.generation = generation;
    p.componentHealth.ingress = {
      fault: { ...ingressFault(generation), PRIVATE: "PRIVATE" },
    };
    p.componentHealth.lastErrorStage = "ingress";
    p.lastError = "old ingress failure";
  });
}
test("generation7 failure recovers only after generation8 registered message handler settles successfully", async (t) => {
  const f = await fixture(t);
  await savedIngressFailure(f);
  await f.runtime.connectNow("p");
  let finish;
  f.runtime.incoming = () => new Promise((r) => (finish = r));
  await f.adapter.handlers.onHealth({ status: "connected", lastEventAt: 1000 });
  assert.equal(f.runtime.project("p").componentHealth.ingress.state, "blocked");
  const handling = f.adapter.handlers.onMessage({});
  assert.equal(f.runtime.project("p").componentHealth.ingress.state, "blocked");
  finish({ status: "received" });
  await handling;
  const p = f.runtime.project("p");
  assert.equal(p.componentHealth.ingress.state, "observing");
  assert.equal(p.componentHealth.ingress.fault, null);
  assert.deepEqual(p.componentHealth.ingress.lastFault, ingressFault(7));
  assert.equal(p.lastError, null);
  assert.equal(
    f.store.snapshot().projects[0].componentHealth.lastErrorStage,
    null,
  );
  assert.equal(JSON.stringify(p.componentHealth).includes("PRIVATE"), false);
});
for (const status of ["received", "duplicate"])
  test(`same-generation ${status} can retire an older ingress fault without clock ordering`, async (t) => {
    const f = await fixture(t);
    f.runtime.clock = () => 0;
    await f.adapter.handlers.onError({ code: "EVENT_ERROR", stage: "ingress" });
    const old = f.runtime.project("p").componentHealth.ingress.fault;
    f.runtime.incoming = async () => ({ status });
    await f.adapter.handlers.onMessage({});
    const h = f.runtime.project("p").componentHealth.ingress;
    assert.equal(h.fault, null);
    assert.deepEqual(h.lastFault, old);
  });
test("pending older success cannot erase a later parse fault with identical wall-clock values", async (t) => {
  const f = await fixture(t);
  await f.adapter.handlers.onError({ code: "EVENT_ERROR" });
  let finish;
  f.runtime.incoming = () => new Promise((r) => (finish = r));
  const handling = f.adapter.handlers.onMessage({});
  await f.adapter.handlers.onError({ code: "EVENT_ERROR" });
  finish({ status: "received" });
  await handling;
  assert.equal(
    f.runtime.project("p").componentHealth.ingress.fault.code,
    "EVENT_ERROR",
  );
  assert.equal(f.runtime.project("p").componentHealth.ingress.state, "blocked");
});
test("an observed but not yet persisted ingress fault fences a pending success", async (t) => {
  const f = await fixture(t);
  await f.adapter.handlers.onError({ code: "EVENT_ERROR" });
  let finish, release;
  f.runtime.incoming = () => new Promise((r) => (finish = r));
  const handling = f.adapter.handlers.onMessage({});
  const barrier = f.store.transact(() => new Promise((r) => (release = r)));
  await turn();
  const failed = f.adapter.handlers.onError({ code: "EVENT_ERROR" });
  finish({ status: "received" });
  await turn();
  release();
  await Promise.all([barrier, failed, handling]);
  const h = f.runtime.project("p").componentHealth.ingress;
  assert.equal(h.state, "blocked");
  assert.equal(h.lastFault, null);
});
for (const action of ["pause", "close"])
  test(`pending message success after ${action} cannot retire an ingress fault`, async (t) => {
    const f = await fixture(t);
    await f.adapter.handlers.onError({ code: "EVENT_ERROR" });
    let finish;
    f.runtime.incoming = () => new Promise((r) => (finish = r));
    const handling = f.adapter.handlers.onMessage({});
    if (action === "pause") await f.runtime.setStatus("p", "paused");
    else await f.runtime.close();
    finish({ status: "received" });
    await handling;
    assert.equal(
      f.runtime.project("p").componentHealth.ingress.state,
      "blocked",
    );
    assert.equal(
      f.runtime.project("p").componentHealth.ingress.lastFault,
      null,
    );
  });
test("old awaited success and stale callback after reconnect cannot retire the current connection fault", async (t) => {
  const f = await fixture(t),
    old = f.adapter;
  let finish;
  f.runtime.incoming = () => new Promise((r) => (finish = r));
  const handling = old.handlers.onMessage({});
  await f.runtime.connectNow("p");
  await f.adapter.handlers.onError({ code: "EVENT_ERROR" });
  finish({ status: "received" });
  await handling;
  f.runtime.incoming = async () => ({ status: "received" });
  await old.handlers.onMessage({});
  assert.equal(f.runtime.project("p").componentHealth.ingress.state, "blocked");
});
test("ignored, missing result and direct operator-style incoming do not retire ingress failure", async (t) => {
  const f = await fixture(t);
  await f.adapter.handlers.onError({ code: "EVENT_ERROR" });
  for (const result of [
    { status: "ignored" },
    undefined,
    { status: "unsupported" },
    "received",
  ]) {
    f.runtime.incoming = async () => result;
    await f.adapter.handlers.onMessage({});
    assert.equal(
      f.runtime.project("p").componentHealth.ingress.state,
      "blocked",
    );
  }
  f.runtime.incoming = async () => ({ status: "received" });
  await f.runtime.incoming("p", {});
  assert.equal(f.runtime.project("p").componentHealth.ingress.state, "blocked");
});
test("handler rejection remains blocked and success preserves unrelated stage errors and uncertain facts", async (t) => {
  const f = await fixture(t);
  f.runtime.incoming = async () => {
    throw Error("PRIVATE");
  };
  await f.adapter.handlers.onMessage({});
  assert.equal(
    f.runtime.project("p").componentHealth.ingress.fault.code,
    "HANDLER_FAILED",
  );
  await f.runtime.markError("p", "execution failure", {
    stage: "execution",
    code: "OPERATION_FAILED",
  });
  await f.store.transact((s) =>
    s.messages.push({
      id: "u",
      projectId: "p",
      direction: "outbound",
      status: "uncertain",
      attemptedAt: 1000,
      errorCode: "TIMEOUT",
    }),
  );
  const before = f.runtime.project("p").componentHealth;
  f.runtime.incoming = async () => ({ status: "received" });
  await f.adapter.handlers.onMessage({});
  const p = f.runtime.project("p");
  assert.equal(p.componentHealth.ingress.fault, null);
  assert.equal(p.componentHealth.ingress.lastFault.code, "HANDLER_FAILED");
  assert.deepEqual(p.componentHealth.execution, before.execution);
  assert.deepEqual(p.componentHealth.egress, before.egress);
  assert.equal(p.lastError, "execution failure");
  assert.equal(
    f.store.snapshot().projects[0].componentHealth.lastErrorStage,
    "execution",
  );
});
test("newer handler rejection blocks a prior success and readiness alone has no recovery capability", async (t) => {
  const f = await fixture(t);
  let finish,
    calls = 0;
  f.runtime.incoming = () =>
    ++calls === 1
      ? new Promise((r) => (finish = r))
      : Promise.reject(Error("PRIVATE"));
  const earlier = f.adapter.handlers.onMessage({});
  await f.adapter.handlers.onMessage({});
  finish({ status: "received" });
  await earlier;
  await f.adapter.handlers.onHealth({ status: "connected", lastEventAt: 1000 });
  assert.equal(
    f.runtime.project("p").componentHealth.ingress.fault.code,
    "HANDLER_FAILED",
  );
});

test("missing snapshot capability never lets readiness clear ingress, but owned handler success stays distinct", async (t) => {
  const f = await fixture(t);
  f.adapter.getHealthSnapshot = undefined;
  await f.adapter.handlers.onError({ code: "EVENT_ERROR" });
  await f.adapter.handlers.onHealth({ status: "connected", lastEventAt: 1000 });
  assert.equal(f.runtime.project("p").componentHealth.ingress.state, "blocked");
  assert.equal(
    f.runtime.project("p").componentHealth.transport.capability,
    "unavailable",
  );
  f.runtime.incoming = async () => ({ status: "received" });
  await f.adapter.handlers.onMessage({});
  const h = f.runtime.project("p").componentHealth;
  assert.equal(h.ingress.fault, null);
  assert.equal(h.ingress.lastFault.code, "EVENT_ERROR");
  assert.equal(h.transport.state, "unknown");
});
