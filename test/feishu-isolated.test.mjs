import test from "node:test";
import assert from "node:assert/strict";
import {
  fixture,
  deferred,
  owned,
  tick,
  until,
} from "./fixtures/isolated-feishu-adapter.mjs";
import { FeishuConnection } from "../src/feishu.mjs";
import * as isolated from "../src/feishu-isolated.mjs";
import { WebSocketServer } from "ws";

test("synchronous factory creates actual claimable host and no client, request or Worker; unused close is distinct", async (t) => {
  const f = await fixture(t);
  assert(Object.isFrozen(f.connection));
  assert(Object.isFrozen(f.wsHost));
  assert(!(f.connection instanceof FeishuConnection));
  assert.deepEqual(f.counts, {
    clients: 0,
    parentWS: 0,
    workers: 0,
    prepares: 0,
    starts: 0,
    requests: 0,
    observes: 0,
  });
  assert.deepEqual(f.connection.options, { appId: "FAKE-APP" });
  assert(Object.isFrozen(f.connection.options));
  assert.deepEqual(Object.keys(f.connection.client.im.message).sort(), [
    "get",
    "list",
  ]);
  assert.equal(await f.connection.close(), undefined);
  assert.equal(f.wsHost.getDisposalEvidence().state, "not_started");
  await assert.rejects(f.connection.connect());
  assert.equal(f.counts.workers, 0);
});

test("one identity precedes one start, repeated connect joins, callback ACK follows whole normalization", async (t) => {
  const wait = deferred({ status: "received" }),
    f = await fixture(t, { onMessage: () => wait.promise, controls: [wait] });
  const a = f.connection.connect(),
    b = f.connection.connect();
  await Promise.all([a, b]);
  assert.equal(f.counts.clients, 1);
  assert.equal(f.counts.starts, 1);
  assert.equal(f.counts.workers, 1);
  assert.equal(f.counts.parentWS, 0);
  assert.deepEqual(f.calls[0], [
    "identity",
    { url: "/open-apis/bot/v3/info", method: "GET" },
  ]);
  assert.equal(Atomics.load(f.gate, 5), 1);
  assert.equal(Atomics.load(f.gate, 13), 1);
  f.emit();
  await until(() => f.messages.length === 1);
  await tick();
  assert.equal(f.ackCount(), 0);
  wait.resolve({ status: "received" });
  await until(() => f.ackCount() === 1);
  assert(f.contexts.every((v) => v === undefined));
  assert.equal(f.messages[0].actorId, "owner");
  assert.equal(f.messages[0].parentId, "parent");
  await f.connection.close();
  const proof = f.wsHost.getDisposalEvidence();
  assert.equal(proof.grade, "isolated_worker_terminated");
  assert.equal(proof.exitObserved, true);
  assert.equal(proof.terminationConfirmed, true);
  assert.equal(f.worker.threadId, -1);
  assert.equal(Atomics.load(f.gate, 12), 0);
});

for (const status of ["received", "duplicate", "ignored", "unsupported"])
  test(`native message ${status} normalizes to one exact ACK`, async (t) => {
    const value =
      status === "unsupported" ? { status, messageId: "m" } : { status };
    const f = await fixture(t, { onMessage: () => owned(value) });
    await f.connection.connect();
    f.emit();
    await until(() => f.ackCount() === 1);
    assert.equal(f.messages.length, 1);
  });
for (const value of [undefined, null, false, { status: "unknown" }])
  test(`unsupported message ${String(value)} never ACKs`, async (t) => {
    const f = await fixture(t, { onMessage: () => value });
    await f.connection.connect();
    f.emit();
    await until(() => f.errors.length > 0);
    assert.equal(f.ackCount(), 0);
    assert.equal(f.connection.getHealthSnapshot().state, "blocked");
  });

test("native void message is failure while native void health/error remain supported", async (t) => {
  const f = await fixture(t, {
    onMessage: () => owned(),
    onHealth: () => owned(),
    onError: () => owned(),
  });
  await f.connection.connect();
  f.emit();
  await until(() => f.errors.length > 0);
  assert.equal(f.ackCount(), 0);
});

test("mutable nonvoid native result is rejected in first observer without then assimilation", async (t) => {
  let thenCalls = 0;
  const raw = { status: "received" },
    original = owned(raw);
  raw.then = (resolve) => {
    thenCalls++;
    resolve({ status: "received" });
  };
  const f = await fixture(t, { onMessage: () => original });
  await f.connection.connect();
  f.emit();
  await until(() => f.errors.length > 0);
  assert.equal(f.ackCount(), 0);
  assert.equal(thenCalls, 0);
});

for (const mode of ["sync", "native"])
  test(`${mode} health and nonfatal error void supports startup without pretending SDK loop stopped`, async (t) => {
    const f = await fixture(t, {
      scenario: "nonfatal",
      onHealth: () => (mode === "sync" ? undefined : owned()),
      onError: () => (mode === "sync" ? undefined : owned()),
    });
    await f.connection.connect();
    await until(() => f.errors.length > 0);
    assert.equal(f.connection.getHealthSnapshot().sdkState, "connected");
    assert.equal(f.connection.getHealthSnapshot().state, "connected");
  });

for (const value of [
  null,
  false,
  {
    then() {
      throw Error("must not adopt");
    },
  },
])
  test(`health ${String(value)} fails rather than void`, async (t) => {
    const f = await fixture(t, { onHealth: () => value });
    await assert.rejects(f.connection.connect());
    assert.equal(f.counts.starts, 1);
    await assert.rejects(f.connection.connect());
    assert.equal(f.counts.starts, 1);
  });

test("literal REST delegates preserve bytes UUID, media and document partial receipts without worker business RPC", async (t) => {
  const f = await fixture(t);
  await f.connection.connect();
  assert.deepEqual(
    await f.connection.sendText({
      receiveId: "chat",
      receiveIdType: "chat_id",
      uuid: "once",
      text: "hello",
    }),
    { messageId: "FAKE-RECEIPT" },
  );
  assert.deepEqual(f.calls.at(-1), [
    "send",
    {
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: "chat",
        msg_type: "text",
        content: '{"text":"hello"}',
        uuid: "once",
      },
    },
  ]);
  await f.connection.sendImage({
    receiveId: "owner",
    data: Buffer.from("img"),
    uuid: "image-once",
  });
  assert.deepEqual(f.calls.at(-1)[1].data, {
    receive_id: "owner",
    msg_type: "image",
    content: '{"image_key":"image"}',
    uuid: "image-once",
  });
  const published = await f.connection.publishDocument({
    title: "Fake",
    markdown: "plain",
    ownerId: "owner",
  });
  assert.equal(published.documentId, "doc_fake");
  assert.equal(published.url, "https://example.feishu.cn/docx/doc_fake");
  assert.equal(Atomics.load(f.gate, 12), 0);
});

test("restricted diagnostic stages require their exact live dispatch context; direct delayed and foreign reads never call SDK", async (t) => {
  const f = await fixture(t),
    g = await fixture(t);
  await f.connection.connect();
  await g.connection.connect();
  const get = f.connection.client.im.message.get;
  await assert.rejects(
    get({ path: { message_id: "m" }, params: { user_id_type: "open_id" } }),
  );
  const before = f.calls.length;
  await assert.rejects(
    g.connection.call("inbox-message", () =>
      get({ path: { message_id: "m" } }),
    ),
  );
  assert.equal(f.calls.length, before);
  const result = await f.connection.call("inbox-message", () =>
    get({ path: { message_id: "m" }, params: { user_id_type: "open_id" } }),
  );
  assert.deepEqual(result, { code: 0, data: { items: [] } });
  let delayed;
  await assert.rejects(
    f.connection.call("inbox-message", () => {
      delayed = () => get({ path: { message_id: "later" } });
      return owned({ code: 0 });
    }),
  );
  const n = f.calls.length;
  await assert.rejects(delayed());
  assert.equal(f.calls.length, n);
  await assert.rejects(f.connection.call("send", () => owned()));
  assert.deepEqual(
    await f.connection.call("inbox-list", () =>
      f.connection.client.im.message.list({
        params: {
          container_id_type: "chat",
          container_id: "chat",
          sort_type: "ByCreateTimeAsc",
          page_size: 50,
        },
      }),
    ),
    { code: 0, data: { items: [], has_more: false } },
  );
});

for (const step of ["prepare", "identity"])
  test(`close while ${step} waits uses genuine not_started but late completion cannot start or install effects`, async (t) => {
    const gate = deferred(),
      f = await fixture(t, {
        [step === "prepare" ? "prepareGate" : "identityGate"]: gate,
      });
    const connect = f.connection.connect();
    void connect.catch(() => {});
    await until(() =>
      step === "prepare" ? f.counts.prepares === 1 : f.calls.length === 1,
    );
    assert.equal(await f.connection.close(), undefined);
    assert.equal(f.wsHost.getDisposalEvidence().state, "not_started");
    const clients = f.counts.clients;
    gate.resolve(
      step === "identity"
        ? { code: 0, bot: { open_id: "FAKE-BOT" } }
        : undefined,
    );
    await assert.rejects(connect);
    assert.equal(f.counts.workers, 0);
    assert.equal(f.counts.clients, clients);
  });

test("invalid secret is rejected before REST construction, identity or Worker", async (t) => {
  const f = await fixture(t, { secret: "x".repeat(8193) });
  await assert.rejects(f.connection.connect());
  assert.equal(f.counts.clients, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.counts.workers, 0);
});

test("health snapshots retain genuine SDK samples and correlated refresh; retired local state never stays connected", async (t) => {
  const f = await fixture(t);
  assert.equal(f.connection.getHealthSnapshot().capability, "unavailable");
  await f.connection.connect();
  const cached = f.connection.getConnectionSnapshot();
  assert.equal(cached.freshness, "cached");
  Atomics.store(f.gate, 1, 1);
  const refreshed = await f.connection.refreshHealth();
  assert.equal(refreshed.freshness, "refreshed");
  assert.equal(refreshed.sdkState, "idle");
  assert.equal(refreshed.state, "unknown");
  Atomics.store(f.gate, 1, 2);
  await f.connection.refreshHealth();
  assert.equal(f.connection.getHealthSnapshot().state, "blocked");
  await f.connection.close();
  const closed = f.connection.getHealthSnapshot();
  assert.equal(closed.state, "closed");
  assert.equal(closed.sdkState, "failed");
});

test("physical exit cannot fulfill close until actual terminate promise confirms", async (t) => {
  const f = await fixture(t, { heldTermination: true });
  await f.connection.connect();
  let settled = false;
  const closing = f.connection.close();
  void closing.then(
    () => (settled = true),
    () => (settled = true),
  );
  await f.termEntered.promise;
  await f.exit.promise;
  await tick();
  assert.equal(settled, false);
  f.termination.resolve(0);
  assert.equal(await closing, undefined);
  assert.equal(f.wsHost.getDisposalEvidence().terminationConfirmed, true);
});

test("parent message may await WS close without a callback/self-drain deadlock", async (t) => {
  let f;
  f = await fixture(t, {
    onMessage: () => {
      const d = deferred();
      void Promise.prototype.then.call(
        f.connection.close(),
        () => d.resolve({ status: "received" }),
        (e) => d.reject(e),
      );
      return d.promise;
    },
  });
  await f.connection.connect();
  f.emit();
  await until(() => f.messages.length === 1);
  await until(() => f.pending.size === 0);
  assert.equal(f.ackCount(), 0);
  assert.equal(f.worker.threadId, -1);
});

test("thrown callback source retains unknown separately from successful physical Worker disposal", async (t) => {
  const f = await fixture(t, {
    onMessage() {
      throw Error("PRIVATE callback");
    },
  });
  await f.connection.connect();
  f.emit();
  await until(() => f.errors.length > 0);
  await f.wsHost.dispose();
  assert.equal(
    f.wsHost.getDisposalEvidence().grade,
    "isolated_worker_terminated",
  );
  await assert.rejects(f.connection.close(), {
    code: "CONNECTION_UNCONFIRMED",
  });
  assert.equal(f.ackCount(), 0);
});

test("foreign run/generation is fenced by actual host before callback and cannot ACK", async (t) => {
  const f = await fixture(t, { scenario: "foreign" });
  await f.connection.connect();
  f.emit();
  await until(() => f.errors.length > 0);
  assert.equal(f.messages.length, 0);
  assert.equal(f.ackCount(), 0);
});

test("actual shared parser projects media and null optional IDs without resource-key leakage", async (t) => {
  const raw = {
    event_id: "media",
    sender: {
      sender_type: "user",
      sender_id: { open_id: "owner", user_id: null, union_id: null },
    },
    message: {
      message_id: "image",
      chat_id: "chat",
      chat_type: "group",
      message_type: "image",
      content: '{"image_key":"DO_NOT_RETAIN_KEY"}',
      mentions: [{ id: { open_id: "FAKE-BOT" } }],
      parent_id: "parent",
    },
  };
  const f = await fixture(t, {
    raw,
    onMessage: () =>
      owned({ status: "unsupported", messageId: "media-record" }),
  });
  await f.connection.connect();
  f.emit();
  await until(() => f.ackCount() === 1);
  assert.equal(f.messages[0].messageType, "image");
  assert.equal(f.messages[0].mentionedBot, true);
  assert(!JSON.stringify(f.messages[0]).includes("DO_NOT_RETAIN_KEY"));
  assert.equal(f.counts.parentWS, 0);
});

test("readonly binding closure executes once at actual dispatch after queued admission", async (t) => {
  const f = await fixture(t);
  await f.connection.connect();
  const gate = deferred();
  f.state.requestGate = gate;
  let binding = true,
    checks = 0;
  const run = f.connection.call("inbox-message", () => {
    checks++;
    if (!binding) throw Error("PRIVATE binding retired");
    return f.connection.client.im.message.get({ path: { message_id: "m" } });
  });
  void run.catch(() => {});
  await tick();
  binding = false;
  gate.resolve();
  await assert.rejects(run);
  assert.equal(checks, 1);
  assert.equal(f.calls.filter((c) => c[0] === "get").length, 0);
});

test("retired queued REST and callback scopes make zero new SDK or Runtime calls", async (t) => {
  const f = await fixture(t);
  await f.connection.connect();
  const gate = deferred();
  f.state.requestGate = gate;
  const send = f.connection.sendText({ receiveId: "owner", text: "queued" });
  void send.catch(() => {});
  await tick();
  f.revoke();
  gate.resolve();
  await assert.rejects(send);
  f.emit();
  await tick();
  await until(() => f.wsHost.getHealthSnapshot().state !== "connected");
  assert.equal(f.calls.filter((c) => c[0] === "send").length, 0);
  assert.equal(f.messages.length, 0);
  assert.equal(f.ackCount(), 0);
});

test("native pending request keeps its actual receipt after retirement without permitting another dispatch", async (t) => {
  const f = await fixture(t);
  await f.connection.connect();
  const response = deferred();
  f.state.parent.im.message.create = (p) => {
    f.calls.push(["send", p]);
    return response.promise;
  };
  const send = f.connection.sendText({
    receiveId: "owner",
    text: "sent",
    uuid: "once",
  });
  await until(() => f.calls.some((c) => c[0] === "send"));
  f.revoke();
  response.resolve({ code: 0, data: { message_id: "actual" } });
  assert.deepEqual(await send, { messageId: "actual" });
  await assert.rejects(
    f.connection.sendText({ receiveId: "owner", text: "again" }),
  );
  assert.equal(f.calls.filter((c) => c[0] === "send").length, 1);
});

test("actual private normalizer is preowned with fixed native species on actual Worker callbacks", async (t) => {
  let checked = 0;
  const f = await fixture(t, {
    onNormalizer(p) {
      const d = Object.getOwnPropertyDescriptor(p, "constructor");
      assert.equal(d.writable, false);
      assert.equal(d.configurable, false);
      assert(Object.isFrozen(d.value));
      assert.equal(
        Object.getOwnPropertyDescriptor(d.value, Symbol.species).value,
        Promise,
      );
      checked++;
    },
  });
  await f.connection.connect();
  f.emit();
  await until(() => f.ackCount() === 1);
  assert.equal(f.messages.length, 1);
  assert(checked >= 2);
});

for (const mode of ["returned", "thrown"])
  test(`preowned poisoned ${mode} original retains unknown without creating a new unhandled rejection`, async (t) => {
    let observed = 0,
      reads = 0;
    const original = Promise.reject(Error("SYNTHETIC_PRIVATE_ORIGINAL"));
    Reflect.apply(Promise.prototype.then, original, [
      () => {},
      () => observed++,
    ]);
    Object.defineProperty(original, "constructor", {
      get() {
        reads++;
        throw Error("SYNTHETIC_POISON");
      },
    });
    const f = await fixture(t, {
      onMessage() {
        if (mode === "thrown") throw original;
        return original;
      },
    });
    await f.connection.connect();
    f.emit();
    await until(() => f.errors.length > 0);
    await f.wsHost.dispose();
    await assert.rejects(f.connection.close(), {
      code: "CONNECTION_UNCONFIRMED",
    });
    assert.equal(observed, 1);
    assert.equal(reads, mode === "returned" ? 1 : 0);
    assert.equal(f.ackCount(), 0);
    assert(
      f.errors.every((e) => !JSON.stringify(e).includes("SYNTHETIC_PRIVATE")),
    );
  });

test("shadowed source then is never used by callback observation", async (t) => {
  let calls = 0;
  const original = owned({ status: "received" });
  Object.defineProperty(original, "then", {
    value() {
      calls++;
      throw Error("must not call");
    },
  });
  const f = await fixture(t, { onMessage: () => original });
  await f.connection.connect();
  f.emit();
  await until(() => f.ackCount() === 1);
  assert.equal(calls, 0);
});

for (const kind of ["health", "error"])
  for (const mode of ["mutable", "reject", "null", "bool", "thenable"])
    test(`${kind} ${mode} original cannot become native void by assimilation`, async (t) => {
      let calls = 0;
      const raw = { marker: "SYNTHETIC_PRIVATE_RAW" };
      const original = owned(raw);
      raw.then = (resolve) => {
        calls++;
        resolve();
      };
      const rejected = deferred();
      rejected.reject(Error("SYNTHETIC_PRIVATE_REJECTION"));
      const result =
        mode === "mutable"
          ? original
          : mode === "reject"
            ? rejected.promise
            : mode === "null"
              ? null
              : mode === "bool"
                ? true
                : {
                    then() {
                      calls++;
                    },
                  };
      const f = await fixture(t, {
        scenario: kind === "error" ? "nonfatal" : "normal",
        [kind === "health" ? "onHealth" : "onError"]: () => result,
      });
      await assert.rejects(f.connection.connect());
      assert.equal(calls, 0);
      assert.equal(f.counts.starts, 1);
      assert.equal(f.connection.getHealthSnapshot().state, "blocked");
    });

test("strict constructor captures no getter, proxy, unknown key or incomplete use port", async (t) => {
  const f = await fixture(t);
  let reads = 0;
  const getter = { ...f.config };
  Object.defineProperty(getter, "appId", {
    enumerable: true,
    get() {
      reads++;
      return "FAKE-APP";
    },
  });
  for (const bad of [
    getter,
    new Proxy(f.config, {
      get() {
        reads++;
      },
    }),
    { ...f.config, extra: true },
    { ...f.config, appId: "" },
    { ...f.config, generation: 0 },
    { ...f.config, use: { ...f.use, observe: undefined } },
  ])
    assert.throws(() => f.create(bad));
  assert.equal(reads, 0);
  assert.equal(f.counts.clients, 0);
  assert.equal(f.counts.workers, 0);
});

test("synchronous reentrant close at final observer guard prevents original Runtime entry", async (t) => {
  const f = await fixture(t);
  await f.connection.connect();
  let close;
  f.state.assertHook = () => {
    f.state.assertHook = null;
    close = f.connection.close();
  };
  f.emit();
  await until(() => close !== undefined);
  await close;
  assert.equal(f.messages.length, 0);
  assert.equal(f.ackCount(), 0);
  assert.equal(f.worker.threadId, -1);
});

test("callback microtask retirement refuses late ACK without forgetting whole original job", async (t) => {
  const wait = deferred({ status: "received" });
  const f = await fixture(t, {
    onMessage: () => wait.promise,
    controls: [wait],
  });
  await f.connection.connect();
  f.emit();
  await until(() => f.messages.length === 1);
  queueMicrotask(() => f.revoke());
  wait.resolve({ status: "received" });
  await until(() => f.wsHost.getHealthSnapshot().state !== "connected");
  assert.equal(f.ackCount(), 0);
  await until(() => f.pending.size === 0);
});

test("flow credit overload fences held callbacks and never ACKs or replays business", async (t) => {
  const wait = deferred({ status: "received" });
  const f = await fixture(t, {
    scenario: "burst",
    onMessage: () => wait.promise,
    controls: [wait],
  });
  await f.connection.connect();
  f.emit();
  await until(() => f.errors.length > 0);
  assert.equal(f.ackCount(), 0);
  assert(f.messages.length <= 128);
  const count = f.messages.length;
  wait.resolve({ status: "received" });
  await tick();
  assert.equal(f.ackCount(), 0);
  assert.equal(f.messages.length, count);
  assert.equal(f.counts.starts, 1);
});

test("missing receipt and document partial failure preserve original REST uncertainty without replay", async (t) => {
  const f = await fixture(t);
  await f.connection.connect();
  f.state.parent.im.message.create = (p) => {
    f.calls.push(["send-missing", p]);
    return owned({ code: 0 });
  };
  await assert.rejects(
    f.connection.sendText({ receiveId: "owner", text: "one", uuid: "once" }),
    { code: "MISSING_RECEIPT" },
  );
  f.state.parent.docx.documentBlockDescendant.create = (p) => {
    f.calls.push(["write-failed", p]);
    return owned({ code: 12345 });
  };
  await assert.rejects(
    f.connection.publishDocument({
      title: "fake",
      markdown: "plain",
      ownerId: "owner",
    }),
    (e) =>
      e.code === "API_12345" &&
      e.documentId === "doc_fake" &&
      e.stage === "write" &&
      e.creationAttempted === true,
  );
  assert.equal(f.calls.filter((c) => c[0] === "send-missing").length, 1);
  assert.equal(f.calls.filter((c) => c[0] === "create-document").length, 1);
  assert.equal(f.calls.filter((c) => c[0] === "write-failed").length, 1);
});

for (const phase of ["queued", "entered"])
  test(`${phase} REST timeout never releases pending original or causes late duplicate SDK dispatch`, async (t) => {
    const f = await fixture(t);
    await f.connection.connect();
    const gate = deferred();
    if (phase === "queued") f.state.requestGate = gate;
    else
      f.state.parent.im.message.create = (p) => {
        f.calls.push(["pending-send", p]);
        return gate.promise;
      };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const send = f.connection.sendText({
      receiveId: "owner",
      text: "once",
      uuid: "once",
    });
    void send.catch(() => {});
    await tick();
    await tick();
    const record = f.records.findLast((r) => r.kind === "request");
    assert(f.pending.has(record.promise));
    t.mock.timers.tick(20000);
    await assert.rejects(send, { code: "TIMEOUT" });
    assert(f.pending.has(record.promise));
    gate.resolve({ code: 0, data: { message_id: "actual-late" } });
    await tick();
    await tick();
    assert.equal(
      f.calls.filter((c) => c[0] === "pending-send").length,
      phase === "entered" ? 1 : 0,
    );
    assert.equal(f.calls.filter((c) => c[0] === "send").length, 0);
    assert(!f.pending.has(record.promise));
    if (phase === "entered")
      assert.deepEqual(await record.promise, {
        code: 0,
        data: { message_id: "actual-late" },
      });
    else await assert.rejects(record.promise);
    t.mock.timers.reset();
  });

test("missing correlated health cannot appear refreshed", async (t) => {
  const f = await fixture(t, { scenario: "withheld-refresh" });
  await f.connection.connect();
  await assert.rejects(f.connection.refreshHealth({ timeoutMs: 10 }), {
    code: "refresh_timeout",
  });
  assert.equal(f.connection.getHealthSnapshot().freshness, "cached");
});

for (const mode of ["returned", "thrown"])
  test(`unobservable ${mode} trusted request handoff fences further business and never manufactures cleanup`, async (t) => {
    const f = await fixture(t);
    await f.connection.connect();
    const original = Promise.reject(Error("SYNTHETIC_PRIVATE_PORT"));
    Reflect.apply(Promise.prototype.then, original, [() => {}, () => {}]);
    Object.defineProperty(original, "constructor", {
      get() {
        throw Error("SYNTHETIC_POISON");
      },
    });
    f.state.requestPort = () => {
      if (mode === "thrown") throw original;
      return original;
    };
    await assert.rejects(
      f.connection.sendText({ receiveId: "owner", text: "one" }),
    );
    const requests = f.counts.requests;
    await assert.rejects(
      f.connection.sendText({ receiveId: "owner", text: "two" }),
    );
    assert.equal(f.counts.requests, requests);
    await f.wsHost.dispose();
    await assert.rejects(f.connection.close(), {
      code: "CONNECTION_UNCONFIRMED",
    });
  });

test("unknown terminate completion refuses close even after actual Worker exit", async (t) => {
  const f = await fixture(t, { heldTermination: true });
  await f.connection.connect();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const close = f.connection.close();
  void close.catch(() => {});
  await f.termEntered.promise;
  await f.exit.promise;
  assert.equal(f.worker.threadId, -1);
  t.mock.timers.tick(5000);
  await assert.rejects(close, { code: "CONNECTION_UNCONFIRMED" });
  const p = f.wsHost.getDisposalEvidence();
  assert.equal(p.exitObserved, true);
  assert.equal(p.terminationConfirmed, false);
  assert.equal(p.grade, "unconfirmed");
  f.termination.resolve(0);
  await tick();
  await assert.rejects(f.connection.close(), {
    code: "CONNECTION_UNCONFIRMED",
  });
  t.mock.timers.reset();
});

for (const settlement of ["fulfill", "reject"])
  test(`observe invoke-then-throw retains the entered original through WS disposal and later ${settlement}`, async (t) => {
    const original = deferred({ status: "received" });
    let entered = false,
      lostHandoff;
    const f = await fixture(t, {
      controls: [original],
      onMessage() {
        entered = true;
        return original.promise;
      },
      afterPort(kind, work) {
        if (kind === "observe" && entered && !lostHandoff) {
          lostHandoff = work;
          throw Error("SYNTHETIC_PRIVATE_OBSERVE_AFTER_ENTRY");
        }
      },
    });
    await f.connection.connect();
    f.emit();
    await until(() => lostHandoff !== undefined && f.errors.length > 0);
    const proof = await f.wsHost.dispose();
    assert.equal(proof.grade, "isolated_worker_terminated");
    assert.equal(proof.exitObserved, true);
    assert.equal(proof.terminationConfirmed, true);
    assert.equal(f.worker.threadId, -1);
    assert(f.pending.has(lostHandoff));
    assert.equal(f.ackCount(), 0);
    await assert.rejects(f.connection.close(), {
      code: "CONNECTION_UNCONFIRMED",
    });
    const requests = f.counts.requests;
    await assert.rejects(
      f.connection.sendText({ receiveId: "owner", text: "late" }),
    );
    assert.equal(f.counts.requests, requests);
    assert.equal(f.messages.length, 1);
    assert.equal(f.errors.length, 1);
    assert(
      f.errors.every((e) => !JSON.stringify(e).includes("SYNTHETIC_PRIVATE")),
    );
    if (settlement === "fulfill") original.resolve({ status: "received" });
    else original.reject(Error("SYNTHETIC_PRIVATE_LATE_REJECTION"));
    if (settlement === "fulfill") assert.equal(await lostHandoff, undefined);
    else await assert.rejects(lostHandoff);
    await until(() => !f.pending.has(lostHandoff));
    await assert.rejects(f.connection.close(), {
      code: "CONNECTION_UNCONFIRMED",
    });
    assert.equal(f.ackCount(), 0);
    assert.equal(f.messages.length, 1);
  });

for (const stage of ["prepareRest", "startWs"])
  test(`${stage} pending thrown original is unknown despite genuine unused WS evidence`, async (t) => {
    const original = deferred();
    const f = await fixture(t, { controls: [original] });
    let settled = false;
    Reflect.apply(Promise.prototype.then, original.promise, [
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    ]);
    const pair = f.create({
      ...f.config,
      use: {
        ...f.use,
        [stage](arg) {
          if (stage === "prepareRest") arg("FAKE-SECRET");
          throw original.promise;
        },
      },
    });
    f.registry.track(pair.wsHost);
    t.after(async () => {
      original.resolve();
      await pair.wsHost.dispose();
    });
    await assert.rejects(
      pair.connection.connect(),
      (e) =>
        e.code === "TRANSPORT_ERROR" && !JSON.stringify(e).includes("PRIVATE"),
    );
    const proof = await pair.wsHost.dispose();
    assert.equal(proof.state, "not_started");
    assert.equal(proof.grade, "unconfirmed");
    assert.equal(proof.exitObserved, false);
    assert.equal(proof.terminationConfirmed, false);
    assert.equal(settled, false);
    assert.equal(f.counts.workers, 0);
    await assert.rejects(pair.connection.close(), {
      code: "CONNECTION_UNCONFIRMED",
    });
    const requests = f.counts.requests;
    await assert.rejects(
      pair.connection.sendText({ receiveId: "owner", text: "late" }),
    );
    assert.equal(f.counts.requests, requests);
    original.reject(Error("SYNTHETIC_PRIVATE_LATE_PORT_REJECTION"));
    await tick();
    assert.equal(settled, true);
    await assert.rejects(pair.connection.close(), {
      code: "CONNECTION_UNCONFIRMED",
    });
    await assert.rejects(pair.connection.connect());
    assert.equal(f.counts.workers, 0);
  });

test("passive preflight refusal before async admission permits genuine unused WS close", async (t) => {
  const f = await fixture(t);
  f.revoke();
  await assert.rejects(f.connection.connect());
  assert.equal(f.counts.prepares, 0);
  assert.equal(f.counts.workers, 0);
  assert.equal(await f.connection.close(), undefined);
  assert.equal(f.wsHost.getDisposalEvidence().state, "not_started");
});

test("passive beforeStartPost throw does not fabricate an unknown async source", async (t) => {
  const f = await fixture(t, {
    beforeStartPost() {
      throw Error("SYNTHETIC_VALID_GUARD_REFUSAL");
    },
  });
  await assert.rejects(f.connection.connect());
  assert.equal(f.counts.workers, 1);
  assert.equal(Atomics.load(f.gate, 5), 0);
  assert.equal(await f.connection.close(), undefined);
  const proof = f.wsHost.getDisposalEvidence();
  assert.equal(proof.grade, "isolated_worker_terminated");
  assert.equal(proof.exitObserved, true);
  assert.equal(proof.terminationConfirmed, true);
});

function observationRefused(invoke) {
  assert.equal(
    typeof isolated.assertIsolatedFeishuObservationPredispatchRefusal,
    "function",
    "Task5 exact observation producer must exist",
  );
  return isolated.assertIsolatedFeishuObservationPredispatchRefusal({ invoke });
}

test("observation predispatch proof records local guard refusal before normalizer and prevents replay", async (t) => {
  assert.equal(
    typeof isolated.assertIsolatedFeishuObservationPredispatchRefusal,
    "function",
  );
  let armed = false,
    thunk;
  const f = await fixture(t, {
    onObserveInvoke(invoke) {
      if (!armed) return;
      armed = false;
      thunk = invoke;
      assert.throws(() => observationRefused(thunk), {
        code: "isolated_observation_predispatch_unproven",
      });
      f.state.assertHook = () => {
        f.state.assertHook = null;
        throw Error("SYNTHETIC_GUARD_REFUSAL");
      };
    },
  });
  await f.connection.connect();
  armed = true;
  f.emit();
  await until(() => thunk && f.errors.length > 0);
  assert.equal(observationRefused(thunk), undefined);
  assert.equal(f.messages.length, 0);
  assert.equal(f.ackCount(), 0);
  assert.throws(thunk, { code: "CONTEXT_CHANGED" });
  assert.equal(observationRefused(thunk), undefined);
  await f.connection.close();
});

test("observation predispatch proof never accepts an entered pending normalizer or its later completion", async (t) => {
  assert.equal(
    typeof isolated.assertIsolatedFeishuObservationPredispatchRefusal,
    "function",
  );
  const held = deferred({ status: "received" });
  let armed = false,
    thunk;
  const f = await fixture(t, {
    controls: [held],
    onMessage: () => held.promise,
    onObserveInvoke(invoke) {
      if (armed) {
        armed = false;
        thunk = invoke;
      }
    },
  });
  await f.connection.connect();
  armed = true;
  f.emit();
  await until(() => f.messages.length === 1);
  assert.throws(() => observationRefused(thunk), {
    code: "isolated_observation_predispatch_unproven",
  });
  assert.throws(thunk, { code: "CONTEXT_CHANGED" });
  assert.equal(f.messages.length, 1);
  held.resolve({ status: "received" });
  await until(() => f.ackCount() === 1);
  assert.throws(() => observationRefused(thunk), {
    code: "isolated_observation_predispatch_unproven",
  });
});

test("observation predispatch proof cannot reclassify invoke-then-port-throw and physical cleanup", async (t) => {
  assert.equal(
    typeof isolated.assertIsolatedFeishuObservationPredispatchRefusal,
    "function",
  );
  const held = deferred({ status: "received" });
  let armed = false,
    thunk,
    lost;
  const f = await fixture(t, {
    controls: [held],
    onMessage: () => held.promise,
    onObserveInvoke(invoke) {
      if (armed) {
        armed = false;
        thunk = invoke;
      }
    },
    afterPort(kind, p) {
      if (thunk && kind === "observe" && !lost) {
        lost = p;
        throw Error("SYNTHETIC_PORT_AFTER_ENTRY");
      }
    },
  });
  await f.connection.connect();
  armed = true;
  f.emit();
  await until(() => lost && f.errors.length > 0);
  await f.wsHost.dispose();
  assert.equal(
    f.wsHost.getDisposalEvidence().grade,
    "isolated_worker_terminated",
  );
  assert.throws(() => observationRefused(thunk), {
    code: "isolated_observation_predispatch_unproven",
  });
  await assert.rejects(f.connection.close(), {
    code: "CONNECTION_UNCONFIRMED",
  });
  held.resolve({ status: "received" });
  await lost;
  assert.throws(() => observationRefused(thunk), {
    code: "isolated_observation_predispatch_unproven",
  });
});

test("observation predispatch proof refuses foreign copied and trap identities without callbacks", async (t) => {
  assert.equal(
    typeof isolated.assertIsolatedFeishuObservationPredispatchRefusal,
    "function",
  );
  let armed = false,
    thunk,
    reads = 0;
  const f = await fixture(t, {
    onObserveInvoke(invoke) {
      if (armed) {
        armed = false;
        thunk = invoke;
        f.state.assertHook = () => {
          f.state.assertHook = null;
          throw Error("SYNTHETIC_GUARD");
        };
      }
    },
  });
  await f.connection.connect();
  armed = true;
  f.emit();
  await until(() => thunk && f.errors.length > 0);
  Object.defineProperty(thunk, "then", {
    get() {
      reads++;
      throw Error("must not inspect");
    },
  });
  const verify = isolated.assertIsolatedFeishuObservationPredispatchRefusal;
  for (const input of [
    { invoke: () => {} },
    { invoke: thunk.bind(null) },
    {
      invoke: new Proxy(thunk, {
        get() {
          reads++;
        },
      }),
    },
    {
      get invoke() {
        reads++;
        return thunk;
      },
    },
    new Proxy(
      { invoke: thunk },
      {
        get() {
          reads++;
        },
        ownKeys() {
          reads++;
          return [];
        },
      },
    ),
    { invoke: thunk, extra: true },
    Object.create({ invoke: thunk }),
  ])
    assert.throws(() => verify(input), {
      code: "isolated_observation_predispatch_unproven",
    });
  const foreign = await import(
    new URL("../src/feishu-isolated.mjs?observation-foreign", import.meta.url)
  );
  assert.throws(
    () =>
      foreign.assertIsolatedFeishuObservationPredispatchRefusal({
        invoke: thunk,
      }),
    { code: "isolated_observation_predispatch_unproven" },
  );
  assert.equal(observationRefused(thunk), undefined);
  assert.equal(reads, 0);
});

for (const kind of ["promise", "thenable"])
  test(`observation predispatch local proof does not clear adapter unknown from ${kind} guard work`, async (t) => {
    assert.equal(
      typeof isolated.assertIsolatedFeishuObservationPredispatchRefusal,
      "function",
    );
    const pending = deferred();
    let armed = false,
      thunk,
      guardValue,
      thenCalls = 0;
    const f = await fixture(t, {
      controls: [pending],
      onObserveInvoke(invoke) {
        if (armed) {
          armed = false;
          thunk = invoke;
          guardValue =
            kind === "promise"
              ? pending.promise
              : {
                  then() {
                    thenCalls++;
                  },
                };
        }
      },
    });
    let pair;
    const use = {
      ...f.use,
      assertCurrent() {
        f.use.assertCurrent();
        const value = guardValue;
        guardValue = undefined;
        return value;
      },
      startWs(botId) {
        const d = deferred();
        let p;
        f.als.run("credential", () => {
          p = pair.wsHost.start({
            appId: "FAKE-APP",
            appSecret: "FAKE-SECRET",
            botId,
          });
        });
        Reflect.apply(Promise.prototype.then, p, [
          () => d.resolve(),
          (e) => d.reject(e),
        ]);
        return d.promise;
      },
    };
    pair = f.create({ ...f.config, use });
    f.registry.track(pair.wsHost);
    await pair.connection.connect();
    armed = true;
    f.emit();
    await until(() => thunk && f.errors.length > 0);
    assert.equal(observationRefused(thunk), undefined);
    assert.equal(f.messages.length, 0);
    await pair.wsHost.dispose();
    assert.equal(
      pair.wsHost.getDisposalEvidence().grade,
      "isolated_worker_terminated",
    );
    await assert.rejects(pair.connection.close(), {
      code: "CONNECTION_UNCONFIRMED",
    });
    pending.resolve();
    await tick();
    assert.equal(observationRefused(thunk), undefined);
    await assert.rejects(pair.connection.close(), {
      code: "CONNECTION_UNCONFIRMED",
    });
    assert.equal(thenCalls, 0);
    await f.registry.stopAndConfirm();
  });

test("isolated startup admits a slow first socket within the ordinary SDK connection budget", async (t) => {
  const f = await fixture(t, { scenario: "slow-ready" });
  await f.connection.connect();
  assert.equal(f.connection.getHealthSnapshot().state, "connected");
  assert.equal(f.counts.starts, 1);
});

test("isolated startup recovers a settled network failure of the read-only identity lookup", async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    identity() {
      if (++calls === 1) return Promise.reject(Object.assign(Error("private"), { code: "ECONNRESET" }));
      return owned({ bot: { open_id: "fake-bot" } });
    },
  });
  await f.connection.connect();
  assert.equal(calls, 2);
  assert.equal(f.counts.starts, 1);
});

test("identity API refusal keeps its stage and creates no socket", async (t) => {
  const f = await fixture(t, { identity: () => owned({ code: 99991663 }) });
  await assert.rejects(f.connection.connect(), { connectionFault: "BOT_IDENTITY_API_REFUSED" });
  assert.equal(f.counts.requests, 1);
  assert.equal(f.counts.starts, 0);
});

test("installed SDK first handshake recovery publishes its open socket through the real worker", async (t) => {
  const f = await fixture(t, { scenario: "sdk-handshake-recovery", appId: "cli_0000000000000001" });
  const opening = f.connection.connect();
  try {
    await until(() => Atomics.load(f.gate, 15) === 1, "SDK retry must actually invoke onReady while reconnecting");
    await until(() => f.health.some(h => h.status === "connected"), "post-callback open socket must reach Main");
    await opening;
    assert.equal(f.counts.starts, 1);
  } finally {
    await f.connection.close();
    await opening.catch(() => {});
  }
});

test("nine separate startup slots recover four immediate, two reset identity reads and three retried SDK handshakes", async (t) => {
  for (let i = 0; i < 9; i++) {
    let reads = 0;
    const f = await fixture(t, {
      appId: "cli_" + String(i).padStart(16, "0"),
      scenario: i >= 6 ? "sdk-handshake-recovery" : "normal",
      identity() {
        if (++reads === 1 && (i === 4 || i === 5))
          return Promise.reject(Object.assign(Error(), { code: "ECONNRESET" }));
        return owned({ bot: { open_id: "fake-bot-" + i } });
      },
    });
    await f.connection.connect();
    assert.equal(f.connection.getHealthSnapshot().state, "connected");
    assert.equal(f.counts.starts, 1);
    assert.equal(reads, i === 4 || i === 5 ? 2 : 1);
    assert.equal(f.messages.length, 0);
  }
});

test("a witnessed SDK startup retry can finish beyond the initial deadline on the same socket worker", async (t) => {
  const f = await fixture(t, { scenario: "sdk-slow-retry", appId: "cli_0000000000000001" });
  await f.connection.connect();
  const health = f.connection.getHealthSnapshot();
  assert.equal(health.state, "connected");
  assert.ok(Number.isSafeInteger(health.nextConnectTime), "retain the SDK's fractional retry schedule");
  assert.equal(f.counts.starts, 1);
  assert.equal(f.counts.requests, 1);
  assert.equal(f.messages.length, 0);
});

test("the installed SDK times out a silent socket upgrade and retries in the same worker", async (t) => {
  const f = await fixture(t, { scenario: "sdk-silent-handshake", appId: "cli_0000000000000001" });
  const opening = f.connection.connect();
  try {
    await until(() => Atomics.load(f.gate, 14) >= 2, "SDK should retry the silent handshake");
    await opening;
    assert.equal(f.connection.getHealthSnapshot().state, "connected");
    assert.equal(f.counts.starts, 1);
  } finally {
    await f.connection.close();
    await opening.catch(() => {});
  }
});

function heartbeatPong() {
  // SDK Frame method=control, header type=pong and valid JSON data.
  const json = Buffer.from(JSON.stringify({
    PingInterval: 3, ReconnectCount: 5, ReconnectInterval: 1, ReconnectNonce: 2,
  }));
  return Buffer.concat([
    Buffer.from([8, 0, 16, 0, 24, 1, 32, 0, 42, 12, 10, 4]),
    Buffer.from("type"),
    Buffer.from([18, 4]),
    Buffer.from("pong"),
    Buffer.from([66, json.length]),
    json,
  ]);
}

for (const scenario of ["silent", "peer-close", "delay", "queued-pong"])
  test(`installed SDK reports the first reconnect schedule and distinguishes heartbeat ${scenario}`, async (t) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(() => new Promise((resolve) => {
      for (const client of server.clients) client.terminate();
      server.close(resolve);
    }));
    const socket = new Promise((resolve) => server.once("connection", resolve));
    await new Promise((resolve) => server.once("listening", resolve));
    server.on("connection", (peer) => {
      if (scenario !== "peer-close") return;
      peer.on("message", () => peer.send(heartbeatPong()));
    });
    const f = await fixture(t, {
      scenario: "sdk-heartbeat-" + scenario,
      heartbeatPort: server.address().port,
      appId: "cli_0000000000000001",
    });
    await f.connection.connect();
    const answered = scenario === "peer-close" || scenario === "queued-pong";
    if (scenario === "queued-pong") {
      await until(() => Atomics.load(f.gate, 14) === 1, "Worker is paused");
      (await socket).send(heartbeatPong());
      const refreshed = await f.connection.refreshHealth({ timeoutMs: 2000 });
      assert.equal(refreshed.state, "connected", "queued pong was read after the simulated resume");
      assert.equal(refreshed.lastDisconnect, undefined);
    }
    if (scenario === "peer-close") {
      await new Promise((resolve) => setTimeout(resolve, 375));
      assert.equal(f.connection.getHealthSnapshot().state, "connected", "valid pong prevents false timeout");
    }
    if (answered) (await socket).close(1012, "PRIVATE_SERVER_CLOSE_REASON");
    await until(() => f.health.some((h) => h.status === "reconnecting"));
    const snapshot = f.connection.getHealthSnapshot();
    assert.ok(snapshot.nextConnectTime > snapshot.observedAt,
      "the first reconnect frame carries the current SDK schedule");
    const close = snapshot.lastDisconnect;
    assert.equal(close?.reason, answered ? "socket_closed" : "heartbeat_timeout");
    assert.equal(JSON.stringify(close).includes("PRIVATE_SERVER_CLOSE_REASON"), false);
    assert.ok(close.lastPingAt <= close.at);
    if (answered) assert.ok(close.lastPongAt >= close.lastPingAt);
    else assert.equal(close.lastPongAt, null);
    if (scenario === "delay") assert.ok(close.watchdogElapsedMs >= 600);
  });

test("the health boundary rejects unexpected raw data inside disconnect observations", async (t) => {
  const f = await fixture(t, { scenario: "invalid-disconnect" });
  await assert.rejects(f.connection.connect(), { connectionFault: "WS_HOST_START_FAILED" });
  assert.equal(f.wsHost.getHealthSnapshot().faultCode, "protocol_error");
  assert.equal(f.connection.getHealthSnapshot().lastDisconnect, undefined);
});
