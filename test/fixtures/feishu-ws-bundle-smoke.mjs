// Fixed offline packaging fixture; trusted test workerData only, not IPC imports.
import { parentPort, workerData } from "node:worker_threads";
import { syncBuiltinESMExports } from "node:module";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
const gate = new Int32Array(workerData.gate);
const deny = () => {
  Atomics.add(gate, 6, 1);
  throw Error("offline bundle attempted network");
};
http.request = deny;
https.request = deny;
net.Socket.prototype.connect = deny;
tls.connect = deny;
syncBuiltinESMExports();
// Dynamic import leaves the real entry's direct-run guard false: argv[1] is
// THIS fixture. Import must not construct/start a real SDK WS client.
const { runFeishuWsWorker } = await import(workerData.bundleUrl);
parentPort.on("message", (encoded) => {
  const f = JSON.parse(encoded);
  if (f.type === "start") Atomics.add(gate, 0, 1);
  if (f.type === "ack" && f.payload.seq === Atomics.load(gate, 2)) {
    Atomics.add(gate, 1, 1);
    Atomics.notify(gate, 1);
  }
});
const sdk = {
  EventDispatcher: class {
    register(handlers) {
      this.handlers = handlers;
      return this;
    }
  },
  WSClient: class {
    constructor(options) {
      Atomics.add(gate, 5, 1);
      this.options = options;
      this.state = "connecting";
    }
    getConnectionStatus() {
      return {
        state: this.state,
        reconnectAttempts: 0,
        lastConnectTime: 1,
        nextConnectTime: null,
      };
    }
    start({ eventDispatcher }) {
      this.state = "connected";
      this.options.onReady();
      eventDispatcher.handlers["im.message.receive_v1"]({
        event_id: "fake-bundle-event",
        sender: {
          sender_type: "user",
          sender_id: { open_id: "fake-owner", user_id: null },
        },
        message: {
          message_id: "fake-message",
          chat_id: "fake-chat",
          chat_type: "p2p",
          message_type: "text",
          content: '{"text":"OFFLINE_BUNDLE_ONLY"}',
        },
      });
    }
    close() {
      this.state = "idle";
    }
  },
};
runFeishuWsWorker({ port: parentPort, sdk });
