// Stand-in for @larksuiteoapi/node-sdk, bundled in place of real SDK imports
// by test/claude-paired-fallback-entry.test.mjs (and imported directly by its
// child driver). No network: the WS client hands the connection's dispatcher to
// the driver's controller (globalThis.__cingcingLarkSdk__), which the test
// drives raw events through, and REST sends are recorded by that controller.
// The surface is exactly what src/feishu.mjs and src/feishu-rest.mjs use.
const controller = () => {
  const c = globalThis.__cingcingLarkSdk__;
  if (!c) throw new Error("lark sdk stand-in: no controller installed");
  return c;
};
export const AppType = { SelfBuild: 0 };
export class EventDispatcher {
  constructor(options) {
    this.options = options;
  }
  register(handlers) {
    this.handlers = handlers;
    return this;
  }
}
export class WSClient {
  constructor(options) {
    this.options = options;
  }
  async start({ eventDispatcher }) {
    controller().connected(this.options.appId, eventDispatcher);
    this.options.onReady?.();
  }
  async close() {
    controller().disconnected(this.options.appId);
  }
}
export class Client {
  constructor(options) {
    this.options = options;
    this.request = async () => ({
      code: 0,
      bot: { open_id: "FAKE-BOT-" + options.appId },
    });
    this.im = {
      message: {
        create: (data) => controller().create(data),
        get: async () => ({ code: 0, data: { items: [] } }),
        list: async () => ({ code: 0, data: { items: [], has_more: false } }),
      },
    };
  }
}
