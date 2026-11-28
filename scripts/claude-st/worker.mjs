// One ST worker generation. It loads the normal packaged entry (main.mjs from
// the ordinary build) exactly as Orca's default export does, but in an isolated
// HOME / state directory, with a stub Orca host, a stub terminal transport and
// a Feishu stand-in. Everything it handles is synthetic; nothing reaches Feishu,
// the live model gateway or the real Orca host. Controlled over IPC by run.mjs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FeishuConnection } from "../../src/feishu.mjs";

const entry = process.env.CINGCING_ST_ENTRY;
const stateDirectory = process.env.CINGCING_ST_STATE_DIR;
const root = process.env.CINGCING_ST_ROOT;
const generation = process.env.CINGCING_ST_GENERATION;
if (!entry || !stateDirectory || !root || !process.env.HOME || !/^[a-z0-9_-]{1,64}$/.test(generation ?? ""))
  throw new Error("The ST supervisor must start this worker");
// Refuse anything but the supervisor's isolated site: the state directory
// must be the HOME-derived default of an isolated HOME inside the marked site
// root, so the real user's state directory can never be opened by mistake.
if (
  join(process.env.HOME, ".local", "share", "cingcing") !== stateDirectory ||
  !stateDirectory.startsWith(root + "/")
)
  throw new Error("ST state directory must be the isolated HOME's default inside the site");
const marker = JSON.parse(readFileSync(join(root, "site.json"), "utf8"));
if (marker.tool !== "scripts/claude-st/run.mjs" || marker.synthetic !== true)
  throw new Error("ST site marker missing");

// The route is composed from the state-directory selection file the supervisor
// wrote, the way the normal package enables it (readClaudeRoutingSelection).
const { activatePlugin } = await import(pathToFileURL(entry).href);

export const ids = Object.freeze({
  project: "st-project",
  owner: "st_owner",
  app: "st_app",
  chat: "oc_st_dm",
  other: "st-other",
  otherOwner: "st_other_owner",
  otherApp: "st_other_app",
  otherChat: "oc_st_other",
  live: "st-live",
});

const observed = new Map(),
  handlers = new Map(),
  outbound = [],
  terminal = [];
let sent = 0,
  failSends = 0,
  instance;

// Feishu stand-in: the real FeishuConnection and ingress parser over a fake
// SDK. WS "connects" immediately; REST create records every attempt and only
// answers with a message_id when the attempt is not armed to fail. Receipts
// are unique across generations like real Feishu message ids: the product's
// outbox refuses a known (endpoint, external id) as receipt_conflict.
const lifecycle = [];
const trace = (event, appId, extra) => lifecycle.push({ at: Date.now(), event, appId, ...extra });
const sdk = {
  AppType: { SelfBuild: 0 },
  Client: class {
    constructor({ appId }) {
      this.appId = appId;
    }
    request = async () => {
      trace("bot-info", this.appId);
      return { code: 0, bot: { open_id: "ou_bot_" + this.appId } };
    };
    im = {
      message: {
        create: async (request) => {
          outbound.push({ ...request, appId: this.appId, at: Date.now() });
          if (failSends > 0) {
            failSends--;
            trace("create-failed", this.appId);
            throw new Error("ST stand-in: send outcome unknown");
          }
          trace("create-sent", this.appId);
          return { code: 0, data: { message_id: `om_out_${generation}_${++sent}` } };
        },
      },
    };
  },
  EventDispatcher: class {
    register(map) {
      this.handlers = map;
      return this;
    }
  },
  WSClient: class {
    constructor(options) {
      this.options = options;
    }
    async start({ eventDispatcher }) {
      trace("ws-start", this.options.appId);
      handlers.set(this.options.appId, eventDispatcher.handlers);
      this.options.onReady();
    }
    close() {
      trace("ws-close", this.options.appId);
    }
  },
};
const dispose = () => ({ dispose() {} });
// The stub answers the two synthetic Feishu app secrets and, only while the
// supervisor has restored it, one synthetic live credential under its exact
// project-bound reference. Every key the product asks for is remembered by
// name; a value is never reported back.
const secretAsks = [];
let liveCredential = null;
const host = {
  host: {
    has: () => true,
    call: async (name, input) => {
      if (name !== "secrets.get" || typeof input?.key !== "string") return {};
      secretAsks.push(input.key);
      if (["app:" + ids.project, "app:" + ids.other, "app:" + ids.live].includes(input.key))
        return { value: "st-synthetic-only" };
      if (liveCredential && input.key === liveCredential.ref) return { value: liveCredential.value };
      return {};
    },
  },
  panels: { handle: dispose, post() {} },
  commands: { register: dispose },
  events: { on: dispose },
};
const options = {
  stateDirectory,
  orca: {
    // Ordinary terminal delivery for projects outside the selection. A caller
    // supplying this transport keeps the native (real Orca CLI) path off.
    send: async (p, text) => {
      terminal.push({ terminal: p.terminalHandle, text });
      return { status: "input_accepted" };
    },
  },
  connectionFactory: (config) => {
    trace("factory", config.appId);
    return new FeishuConnection({
      ...config,
      sdk,
      onMessage: (event, context) =>
        observed.set(config.appId, config.onMessage(event, context)).get(config.appId),
    });
  },
};

const methods = {
  // Non-secret process facts for the evidence record.
  facts: () => ({
    pid: process.pid,
    home: process.env.HOME,
    path: process.env.PATH,
    tmpdir: process.env.TMPDIR,
    entry,
    stateDirectory,
    node: process.version,
  }),
  async activate() {
    instance = await activatePlugin(host, options);
    await instance.recovery;
    return { pid: process.pid };
  },
  // One synthetic Feishu event through the registered SDK handler. The result
  // is the protocol disposition the ingress callback returns to Feishu; the
  // route answers it only once the claimed turn has settled.
  async receive({ messageId, text, app = ids.app, actor = ids.owner, chat = ids.chat, eventId = "evt_" + messageId }) {
    observed.delete(app);
    const handler = handlers.get(app)?.["im.message.receive_v1"];
    if (!handler) throw new Error("No ingress handler for " + app);
    handler(
      {
        event_id: eventId,
        app_id: app,
        sender: { sender_type: "user", sender_id: { open_id: actor } },
        message: {
          message_id: messageId,
          chat_id: chat,
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text }),
        },
      },
      {},
    );
    await Promise.resolve();
    const settled = observed.get(app);
    if (!settled) throw new Error("The ingress parser did not accept " + messageId);
    return settled;
  },
  outbound: () =>
    outbound.map(({ appId, params, data, at }) => ({
      appId,
      receiveIdType: params.receive_id_type,
      receiveId: data.receive_id,
      text: JSON.parse(data.content).text,
      at,
    })),
  terminal: () => terminal.map((t) => ({ ...t })),
  // Key names the product asked the host for so far (never a value).
  secretAsks: () => [...secretAsks],
  // The supervisor restores or withdraws the synthetic live credential. The
  // value stays in this process's memory and is never echoed back.
  restoreCredential({ ref, value }) {
    if (typeof ref !== "string" || !/^claude:[^:]+:[^:]+$/.test(ref) || typeof value !== "string" || !value)
      throw new Error("restoreCredential needs a claude:<project>:<profile> reference and a synthetic value");
    liveCredential = { ref, value };
    return { ref };
  },
  withdrawCredential() {
    liveCredential = null;
    return true;
  },
  armSendFailure({ count = 1 }) {
    failSends += count;
    return failSends;
  },
  setProjectStatus({ id, status }) {
    instance.store.transact((s) => {
      s.projects.find((p) => p.id === id).status = status;
    });
    return status;
  },
  projects: () =>
    instance.store.snapshot().projects.map((p) => ({
      id: p.id,
      status: p.status,
      connectionStatus: p.connectionStatus,
    })),
  // Component health as the product records it (transport generation, ingress
  // and egress diagnostics); non-secret.
  health: () =>
    instance.store
      .snapshot()
      .projects.map((p) => ({ id: p.id, connectionStatus: p.connectionStatus, componentHealth: p.componentHealth ?? null })),
  // Connection lifecycle of this generation (factory, WS start/close, REST).
  lifecycle: () => lifecycle.map((e) => ({ ...e })),
  async close() {
    await instance?.close();
    instance = null;
    return true;
  },
};

process.on("message", async (m) => {
  if (m?.kind !== "req") return;
  try {
    const result = await methods[m.method](m.params ?? {});
    if (process.connected) process.send({ kind: "res", id: m.id, ok: true, result });
  } catch (error) {
    if (process.connected)
      process.send({
        kind: "res",
        id: m.id,
        ok: false,
        error: { message: String(error?.message ?? error), code: error?.code ?? null },
      });
  }
});
process.on("disconnect", () => {
  void methods.close().finally(() => process.exit(0));
});
