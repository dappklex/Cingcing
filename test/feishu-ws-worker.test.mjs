import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { runFeishuWsWorker } from "../src/feishu-ws-worker.mjs";
const context = { v: 2, runId: "r", instanceId: "i", generation: 1 };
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
