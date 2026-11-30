import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import * as sdk from "@larksuiteoapi/node-sdk";
import { runFeishuWsWorker } from "../src/feishu-ws-worker.mjs";
const context = { v: 2, runId: "r", instanceId: "i", generation: 1 };
test("locked SDK waits for exact message credit and restores immediate cards after admission", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let receive, client;
  let socketOpen = true;
  const ipc = [], responses = new Map();
  runFeishuWsWorker({
    port: {
      on: (_name, listener) => { receive = listener; },
      postMessage: (frame) => ipc.push(JSON.parse(frame)),
      close() {},
    },
    sdk: {
      ...sdk,
      WSClient: class extends sdk.WSClient {
        constructor(options) {
          super(options);
          client = this;
        }
        async start({ eventDispatcher }) {
          this.eventDispatcher = eventDispatcher;
        }
        getConnectionStatus() { return { state: "connected" }; }
        sendMessage({ headers, payload }) {
          if (socketOpen)
            responses.set(headers.find(({ key }) => key === "message_id").value,
              JSON.parse(new TextDecoder().decode(payload)));
        }
        close() { socketOpen = false; }
      },
    },
  });
  const control = (type, payload) => receive(JSON.stringify({ ...context, type, payload }));
  control("start", {
    appId: "app", appSecret: "fake", botId: "bot",
    controlEvents: ["card-event"], holdIngressAck: true,
  });
  t.after(() => client.dataCache.destroy());
  const message = (id, content = '{"text":"hello"}') => ({
    sender: { sender_type: "user", sender_id: { open_id: "owner" } },
    message: {
      message_id: id, chat_id: "dm", chat_type: "p2p",
      message_type: "text", content,
    },
  });
  const deliver = (id, event, type = "im.message.receive_v1") =>
    client.handleEventData({
      headers: Object.entries({ message_id: id, sum: "1", seq: "0", type: "event" })
        .map(([key, value]) => ({ key, value })),
      payload: Buffer.from(JSON.stringify({
        schema: "2.0", header: { event_id: id, event_type: type }, event,
      })),
    });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const first = deliver("ordinary", message("ordinary"));
  await turn();
  assert.equal(responses.has("ordinary"), false);
  const frame = ipc.find(({ type }) => type === "canonical-event");
  assert.equal(frame.payload.messageId, "ordinary");

  const card = {
    operator: { open_id: "owner" }, context: { open_chat_id: "dm", open_message_id: "sent-card" },
    action: { value: { projectId: "p", decisionId: "d", version: 1, choice: "yes" } },
  };
  const heldCard = deliver("held-card", card, "card.action.trigger");
  await turn();
  assert.equal(responses.has("held-card"), false);
  control("ack", { seq: ipc.find(({ type }) => type === "card-event").seq });
  await heldCard;
  assert.equal(responses.get("held-card").code, 200);
  assert.match(Buffer.from(responses.get("held-card").data, "base64").toString(), /本次点击未执行/u);
  control("release-ingress-ack", {});
  await deliver("card", card, "card.action.trigger");
  assert.equal(responses.get("card").code, 200);
  assert.ok(ipc.some(({ type }) => type === "card-event"));
  assert.equal(responses.has("ordinary"), false);
  control("ack", { seq: frame.seq });
  await first;
  assert.equal(responses.get("ordinary").code, 200);

  await deliver("invalid", message("invalid", "{"));
  assert.equal(responses.get("invalid").code, 500);
  const timeout = deliver("timeout", message("timeout"));
  await turn();
  assert.equal(responses.has("timeout"), false);
  t.mock.timers.tick(2500);
  await timeout;
  control("ack", { seq: ipc.find((item) => item.payload.messageId === "timeout").seq });
  await turn();
  assert.equal(responses.get("timeout").code, 500);

  const retired = deliver("retired", message("retired"));
  await turn();
  control("dispose", {});
  await retired;
  assert.equal(responses.has("retired"), false);
});

test("owned WS worker returns immediate card rejection without forwarding a missing message ID", () => {
  let receive, onCard;
  const frames = [];
  runFeishuWsWorker({
    port: {
      on: (_name, listener) => { receive = listener; },
      postMessage: (frame) => frames.push(JSON.parse(frame)),
      close() {},
    },
    sdk: {
      EventDispatcher: class {
        register(handlers) {
          onCard = handlers["card.action.trigger"];
          return this;
        }
      },
      WSClient: class {
        getConnectionStatus() { return { state: "connected" }; }
        async start() {}
        close() {}
      },
    },
  });
  receive(JSON.stringify({
    ...context, type: "start",
    payload: { appId: "app", appSecret: "fake", botId: "bot", controlEvents: ["card-event"] },
  }));
  const raw = {
    event_id: "event",
    operator: { open_id: "owner" },
    context: { open_chat_id: "dm" },
    action: { value: { projectId: "p", decisionId: "d", version: 1, choice: "yes" } },
  };
  assert.match(onCard(raw).toast.content, /无法核对原卡片.*本次点击未执行/u);
  assert.ok(!frames.some((f) => f.type === "card-event"));
  raw.context.open_message_id = "original";
  assert.deepEqual(onCard(raw), {});
  assert.equal(frames.find((f) => f.type === "card-event").payload.messageId, "original");
});
for (const type of ["import", "send", "start-extra"])
  test(`worker refuses ${type} command without import/send capability`, async (t) => {
    const worker = new Worker(
      new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
      {
        workerData: { scenario: "never" },
        env: {},
        execArgv: [],
        stdout: true,
        stderr: true,
      },
    );
    t.after(() => worker.terminate());
    const reply = new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    worker.postMessage(
      JSON.stringify({
        ...context,
        type: type === "start-extra" ? "start" : type,
        payload: {
          appId: "fake",
          appSecret: "fake",
          botId: "bot",
          importPath: "PRIVATE",
        },
      }),
    );
    const frame = await reply;
    assert.equal(typeof frame, "string");
    assert.equal(Buffer.byteLength(frame) <= 1024 * 1024, true);
    const value = JSON.parse(frame);
    assert.equal(value.type, "fault");
    assert.equal(value.payload.code, "protocol_error");
    assert.equal(frame.includes("PRIVATE"), false);
  });
for (const frame of [
  { ...context, type: "start", payload: {} },
  "x".repeat(1024 * 1024 + 1),
])
  test(`worker refuses ${typeof frame} before decoding an unbounded/object frame`, async (t) => {
    const worker = new Worker(
      new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
      {
        workerData: { scenario: "never" },
        env: {},
        execArgv: [],
        stdout: true,
        stderr: true,
      },
    );
    t.after(() => worker.terminate());
    let messages = 0;
    worker.on("message", () => messages++);
    const exited = new Promise((r) => worker.once("exit", r));
    worker.postMessage(frame);
    await exited;
    assert.equal(messages, 0);
  });

test("sequence helper fails before wrap or unsafe values", async () => {
  const { nextFeishuWsSequence } = await import("../src/feishu-ws-worker.mjs");
  assert.equal(nextFeishuWsSequence(0), 1);
  assert.equal(
    nextFeishuWsSequence(Number.MAX_SAFE_INTEGER - 1),
    Number.MAX_SAFE_INTEGER,
  );
  for (const n of [-1, 1.1, Number.MAX_SAFE_INTEGER, Infinity])
    assert.throws(
      () => nextFeishuWsSequence(n),
      (e) => e.code === "sequence_exhausted",
    );
});
for (const ackKind of ["held", "duplicate", "foreign", "future"])
  test(`${ackKind} ACK cannot inflate frame/byte credit`, async (t) => {
    const worker = new Worker(
      new URL("fixtures/feishu-ws-isolated.mjs", import.meta.url),
      {
        workerData: { scenario: "credit-probe" },
        env: {},
        execArgv: [],
        stdout: true,
        stderr: true,
      },
    );
    t.after(() => worker.terminate());
    const frames = [];
    let done;
    const finished = new Promise((r) => (done = r));
    worker.on("message", (encoded) => {
      const frame = JSON.parse(encoded);
      frames.push(frame);
      if (frame.type === "health" && frame.payload.state === "connecting")
        worker.postMessage(
          JSON.stringify({
            ...context,
            type: "ack",
            payload: { seq: frame.seq },
          }),
        );
      if (frame.type === "health" && frame.payload.state === "connected") {
        const ack = {
          ...context,
          type: "ack",
          payload: { seq: ackKind === "future" ? 10000 : 1 },
        };
        if (ackKind === "foreign") ack.runId = "foreign";
        // One legitimate credit starts the producer; held then provides no further credit.
        for (let i = 0; i < (ackKind === "duplicate" ? 200 : 1); i++)
          worker.postMessage(JSON.stringify(ack));
      }
      if (frame.type === "fault") done(frame);
    });
    worker.postMessage(
      JSON.stringify({
        ...context,
        type: "start",
        payload: { appId: "fake", appSecret: "fake", botId: "bot" },
      }),
    );
    const fault = await Promise.race([
      finished,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("ACK inflated or producer stalled")),
          2000,
        ),
      ),
    ]);
    assert.equal(
      fault.payload.code,
      ["foreign", "future"].includes(ackKind) ? "protocol_error" : "overload",
    );
    assert.ok(frames.filter((f) => f.type !== "fault").length <= 129);
  });
