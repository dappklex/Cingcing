// Review fixture: a plugin worker that starts one Claude private-chat turn
// through the normal activatePlugin entry, keeps it in flight at the model and
// then waits to be SIGKILLed, so no graceful close ever runs.
// argv: <stateDirectory> <modelEndpoint>. Prints one JSON line {openPid} once
// the question is on the wire.
import { pathToFileURL } from "node:url";
import { FeishuConnection } from "../../src/feishu.mjs";

const { activatePlugin } = await import(
  process.env.CINGCING_CLAUDE_TEST_ENTRY
    ? pathToFileURL(process.env.CINGCING_CLAUDE_TEST_ENTRY).href
    : new URL("../../src/main.mjs", import.meta.url).href,
);
const [dir, endpoint] = process.argv.slice(2);
const executable = process.env.CINGCING_CLAUDE_TEST_EXECUTABLE;
const handlers = new Map();
const sdk = {
  AppType: { SelfBuild: 0 },
  Client: class {
    constructor({ appId }) {
      this.appId = appId;
    }
    request = async () => ({ code: 0, bot: { open_id: "ou_bot_" + this.appId } });
    im = {
      message: {
        create: async () => ({ code: 0, data: { message_id: "om_never" } }),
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
      handlers.set(this.options.appId, eventDispatcher.handlers);
      this.options.onReady();
    }
    close() {}
  },
};
const dispose = () => ({ dispose() {} });
const host = {
  host: {
    has: () => true,
    call: async (name, input) =>
      name === "secrets.get" && input.key === "app:p" ? { value: "fixture-local-only" } : {},
  },
  panels: { handle: dispose, post() {} },
  commands: { register: dispose },
  events: { on: dispose },
};
let openPid = null,
  frame = false;
const instance = await activatePlugin(host, {
  stateDirectory: dir,
  orca: { send: async () => ({ status: "input_accepted" }) },
  connectionFactory: (config) =>
    new FeishuConnection({ ...config, sdk, onMessage: (event, context) => config.onMessage(event, context) }),
  claudeRouting: {
    projects: [{ projectId: "p", ownerId: "ou_owner", appId: "cli_fixture" }],
    profile: {
      id: "claude-loopback",
      provider: "claude",
      mode: "fixture",
      executable,
      model: "claude-sonnet-4-6",
      contractVersion: "claude-dm-v1",
      contract: "You answer the project owner's current Feishu message using only this conversation.",
      endpoint,
    },
    observe(record) {
      if (record.kind === "open") openPid = record.pid;
      if (record.kind === "frame") frame = true;
    },
  },
});
await instance.recovery;
handlers.get("cli_fixture")["im.message.receive_v1"](
  {
    event_id: "evt_om_crash1",
    app_id: "cli_fixture",
    sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
    message: {
      message_id: "om_crash1",
      chat_id: "oc_dm",
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text: "Remember WORD-crash. CRASH-INFLIGHT Reply OK." }),
    },
  },
  {},
);
// The model never answers this turn; report once the question is on the wire.
const deadline = Date.now() + 60000;
while (!frame || !openPid) {
  if (Date.now() > deadline) {
    process.stdout.write(JSON.stringify({ error: "frame never written" }) + "\n");
    process.exit(2);
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
}
process.stdout.write(JSON.stringify({ openPid }) + "\n");
process.stdin.resume();
