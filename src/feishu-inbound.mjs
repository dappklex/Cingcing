// Phase-one receive contract: no downloads or retained resource keys. Receive
// posts use {title?,content:Node[][]}; send-side locale wrappers are rejected.
// Non-text parts are observation only and MUST NOT be submitted as caption text.
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const failures = new WeakMap();
const fail = (reason = "invalid_type") => {
  const error = Object.assign(new Error("Invalid Feishu inbound message"), {
    code: "INVALID_INPUT",
  });
  failures.set(error, { reason });
  throw error;
};
const at = (path, fn) => {
  try {
    return fn();
  } catch (error) {
    if (!failures.get(error)?.path)
      failures.set(error, {
        ...failures.get(error),
        path,
        reason: failures.get(error)?.reason ?? "internal_exception",
      });
    throw error;
  }
};
export const inboundFailureDiagnostic = (error) => ({
  path: failures.get(error)?.path ?? "raw",
  reason: failures.get(error)?.reason ?? "internal_exception",
  ...(failures.get(error)?.detail
    ? { detail: failures.get(error).detail }
    : {}),
});
const string = (v, max = 512, empty = false) => {
  if (typeof v === "string" && typeof v.isWellFormed !== "function")
    fail("unsupported_runtime");
  if (typeof v === "string" && v.length > max) fail("size_limit");
  return (
    typeof v === "string" &&
    v.length <= max &&
    (empty || Boolean(v.trim())) &&
    v.isWellFormed() &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v)
  );
};
const id = (v) => string(v) && !/[\r\n\t]/.test(v);
function fields(v, allowed) {
  if (!object(v)) fail();
  if (Object.keys(v).some((k) => !allowed.includes(k)))
    fail("unexpected_field");
}
const requireId = (v) => {
  if (!id(v))
    fail(v === undefined || v === "" ? "missing_identity" : "invalid_type");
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
  "createdAt",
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
function partsFor(type, content, manifest) {
  if (!object(content)) fail();
  if (type === "text") {
    fields(content, ["text"]);
    return [{ type: "text", text: requireText(content.text) }];
  }
  if (type === "image") {
    fields(content, ["image_key"]);
    const key = requireId(content.image_key);
    manifest?.push({ index: 0, key });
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
        const key = requireId(node.image_key);
        for (const k of ["width", "height", "origin_width", "origin_height"])
          if (
            node[k] !== undefined &&
            (!Number.isSafeInteger(node[k]) || node[k] < 1 || node[k] > 100000)
          )
            fail();
        if (images >= 32) fail();
        manifest?.push({ index: images, key });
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

// Diagnostics use only these fixed labels, never arbitrary field names/values.
const identityFields = ["container", "open_id", "union_id", "user_id"];
const identityTypes = [
  "undefined",
  "null",
  "array",
  "object",
  "string",
  "number",
  "boolean",
  "bigint",
  "symbol",
  "function",
  "unreadable",
];
const identityType = (value) =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
function senderIdentity(field, read, validate = (value) => value) {
  let value,
    readCompleted = false;
  try {
    value = read();
    readCompleted = true;
    return validate(value);
  } catch (caught) {
    const previous = failures.get(caught);
    const error = previous
      ? caught
      : Object.assign(new Error("Invalid Feishu inbound message"), {
          code: "INVALID_INPUT",
        });
    failures.set(error, {
      ...previous,
      reason: previous?.reason ?? "internal_exception",
      detail: {
        field,
        type: readCompleted ? identityType(value) : "unreadable",
      },
    });
    throw error;
  }
}
function safeIdentityDetail(value) {
  try {
    if (
      !value ||
      Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== 2
    )
      return undefined;
    const field = Object.getOwnPropertyDescriptor(value, "field"),
      type = Object.getOwnPropertyDescriptor(value, "type");
    if (
      !field ||
      !type ||
      !Object.hasOwn(field, "value") ||
      !Object.hasOwn(type, "value") ||
      !identityFields.includes(field.value) ||
      !identityTypes.includes(type.value)
    )
      return undefined;
    return { field: field.value, type: type.value };
  } catch {
    return undefined;
  }
}

// Sender is an extensible SDK boundary, not an authorization proof. Inspect
// the own field count (including non-enumerable/symbol keys), reject >32, then read
// only consumed fields. Unknown metadata is never traversed, copied or logged.
// sender_id remains strict; Runtime still authorizes the resulting actorId.
function projectSender(value) {
  if (!object(value)) fail();
  if (Reflect.ownKeys(value).length > 32) fail("size_limit");
  return {
    sender_type: value.sender_type,
    sender_id: senderIdentity("container", () => value.sender_id),
    tenant_key: value.tenant_key,
  };
}

export function parseFeishuInbound(raw, botId) {
  return at("raw", () => parseInbound(raw, botId));
}
// Only the explicitly bound host ingress sees this manifest. The ordinary
// WebSocket DTO, Runtime rows and provider wire never carry resource keys.
export function parseFeishuInboundWithManifest(raw, botId) {
  const privateManifest = [];
  const canonical = at("raw", () => parseInbound(raw, botId, privateManifest));
  return { canonical, privateManifest };
}
function parseInbound(raw, botId, manifest) {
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
  const sender = at("sender", () => projectSender(raw.sender));
  const senderId = at("sender_id", () =>
    senderIdentity(
      "container",
      () => sender.sender_id,
      (value) => {
        fields(value, ["open_id", "union_id", "user_id"]);
        return value;
      },
    ),
  );
  // Preserve Object.values' read-before-validation order while tagging only
  // the three known identity reads; unknown names were rejected above.
  const identityValues = at("sender_id", () =>
    Object.keys(senderId).map((field) => [
      field,
      senderIdentity(field, () => senderId[field]),
    ]),
  );
  for (const [field, value] of identityValues) {
    // Observed wire user_id can be null despite SDK optional-string typing.
    // Both unused auxiliary IDs treat only null as absent; open_id stays strict.
    if (value === null && ["user_id", "union_id"].includes(field)) continue;
    at("sender_id", () => senderIdentity(field, () => value, optionalId));
  }
  at("sender", () => optionalId(sender.tenant_key));
  const m = raw.message;
  at("message", () =>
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
    ]),
  );
  if (!["p2p", "group"].includes(m.chat_type)) at("message", () => fail());
  for (const k of ["create_time", "update_time", "user_agent"])
    if (m[k] !== undefined && !string(m[k], 4096, true)) fail();
  if (m.lark_agent_context !== undefined) {
    at("client_context", () => {
      fields(m.lark_agent_context, ["active_chat_id"]);
      optionalId(m.lark_agent_context.active_chat_id);
    });
  }
  at("content", () => {
    if (typeof m.content === "string" && Buffer.byteLength(m.content) > 1048576)
      fail("size_limit");
  });
  if (
    !id(m.message_type) ||
    !/^[a-z_]+$/.test(m.message_type) ||
    typeof m.content !== "string" ||
    Buffer.byteLength(m.content) > 1048576
  )
    fail();
  const content = at("content", () => {
    try {
      return JSON.parse(m.content);
    } catch {
      fail("invalid_json");
    }
  });
  const type = types.includes(m.message_type) ? m.message_type : "unknown";
  const parts = at(type === "post" ? "post_node" : "content", () =>
    partsFor(type, content, manifest),
  );
  const metadata = at("mentions", () => mentions(m.mentions));
  // The authenticated event's own creation time, in one explicit unit: Feishu
  // message.create_time is epoch milliseconds as a decimal string. Anything
  // else carries no time at all; consumers that need one must refuse it.
  const createdAt = /^\d{13}$/.test(m.create_time ?? "")
    ? Number(m.create_time)
    : undefined;
  const event = {
    eventId: at("raw", () => requireId(raw.event_id)),
    messageId: at("message", () => requireId(m.message_id)),
    chatId: at("message", () => requireId(m.chat_id)),
    chatType: m.chat_type,
    actorId: at("sender_id", () =>
      senderIdentity("open_id", () => senderId.open_id, requireId),
    ),
    senderType: "user",
    source: "feishu",
    mentions: metadata,
    mentionedBot: metadata.some((v) => v.openId === botId),
    messageType: type,
    parts,
    ...(type === "text" ? { text: parts[0].text } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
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
    if (
      event.createdAt !== undefined &&
      !(Number.isSafeInteger(event.createdAt) && event.createdAt >= 1)
    )
      return false;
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

export const ingressChannels = ["message", "card", "comment"];
export const ingressPhases = [
  "seen",
  "ignored",
  "parse_rejected",
  "parsed",
  "handler_failed",
];
const diagnosticPaths = [
  "raw",
  "sender",
  "sender_id",
  "message",
  "client_context",
  "mentions",
  "content",
  "post_node",
];
const diagnosticReasons = [
  "invalid_type",
  "unexpected_field",
  "missing_identity",
  "invalid_json",
  "size_limit",
  "unsupported_runtime",
  "internal_exception",
];
const safeCount = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
export function sanitizeIngressDiagnostics(value) {
  if (!value || typeof value !== "object") return null;
  const last = value.last;
  const detail =
    last?.channel === "message" &&
    last.phase === "parse_rejected" &&
    ["sender", "sender_id"].includes(last.path)
      ? safeIdentityDetail(
          Object.getOwnPropertyDescriptor(last, "detail")?.value,
        )
      : undefined;
  const receipt =
    last &&
    ingressChannels.includes(last.channel) &&
    ingressPhases.includes(last.phase)
      ? {
          channel: last.channel,
          phase: last.phase,
          path: diagnosticPaths.includes(last.path) ? last.path : null,
          reason: diagnosticReasons.includes(last.reason) ? last.reason : null,
          ...(detail ? { detail } : {}),
          at: safeCount(last.at),
          generation: safeCount(last.generation),
        }
      : null;
  const version = (v) =>
    typeof v === "string" && /^[0-9][0-9A-Za-z.+-]{0,63}$/.test(v) ? v : null;
  return {
    counters: Object.fromEntries(
      ingressChannels.map((c) => [
        c,
        Object.fromEntries(
          ingressPhases.map((p) => [p, safeCount(value.counters?.[c]?.[p])]),
        ),
      ]),
    ),
    last: receipt,
    runtime: {
      node: version(value.runtime?.node),
      v8: version(value.runtime?.v8),
      isWellFormed: value.runtime?.isWellFormed === true,
    },
  };
}
