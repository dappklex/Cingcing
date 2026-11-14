import test from "node:test";
import assert from "node:assert/strict";
import {
  parseFeishuInbound,
  inboundFailureDiagnostic,
  sanitizeIngressDiagnostics,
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

// Locked SDK 1.76.0 types/index.d.ts, im.message.receive_v1: all known
// optional receive metadata is accepted, without copying unused SDK fields.
const sdkText = () => ({
  ...raw("text", { text: "ordinary text" }),
  token: "fake-token",
  create_time: "1",
  event_type: "im.message.receive_v1",
  tenant_key: "tenant",
  ts: "1",
  uuid: "uuid",
  type: "event_callback",
  app_id: "fake-app",
  sender: {
    sender_type: "user",
    sender_id: { open_id: "owner", user_id: "user", union_id: "union" },
    tenant_key: "tenant",
  },
  message: {
    ...raw("text", { text: "ordinary text" }).message,
    root_id: "root",
    parent_id: "parent",
    create_time: "1",
    update_time: "2",
    thread_id: "thread",
    mentions: [
      {
        key: "@_user_1",
        id: { open_id: "bot", user_id: "bot-user", union_id: "bot-union" },
        mentioned_type: "app",
        name: "Bot",
        tenant_key: "tenant",
      },
    ],
    user_agent: "fake-client",
    lark_agent_context: { active_chat_id: "active-chat" },
  },
});

test("SDK 1.76.0 text receive metadata preserves routing and drops unused transport fields", () => {
  const event = parse(sdkText());
  assert.equal(event.text, "ordinary text");
  assert.equal(event.mentionedBot, true);
  assert.equal(event.parentId, "parent");
  assert.equal(event.rootId, "root");
  assert.equal(event.threadId, "thread");
  assert.equal(isCanonicalFeishuInbound(event), true);
  for (const field of [
    "token",
    "user_agent",
    "lark_agent_context",
    "tenant_key",
  ])
    assert.equal(Object.hasOwn(event, field), false);
});

for (const [name, mutate] of [
  [
    "unused envelope strings",
    (r) => {
      r.token = "";
      r.create_time = "";
    },
  ],
  [
    "unused sender metadata",
    (r) => {
      r.sender.sender_id.union_id = "";
      r.sender.sender_id.user_id = "";
      r.sender.tenant_key = "";
    },
  ],
  [
    "absent reply IDs",
    (r) => {
      r.message.root_id = "";
      r.message.parent_id = "";
      r.message.thread_id = "";
    },
  ],
  [
    "unused client metadata",
    (r) => {
      r.message.user_agent = "";
      r.message.lark_agent_context.active_chat_id = "";
    },
  ],
  [
    "optional mention metadata",
    (r) => {
      Object.assign(r.message.mentions[0], {
        name: "",
        tenant_key: "",
        mentioned_type: "",
      });
      r.message.mentions[0].id.union_id = "";
    },
  ],
]) {
  test(`SDK optional string metadata tolerates empty ${name} without inventing identity`, () => {
    const r = sdkText();
    mutate(r);
    const event = parse(r);
    assert.equal(event.text, "ordinary text");
    assert.equal(event.actorId, "owner");
    assert.equal(event.mentionedBot, true);
    assert.equal(isCanonicalFeishuInbound(event), true);
    if (name === "absent reply IDs")
      for (const field of ["parentId", "rootId", "threadId"])
        assert.equal(Object.hasOwn(event, field), false);
  });
}

test("empty SDK metadata never supplies required owner or message identity", () => {
  for (const mutate of [
    (r) => {
      r.sender.sender_id.open_id = "";
    },
    (r) => {
      r.event_id = "";
    },
    (r) => {
      r.message.message_id = "";
    },
    (r) => {
      r.message.chat_id = "";
    },
    (r) => {
      r.message.mentions[0].id = { open_id: "", user_id: "", union_id: "" };
    },
  ]) {
    const r = sdkText();
    mutate(r);
    assert.throws(() => parse(r), { code: "INVALID_INPUT" });
  }
});

test("unknown post payload is discarded as one fixed unsupported marker without interpreting caption or resources", () => {
  const event = parse(
    raw("post", {
      content: [
        [
          { tag: "text", text: "/clear PRIVATE_CAPTION" },
          {
            tag: "future_media",
            resource_key: "FAKE_RESOURCE_KEY",
            url: "https://invalid.example/PRIVATE_URL",
            payload: { text: "PRIVATE_RAW", projectId: "forged" },
          },
        ],
      ],
    }),
  );
  assert.deepEqual(event.parts, [
    { type: "text", text: "/clear PRIVATE_CAPTION" },
    { type: "unsupported", kind: "unknown" },
  ]);
  assert.equal(event.text, undefined);
  assert.equal(isCanonicalFeishuInbound(event), true);
  for (const secret of [
    "FAKE_RESOURCE_KEY",
    "PRIVATE_URL",
    "PRIVATE_RAW",
    "future_media",
    "forged",
  ])
    assert.ok(!JSON.stringify(event).includes(secret));
});

test("unknown post payload does not bypass routing or whole-payload limits", () => {
  const make = () =>
    raw("post", {
      content: [[{ tag: "future_media", resource_key: "FAKE_RESOURCE_KEY" }]],
    });
  for (const mutate of [
    (r) => {
      r.sender.sender_id.open_id = "";
    },
    (r) => {
      r.event_id = "";
    },
    (r) => {
      r.message.chat_id = "";
    },
    (r) => {
      r.message.chat_type = "unknown";
    },
    (r) => {
      r.message.parent_id = {};
    },
    (r) => {
      r.message.content = JSON.stringify({
        content: [[{ tag: "future_media", payload: "x".repeat(1048576) }]],
      });
    },
  ]) {
    const r = make();
    mutate(r);
    assert.throws(() => parse(r), { code: "INVALID_INPUT" });
  }
});

test("known post nodes remain strict even when opaque future nodes are observable", () => {
  for (const node of [
    { tag: "text", text: "caption", resource_key: "FAKE_RESOURCE_KEY" },
    { tag: "img", image_key: {} },
    { tag: "a", text: "link", href: {} },
    { tag: "media", file_key: "key", payload: {} },
  ])
    assert.throws(() => parse(raw("post", { content: [[node]] })), {
      code: "INVALID_INPUT",
    });
});

for (const [path, reason, mutate] of [
  [
    "raw",
    "unexpected_field",
    (r) => {
      r.PRIVATE = "SECRET";
    },
  ],
  [
    "sender_id",
    "missing_identity",
    (r) => {
      delete r.sender.sender_id.open_id;
    },
  ],
  [
    "message",
    "unexpected_field",
    (r) => {
      r.message.PRIVATE = "SECRET";
    },
  ],
  [
    "client_context",
    "unexpected_field",
    (r) => {
      r.message.lark_agent_context = { PRIVATE: "SECRET" };
    },
  ],
  [
    "mentions",
    "invalid_type",
    (r) => {
      r.message.mentions = "SECRET";
    },
  ],
  [
    "content",
    "invalid_json",
    (r) => {
      r.message.content = "SECRET";
    },
  ],
  [
    "content",
    "size_limit",
    (r) => {
      r.message.content = "x".repeat(1048577);
    },
  ],
  [
    "post_node",
    "invalid_type",
    (r) => {
      r.message.message_type = "post";
      r.message.content = '{"content":[[null]]}';
    },
  ],
])
  test(`fixed diagnostic ${path}/${reason} excludes input`, () => {
    const r = raw("text", { text: "SECRET" });
    mutate(r);
    assert.throws(
      () => parse(r),
      (e) => {
        const diagnostic = inboundFailureDiagnostic(e);
        assert.deepEqual(
          { path: diagnostic.path, reason: diagnostic.reason },
          { path, reason },
        );
        assert.equal(
          JSON.stringify(inboundFailureDiagnostic(e)).includes("SECRET"),
          false,
        );
        return e.code === "INVALID_INPUT";
      },
    );
  });
test("missing runtime string capability is explicit without a permissive fallback", () => {
  const original = String.prototype.isWellFormed;
  try {
    String.prototype.isWellFormed = undefined;
    assert.throws(
      () => parse(raw("text", { text: "SECRET" })),
      (e) => inboundFailureDiagnostic(e).reason === "unsupported_runtime",
    );
  } finally {
    String.prototype.isWellFormed = original;
  }
});
test("diagnostic projection bounds arbitrary maps, values and runtime fields", () => {
  const d = sanitizeIngressDiagnostics({
    counters: {
      SECRET: { SECRET: 2 },
      message: { seen: Infinity, parsed: Number.MAX_SAFE_INTEGER },
    },
    last: {
      channel: "message",
      phase: "parse_rejected",
      path: "SECRET",
      reason: "SECRET",
      at: 123,
      generation: 1,
      SECRET: "SECRET",
    },
    runtime: {
      node: "SECRET secret",
      v8: "12.0",
      isWellFormed: true,
      SECRET: "SECRET",
    },
    SECRET: "SECRET",
  });
  assert.equal(Object.keys(d.counters).length, 3);
  assert.equal(Object.keys(d.counters.message).length, 5);
  assert.equal(d.counters.message.seen, 0);
  assert.equal(JSON.stringify(d).includes("SECRET"), false);
});

test("sender projection accepts at most 32 own fields and never reads optional metadata", () => {
  const input = raw("text", { text: "literal" });
  const expected = parse(input);
  for (let i = 0; i < 30; i++)
    Object.defineProperty(input.sender, `meta_${i}`, {
      enumerable: true,
      get() {
        throw Error("PRIVATE_METADATA_MUST_NOT_BE_READ");
      },
    });
  assert.equal(Reflect.ownKeys(input.sender).length, 32);
  assert.deepEqual(parse(input), expected);
  input.sender.extra = "PRIVATE_RESOURCE";
  assert.throws(
    () => parse(input),
    (e) => {
      assert.deepEqual(inboundFailureDiagnostic(e), {
        path: "sender",
        reason: "size_limit",
      });
      return e.code === "INVALID_INPUT";
    },
  );
});
test("sender projection cannot supply missing known identities or relax other boundaries", () => {
  for (const mutate of [
    (r) => {
      delete r.sender.sender_id.open_id;
      r.sender.actorId = "owner";
    },
    (r) => {
      r.sender.sender_id.open_id = {};
    },
    (r) => {
      r.sender.sender_id.extra = "PRIVATE";
    },
    (r) => {
      r.sender.tenant_key = {};
    },
    (r) => {
      r.message.extra = "PRIVATE";
    },
    (r) => {
      r.extra = "PRIVATE";
    },
  ]) {
    const input = raw("text", { text: "literal" });
    input.sender.metadata = "PRIVATE";
    mutate(input);
    assert.throws(() => parse(input), { code: "INVALID_INPUT" });
  }
  const app = raw("text", { text: "literal" });
  app.sender.sender_type = "app";
  app.sender.senderType = "user";
  app.sender.actorId = "owner";
  assert.equal(parse(app), null);
});

for (const field of ["container", "open_id", "union_id", "user_id"])
  for (const [type, value] of [
    ["null", null],
    ["object", {}],
    ["array", []],
    ["number", 7],
    ["boolean", false],
  ])
    if (!(type === "null" && ["user_id", "union_id"].includes(field)))
      test(`sender-id fixed detail distinguishes ${field}/${type} without relaxing validation`, () => {
        const r = raw("text", { text: "PRIVATE_BODY" });
        if (field === "container") r.sender.sender_id = value;
        else r.sender.sender_id[field] = value;
        assert.throws(
          () => parse(r),
          (e) => {
            const d = inboundFailureDiagnostic(e);
            assert.equal(d.path, "sender_id");
            const missingOpenId = field === "container" && type === "object";
            assert.equal(
              d.reason,
              missingOpenId ? "missing_identity" : "invalid_type",
            );
            assert.deepEqual(
              d.detail,
              missingOpenId
                ? { field: "open_id", type: "undefined" }
                : { field, type },
            );
            assert.equal(JSON.stringify(d).includes("PRIVATE"), false);
            return true;
          },
        );
      });
for (const field of ["container", "open_id", "union_id", "user_id"])
  test(`sender-id getter exception reports only fixed ${field}/unreadable`, () => {
    const r = raw("text", { text: "PRIVATE_BODY" });
    if (field === "container")
      Object.defineProperty(r.sender, "sender_id", {
        enumerable: true,
        get() {
          throw Error("PRIVATE_GETTER");
        },
      });
    else
      Object.defineProperty(r.sender.sender_id, field, {
        enumerable: true,
        get() {
          throw Error("PRIVATE_GETTER");
        },
      });
    assert.throws(
      () => parse(r),
      (e) => {
        const d = inboundFailureDiagnostic(e);
        assert.equal(d.path, field === "container" ? "sender" : "sender_id");
        assert.equal(d.reason, "internal_exception");
        assert.deepEqual(d.detail, { field, type: "unreadable" });
        assert.equal(JSON.stringify(d).includes("PRIVATE"), false);
        return true;
      },
    );
  });
test("sender-id string/container, missing required identity and optional empties stay distinct", () => {
  const r = raw("text", { text: "literal" });
  r.sender.sender_id = "PRIVATE";
  assert.throws(
    () => parse(r),
    (e) => {
      assert.deepEqual(inboundFailureDiagnostic(e).detail, {
        field: "container",
        type: "string",
      });
      return true;
    },
  );
  const absent = raw("text", { text: "literal" });
  delete absent.sender.sender_id.open_id;
  assert.throws(
    () => parse(absent),
    (e) => {
      assert.equal(inboundFailureDiagnostic(e).reason, "missing_identity");
      assert.deepEqual(inboundFailureDiagnostic(e).detail, {
        field: "open_id",
        type: "undefined",
      });
      return true;
    },
  );
  const optional = raw("text", { text: "literal" });
  optional.sender.sender_id.user_id = "";
  optional.sender.sender_id.union_id = undefined;
  assert.equal(parse(optional).actorId, "owner");
  optional.sender.sender_id.open_id = "bad\nidentity";
  assert.throws(
    () => parse(optional),
    (e) => {
      assert.deepEqual(inboundFailureDiagnostic(e).detail, {
        field: "open_id",
        type: "string",
      });
      return true;
    },
  );
});
test("sender-id unknown property getter is never evaluated or named in diagnostics", () => {
  const r = raw("text", { text: "literal" });
  let reads = 0;
  Object.defineProperty(r.sender.sender_id, "PRIVATE_UNKNOWN", {
    enumerable: true,
    get() {
      reads++;
      throw Error("PRIVATE");
    },
  });
  assert.throws(
    () => parse(r),
    (e) => {
      const d = inboundFailureDiagnostic(e);
      assert.equal(d.reason, "unexpected_field");
      assert.equal(JSON.stringify(d).includes("PRIVATE"), false);
      return true;
    },
  );
  assert.equal(reads, 0);
});
test("sender-id diagnostic detail accepts only fixed own-data fields and type enums", () => {
  const last = {
    channel: "message",
    phase: "parse_rejected",
    path: "sender_id",
    reason: "invalid_type",
    at: 1,
    generation: 1,
  };
  const safe = { field: "union_id", type: "null" };
  assert.deepEqual(
    sanitizeIngressDiagnostics({ last: { ...last, detail: safe } }).last.detail,
    safe,
  );
  for (const detail of [
    { field: "PRIVATE", type: "null" },
    { field: "open_id", type: "PRIVATE" },
    { ...safe, PRIVATE: "PRIVATE" },
  ]) {
    const d = sanitizeIngressDiagnostics({ last: { ...last, detail } });
    assert.equal(Object.hasOwn(d.last, "detail"), false);
    assert.equal(JSON.stringify(d).includes("PRIVATE"), false);
  }
  for (const changed of [
    { phase: "parsed" },
    { channel: "card" },
    { path: "content" },
  ])
    assert.equal(
      Object.hasOwn(
        sanitizeIngressDiagnostics({
          last: { ...last, ...changed, detail: safe },
        }).last,
        "detail",
      ),
      false,
    );
  let reads = 0;
  const accessor = Object.defineProperty({ type: "null" }, "field", {
    enumerable: true,
    get() {
      reads++;
      return "open_id";
    },
  });
  assert.equal(
    Object.hasOwn(
      sanitizeIngressDiagnostics({ last: { ...last, detail: accessor } }).last,
      "detail",
    ),
    false,
  );
  assert.equal(reads, 0);
});

for (const auxiliary of [
  { user_id: null },
  { union_id: null },
  { user_id: null, union_id: null },
])
  test(`nullable auxiliary sender IDs ${Object.keys(auxiliary).join("+")} equal absent metadata`, () => {
    for (const [kind, content] of [
      ["text", { text: "literal" }],
      ["image", { image_key: "PRIVATE_RESOURCE" }],
    ]) {
      const r = raw(kind, content),
        baseline = parse(r);
      Object.assign(r.sender.sender_id, auxiliary);
      assert.deepEqual(parse(r), baseline);
      r.message.chat_type = "group";
      const group = raw(kind, content);
      group.message.chat_type = "group";
      assert.deepEqual(parse(r), parse(group));
    }
  });
test("sender auxiliary null normalization never changes other optional ID boundaries", () => {
  const tenant = raw("text", { text: "literal" });
  tenant.sender.sender_id.user_id = null;
  tenant.sender.tenant_key = null;
  assert.throws(() => parse(tenant), { code: "INVALID_INPUT" });
  const mention = raw("text", { text: "literal" });
  mention.sender.sender_id.user_id = null;
  mention.message.mentions = [{ id: { open_id: "bot", user_id: null } }];
  assert.throws(() => parse(mention), { code: "INVALID_INPUT" });
  for (const value of [null, undefined, "", {}, []]) {
    const r = raw("text", { text: "literal" });
    Object.assign(r.sender.sender_id, {
      open_id: value,
      user_id: null,
      union_id: null,
    });
    assert.throws(() => parse(r), { code: "INVALID_INPUT" });
  }
});
