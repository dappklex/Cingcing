// Child-process driver for the real paired entries (test/claude-paired-
// fallback-entry.test.mjs). argv: <entry> <role> <stage>.
//
// The Feishu SDK stand-in's controller and a host stand-in are installed before
// the entry is imported; the parent then drives everything over IPC, each
// request carrying an id that its reply carries back:
//   {id, type:"activate", options?} -> {type:"activated"} | {type:"refused", error}
//   {id, type:"emit", appId, event} -> {type:"emitted", status?}   (status: candidate role only)
//   {id, type:"fail-next-sends", n} / {id, type:"context", projectIds}
//   {id, type:"deactivate"} -> {type:"stopped"}
// The "fallback" role activates the entry exactly as the installed loader
// would, with no options at all: the SDK it composes is the bundled stand-in,
// the Orca adapter is the real one over ORCA_CLI_COMMAND, the context service
// is the real sidecar worker. Effects are observed by the parent through the
// fixture CLI's and the stand-in's logs and through the two ledgers.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [entry, role, stage] = process.argv.slice(2);
const root = fileURLToPath(new URL("../../", import.meta.url));
const post = (message) => {
  if (process.connected) process.send(message);
};
const secrets = new Map(
  Object.entries(
    JSON.parse(readFileSync(join(stage, "host-secrets.json"), "utf8")),
  ),
);
const handlers = new Map(),
  dispatchers = new Map(),
  settled = new Map();
// The receipt ids are unique per worker process: the product compares a new
// receipt against every delivery of the endpoint, and a second generation
// reusing the first one's "om_out_1" is a real conflict (uncertain).
const outboundPrefix = "om_out_" + process.pid + "_";
let failSends = 0,
  outbound = 0,
  plugin,
  mod;
const controller = {
  connected(appId, dispatcher) {
    dispatchers.set(appId, dispatcher);
    post({ type: "connected", appId });
  },
  disconnected(appId) {
    dispatchers.delete(appId);
  },
  async create(data) {
    appendFileSync(join(stage, "outbound.jsonl"), JSON.stringify(data) + "\n");
    if (failSends > 0) {
      failSends--;
      throw new Error("fixture: send outcome unknown");
    }
    return { code: 0, data: { message_id: outboundPrefix + ++outbound } };
  },
};
globalThis.__cingcingLarkSdk__ = controller;
// A failed Claude turn surfaces an unhandled rejection in the product
// (managed-claude-routing.mjs); Node's default would terminate this worker.
// The parent records it instead, as a host would see a crashed worker.
process.on("unhandledRejection", (reason) =>
  post({
    type: "unhandledRejection",
    code: reason?.code ?? null,
    message: String(reason?.message ?? reason),
  }),
);
const host = {
  host: {
    has: () => true,
    async call(name, params) {
      if (name === "secrets.get") return { value: secrets.get(params.key) ?? null };
      if (name === "secrets.set") {
        secrets.set(params.key, params.value);
        return { ok: true };
      }
      return {};
    },
  },
  panels: {
    handle(name, fn) {
      handlers.set(name, fn);
      return { dispose() {} };
    },
    post() {},
  },
  commands: {
    register(name, fn) {
      handlers.set(name, fn);
      return { dispose() {} };
    },
  },
  events: {
    on() {
      return { dispose() {} };
    },
  },
};
const commands = {
  async activate({ options }) {
    mod = await import(pathToFileURL(entry).href);
    if (role === "candidate") {
      const { FeishuConnection } = await import(
        pathToFileURL(join(root, "src", "feishu.mjs")).href
      );
      const sdk = await import("./lark-sdk-stand-in.mjs");
      plugin = await mod.activatePlugin(host, {
        ...options,
        connectionFactory: (config) =>
          new FeishuConnection({
            ...config,
            sdk,
            onMessage(event, context) {
              const result = config.onMessage(event, context);
              settled.set(config.appId, Promise.resolve(result));
              return result;
            },
          }),
      });
    } else {
      // The installed loader awaits the entry's own activation; the legacy
      // plugin it composes is not handed back.
      await mod.default(host);
    }
    return { type: "activated", pid: process.pid };
  },
  async emit({ appId, event }) {
    const handler = dispatchers.get(appId)?.handlers?.["im.message.receive_v1"];
    if (!handler) throw new Error("no dispatcher for " + appId);
    settled.delete(appId);
    // The SDK's registered handler acknowledges synchronously; the connection
    // owns the ingress promise. Only the candidate role can see its result.
    handler(event);
    if (role !== "candidate") return { type: "emitted", status: null };
    // The connection dispatches to the runtime on a microtask of its own.
    for (let i = 0; !settled.has(appId) && i < 1000; i++)
      await new Promise((resolve) => setImmediate(resolve));
    const result = await settled.get(appId);
    return { type: "emitted", status: result?.status ?? null };
  },
  async "fail-next-sends"({ n }) {
    failSends = n;
    return { type: "armed", n };
  },
  async context({ projectIds }) {
    await handlers.get("context-service")({
      nodeExecutable: process.execPath,
      projectIds,
    });
    return {
      type: "context",
      pid: process.pid,
      contextPid: plugin.runtime.contextJournal?.service?.pid ?? null,
      status: plugin.store.snapshot().contextService?.status ?? null,
    };
  },
  async deactivate() {
    if (role === "candidate") await plugin.close();
    else await mod.deactivate();
    return { type: "stopped" };
  },
};
process.on("message", async (message) => {
  const { id, type } = message;
  const reply = await commands[type](message).then(
    (result) => ({ id, ...result }),
    (error) => ({
      id,
      type: type === "activate" ? "refused" : "error",
      error: String(error?.message ?? error),
    }),
  );
  post(reply);
  if (reply.type === "stopped" || reply.type === "refused") {
    // Let the worker exit as an installed worker would after its plugin closed.
    process.disconnect();
  }
});
