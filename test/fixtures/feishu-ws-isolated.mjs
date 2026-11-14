import { parentPort, workerData } from "node:worker_threads";
import { writeFileSync } from "node:fs";
import { runFeishuWsWorker } from "../../src/feishu-ws-worker.mjs";
const { scenario, marker } = workerData;
// Test-only shared gate, never the production IPC or credentials channel.
const gate = workerData.gate ? new Int32Array(workerData.gate) : null;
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
      v: 2,
      seq: 1,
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
        if (scenario === "changing-health" && Atomics.load(gate, 1))
          this.state = "failed";
        return {
          state: this.state,
          reconnectAttempts: 0,
          appSecret: "FAKE_SECRET_ONLY_IPC",
          url: "PRIVATE",
        };
      }
      start({ eventDispatcher }) {
        if (scenario === "never") return new Promise(() => {});
        if (scenario === "held-handshake") {
          this.o.onReconnecting(); // Second health frame proves SDK start entry.
          return new Promise((resolve) => {
            const timer = setInterval(() => {
              if (!Atomics.load(gate, 0)) return;
              clearInterval(timer);
              writeFileSync(marker, "late");
              this.state = "connected";
              this.o.onReady();
              resolve();
            }, 10);
          });
        }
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
        if (scenario === "credit-probe") {
          this.state = "connected";
          this.o.onReady();
          let triggered = false;
          parentPort.on("message", (encoded) => {
            if (JSON.parse(encoded).type === "ack" && !triggered) {
              triggered = true;
              setTimeout(() => {
                try {
                  for (let i = 0; i < 300; i++)
                    eventDispatcher.h["im.message.receive_v1"]({
                      ...raw,
                      event_id: `credit${i}`,
                    });
                } catch {}
              }, 20);
            }
          });
          return;
        }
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

        if (["drained", "health-burst-drained"].includes(scenario)) {
          let n = 0;
          parentPort.on("message", (encoded) => {
            const f = JSON.parse(encoded);
            if (f.type === "ack" && f.payload.seq >= 2 && n < 400) {
              n++;
              if (scenario === "health-burst-drained")
                for (let k = 0; k < 50; k++) this.o.onReady();
              eventDispatcher.h["im.message.receive_v1"]({
                ...raw,
                event_id: `drained${n}`,
                message: {
                  ...raw.message,
                  message_id: `drained${n}`,
                  content: JSON.stringify({ text: "x".repeat(10000) }),
                },
              });
            }
          });
          return;
        }
        if (scenario === "held-event") {
          void Promise.resolve(Atomics.waitAsync(gate, 0, 0).value)
            .then(() => {
              if (this.state !== "idle")
                eventDispatcher.h["im.message.receive_v1"](raw);
            })
            .catch(() => {});
          return;
        }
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
  let delayed = false,
    withheld = false,
    queued = [];
  const port = [
    "refresh-late",
    "refresh-withheld",
    "refresh-stale",
    "refresh-foreign",
    "refresh-forged",
  ].includes(scenario)
    ? {
        on: (...args) => parentPort.on(...args),
        close: () => parentPort.close(),
        postMessage: (encoded) => {
          if (withheld) return;
          const f = JSON.parse(encoded);
          if (f.type === "health" && f.payload.requestId) {
            if (scenario === "refresh-withheld") {
              withheld = true;
              return;
            }
            if (scenario === "refresh-stale") f.generation--;
            if (scenario === "refresh-foreign") f.runId = "foreign";
            if (scenario === "refresh-forged")
              f.payload.requestId = "unknown-request";
            encoded = JSON.stringify(f);
            if (scenario === "refresh-late" && !delayed) {
              delayed = true;
              setTimeout(() => {
                const frames = queued;
                queued = [];
                delayed = false;
                for (const frame of frames) parentPort.postMessage(frame);
              }, 80);
            }
          }
          if (delayed) queued.push(encoded);
          else parentPort.postMessage(encoded);
        },
      }
    : parentPort;
  runFeishuWsWorker({ port, sdk });
}
