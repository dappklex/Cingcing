import test from "node:test";
import assert from "node:assert/strict";
import {
  parseFeishuInbound,
  isCanonicalFeishuInbound,
} from "../src/feishu-inbound.mjs";
const raw = (type, content) => ({
  event_id: "e",
  sender: { sender_type: "user", sender_id: { open_id: "owner" } },
  message: {
    message_id: "m",
    chat_id: "chat",
    chat_type: "p2p",
    message_type: type,
    content: JSON.stringify(content),
  },
});
const parse = (r) => parseFeishuInbound(r, "bot");

test("text remains literal and canonical metadata comes only from typed server fields", () => {
  const r = raw("text", { text: "@bot /clear" });
  r.message.parent_id = "parent";
  r.message.root_id = "root";
  r.message.thread_id = "thread";
  const event = parse(r);
  assert.equal(event.mentionedBot, false);
  assert.deepEqual(event.parts, [{ type: "text", text: "@bot /clear" }]);
  assert.equal(event.parentId, "parent");
  assert.equal(event.rootId, "root");
  assert.equal(event.threadId, "thread");
  assert.equal(isCanonicalFeishuInbound(event), true);
  r.message.mentions = [{ id: { open_id: "bot" }, name: "another name" }];
  assert.equal(parse(r).mentionedBot, true);
});

test("image validates then discards its resource key, retaining only an ordinal", () => {
  const event = parse(raw("image", { image_key: "SECRET_RESOURCE_KEY" }));
  assert.equal(event.messageType, "image");
  assert.deepEqual(event.parts, [{ type: "image", index: 0 }]);
  assert.equal(event.text, undefined);
  assert.ok(!JSON.stringify(event).includes("SECRET_RESOURCE_KEY"));
});

test("receive post preserves title, paragraphs, text/image order without extracting a command", () => {
  const r = raw("post", {
    title: "/clear",
    content: [
      [
        { tag: "text", text: "caption" },
        { tag: "img", image_key: "SECRET_RESOURCE_KEY" },
      ],
      [
        { tag: "img", image_key: "SECOND_RESOURCE_KEY" },
        { tag: "text", text: "tail" },
      ],
    ],
  });
  const event = parse(r);
  assert.deepEqual(event.parts, [
    { type: "text", role: "title", text: "/clear" },
    { type: "break" },
    { type: "text", text: "caption" },
    { type: "image", index: 0 },
    { type: "break" },
    { type: "image", index: 1 },
    { type: "text", text: "tail" },
  ]);
  assert.equal(event.text, undefined);
  assert.equal(event.mentionedBot, false);
  assert.ok(!JSON.stringify(event).includes("RESOURCE_KEY"));
});

test("unknown/unsupported nodes and message types never silently become captions", () => {
  for (const node of [
    { tag: "unknown" },
    { tag: "md", text: "/clear" },
    { tag: "a", text: "link", href: "https://invalid.example/no-fetch" },
  ]) {
    const event = parse(
      raw("post", { content: [[{ tag: "text", text: "caption" }, node]] }),
    );
    assert.equal(event.messageType, "post");
    assert.equal(event.parts.at(-1).type, "unsupported");
    assert.equal(event.text, undefined);
  }
  const event = parse(
    raw("file", { file_key: "SECRET_RESOURCE_KEY", file_name: "private.png" }),
  );
  assert.deepEqual(event.parts, [{ type: "unsupported", kind: "file" }]);
  assert.ok(!JSON.stringify(event).includes("private.png"));
  assert.ok(!JSON.stringify(event).includes("RESOURCE_KEY"));
});

test("an at node cannot impersonate authoritative mentions", () => {
  const event = parse(
    raw("post", { content: [[{ tag: "at", user_id: "bot" }]] }),
  );
  assert.equal(event.mentionedBot, false);
  assert.deepEqual(event.parts, [{ type: "unsupported", kind: "mention" }]);
});

for (const mutate of [
  (r) => {
    r.message.chat_type = "unknown";
  },
  (r) => {
    r.message.projectId = "forged";
  },
  (r) => {
    r.sender.sender_id.agentId = "forged";
  },
  (r) => {
    r.message.mentions = [{ id: { open_id: "bot" }, arbitrary: "secret" }];
  },
  (r) => {
    r.message.parent_id = {};
  },
  (r) => {
    r.message.content = '{"text":"hi","resource_key":"secret"}';
  },
  (r) => {
    r.message.content = "null";
  },
  (r) => {
    r.message.content = '{"text":5}';
  },
]) {
  test("unknown or malformed metadata fails closed with a fixed error", () => {
    const r = raw("text", { text: "hi" });
    mutate(r);
    assert.throws(
      () => parse(r),
      (e) =>
        e.code === "INVALID_INPUT" &&
        e.message === "Invalid Feishu inbound message",
    );
  });
}

test("malformed post is rejected rather than skipping nodes or using send-locale wrappers", () => {
  for (const content of [
    { zh_cn: { content: [] } },
    { content: [null] },
    { content: [[{ tag: "text", text: "a", projectId: "forged" }]] },
    { content: [[{ tag: "img", image_key: {} }]] },
  ])
    assert.throws(() => parse(raw("post", content)), { code: "INVALID_INPUT" });
});

test("bot/app senders are ignored before parsing their body", () => {
  const r = raw("image", null);
  r.sender.sender_type = "app";
  assert.equal(parse(r), null);
});

test("canonical messages reject injected resource metadata and incomplete origin", () => {
  const event = parse(raw("image", { image_key: "secret" }));
  for (const patch of [
    { resourceKey: "secret" },
    { raw: {} },
    { chatType: undefined },
    { senderType: "app" },
    { parts: [{ type: "image", index: 0, imageKey: "secret" }] },
  ])
    assert.equal(isCanonicalFeishuInbound({ ...event, ...patch }), false);
});

test("prototype-shaped node tags remain opaque unsupported nodes", () => {
  for (const tag of ["constructor", "__proto__"])
    assert.deepEqual(parse(raw("post", { content: [[{ tag }]] })).parts, [
      { type: "unsupported", kind: "unknown" },
    ]);
});

test("bounded schemas reject over-limit inputs rather than silently truncating", () => {
  for (const r of [
    raw("text", { text: "x".repeat(50001) }),
    raw("post", {
      content: [
        Array.from({ length: 33 }, () => ({ tag: "img", image_key: "key" })),
      ],
    }),
  ])
    assert.throws(() => parse(r), { code: "INVALID_INPUT" });
});

test("user parsing requires a real bound bot identity rather than matching absent IDs", () => {
  const r = raw("image", { image_key: "key" });
  r.message.mentions = [{ id: { union_id: "union-only" } }];
  assert.throws(() => parseFeishuInbound(r, undefined), {
    code: "INVALID_INPUT",
  });
});
