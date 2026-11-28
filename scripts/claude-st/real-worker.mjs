// One generation of the real-entry supervisor (scripts/claude-st/real.mjs).
// It loads the normal packaged entry (main.mjs of the ordinary build) exactly
// as Orca's default export does, in an isolated HOME / state directory / Orca
// profile, with a stub Orca host (terminal transport, panels, commands) and
// the product's own Feishu connection: the SDK bundled in the package, a real
// long connection and real REST sends for the test application. The host's
// secrets.get is answered from the secrets file the supervisor names (never
// from the real Orca profile or ~/.claude): a value lives in this process's
// memory only and is redacted from everything the process prints. In offline
// mode (--self-check) the SDK is the ST stand-in and the supervisor injects
// synthetic events, so nothing is opened. Controlled over IPC by real.mjs.
import { lstatSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const entry = process.env.CINGCING_ST_ENTRY;
const stateDirectory = process.env.CINGCING_ST_STATE_DIR;
const root = process.env.CINGCING_ST_ROOT;
const generation = process.env.CINGCING_ST_GENERATION;
const projectId = process.env.CINGCING_ST_REAL_PROJECT;
const profileId = process.env.CINGCING_ST_REAL_PROFILE;
const secretsFile = process.env.CINGCING_ST_REAL_SECRETS ?? null;
const offline = process.env.CINGCING_ST_REAL_OFFLINE === "1";
const identity = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
if (
  !entry ||
  !stateDirectory ||
  !root ||
  !process.env.HOME ||
  !/^[a-z0-9_-]{1,64}$/.test(generation ?? "")
)
  throw new Error("The real-entry supervisor must start this worker");
if (!identity.test(projectId ?? "") || !identity.test(profileId ?? ""))
  throw new Error("The real-entry supervisor must name the project and the profile");
// Refuse anything but the supervisor's isolated site: the state directory must
// be the HOME-derived default of an isolated HOME inside the marked site root,
// never the real user's home, so production can never be opened by mistake.
if (
  join(process.env.HOME, ".local", "share", "cingcing") !== stateDirectory ||
  !stateDirectory.startsWith(root + "/")
)
  throw new Error("ST state directory must be the isolated HOME's default inside the site");
if (process.env.HOME === userInfo().homedir)
  throw new Error("ST worker refuses to run under the real HOME");
const marker = JSON.parse(readFileSync(join(root, "site.json"), "utf8"));
if (marker.tool !== "scripts/claude-st/real.mjs" || marker.offline !== offline)
  throw new Error("ST site marker missing, or made for another mode");

// The secrets file: owner-readable only, a regular file, read once here. Only
// the two values the product may ask for are kept, and both are redacted from
// the output below. The file is never echoed, copied or written.
const credentialRef = `claude:${projectId}:${profileId}`;
const secrets = { app: null, claude: null };
if (secretsFile) {
  const st = lstatSync(secretsFile);
  if (!st.isFile()) throw new Error("secrets file must be a regular file, not a symlink");
  if (st.mode & 0o077)
    throw new Error("secrets file must be readable by its owner only (chmod 600)");
  if (st.size > 65536) throw new Error("secrets file is too large");
  const parsed = JSON.parse(readFileSync(secretsFile, "utf8"));
  for (const [field, name] of [
    ["appSecret", "app"],
    ["glmCredential", "claude"],
  ]) {
    if (typeof parsed?.[field] !== "string" || !parsed[field])
      throw new Error("secrets file lacks " + field);
    secrets[name] = parsed[field];
  }
}
const redact = (text) =>
  [secrets.app, secrets.claude].reduce(
    (t, v) => (v ? t.split(v).join("[redacted]") : t),
    String(text),
  );
const scrub = (a) =>
  a instanceof Error
    ? Object.assign(new Error(redact(a.message)), { code: a.code ?? null, stack: redact(a.stack ?? "") })
    : typeof a === "string"
      ? redact(a)
      : a;
for (const level of ["log", "info", "warn", "error"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => original(...args.map(scrub));
}

const { activatePlugin } = await import(pathToFileURL(entry).href);

// Offline only: the Feishu stand-in of the ST (the real FeishuConnection over
// a fake SDK). WS "connects" immediately; REST create is recorded, never sent.
let sdk = null,
  FeishuConnection = null;
const observed = new Map(),
  handlers = new Map(),
  outbound = [],
  terminal = [],
  lifecycle = [];
let sent = 0,
  instance;
if (offline) {
  ({ FeishuConnection } = await import("../../src/feishu.mjs"));
  const trace = (event, appId, extra) => lifecycle.push({ at: Date.now(), event, appId, ...extra });
  sdk = {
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
}
const dispose = () => ({ dispose() {} });
// The stub answers exactly two keys: the project's Feishu app secret and the
// project-bound live Claude credential. Offline without a secrets file the app
// secret is a synthetic value and the credential is absent. Every key the
// product asks for is remembered by name; a value is never reported back.
const secretAsks = [];
const host = {
  host: {
    has: () => true,
    call: async (name, input) => {
      if (name !== "secrets.get" || typeof input?.key !== "string") return {};
      secretAsks.push(input.key);
      if (input.key === `app:${projectId}`)
        return secrets.app
          ? { value: secrets.app }
          : offline
            ? { value: "st-synthetic-only" }
            : {};
      if (input.key === credentialRef && secrets.claude) return { value: secrets.claude };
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
    // Ordinary terminal delivery for sources outside the route. A caller
    // supplying this transport keeps the native (real Orca CLI) path off.
    send: async (p, text) => {
      terminal.push({ terminal: p.terminalHandle, text });
      return { status: "input_accepted" };
    },
  },
  // Offline: the stand-in connection. Live: no factory, so the product
  // composes its own default `new FeishuConnection(config)` with the SDK from
  // its bundle, exactly as the installed package does.
  ...(offline
    ? {
        connectionFactory: (config) => {
          lifecycle.push({ at: Date.now(), event: "factory", appId: config.appId });
          return new FeishuConnection({
            ...config,
            sdk,
            onMessage: (event, context) =>
              observed.set(config.appId, config.onMessage(event, context)).get(config.appId),
          });
        },
      }
    : {}),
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
    offline,
    secretsFile,
    secretsPresent: { app: Boolean(secrets.app), claude: Boolean(secrets.claude) },
  }),
  async activate() {
    instance = await activatePlugin(host, options);
    await instance.recovery;
    return { pid: process.pid };
  },
  // Offline only: one synthetic Feishu event through the registered handler.
  async receive({ messageId, text, app, actor, chat, eventId = "evt_" + messageId }) {
    if (!offline) throw new Error("receive is offline only");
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
  projects: () =>
    instance.store.snapshot().projects.map((p) => ({
      id: p.id,
      status: p.status,
      connectionStatus: p.connectionStatus,
      transport: p.componentHealth?.transport?.state ?? null,
      fault: p.componentHealth?.transport?.fault ?? null,
      ingress: p.componentHealth?.ingress?.diagnostics?.counters?.message ?? null,
    })),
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
        error: { message: redact(String(error?.message ?? error)), code: error?.code ?? null },
      });
  }
});
process.on("disconnect", () => {
  void methods.close().finally(() => process.exit(0));
});
