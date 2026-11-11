import test from "node:test";
import assert from "node:assert/strict";
import { FeishuConnection, registerProjectBot } from "../src/feishu.mjs";
function boundary() {
  const calls = [];
  const state = {
    response: { code: 0, data: { message_id: "m-out" } },
    handlers: {},
  };
  const api = (name) => async (p) => {
    calls.push([name, p]);
    if (state.error) throw state.error;
    return state.response;
  };
  const sdk = {
    AppType: { SelfBuild: 0 },
    Client: class {
      constructor(opts) {
        state.options = opts;
        this.request = async (p) => {
          calls.push(["request", p]);
          return { code: 0, bot: { open_id: "bot" } };
        };
        this.im = { message: { create: api("send"), patch: api("patch") } };
        this.drive = {
          fileComment: { batchQuery: api("read") },
          fileCommentReply: { create: api("reply"), list: api("list") },
        };
      }
    },
    EventDispatcher: class {
      register(h) {
        state.handlers = h;
        return this;
      }
    },
    WSClient: class {
      constructor(o) {
        this.options = o;
      }
      async start(o) {
        state.started = o;
        this.options.onReady();
      }
      close(o) {
        state.closed = o;
      }
    },
  };
  return { sdk, state, calls };
}
test("sends canonical IM and Drive payloads and returns message identity", async () => {
  const { sdk, calls, state } = boundary();
  const c = new FeishuConnection({ appId: "app", appSecret: "secret", sdk });
  assert.deepEqual(
    await c.sendText({ receiveId: "owner", text: "hello", uuid: "once" }),
    { messageId: "m-out" },
  );
  assert.deepEqual(calls.pop(), [
    "send",
    {
      params: { receive_id_type: "open_id" },
      data: {
        receive_id: "owner",
        msg_type: "text",
        content: '{"text":"hello"}',
        uuid: "once",
      },
    },
  ]);
  const card = { schema: "2.0", body: { elements: [] } };
  await c.sendCard({ receiveId: "chat", receiveIdType: "chat_id", card });
  assert.deepEqual(calls.pop(), [
    "send",
    {
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: "chat",
        msg_type: "interactive",
        content: JSON.stringify(card),
      },
    },
  ]);
  await c.updateCard({ messageId: "m", card });
  assert.deepEqual(calls.pop(), [
    "patch",
    { path: { message_id: "m" }, data: { content: JSON.stringify(card) } },
  ]);
  state.response = {
    code: 0,
    data: { items: [{ comment_id: "c", reply_list: { replies: [] } }] },
  };
  assert.equal(
    (await c.readComment({ fileToken: "f", fileType: "docx", commentId: "c" }))
      .comment_id,
    "c",
  );
  assert.deepEqual(calls.pop(), [
    "read",
    {
      path: { file_token: "f" },
      params: { file_type: "docx", user_id_type: "open_id" },
      data: { comment_ids: ["c"] },
    },
  ]);
  await c.replyComment({
    fileToken: "f",
    fileType: "docx",
    commentId: "c",
    text: "ok",
  });
  assert.deepEqual(calls.pop(), [
    "reply",
    {
      path: { file_token: "f", comment_id: "c" },
      params: { file_type: "docx", user_id_type: "open_id" },
      data: {
        content: { elements: [{ type: "text_run", text_run: { text: "ok" } }] },
      },
    },
  ]);
});
test("API failures never expose upstream response secrets and missing receipt is uncertain", async () => {
  const { sdk, state } = boundary();
  const c = new FeishuConnection({ appId: "app", appSecret: "secret", sdk });
  for (const response of [
    { code: 999, msg: "secret" },
    { code: 0, data: {} },
  ]) {
    state.response = response;
    await assert.rejects(
      c.sendText({ receiveId: "o", text: "x" }),
      (e) => !JSON.stringify(e).includes("secret") && /Feishu/.test(e.message),
    );
  }
  state.error = new Error("secret token");
  await assert.rejects(
    c.sendText({ receiveId: "o", text: "x" }),
    (e) => !e.message.includes("secret") && !e.cause,
  );
});
test("normalizes only text human messages and checks actual bot identity in mentions", async () => {
  const { sdk, state } = boundary();
  const received = [];
  const c = new FeishuConnection({
    appId: "a",
    appSecret: "s",
    sdk,
    onMessage: (e) => received.push(e),
  });
  await c.connect();
  const raw = {
    event_id: "e",
    sender: { sender_type: "user", sender_id: { open_id: "owner" } },
    message: {
      message_id: "m",
      chat_id: "g",
      chat_type: "group",
      message_type: "text",
      content: '{"text":"hi"}',
      mentions: [{ id: { open_id: "other" } }],
    },
  };
  await state.handlers["im.message.receive_v1"](raw);
  assert.deepEqual(received[0], {
    eventId: "e",
    messageId: "m",
    chatId: "g",
    chatType: "group",
    actorId: "owner",
    text: "hi",
    mentionedBot: false,
    source: "feishu",
  });
  raw.message.mentions = [{ id: { open_id: "bot" } }];
  await state.handlers["im.message.receive_v1"](raw);
  assert.equal(received[1].mentionedBot, true);
  raw.sender.sender_type = "app";
  await state.handlers["im.message.receive_v1"](raw);
  assert.equal(received.length, 2);
  await c.close();
  assert.deepEqual(state.closed, { force: true });
});
test("card callbacks acknowledge before work finishes and comments preserve canonical routing", async () => {
  const { sdk, state } = boundary();
  let release;
  const pending = new Promise((r) => (release = r));
  const cards = [],
    comments = [];
  const c = new FeishuConnection({
    appId: "a",
    appSecret: "s",
    sdk,
    onCard: async (e) => {
      cards.push(e);
      await pending;
    },
    onComment: (e) => comments.push(e),
  });
  await c.connect();
  assert.deepEqual(
    await state.handlers["card.action.trigger"]({
      event_id: "ce",
      operator: { open_id: "o" },
      context: { open_chat_id: "g", open_message_id: "m" },
      action: { value: { choice: "yes" } },
    }),
    {},
  );
  await Promise.resolve();
  assert.deepEqual(cards[0], {
    eventId: "ce",
    actorId: "o",
    chatId: "g",
    messageId: "m",
    value: { choice: "yes" },
    formValue: {},
  });
  release();
  await state.handlers["drive.notice.comment_add_v1"]({
    event_id: "de",
    notice_meta: {
      file_token: "f",
      file_type: "docx",
      from_user_id: { open_id: "o" },
      is_mentioned: true,
    },
    comment_id: "c",
    reply_id: "r",
  });
  assert.deepEqual(comments[0], {
    eventId: "de",
    actorId: "o",
    fileToken: "f",
    fileType: "docx",
    commentId: "c",
    replyId: "r",
    isMentioned: true,
  });
});
test("registration creates distinct project bot and maps credential response", async () => {
  let options, url;
  const sdk = {
    registerApp: async (o) => {
      options = o;
      o.onQRCodeReady({ url: "https://open.feishu.cn/register" });
      return {
        client_id: "app",
        client_secret: "secret",
        user_info: { open_id: "owner", tenant_brand: "feishu" },
      };
    },
  };
  assert.deepEqual(
    await registerProjectBot({ name: "Project", onUrl: (u) => (url = u), sdk }),
    { appId: "app", appSecret: "secret", ownerId: "owner", brand: "feishu" },
  );
  assert.equal(options.createOnly, true);
  assert.equal(options.appPreset.name, "Project");
  assert.equal(url, "https://open.feishu.cn/register");
  await assert.rejects(
    registerProjectBot({ name: "P", sdk: {} }),
    (e) => e.code === "CAPABILITY_UNAVAILABLE",
  );
});
test("connect waits for SDK readiness and rejects sanitized asynchronous connection failure", async () => {
  const { sdk, state } = boundary();
  let options;
  let start;
  sdk.WSClient = class {
    constructor(o) {
      options = o;
    }
    start() {
      return new Promise((r) => (start = r));
    }
    close() {
      state.closed = true;
    }
  };
  const c = new FeishuConnection({ appId: "a", appSecret: "secret", sdk });
  const connecting = c.connect();
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof options.onReady, "function");
  options.onError(new Error("secret"));
  start();
  await assert.rejects(connecting, (e) => !e.message.includes("secret"));
  assert.equal(state.closed, true);
});

test("reads inline comments and paginates their thread, marking bounded truncation", async () => {
  const { sdk, state, calls } = boundary();
  const c = new FeishuConnection({ appId: "a", appSecret: "s", sdk });
  const reply = (id) => ({
    reply_id: id,
    content: { elements: [{ type: "text_run", text_run: { text: id } }] },
  });
  state.response = {
    code: 0,
    data: {
      items: [
        {
          comment_id: "c",
          is_whole: false,
          quote: "selected text",
          reply_list: { replies: [reply("r0")] },
          has_more: true,
          page_token: "p1",
        },
      ],
    },
  };
  const pages = [];
  c.client.drive.fileCommentReply.list = async (p) => {
    pages.push(p);
    return {
      code: 0,
      data: {
        items: [reply("r" + pages.length)],
        has_more: pages.length < 2,
        page_token: "p" + (pages.length + 1),
      },
    };
  };
  const out = await c.readComment({
    fileToken: "f",
    fileType: "docx",
    commentId: "c",
  });
  assert.equal(out.is_whole, false);
  assert.equal(out.quote, "selected text");
  assert.deepEqual(
    out.reply_list.replies.map((r) => r.reply_id),
    ["r0", "r1", "r2"],
  );
  assert.equal(out.truncated, false);
  assert.deepEqual(pages[0], {
    path: { file_token: "f", comment_id: "c" },
    params: {
      file_type: "docx",
      user_id_type: "open_id",
      page_size: 100,
      page_token: "p1",
    },
  });
  c.client.drive.fileCommentReply.list = async () => ({
    code: 0,
    data: { items: [reply("tail")], has_more: true, page_token: "same" },
  });
  const truncated = await c.readComment({
    fileToken: "f",
    fileType: "docx",
    commentId: "c",
  });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.truncationReason, "repeated_page_token");
  let page = 0;
  c.client.drive.fileCommentReply.list = async () => ({
    code: 0,
    data: {
      items: [reply("tail")],
      has_more: true,
      page_token: "next" + ++page,
    },
  });
  const limited = await c.readComment({
    fileToken: "f",
    fileType: "docx",
    commentId: "c",
  });
  assert.equal(page, 10);
  assert.equal(limited.truncationReason, "page_limit");
});
test("missing actor identity in every event shape fails closed", async () => {
  const { sdk, state } = boundary();
  const received = [],
    errors = [];
  const c = new FeishuConnection({
    appId: "a",
    appSecret: "s",
    sdk,
    onMessage: (e) => received.push(e),
    onCard: (e) => received.push(e),
    onComment: (e) => received.push(e),
    onError: (e) => errors.push(e),
  });
  await c.connect();
  state.handlers["card.action.trigger"]({
    event_id: "e",
    context: { open_chat_id: "g", open_message_id: "m" },
    action: { value: {} },
  });
  state.handlers["drive.notice.comment_add_v1"]({
    event_id: "e",
    file_token: "f",
    file_type: "docx",
    comment_id: "c",
  });
  state.handlers["im.message.receive_v1"]({
    event_id: "e",
    sender: { sender_type: "user" },
    message: { message_type: "text", content: '{"text":"x"}' },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(received.length, 0);
  assert.equal(errors.length, 3);
});

test("registration forwards link lifetime and preserves only safe failure categories", async () => {
  let metadata;
  await registerProjectBot({
    name: "P",
    onUrl: (_url, details) => {
      metadata = details;
    },
    sdk: {
      registerApp: async (options) => {
        options.onQRCodeReady({
          url: "https://open.feishu.cn/register",
          expireIn: 900,
        });
        return {
          client_id: "a",
          client_secret: "s",
          user_info: { open_id: "o" },
        };
      },
    },
  });
  assert.deepEqual(metadata, { expireIn: 900 });
  for (const [code, expected] of [
    ["expired_token", "REGISTRATION_EXPIRED"],
    ["access_denied", "REGISTRATION_DENIED"],
    ["secret-upstream", "TRANSPORT_ERROR"],
  ]) {
    await assert.rejects(
      registerProjectBot({
        name: "P",
        sdk: {
          registerApp: async () => {
            throw { code, description: "SECRET" };
          },
        },
      }),
      (error) => error.code === expected && !error.message.includes("SECRET"),
    );
  }
});

test("native question form values are preserved in canonical card callbacks", async () => {
  const { sdk, state } = boundary();
  const events = [];
  const c = new FeishuConnection({
    appId: "a",
    appSecret: "s",
    sdk,
    onCard: (e) => events.push(e),
  });
  await c.connect();
  state.handlers["card.action.trigger"]({
    event_id: "form",
    operator: { open_id: "owner" },
    context: { open_chat_id: "chat", open_message_id: "message" },
    action: {
      value: { decisionId: "d" },
      form_value: { choice_0: "1", answer_1: "free text" },
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events[0].formValue, {
    choice_0: "1",
    answer_1: "free text",
  });
  await c.close();
});

test("WebSocket enables the supported heartbeat watchdog and reports reconnect lifecycle", async () => {
  const { sdk } = boundary();
  const health = [];
  const errors = [];
  const c = new FeishuConnection({
    appId: "a",
    appSecret: "s",
    sdk,
    onHealth: (h) => health.push(h),
    onError: (e) => errors.push(e),
  });
  await c.connect();
  const options = c.ws.options;
  assert.equal(options.wsConfig.pingTimeout, 30);
  assert.equal(health.at(-1).status, "connected");
  options.onReconnecting();
  assert.equal(health.at(-1).status, "reconnecting");
  options.onReconnected();
  assert.equal(health.at(-1).status, "connected");
  options.onError(new Error("secret connection ticket"));
  assert.equal(health.at(-1).status, "error");
  assert.equal(errors.length, 1);
  assert.ok(!JSON.stringify({ health, errors }).includes("secret"));
  await c.close();
  const before = health.length;
  options.onReconnected();
  options.onReconnecting();
  options.onError(new Error("late"));
  assert.equal(health.length, before);
  assert.equal(errors.length, 1);
});

test("SDK inbound transport errors are observable without logging upstream payloads", async () => {
  const { sdk } = boundary();
  const health = [],
    errors = [];
  const c = new FeishuConnection({
    appId: "a",
    appSecret: "s",
    sdk,
    onHealth: (h) => health.push(h),
    onError: (e) => errors.push(e),
  });
  await c.connect();
  c.ws.options.logger.error(
    "[ws]",
    "failed to handle inbound frame: SECRET payload credentials",
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "WS_TRANSPORT_ERROR");
  assert.equal(health.at(-1).status, "error");
  assert.ok(!JSON.stringify({ health, errors }).includes("SECRET"));
  await c.close();
});

test("real SDK v2 event envelope reaches canonical message handler and updates event health", async () => {
  const { EventDispatcher } = await import("@larksuiteoapi/node-sdk");
  const { sdk, state } = boundary();
  sdk.EventDispatcher = EventDispatcher;
  const messages = [],
    health = [];
  const c = new FeishuConnection({
    appId: "a",
    appSecret: "s",
    sdk,
    onMessage: (e) => messages.push(e),
    onHealth: (h) => health.push(h),
  });
  await c.connect();
  await state.started.eventDispatcher.invoke(
    {
      schema: "2.0",
      header: {
        event_id: "envelope-event",
        event_type: "im.message.receive_v1",
      },
      event: {
        sender: { sender_type: "user", sender_id: { open_id: "owner" } },
        message: {
          message_id: "envelope-message",
          chat_id: "chat",
          chat_type: "p2p",
          message_type: "text",
          content: '{"text":"hello"}',
        },
      },
    },
    { needCheck: false },
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].eventId, "envelope-event");
  assert.equal(typeof health.at(-1).lastEventAt, "number");
  await c.close();
});

test("HTTP failures retain only numeric Feishu API code for permission diagnostics", async () => {
  const { sdk, state } = boundary();
  const c = new FeishuConnection({ appId: "a", appSecret: "s", sdk });
  state.error = {
    message: "SECRET message",
    config: { headers: { Authorization: "SECRET token" } },
    response: { data: { code: 99991672, msg: "SECRET details" } },
  };
  await assert.rejects(
    c.sendText({ receiveId: "owner", text: "x" }),
    (e) =>
      e.code === "API_99991672" &&
      !JSON.stringify(e).includes("SECRET") &&
      !e.cause &&
      !e.response &&
      !e.config,
  );
  for (const code of [
    "99991672",
    "SECRET",
    NaN,
    Infinity,
    -4,
    0,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    state.error = { response: { data: { code, msg: "SECRET" } } };
    await assert.rejects(
      c.sendText({ receiveId: "owner", text: "x" }),
      (e) => e.code === "TRANSPORT_ERROR",
    );
  }
});

test("uploads image and file buffers with SDK payloads then sends resource keys using UUID", async () => {
  const { sdk, calls } = boundary();
  const c = new FeishuConnection({ appId: "a", appSecret: "s", sdk });
  const image = Buffer.from("image bytes"),
    file = Buffer.from("file bytes");
  c.client.im.image = {
    create: async (payload) => {
      calls.push(["upload-image", payload]);
      return { image_key: "img-key" };
    },
  };
  c.client.im.file = {
    create: async (payload) => {
      calls.push(["upload-file", payload]);
      return { file_key: "file-key" };
    },
  };
  assert.deepEqual(
    await c.sendImage({
      data: image,
      receiveId: "chat",
      receiveIdType: "chat_id",
      uuid: "image-once",
    }),
    { messageId: "m-out" },
  );
  assert.deepEqual(calls.splice(0), [
    ["upload-image", { data: { image_type: "message", image } }],
    [
      "send",
      {
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: "chat",
          msg_type: "image",
          content: '{"image_key":"img-key"}',
          uuid: "image-once",
        },
      },
    ],
  ]);
  assert.deepEqual(
    await c.sendFile({
      data: file,
      fileName: "截图说明.txt",
      receiveId: "owner",
      uuid: "file-once",
    }),
    { messageId: "m-out" },
  );
  assert.deepEqual(calls.splice(0), [
    [
      "upload-file",
      { data: { file_type: "stream", file_name: "截图说明.txt", file } },
    ],
    [
      "send",
      {
        params: { receive_id_type: "open_id" },
        data: {
          receive_id: "owner",
          msg_type: "file",
          content: '{"file_key":"file-key"}',
          uuid: "file-once",
        },
      },
    ],
  ]);
});

test("upload bounds accept exact limits and reject empty nonbuffer oversized payloads and unsafe filenames", async () => {
  const { sdk } = boundary();
  const c = new FeishuConnection({ appId: "a", appSecret: "s", sdk });
  let uploads = 0;
  c.client.im.image = {
    create: async () => {
      uploads++;
      return { image_key: "i" };
    },
  };
  c.client.im.file = {
    create: async () => {
      uploads++;
      return { file_key: "f" };
    },
  };
  assert.deepEqual(await c.uploadImage({ data: Buffer.alloc(10_000_000) }), {
    imageKey: "i",
  });
  assert.deepEqual(
    await c.uploadFile({
      data: Buffer.alloc(30_000_000),
      fileName: "report.txt",
    }),
    { fileKey: "f" },
  );
  for (const data of [
    Buffer.alloc(0),
    "path/to/image",
    new Uint8Array([1]),
    Buffer.alloc(10_000_001),
  ])
    await assert.rejects(
      c.uploadImage({ data }),
      (e) => e.code === "INVALID_INPUT",
    );
  for (const data of [
    Buffer.alloc(0),
    "path/to/file",
    new Uint8Array([1]),
    Buffer.alloc(30_000_001),
  ])
    await assert.rejects(
      c.uploadFile({ data, fileName: "report.txt" }),
      (e) => e.code === "INVALID_INPUT",
    );
  for (const fileName of [
    "",
    " ",
    "../secret",
    "dir/file",
    "dir\\file",
    "bad\u0000name",
    "bad\r\nname",
    "x".repeat(256),
  ])
    await assert.rejects(
      c.uploadFile({ data: Buffer.from("x"), fileName }),
      (e) => e.code === "INVALID_INPUT",
    );
  assert.equal(uploads, 2);
});

test("attachment failures are sanitized and never send without upload receipts or retry", async () => {
  const { sdk, calls } = boundary();
  const c = new FeishuConnection({ appId: "a", appSecret: "s", sdk });
  let uploads = 0;
  c.client.im.image = {
    create: async () => {
      uploads++;
      throw {
        message: "SECRET",
        config: { token: "SECRET" },
        response: { data: { code: 99991672, msg: "SECRET" } },
      };
    },
  };
  await assert.rejects(
    c.sendImage({ data: Buffer.from("x"), receiveId: "owner" }),
    (e) => e.code === "API_99991672" && !JSON.stringify(e).includes("SECRET"),
  );
  assert.equal(uploads, 1);
  assert.equal(calls.length, 0);
  c.client.im.file = {
    create: async () => {
      uploads++;
      return {};
    },
  };
  await assert.rejects(
    c.sendFile({
      data: Buffer.from("x"),
      fileName: "x.txt",
      receiveId: "owner",
    }),
    (e) => e.code === "MISSING_RECEIPT",
  );
  assert.equal(uploads, 2);
  assert.equal(calls.length, 0);
  c.client.im.image = {
    create: async () => {
      uploads++;
      return { image_key: "i" };
    },
  };
  await assert.rejects(
    c.sendImage({
      data: Buffer.from("x"),
      receiveId: "owner",
      receiveIdType: "invalid",
    }),
    (e) => e.code === "INVALID_INPUT",
  );
  assert.equal(uploads, 2);
});

test("new project bot registration includes upload resource permission", async () => {
  let scopes;
  await registerProjectBot({
    name: "P",
    sdk: {
      registerApp: async (o) => {
        scopes = o.addons.scopes.tenant;
        return {
          client_id: "a",
          client_secret: "s",
          user_info: { open_id: "owner" },
        };
      },
    },
  });
  assert.ok(scopes.includes("im:resource:upload"));
});
