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
test("normalizes user messages and checks actual bot identity in mentions", async () => {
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
    mentions: [{ openId: "other" }],
    senderType: "user",
    source: "feishu",
    messageType: "text",
    parts: [{ type: "text", text: "hi" }],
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
test("inbound routing metadata preserves typed mention identities and reply IDs without trusting labels", async (t) => {
  const { sdk, state } = boundary();
  const received = [];
  const c = new FeishuConnection({
    appId: "app",
    appSecret: "fake",
    sdk,
    onMessage: (e) => received.push(e),
  });
  await c.connect();
  t.after(() => c.close());
  const raw = {
    event_id: "event",
    sender: { sender_type: "user", sender_id: { open_id: "owner" } },
    message: {
      message_id: "message",
      chat_id: "group",
      chat_type: "group",
      message_type: "text",
      content: '{"text":"@_user_1 continue"}',
      parent_id: "parent",
      root_id: "root",
      thread_id: "thread",
      mentions: [
        {
          key: "@_user_1",
          id: {
            open_id: "bot",
            user_id: "user",
            union_id: "union",
          },
          name: "<Agent name is data>",
          mentioned_type: "app",
          tenant_key: "tenant",
        },
      ],
    },
  };
  await state.handlers["im.message.receive_v1"](raw);
  assert.deepEqual(received[0], {
    eventId: "event",
    messageId: "message",
    chatId: "group",
    chatType: "group",
    actorId: "owner",
    senderType: "user",
    text: "@_user_1 continue",
    mentionedBot: true,
    mentions: [
      {
        key: "@_user_1",
        openId: "bot",
        userId: "user",
        unionId: "union",
        name: "<Agent name is data>",
        mentionedType: "app",
        tenantKey: "tenant",
      },
    ],
    parentId: "parent",
    rootId: "root",
    threadId: "thread",
    source: "feishu",
    messageType: "text",
    parts: [{ type: "text", text: "@_user_1 continue" }],
  });
  raw.message.mentions[0].id.open_id = "changed";
  assert.equal(received[0].mentions[0].openId, "bot");
  raw.message.mentions[0].secret = "must-not-copy";
  await state.handlers["im.message.receive_v1"](raw);
  assert.equal(received.length, 1);
  assert.ok(!JSON.stringify(received).includes("must-not-copy"));
});

test("malformed routing metadata fails closed while app senders never become user tasks", async (t) => {
  const { sdk, state } = boundary();
  const received = [],
    errors = [];
  const c = new FeishuConnection({
    appId: "app",
    appSecret: "fake",
    sdk,
    onMessage: (e) => received.push(e),
    onError: (e) => errors.push(e),
  });
  await c.connect();
  t.after(() => c.close());
  const raw = {
    event_id: "event",
    sender: { sender_type: "user", sender_id: { open_id: "owner" } },
    message: {
      message_id: "message",
      chat_id: "group",
      chat_type: "group",
      message_type: "text",
      content: '{"text":"work"}',
    },
  };
  for (const patch of [
    { mentions: null },
    { mentions: {} },
    { mentions: [null] },
    { mentions: [{ id: { open_id: 1 } }] },
    { mentions: [{ name: "bot" }] },
    { mentions: [{ id: { open_id: "bot" }, key: {} }] },
    { parent_id: {} },
    { root_id: 5 },
    { thread_id: [] },
  ]) {
    await state.handlers["im.message.receive_v1"]({
      ...raw,
      message: { ...raw.message, ...patch },
    });
  }
  assert.equal(received.length, 0);
  assert.equal(errors.length, 9);
  for (const sender_type of ["app", "bot", undefined]) {
    await state.handlers["im.message.receive_v1"]({
      ...raw,
      sender: { sender_type, sender_id: { open_id: "owner" } },
    });
  }
  assert.equal(received.length, 0);
  await state.handlers["im.message.receive_v1"](raw);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].mentions, []);
  assert.equal(received[0].mentionedBot, false);
  assert.equal(received[0].senderType, "user");
  assert.equal(Object.hasOwn(received[0], "parentId"), false);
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

test("card callback without original message ID gets immediate rejection feedback", async () => {
  const { sdk, state } = boundary();
  const cards = [];
  const c = new FeishuConnection({ appId: "a", appSecret: "s", sdk, onCard: (e) => cards.push(e) });
  await c.connect();
  try {
    const result = await state.handlers["card.action.trigger"]({
      event_id: "no-card-id",
      operator: { open_id: "owner" },
      context: { open_chat_id: "dm" },
      action: { value: { projectId: "p", decisionId: "d", version: 1, choice: "yes" } },
    });
    assert.equal(result.toast.type, "warning");
    assert.match(result.toast.content, /无法核对原卡片.*本次点击未执行/u);
    assert.deepEqual(cards, []);
  } finally { await c.close(); }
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
  assert.equal(health.at(-1).status, "connected");
  assert.equal(errors[0].stage, "ingress");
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

function documentBoundary() {
  const { sdk } = boundary();
  const c = new FeishuConnection({ appId: "a", appSecret: "s", sdk });
  const calls = [];
  const block = {
    block_id: "body",
    block_type: 2,
    text: { elements: [{ text_run: { content: "正文" } }] },
  };
  c.client.docx = {
    document: {
      convert: async (p) => {
        calls.push(["convert", p]);
        return {
          code: 0,
          data: { first_level_block_ids: ["body"], blocks: [block] },
        };
      },
      create: async (p) => {
        calls.push(["create", p]);
        return { code: 0, data: { document: { document_id: "doc_test" } } };
      },
    },
    documentBlockDescendant: {
      create: async (p) => {
        calls.push(["append", p]);
        return { code: 0, data: {} };
      },
    },
  };
  c.client.drive.permissionMember = {
    create: async (p) => {
      calls.push(["share", p]);
      return {
        code: 0,
        data: { member: { member_id: "owner", perm: "view" } },
      };
    },
  };
  c.client.drive.meta = {
    batchQuery: async (p) => {
      calls.push(["metadata", p]);
      return {
        code: 0,
        data: {
          metas: [
            {
              doc_token: "doc_test",
              url: "https://example.feishu.cn/docx/doc_test",
            },
          ],
        },
      };
    },
  };
  return { c, calls, block };
}

test("cloud document publication converts nested blocks grants owner access and uses returned URL", async () => {
  const { c, calls } = documentBoundary();
  const blocks = [
    {
      block_id: "table",
      block_type: 31,
      children: ["cell"],
      table: {
        property: { row_size: 1, column_size: 1, merge_info: [{}] },
        merge_info: [{}],
      },
    },
    {
      block_id: "cell",
      block_type: 32,
      parent_id: "table",
      children: ["body"],
      table_cell: {},
    },
    {
      block_id: "body",
      block_type: 2,
      parent_id: "cell",
      text: { elements: [{ text_run: { content: "保留金额123.45" } }] },
    },
  ];
  c.client.docx.document.convert = async (p) => {
    calls.push(["convert", p]);
    return { code: 0, data: { first_level_block_ids: ["table"], blocks } };
  };
  const result = await c.publishDocument({
    title: "报告",
    markdown: "| 金额 |\n| --- |\n| 123.45 |",
    ownerId: "owner",
  });
  assert.deepEqual(result, {
    documentId: "doc_test",
    url: "https://example.feishu.cn/docx/doc_test",
    format: "rich_text",
    ownerAccess: "granted",
  });
  assert.deepEqual(
    calls.map((x) => x[0]),
    ["convert", "create", "append", "share", "metadata"],
  );
  assert.deepEqual(calls[0][1], {
    data: {
      content_type: "markdown",
      content: "| 金额 |\n| --- |\n| 123.45 |",
    },
    params: { user_id_type: "open_id" },
  });
  const append = calls.find((x) => x[0] === "append")[1];
  assert.deepEqual(append.path, {
    document_id: "doc_test",
    block_id: "doc_test",
  });
  assert.deepEqual(append.data.children_id, ["table"]);
  assert.equal(append.data.descendants[0].table.merge_info, undefined);
  assert.equal(append.data.descendants[0].table.property.merge_info, undefined);
  assert.equal(append.data.descendants[1].parent_id, undefined);
  assert.deepEqual(blocks[0].table.merge_info, [{}]);
  assert.match(append.params.client_token, /^[0-9a-f-]{36}$/);
  assert.deepEqual(calls.find((x) => x[0] === "share")[1], {
    path: { token: "doc_test" },
    params: { type: "docx", need_notification: false },
    data: {
      member_type: "openid",
      member_id: "owner",
      perm: "view",
      type: "user",
    },
  });
  assert.deepEqual(calls.at(-1)[1], {
    data: {
      request_docs: [{ doc_token: "doc_test", doc_type: "docx" }],
      with_url: true,
    },
    params: { user_id_type: "open_id" },
  });
});

test("document conversion fallback renders readable text with values links and code intact", async () => {
  const { c, calls } = documentBoundary();
  delete c.client.docx.document.convert;
  const markdown =
    '# 标题\n\n**内容**\n| 指标 | 数值 |\n| --- | --- |\n| 收入 | 123.45 |\n[来源](https://example.com/report__2026__.pdf)\n![图表](assets/chart.png)\n\n    const label = "**raw**";\n' +
    "🙂".repeat(2100);
  const result = await c.publishDocument({ title: "原文", markdown });
  assert.equal(result.format, "plain_text");
  assert.equal(result.ownerAccess, "not_requested");
  const text = calls
    .filter((x) => x[0] === "append")
    .flatMap((x) => x[1].data.descendants)
    .flatMap((b) => b.text.elements)
    .map((e) => e.text_run.content)
    .join("");
  assert.equal(
    text,
    '标题\n\n内容\n指标：收入\n数值：123.45\n来源 (https://example.com/report__2026__.pdf)\n图表 (assets/chart.png)\n\n    const label = "**raw**";\n' +
      "🙂".repeat(2100),
  );
  assert.ok(!calls.some((x) => x[0] === "share"));
});

test("document writes batch independent subtrees without exceeding 1000 blocks", async () => {
  const { c, calls } = documentBoundary();
  const blocks = Array.from({ length: 1001 }, (_, i) => ({
    block_id: "b" + i,
    block_type: 2,
    text: { elements: [{ text_run: { content: String(i) } }] },
  }));
  c.client.docx.document.convert = async () => ({
    code: 0,
    data: { first_level_block_ids: blocks.map((b) => b.block_id), blocks },
  });
  await c.publishDocument({ title: "多段", markdown: "source" });
  const writes = calls.filter((x) => x[0] === "append");
  assert.deepEqual(
    writes.map((x) => x[1].data.descendants.length),
    [1000, 1],
  );
  assert.equal(new Set(writes.map((x) => x[1].params.client_token)).size, 2);
});

test("partial document failure retains only safe stage and document id without retrying creation", async () => {
  const { c, calls } = documentBoundary();
  c.client.drive.permissionMember.create = async (p) => {
    calls.push(["share", p]);
    throw {
      message: "SECRET",
      response: { data: { code: 1063002, msg: "SECRET" } },
    };
  };
  await assert.rejects(
    c.publishDocument({ title: "报告", markdown: "正文", ownerId: "owner" }),
    (e) =>
      e.code === "API_1063002" &&
      e.stage === "share" &&
      e.documentId === "doc_test" &&
      !JSON.stringify(e).includes("SECRET"),
  );
  assert.equal(calls.filter((x) => x[0] === "create").length, 1);
  assert.ok(!calls.some((x) => x[0] === "metadata"));
  const f = documentBoundary();
  f.c.client.docx.document.convert = async () => {
    throw { response: { data: { code: 99991672 } } };
  };
  await assert.rejects(
    f.c.publishDocument({ title: "报告", markdown: "正文" }),
    (e) => e.stage === "convert" && !e.documentId,
  );
  assert.equal(f.calls.length, 0);
});

test("invalid cloud document arguments fail before API writes and document scopes are narrow", async () => {
  const { c, calls } = documentBoundary();
  for (const input of [
    { title: "", markdown: "x" },
    { title: "x".repeat(801), markdown: "x" },
    { title: "x", markdown: "" },
    { title: "x", markdown: "x".repeat(200001) },
    { title: "x", markdown: "x", ownerId: "" },
  ])
    await assert.rejects(
      c.publishDocument(input),
      (e) => e.code === "INVALID_INPUT",
    );
  assert.equal(calls.length, 0);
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
  for (const scope of [
    "docx:document:create",
    "docx:document:write_only",
    "docx:document.block:convert",
    "docs:permission.member:create",
    "drive:drive.metadata:readonly",
  ])
    assert.ok(scopes.includes(scope));
  assert.ok(!scopes.includes("drive:drive"));
});

test("chat text sends render Markdown tables as readable mobile lines", async () => {
  const { sdk, calls } = boundary();
  const c = new FeishuConnection({ appId: "a", appSecret: "s", sdk });
  await c.sendText({
    receiveId: "owner",
    text: "# 今日\n\n| 指标 | 数值 |\n| --- | --- |\n| 涨幅 | +0.02% |",
  });
  assert.deepEqual(JSON.parse(calls.at(-1)[1].data.content), {
    text: "今日\n\n指标：涨幅\n数值：+0.02%",
  });
});

test("unsupported converted image blocks use readable plain text without claiming rich format", async () => {
  const { c, calls } = documentBoundary();
  c.client.docx.document.convert = async () => ({
    code: 0,
    data: {
      first_level_block_ids: ["image"],
      blocks: [
        { block_id: "image", block_type: 27, image: { token: "unusable" } },
      ],
    },
  });
  const result = await c.publishDocument({
    title: "报告",
    markdown:
      "# 报告\n![图](assets/chart.png)\n| 指标 | 金额 |\n| --- | --- |\n| 收入 | 123.45 |",
  });
  assert.equal(result.format, "plain_text");
  const text = calls
    .filter(([kind]) => kind === "append")
    .flatMap(([, p]) => p.data.descendants)
    .flatMap((b) => b.text.elements)
    .map((e) => e.text_run.content)
    .join("");
  assert.equal(text, "报告\n图 (assets/chart.png)\n指标：收入\n金额：123.45");
});

test("finishing a sharing-denied document only shares and reads metadata without creating or writing again", async () => {
  const { c, calls } = documentBoundary();
  const share = c.client.drive.permissionMember.create;
  c.client.drive.permissionMember.create = async () => ({ code: 99991672 });
  const initial = await c.publishDocument({
    title: "报告",
    markdown: "正文",
    ownerId: "owner",
  });
  assert.equal(initial.ownerAccess, "unverified");
  assert.equal(initial.accessCheckCode, "API_99991672");
  assert.equal(calls.filter(([kind]) => kind === "create").length, 1);
  assert.equal(calls.filter(([kind]) => kind === "append").length, 1);
  c.client.drive.permissionMember.create = share;
  const receipt = await c.finishDocument({
    documentId: "doc_test",
    ownerId: "owner",
    format: "rich_text",
  });
  assert.deepEqual(receipt, {
    documentId: "doc_test",
    url: "https://example.feishu.cn/docx/doc_test",
    format: "rich_text",
    ownerAccess: "granted",
  });
  assert.deepEqual(
    calls.slice(-2).map(([kind]) => kind),
    ["share", "metadata"],
  );
  assert.deepEqual(calls.at(-2)[1], {
    path: { token: "doc_test" },
    params: { type: "docx", need_notification: false },
    data: {
      member_type: "openid",
      member_id: "owner",
      perm: "view",
      type: "user",
    },
  });
  assert.equal(calls.filter(([kind]) => kind === "create").length, 1);
  assert.equal(calls.filter(([kind]) => kind === "append").length, 1);
});

test("metadata-only document completion skips confirmed sharing and preserves safe failure provenance", async () => {
  const { c, calls } = documentBoundary();
  c.client.drive.meta.batchQuery = async (payload) => {
    calls.push(["metadata", payload]);
    return { code: 99991672, msg: "TOKEN secret" };
  };
  await assert.rejects(
    c.finishDocument({
      documentId: "doc_test",
      ownerId: "owner",
      format: "plain_text",
      startStage: "metadata",
    }),
    (e) =>
      e.code === "API_99991672" &&
      e.stage === "metadata" &&
      e.documentId === "doc_test" &&
      e.creationAttempted === true &&
      e.format === "plain_text" &&
      !e.message.includes("TOKEN"),
  );
  assert.deepEqual(calls, [
    [
      "metadata",
      {
        data: {
          request_docs: [{ doc_token: "doc_test", doc_type: "docx" }],
          with_url: true,
        },
        params: { user_id_type: "open_id" },
      },
    ],
  ]);
  for (const fields of [
    { documentId: "../escape" },
    { format: "markdown" },
    { startStage: "write" },
    { ownerId: "" },
  ])
    await assert.rejects(
      c.finishDocument({
        documentId: "doc_test",
        ownerId: "owner",
        format: "rich_text",
        ...fields,
      }),
      (e) => e.code === "INVALID_INPUT",
    );
  assert.equal(calls.length, 1);
});

test("existing exact-owner collaborator proof skips redundant sharing and never calls auth", async () => {
  for (const permission of ["view", "edit", "full_access"]) {
    const { c, calls } = documentBoundary();
    c.client.drive.permissionMember.list = async (payload) => {
      calls.push(["members", payload]);
      return {
        code: 0,
        data: {
          items: [
            {
              member_type: "openid",
              member_id: "owner",
              perm: permission,
              type: "user",
            },
          ],
        },
      };
    };
    c.client.drive.permissionMember.create = async () => {
      throw Error("redundant sharing");
    };
    c.client.drive.permissionMember.auth = async () => {
      throw Error("app auth is not owner proof");
    };
    const result = await c.finishDocument({
      documentId: "doc_test",
      ownerId: "owner",
      format: "rich_text",
    });
    assert.equal(result.ownerAccess, "granted");
    assert.deepEqual(
      calls.map(([kind]) => kind),
      ["members", "metadata"],
    );
    assert.deepEqual(calls[0][1], {
      path: { token: "doc_test" },
      params: { type: "docx" },
    });
  }
});

test("collaborator rows for another owner or another identity type never authorize skipping share", async () => {
  for (const member of [
    { member_type: "openid", member_id: "other-owner", perm: "view" },
    { member_type: "userid", member_id: "owner", perm: "edit" },
    { member_type: "openid", member_id: "owner", perm: "view", type: "chat" },
  ]) {
    const { c, calls } = documentBoundary();
    c.client.drive.permissionMember.list = async () => ({
      code: 0,
      data: { items: [member] },
    });
    c.client.drive.permissionMember.create = async () => {
      calls.push(["share"]);
      return { code: 99991672 };
    };
    const result = await c.finishDocument({
      documentId: "doc_test",
      ownerId: "owner",
    });
    assert.equal(result.ownerAccess, "unverified");
    assert.equal(result.accessCheckCode, "API_99991672");
    assert.deepEqual(
      calls.map(([kind]) => kind),
      ["share", "metadata"],
    );
  }
});

test("document inspector returns only relevant scope rows exact-owner proof and validated metadata without mutations", async () => {
  const { c, calls } = documentBoundary();
  c.client.application = {
    scope: {
      list: async (payload) => {
        calls.push(["scopes", payload]);
        return {
          code: 0,
          data: {
            scopes: [
              {
                scope_name: "docx:document:create",
                grant_status: 1,
                scope_type: "tenant",
              },
              {
                scope_name: "docs:permission.member:retrieve",
                grant_status: 2,
                scope_type: "tenant",
              },
              { scope_name: "im:message:send_as_bot", grant_status: 1 },
              { scope_name: "contact:user:readonly", grant_status: 1 },
            ],
          },
        };
      },
    },
  };
  c.client.drive.permissionMember.list = async (payload) => {
    calls.push(["members", payload]);
    return {
      code: 0,
      data: {
        items: [
          {
            member_type: "openid",
            member_id: "other-owner-private",
            perm: "full_access",
            name: "Private name",
          },
          {
            member_type: "openid",
            member_id: "owner",
            perm: "view",
            type: "user",
          },
        ],
      },
    };
  };
  const result = await c.inspectDocument({
    documentId: "doc_test",
    ownerId: "owner",
  });
  assert.deepEqual(result.scopes, {
    stage: "scopes",
    status: "available",
    items: [
      { name: "docx:document:create", grantStatus: 1, type: "tenant" },
      {
        name: "docs:permission.member:retrieve",
        grantStatus: 2,
        type: "tenant",
      },
    ],
  });
  assert.deepEqual(result.ownerAccess, {
    stage: "members",
    status: "verified",
    permission: "view",
  });
  assert.deepEqual(result.metadata, {
    stage: "metadata",
    status: "available",
    url: "https://example.feishu.cn/docx/doc_test",
  });
  assert.deepEqual(calls.map(([kind]) => kind).sort(), [
    "members",
    "metadata",
    "scopes",
  ]);
  assert.deepEqual(calls.find(([kind]) => kind === "scopes")[1], {});
  assert.ok(!JSON.stringify(result).includes("other-owner-private"));
  assert.ok(!JSON.stringify(result).includes("Private name"));
  assert.ok(!JSON.stringify(result).includes("contact:user"));
});

test("denied absent and malformed collaborator inspection stay unknown rather than claiming no access", async () => {
  for (const response of [
    { code: 99991672, msg: "TOKEN secret" },
    { code: 0, data: {} },
  ]) {
    const { c, calls } = documentBoundary();
    c.client.drive.permissionMember.list = async () => response;
    const diagnostic = await c.inspectDocument({
      documentId: "doc_test",
      ownerId: "owner",
    });
    assert.equal(diagnostic.ownerAccess.status, "unknown");
    assert.ok(
      ["API_99991672", "INVALID_RESPONSE"].includes(
        diagnostic.ownerAccess.code,
      ),
    );
    assert.ok(!JSON.stringify(diagnostic).includes("TOKEN"));
    assert.equal(diagnostic.metadata.status, "available");
    calls.length = 0;
    await c.finishDocument({ documentId: "doc_test", ownerId: "owner" });
    assert.equal(calls.filter(([kind]) => kind === "share").length, 1);
  }
  const { c } = documentBoundary();
  const absent = await c.inspectDocument({
    documentId: "doc_test",
    ownerId: "owner",
  });
  assert.deepEqual(absent.ownerAccess, {
    stage: "members",
    status: "unknown",
    code: "CAPABILITY_UNAVAILABLE",
  });
  assert.deepEqual(absent.scopes, {
    stage: "scopes",
    status: "unknown",
    code: "CAPABILITY_UNAVAILABLE",
  });
});

test("successful collaborator list without exact owner is not proof of denied access", async () => {
  const { c } = documentBoundary();
  c.client.drive.permissionMember.list = async () => ({
    code: 0,
    data: { items: [] },
  });
  c.client.application = {
    scope: {
      list: async () => {
        throw Object.assign(Error("Authorization Bearer secret"), {
          code: "SECRET_RAW_CODE",
        });
      },
    },
  };
  c.client.drive.meta.batchQuery = async () => ({
    code: 99991672,
    msg: "private token",
  });
  const result = await c.inspectDocument({
    documentId: "doc_test",
    ownerId: "owner",
  });
  assert.deepEqual(result.ownerAccess, {
    stage: "members",
    status: "not_listed",
  });
  assert.deepEqual(result.scopes, {
    stage: "scopes",
    status: "unknown",
    code: "TRANSPORT_ERROR",
  });
  assert.deepEqual(result.metadata, {
    stage: "metadata",
    status: "unknown",
    code: "API_99991672",
  });
  assert.ok(!JSON.stringify(result).includes("secret"));
  for (const fields of [{ documentId: "../file" }, { ownerId: "" }])
    await assert.rejects(
      c.inspectDocument({
        documentId: "doc_test",
        ownerId: "owner",
        ...fields,
      }),
      (e) => e.code === "INVALID_INPUT",
    );
});

test("malformed collaborator identity and type rows report unknown instead of not_listed", async () => {
  for (const fields of [
    { type: 42 },
    { member_type: "bogus" },
    { member_id: "" },
    { member_id: "   " },
    { type: "bogus" },
  ]) {
    const { c } = documentBoundary();
    c.client.drive.permissionMember.list = async () => ({
      code: 0,
      data: {
        items: [
          {
            member_type: "openid",
            member_id: "owner",
            perm: "view",
            ...fields,
          },
        ],
      },
    });
    const result = await c.inspectDocument({
      documentId: "doc_test",
      ownerId: "owner",
    });
    assert.deepEqual(result.ownerAccess, {
      stage: "members",
      status: "unknown",
      code: "INVALID_RESPONSE",
    });
  }
});

test("only definitive optional owner-share scope refusal completes written content as access unverified", async () => {
  const { c, calls } = documentBoundary();
  c.client.drive.permissionMember.create = async () => {
    calls.push(["share"]);
    return { code: 99991672, msg: "private API detail" };
  };
  const result = await c.publishDocument({
    title: "报告",
    markdown: "正文",
    ownerId: "owner",
  });
  assert.deepEqual(result, {
    documentId: "doc_test",
    url: "https://example.feishu.cn/docx/doc_test",
    format: "rich_text",
    ownerAccess: "unverified",
    accessCheckCode: "API_99991672",
  });
  assert.equal(calls.filter(([kind]) => kind === "create").length, 1);
  assert.equal(calls.filter(([kind]) => kind === "append").length, 1);
  assert.equal(calls.filter(([kind]) => kind === "metadata").length, 1);
});

test("other owner-share errors and malformed receipts stay conservative after full content write", async () => {
  for (const [share, code] of [
    [async () => ({ code: 1063002 }), "API_1063002"],
    [async () => ({ code: 0, data: {} }), "MISSING_RECEIPT"],
    [
      async () => {
        throw Error("transport secret");
      },
      "TRANSPORT_ERROR",
    ],
    [
      async () => {
        throw Object.assign(Error("Feishu share-document failed (TIMEOUT)"), {
          code: "TIMEOUT",
        });
      },
      "TIMEOUT",
    ],
  ]) {
    const { c, calls } = documentBoundary();
    c.client.drive.permissionMember.create = share;
    await assert.rejects(
      c.publishDocument({ title: "报告", markdown: "正文", ownerId: "owner" }),
      (e) =>
        e.code === code && e.stage === "share" && e.documentId === "doc_test",
    );
    assert.equal(calls.filter(([kind]) => kind === "create").length, 1);
    assert.ok(!calls.some(([kind]) => kind === "metadata"));
  }
});

test("metadata failure after unverified sharing preserves access provenance for metadata-only completion", async () => {
  const { c, calls } = documentBoundary();
  c.client.drive.permissionMember.create = async () => {
    calls.push(["share"]);
    return { code: 99991672 };
  };
  const metadata = c.client.drive.meta.batchQuery;
  c.client.drive.meta.batchQuery = async () => ({ code: 99991672 });
  let partial;
  await assert.rejects(
    c.finishDocument({ documentId: "doc_test", ownerId: "owner" }),
    (error) => {
      partial = error;
      return (
        error.stage === "metadata" && error.accessCheckCode === "API_99991672"
      );
    },
  );
  c.client.drive.meta.batchQuery = metadata;
  const result = await c.finishDocument({
    documentId: "doc_test",
    ownerId: "owner",
    startStage: "metadata",
    accessCheckCode: partial.accessCheckCode,
  });
  assert.equal(result.ownerAccess, "unverified");
  assert.equal(result.accessCheckCode, "API_99991672");
  assert.equal(calls.filter(([kind]) => kind === "share").length, 1);
});

test("media callback integration dispatches canonical markers without downloading or retaining resource keys", async (t) => {
  const { sdk, state } = boundary();
  const events = [];
  let downloads = 0;
  const c = new FeishuConnection({
    appId: "fake-app",
    appSecret: "fake",
    sdk,
    onMessage: (e) => events.push(e),
  });
  c.client.im.messageResource = {
    get: async () => {
      downloads++;
      throw new Error("must not download");
    },
  };
  await c.connect();
  t.after(() => c.close());
  for (const [type, body] of [
    ["image", { image_key: "SECRET_RESOURCE_KEY" }],
    [
      "post",
      {
        content: [
          [
            { tag: "text", text: "caption" },
            { tag: "img", image_key: "SECRET_RESOURCE_KEY" },
          ],
        ],
      },
    ],
    ["file", { file_key: "SECRET_RESOURCE_KEY", file_name: "secret-name" }],
    [
      "post",
      {
        content: [
          [
            {
              tag: "future_media",
              resource_key: "SECRET_RESOURCE_KEY",
              url: "https://invalid.example/secret-name",
            },
          ],
        ],
      },
    ],
  ]) {
    state.handlers["im.message.receive_v1"]({
      event_id: "e-" + type,
      sender: { sender_type: "user", sender_id: { open_id: "owner" } },
      message: {
        message_id: "m-" + type,
        chat_id: "dm",
        chat_type: "p2p",
        message_type: type,
        content: JSON.stringify(body),
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(
    events.map((e) => e.messageType),
    ["image", "post", "file", "post"],
  );
  assert.deepEqual(
    events[1].parts.map((p) => p.type),
    ["text", "image"],
  );
  assert.deepEqual(events[3].parts, [{ type: "unsupported", kind: "unknown" }]);
  assert.equal(downloads, 0);
  assert.ok(!JSON.stringify(events).includes("SECRET_RESOURCE_KEY"));
  assert.ok(!JSON.stringify(events).includes("secret-name"));
});
