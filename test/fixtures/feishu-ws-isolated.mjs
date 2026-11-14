import { parentPort, workerData } from "node:worker_threads";
import { writeFileSync } from "node:fs";
import { runFeishuWsWorker } from "../../src/feishu-ws-worker.mjs";
const { scenario, marker } = workerData;
if (
  [
    "foreign",
    "stale",
    "oversized",
    "unknown",
    "object-frame",
    "deep",
    "credential-reply",
    "fake-disposed",
  ].includes(scenario)
) {
  parentPort.once("message", (encoded) => {
    const f = JSON.parse(encoded);
    const frame = {
      v: 1,
      runId: f.runId,
      instanceId: f.instanceId,
      generation: f.generation,
      type: "canonical-event",
      payload: {},
    };
    if (scenario === "foreign") frame.instanceId = "foreign";
    if (scenario === "stale") frame.generation--;
    if (scenario === "unknown") frame.type = "import";
    if (scenario === "credential-reply") {
      frame.type = "health";
      frame.payload = { state: "connected", appSecret: "FAKE_SECRET_ONLY_IPC" };
    }
    if (scenario === "fake-disposed") {
      frame.type = "disposed";
      frame.payload = { state: "disposed" };
    }
    if (scenario === "deep") {
      let deep = {};
      for (let i = 0; i < 30; i++) deep = { deep };
      frame.payload = deep;
    }
    parentPort.postMessage(
      scenario === "object-frame"
        ? frame
        : scenario === "oversized"
          ? "x".repeat(1024 * 1024 + 1)
          : JSON.stringify(frame),
    );
  });
} else {
  const sdk = {
    EventDispatcher: class {
      register(h) {
        this.h = h;
        return this;
      }
    },
    WSClient: class {
      constructor(o) {
        this.o = o;
        this.state = "connecting";
      }
      getConnectionStatus() {
        return {
          state: this.state,
          reconnectAttempts: 0,
          appSecret: "FAKE_SECRET_ONLY_IPC",
          url: "PRIVATE",
        };
      }
      start({ eventDispatcher }) {
        if (scenario === "never") return new Promise(() => {});
        if (scenario === "delayed")
          return new Promise((resolve) =>
            setTimeout(() => {
              writeFileSync(marker, "late");
              this.state = "connected";
              this.o.onReady();
              resolve();
            }, 150),
          );
        if (scenario === "sdk-failure") {
          this.o.logger.error("PRIVATE", "FAKE_SECRET_ONLY_IPC");
          this.state = "failed";
          this.o.onError(new Error("PRIVATE"));
          return;
        }
        const raw = {
          event_id: "e",
          sender: { sender_type: "user", sender_id: { open_id: "owner" } },
          message: {
            message_id: "m",
            chat_id: "c",
            chat_type: "p2p",
            message_type: "text",
            content: '{"text":"synthetic"}',
          },
        };
        if (["burst", "byte-burst"].includes(scenario)) {
          if (scenario === "byte-burst")
            raw.message.content = JSON.stringify({ text: "x".repeat(40000) });
          for (let i = 0; i < (scenario === "byte-burst" ? 40 : 300); i++)
            eventDispatcher.h["im.message.receive_v1"]({
              ...raw,
              event_id: `e${i}`,
              message: { ...raw.message, message_id: `m${i}` },
            });
          return;
        }
        this.state = "connected";
        this.o.onReady();
        this.eventTimer = setTimeout(
          () => eventDispatcher.h["im.message.receive_v1"](raw),
          1,
        );
      }
      close() {
        clearTimeout(this.eventTimer);
        this.state = "idle";
      }
    },
  };
  runFeishuWsWorker({ port: parentPort, sdk });
}
