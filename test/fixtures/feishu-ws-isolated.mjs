import { parentPort, workerData } from "node:worker_threads";
import { writeFileSync } from "node:fs";
import { runFeishuWsWorker } from "../../src/feishu-ws-worker.mjs";
const { scenario, marker } = workerData;
if (scenario === "async-worker-error") throw Error("PRIVATE");
if (scenario === "async-worker-exit") parentPort.close();
// Test-only shared gate, never the production IPC or credentials channel.
const gate = workerData.gate ? new Int32Array(workerData.gate) : null;
const eventSequences = new Set();
if (gate?.length >= 16) {
  Atomics.store(gate, 10, 1);
  const beat = setInterval(() => Atomics.add(gate, 11, 1), 5);
  beat.unref();
}
if (gate?.length >= 16)
  parentPort.on("message", (encoded) => {
    const f = JSON.parse(encoded);
    if (f.type === "start") Atomics.add(gate, 5, 1);
    if (f.type === "ack") {
      Atomics.add(gate, 2, 1);
      Atomics.store(gate, 7, f.payload.seq);
      if (eventSequences.delete(f.payload.seq)) Atomics.add(gate, 4, 1);
    }
  });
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
    "async-forged-queued",
    "control-foreign-generation",
    "control-invalid-form",
    "control-not-selected",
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
    if (scenario === "async-forged-queued") {
      frame.type = "health";
      frame.payload = {
        state: "connecting",
        reconnectAttempts: 0,
        lastConnectTime: null,
        nextConnectTime: null,
        lastCanonicalEventAt: null,
        observedAt: 1,
        requestId: null,
      };
      parentPort.postMessage(JSON.stringify(frame));
      frame.seq = 2;
      frame.payload.requestId = "unknown-request";
      parentPort.postMessage(JSON.stringify(frame));
      return;
    }
    if (scenario.startsWith("control-")) {
      frame.type = "card-event";
      frame.payload = {
        eventId: "card", actorId: "owner", chatId: "chat", messageId: "message",
        value: { projectId: "p", decisionId: "decision", version: 1 },
        formValue: scenario === "control-invalid-form" ? { answer_0: "a".repeat(4001) } : {},
      };
      if (scenario === "control-foreign-generation") frame.generation--;
    }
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
        if (scenario === "scheduled-stall" && this.retryStarted) {
          return { state: "connecting", lastConnectTime: this.retryStarted, nextConnectTime: Date.now() + 375.25 };
        }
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
        if (scenario === "async-nonfatal") this.o.logger.error("PRIVATE");
        if (scenario === "async-stdout") {
          process.stdout.write("x".repeat(65537));
          return new Promise(() => {});
        }
        if (scenario === "scheduled-stall") {
          this.retryStarted = Date.now();
          this.o.onReconnecting();
          setInterval(() => this.o.onReconnecting(), 35).unref();
          return new Promise(() => {});
        }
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
        if (["control-parity", "control-overload", "control-pre-ready", "control-pre-ready-overload"].includes(scenario)) {
          const originalPost = parentPort.postMessage.bind(parentPort);
          parentPort.postMessage = (encoded) => {
            const frame = JSON.parse(encoded);
            if (["canonical-event", "card-event", "comment-event"].includes(frame.type))
              eventSequences.add(frame.seq);
            originalPost(encoded);
          };
          const emit = () => {
            const card = {
              event_id: "card-event-1",
              operator: { open_id: "owner" },
              context: { open_chat_id: "card-chat", open_message_id: "card-message" },
              action: {
                value: { projectId: "project", decisionId: "decision", version: 3 },
                form_value: { answer_0: "original multiline\nanswer", choice_1: "2" },
              },
            };
            const comment = {
              event_id: "comment-event-1",
              comment_id: "comment-1",
              reply_id: "reply-1",
              notice_meta: {
                from_user_id: { open_id: "owner" },
                file_token: "doc-token",
                file_type: "docx",
                is_mentioned: true,
              },
            };
            try {
              const ack = eventDispatcher.h["card.action.trigger"]?.(card);
              Atomics.store(gate, 12, JSON.stringify(ack) === "{}" ? 1 : -1);
              eventDispatcher.h["drive.notice.comment_add_v1"]?.(comment);
              eventDispatcher.h["im.message.receive_v1"](raw);
              if (scenario.endsWith("overload"))
                for (let i = 3; i < 129; i++) {
                  if (i % 2 === 0)
                    eventDispatcher.h["card.action.trigger"]({
                      ...card, event_id: `bounded-card-${i}`,
                    });
                  else eventDispatcher.h["drive.notice.comment_add_v1"]({
                    ...comment, event_id: `bounded-doc-${i}`,
                  });
                }
            } catch {
              // The actual worker emitted its reserved fatal overload frame.
            }
          };
          if (scenario.startsWith("control-pre-ready")) emit();
          else parentPort.on("message", function afterReady(encoded) {
            const ackFrame = JSON.parse(encoded);
            if (ackFrame.type !== "ack" || ackFrame.payload.seq < 2) return;
            parentPort.off("message", afterReady);
            emit();
          });
          this.state = "connected";
          this.o.onReady();
          return;
        }
        if (
          [
            "async-count",
            "async-count-plus",
            "async-bytes",
            "async-bytes-plus",
          ].includes(scenario)
        ) {
          this.state = "connected";
          this.o.onReady();
          let sent = false;
          parentPort.on("message", (encoded) => {
            const f = JSON.parse(encoded);
            if (f.type !== "ack" || f.payload.seq < 2 || sent) return;
            sent = true;
            const count = scenario.startsWith("async-count")
              ? scenario.endsWith("plus")
                ? 129
                : 128
              : 3;
            try {
              for (let i = 0; i < count; i++)
                eventDispatcher.h["im.message.receive_v1"]({
                  ...raw,
                  event_id: `bounded${i}`,
                  message: { ...raw.message, message_id: `bounded${i}` },
                });
            } catch {
              // The worker emitted its reserved overload frame. Keep this
              // quota probe separate from the explicit Worker-error scenario.
            }
          });
          return;
        }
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
        if (scenario === "async-early")
          eventDispatcher.h["im.message.receive_v1"](raw);
        this.state = "connected";
        this.o.onReady();
        if (scenario === "async-early") return;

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
  let byteFrames = [];
  const observedPort =
    gate?.length >= 16
      ? {
          on: (...args) => port.on(...args),
          close: () => port.close(),
          postMessage(encoded) {
            const f = JSON.parse(encoded);
            if (f.type === "canonical-event") {
              eventSequences.add(f.seq);
              Atomics.store(gate, 3, f.seq);
              Atomics.add(gate, 6, 1);
            }
            if (
              ["async-bytes", "async-bytes-plus"].includes(scenario) &&
              f.type === "canonical-event"
            ) {
              byteFrames.push(encoded);
              if (byteFrames.length === 3) {
                const third = Buffer.byteLength(byteFrames[2]),
                  max = 1024 * 1024;
                port.postMessage(byteFrames[0].padEnd(max, " "));
                port.postMessage(
                  byteFrames[1].padEnd(
                    max - third + (scenario.endsWith("plus") ? 1 : 0),
                    " ",
                  ),
                );
                port.postMessage(byteFrames[2]);
                byteFrames = [];
              }
              return;
            }
            if (scenario === "async-future" && f.type === "canonical-event") {
              f.seq++;
              encoded = JSON.stringify(f);
            }
            if (scenario === "async-host-only-fault" && f.type === "health") {
              f.type = "fault";
              f.payload = { code: "callback_timeout" };
              encoded = JSON.stringify(f);
            }
            port.postMessage(encoded);
          },
        }
      : port;
  runFeishuWsWorker({ port: observedPort, sdk });
}
