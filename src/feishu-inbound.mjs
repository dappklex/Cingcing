// Phase-one receive contract: no downloads or retained resource keys. Receive
// posts use {title?,content:Node[][]}; send-side locale wrappers are rejected.
// Non-text parts are observation only and MUST NOT be submitted as caption text.
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fail = () => {
  throw Object.assign(new Error("Invalid Feishu inbound message"), {
    code: "INVALID_INPUT",
  });
};
const string = (v, max = 512, empty = false) =>
  typeof v === "string" &&
  v.length <= max &&
  (empty || Boolean(v.trim())) &&
  v.isWellFormed() &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v);
const id = (v) => string(v) && !/[\r\n\t]/.test(v);
function fields(v, allowed) {
  if (!object(v) || Object.keys(v).some((k) => !allowed.includes(k))) fail();
}
const requireId = (v) => {
  if (!id(v)) fail();
  return v;
};
// SDK 1.76.0 receive_v1 optional string metadata may be empty. Normalize
// empty placeholders away; authoritative identities still use requireId.
const optionalId = (v) =>
  v === undefined || v === "" ? undefined : requireId(v);
const requireText = (v, empty = false) => {
  if (!string(v, 50000, empty)) fail();
  return v;
};
const types = [
  "text",
  "image",
  "post",
  "file",
  "audio",
  "media",
  "sticker",
  "interactive",
  "share_chat",
  "share_user",
  "merge_forward",
  "system",
  "folder",
  "location",
  "unknown",
];
const unsupportedKinds = [
  "file",
  "audio",
  "media",
  "sticker",
  "interactive",
  "share_chat",
  "share_user",
  "merge_forward",
  "system",
  "folder",
  "location",
  "unknown",
  "link",
  "mention",
  "emoji",
  "code",
  "markdown",
  "separator",
];
const routeFields = [
  "eventId",
  "messageId",
  "chatId",
  "chatType",
  "actorId",
  "senderType",
  "source",
  "mentionedBot",
  "mentions",
  "parentId",
  "rootId",
  "threadId",
  "messageType",
  "parts",
  "text",
];
function mentions(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 100) fail();
  return raw.map((m) => {
    fields(m, ["id", "key", "name", "mentioned_type", "tenant_key"]);
    fields(m.id, ["open_id", "user_id", "union_id"]);
    const result = {};
    for (const [a, b] of [
      ["open_id", "openId"],
      ["user_id", "userId"],
      ["union_id", "unionId"],
    ])
      if (optionalId(m.id[a]) !== undefined) result[b] = m.id[a];
    if (!Object.keys(result).length) fail();
    for (const [a, b] of [
      ["key", "key"],
      ["name", "name"],
      ["mentioned_type", "mentionedType"],
      ["tenant_key", "tenantKey"],
    ])
      if (optionalId(m[a]) !== undefined) result[b] = m[a];
    return result;
  });
}
function partsFor(type, content) {
  if (!object(content)) fail();
  if (type === "text") {
    fields(content, ["text"]);
    return [{ type: "text", text: requireText(content.text) }];
  }
  if (type === "image") {
    fields(content, ["image_key"]);
    requireId(content.image_key);
    return [{ type: "image", index: 0 }];
  }
  if (type !== "post") return [{ type: "unsupported", kind: type }]; // Opaque body, never copied or interpreted.
  fields(content, ["title", "content"]);
  if (content.title !== undefined) requireText(content.title, true);
  if (!Array.isArray(content.content) || content.content.length > 128) fail();
  const parts = [];
  let images = 0;
  if (content.title)
    parts.push({ type: "text", role: "title", text: content.title });
  for (const [i, row] of content.content.entries()) {
    if (!Array.isArray(row) || row.length > 128) fail();
    if (i || parts.length) parts.push({ type: "break" });
    for (const node of row) {
      if (!object(node) || !id(node.tag)) fail();
      if (node.tag === "text") {
        fields(node, ["tag", "text", "style", "un_escape"]);
        requireText(node.text, true);
        if (
          node.style !== undefined &&
          (!Array.isArray(node.style) ||
            node.style.length > 8 ||
            node.style.some(
              (s) =>
                !["bold", "italic", "underline", "lineThrough"].includes(s),
            ))
        )
          fail();
        if (node.un_escape !== undefined && typeof node.un_escape !== "boolean")
          fail();
        parts.push({ type: "text", text: node.text });
      } else if (node.tag === "img") {
        fields(node, [
          "tag",
          "image_key",
          "width",
          "height",
          "origin_width",
          "origin_height",
        ]);
        requireId(node.image_key);
        for (const k of ["width", "height", "origin_width", "origin_height"])
          if (
            node[k] !== undefined &&
            (!Number.isSafeInteger(node[k]) || node[k] < 1 || node[k] > 100000)
          )
            fail();
        if (images >= 32) fail();
        parts.push({ type: "image", index: images++ });
      } else {
        const schemas = {
          at: ["user_id", "user_name"],
          a: ["text", "href"],
          md: ["text"],
          media: ["file_key", "image_key"],
          emotion: ["emoji_type"],
          code_block: ["text", "language"],
          hr: [],
        };
        // Future node bodies are opaque and already bounded by the whole
        // message limit. Discard them, including keys/URLs; known nodes keep
        // their strict schemas so malformed known content is never reclassified.
        if (Object.hasOwn(schemas, node.tag)) {
          fields(node, ["tag", ...schemas[node.tag]]);
          for (const k of Object.keys(node).filter((k) => k !== "tag"))
            requireText(node[k], true);
        }
        const kinds = {
          at: "mention",
          a: "link",
          md: "markdown",
          media: "media",
          emotion: "emoji",
          code_block: "code",
          hr: "separator",
        };
        const kind = Object.hasOwn(kinds, node.tag)
          ? kinds[node.tag]
          : "unknown";
        parts.push({ type: "unsupported", kind });
      }
      if (parts.length > 256) fail();
    }
  }
  if (!parts.length || parts.length > 256) fail();
  return parts;
}

export function parseFeishuInbound(raw, botId) {
  if (!object(raw)) fail();
  if (raw.sender?.sender_type !== "user") return null;
  requireId(botId);
  fields(raw, [
    "event_id",
    "sender",
    "message",
    "event_type",
    "tenant_key",
    "create_time",
    "ts",
    "uuid",
    "token",
    "app_id",
    "type",
    "schema",
  ]);
  for (const k of Object.keys(raw).filter(
    (k) => !["sender", "message"].includes(k),
  ))
    if (!string(raw[k], 4096, true)) fail();
  fields(raw.sender, ["sender_type", "sender_id", "tenant_key"]);
  fields(raw.sender.sender_id, ["open_id", "union_id", "user_id"]);
  for (const value of Object.values(raw.sender.sender_id)) optionalId(value);
  optionalId(raw.sender.tenant_key);
  const m = raw.message;
  fields(m, [
    "message_id",
    "root_id",
    "parent_id",
    "create_time",
    "update_time",
    "chat_id",
    "thread_id",
    "chat_type",
    "message_type",
    "content",
    "mentions",
    "user_agent",
    "lark_agent_context",
  ]);
  if (!["p2p", "group"].includes(m.chat_type)) fail();
  for (const k of ["create_time", "update_time", "user_agent"])
    if (m[k] !== undefined && !string(m[k], 4096, true)) fail();
  if (m.lark_agent_context !== undefined) {
    fields(m.lark_agent_context, ["active_chat_id"]);
    optionalId(m.lark_agent_context.active_chat_id);
  }
  if (
    !id(m.message_type) ||
    !/^[a-z_]+$/.test(m.message_type) ||
    typeof m.content !== "string" ||
    Buffer.byteLength(m.content) > 1048576
  )
    fail();
  let content;
  try {
    content = JSON.parse(m.content);
  } catch {
    fail();
  }
  const type = types.includes(m.message_type) ? m.message_type : "unknown";
  const parts = partsFor(type, content);
  const metadata = mentions(m.mentions);
  const event = {
    eventId: requireId(raw.event_id),
    messageId: requireId(m.message_id),
    chatId: requireId(m.chat_id),
    chatType: m.chat_type,
    actorId: requireId(raw.sender.sender_id.open_id),
    senderType: "user",
    source: "feishu",
    mentions: metadata,
    mentionedBot: metadata.some((v) => v.openId === botId),
    messageType: type,
    parts,
    ...(type === "text" ? { text: parts[0].text } : {}),
  };
  for (const [a, b] of [
    ["parent_id", "parentId"],
    ["root_id", "rootId"],
    ["thread_id", "threadId"],
  ])
    if (optionalId(m[a]) !== undefined) event[b] = m[a];
  return event;
}

export function isCanonicalFeishuInbound(event) {
  try {
    fields(event, routeFields);
    for (const k of ["eventId", "messageId", "chatId", "actorId"])
      requireId(event[k]);
    if (
      event.senderType !== "user" ||
      event.source !== "feishu" ||
      !["p2p", "group"].includes(event.chatType) ||
      !types.includes(event.messageType) ||
      typeof event.mentionedBot !== "boolean"
    )
      return false;
    for (const k of ["parentId", "rootId", "threadId"])
      if (event[k] !== undefined) requireId(event[k]);
    if (!Array.isArray(event.mentions) || event.mentions.length > 100)
      return false;
    for (const m of event.mentions) {
      fields(m, [
        "openId",
        "userId",
        "unionId",
        "key",
        "name",
        "mentionedType",
        "tenantKey",
      ]);
      if (!["openId", "userId", "unionId"].some((k) => id(m[k]))) return false;
      for (const v of Object.values(m)) requireId(v);
    }
    if (
      !Array.isArray(event.parts) ||
      !event.parts.length ||
      event.parts.length > 256
    )
      return false;
    let index = 0;
    for (const p of event.parts) {
      if (p?.type === "text") {
        fields(p, ["type", "text", "role"]);
        requireText(p.text, true);
        if (p.role !== undefined && p.role !== "title") return false;
      } else if (p?.type === "image") {
        fields(p, ["type", "index"]);
        if (p.index !== index++ || index > 32) return false;
      } else if (p?.type === "break") fields(p, ["type"]);
      else if (p?.type === "unsupported") {
        fields(p, ["type", "kind"]);
        if (!unsupportedKinds.includes(p.kind)) return false;
      } else return false;
    }
    if (event.messageType === "text")
      return (
        event.parts.length === 1 &&
        event.parts[0].type === "text" &&
        event.text === event.parts[0].text &&
        string(event.text, 50000)
      );
    return event.text === undefined;
  } catch {
    return false;
  }
}
