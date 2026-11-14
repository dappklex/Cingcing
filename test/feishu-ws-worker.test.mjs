import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
const context = { v: 1, runId: "r", instanceId: "i", generation: 1 };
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
