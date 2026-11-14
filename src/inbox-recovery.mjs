import { isCanonicalFeishuInbound } from "./feishu-inbound.mjs";

const TTL = 600_000,
  MAX_OBSERVATIONS = 350,
  MAX_PAGE_BYTES = 1_048_576;
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const id = (v) =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 512 &&
  v.isWellFormed() &&
  !/[\s\x00-\x1f\x7f]/u.test(v);
const failure = (code) =>
  Object.assign(
    new Error(
      code === "HISTORICAL_COMMAND"
        ? "旧原生命令不能补投，请在当前会话重新发送。"
        : `收件检查失败（${code}）；请重新核对来源，不能据此判断没有漏收。`,
    ),
    { code },
  );
const safe = (error) => {
  let code;
  try {
    code = error?.code;
  } catch {
    /* Do not expose upstream accessors. */
  }
  return failure(
    typeof code === "string" &&
      /^(AUTHORITY_CHANGED|SOURCE_UNVERIFIED|INVALID_INPUT|INVALID_RESPONSE|CAPACITY|EXPIRED|HISTORICAL_COMMAND|TIMEOUT|TRANSPORT_ERROR|API_[0-9]{1,10})$/.test(
        code,
      )
      ? code
      : "UNAVAILABLE",
  );
};
function args(input, keys) {
  if (
    !object(input) ||
    Object.keys(input).some((k) => !keys.includes(k)) ||
    !id(input.id)
  )
    throw failure("INVALID_INPUT");
}
// Audited receive_v1 handler 3a07bf4 only emitted user/text with these fields.
// This recognizes old provenance; it never upgrades it into canonical source.
function legacySource(source, ownerId) {
  return (
    object(source) &&
    Object.keys(source).every((k) =>
      [
        "eventId",
        "messageId",
        "chatId",
        "chatType",
        "actorId",
        "text",
        "mentionedBot",
        "source",
      ].includes(k),
    ) &&
    [source.eventId, source.messageId, source.chatId, source.actorId].every(
      id,
    ) &&
    source.source === "feishu" &&
    source.actorId === ownerId &&
    source.chatType === "p2p" &&
    typeof source.mentionedBot === "boolean" &&
    typeof source.text === "string" &&
    Boolean(source.text.trim()) &&
    source.text.isWellFormed() &&
    source.text.length <= 50000
  );
}
function envelope(response) {
  if (
    !object(response) ||
    (response.code !== undefined && response.code !== 0) ||
    !object(response.data)
  )
    throw failure("INVALID_RESPONSE");
  return response.data;
}
const sameSource = (m, binding) =>
  object(m) &&
  m.sender?.sender_type === "user" &&
  m.sender.id_type === "open_id" &&
  m.sender.id === binding.ownerId &&
  m.chat_id === binding.chatId &&
  (m.chat_type === undefined || m.chat_type === binding.chatType);
const ownerMessage = (m, binding) => sameSource(m, binding) && !m.deleted;

// Host/operator-only inspection. No caller-provided actor, chat, endpoint or proof.
// Observations are private process memory; restart/close drops every proof.
export function createInboxRecovery({
  runtime,
  store,
  authority,
  clock = () => Date.now(),
}) {
  const observations = new Map();
  // One opaque epoch per owned connection, not one tombstone per message.
  // Weak keys do not retain retired connections; old in-flight reads keep their
  // own epoch and cannot become current again after cache eviction or expiry.
  let readFences = new WeakMap();
  let closed = false;
  function assertBinding(binding) {
    runtime.assertOpen();
    const p = authority.assertCurrent(binding.proof);
    const anchor = store
      .snapshot()
      .messages.find((m) => m.id === binding.anchorId && m.projectId === p.id);
    if (
      closed ||
      runtime.connections.get(p.id) !== binding.connection ||
      binding.connection.options?.appId !== p.appId ||
      p.appId !== binding.appId ||
      p.ownerId !== binding.ownerId ||
      binding.chatType !== "p2p" ||
      !anchor ||
      (binding.legacy &&
        (anchor.direction !== "inbound" ||
          anchor.kind !== "message" ||
          !legacySource(anchor.source, p.ownerId))) ||
      JSON.stringify(anchor.source) !== binding.anchorSource
    )
      throw failure("SOURCE_UNVERIFIED");
    return p;
  }
  function capture(projectId, legacy = false) {
    const proof = authority.capture(projectId),
      p = authority.assertCurrent(proof);
    const connection = runtime.connections.get(projectId);
    const anchor = store
      .snapshot()
      .messages.findLast(
        (m) =>
          m.projectId === projectId &&
          m.direction === "inbound" &&
          (legacy
            ? m.kind === "message" && legacySource(m.source, p.ownerId)
            : isCanonicalFeishuInbound(m.source)) &&
          m.source.actorId === p.ownerId &&
          m.source.chatType === "p2p",
      );
    if (
      !anchor ||
      !id(p.appId) ||
      !id(p.ownerId) ||
      !connection ||
      connection.options?.appId !== p.appId ||
      typeof connection.call !== "function" ||
      typeof connection.client?.im?.message?.get !== "function" ||
      typeof connection.client?.im?.message?.list !== "function"
    )
      throw failure("SOURCE_UNVERIFIED");
    const binding = {
      proof,
      connection,
      legacy,
      appId: p.appId,
      ownerId: p.ownerId,
      chatType: anchor.source.chatType,
      chatId: anchor.source.chatId,
      anchorId: anchor.id,
      anchorMessageId: anchor.source.messageId,
      anchorSource: JSON.stringify(anchor.source),
    };
    assertBinding(binding);
    return binding;
  }
  const inspector = {
    async inspect(input, legacy = false) {
      try {
        args(input, legacy ? ["id", "since"] : ["id", "since", "pageToken"]);
        const { id: projectId, since, pageToken } = input;
        if (
          (legacy &&
            (!Number.isSafeInteger(since) ||
              since < Math.max(0, clock() - 86_400_000))) ||
          (since !== undefined &&
            (!Number.isSafeInteger(since) || since < 0 || since > clock())) ||
          (pageToken !== undefined &&
            (typeof pageToken !== "string" ||
              !pageToken.trim() ||
              !pageToken.isWellFormed() ||
              Buffer.byteLength(pageToken) > 2048 ||
              /[\x00-\x1f\x7f]/.test(pageToken)))
        )
          throw failure("INVALID_INPUT");
        const binding = capture(projectId, legacy),
          c = binding.connection;
        let readFence = readFences.get(c);
        if (!readFence) readFences.set(c, (readFence = Symbol()));
        const assertRead = () => {
          assertBinding(binding);
          if (readFences.get(c) !== readFence)
            throw failure("SOURCE_UNVERIFIED");
        };
        const anchor = envelope(
          await c.call("inbox-message", () => {
            assertRead();
            return c.client.im.message.get({
              path: { message_id: binding.anchorMessageId },
              params: { user_id_type: "open_id" },
            });
          }),
        );
        assertRead();
        if (
          !Array.isArray(anchor.items) ||
          anchor.items.length !== 1 ||
          anchor.items[0]?.message_id !== binding.anchorMessageId ||
          !ownerMessage(anchor.items[0], binding)
        )
          throw failure("SOURCE_UNVERIFIED");
        const data = envelope(
          await c.call("inbox-list", () => {
            assertRead();
            return c.client.im.message.list({
              params: {
                container_id_type: "chat",
                container_id: binding.chatId,
                sort_type: "ByCreateTimeAsc",
                page_size: 50,
                ...(since === undefined
                  ? {}
                  : { start_time: String(Math.floor(since / 1000)) }),
                ...(pageToken === undefined ? {} : { page_token: pageToken }),
              },
            });
          }),
        );
        assertBinding(binding);
        const currentRead = readFences.get(c) === readFence;
        if (
          !Array.isArray(data.items) ||
          data.items.length > 50 ||
          typeof data.has_more !== "boolean" ||
          (data.has_more &&
            (typeof data.page_token !== "string" || !data.page_token.trim())) ||
          (data.page_token !== undefined &&
            (typeof data.page_token !== "string" ||
              Buffer.byteLength(data.page_token) > 2048 ||
              /[\x00-\x1f\x7f]/.test(data.page_token)))
        )
          throw failure("INVALID_RESPONSE");
        // Only explicit metadata from this exact authenticated source retracts
        // an observation. Absence, an empty page, and foreign rows prove nothing.
        // Scan first so a text row cannot reinsert a same-page retracted ID.
        const retracted = new Set();
        for (const m of data.items) {
          if (
            !sameSource(m, binding) ||
            !id(m.message_id) ||
            !(m.deleted === true || (id(m.msg_type) && m.msg_type !== "text"))
          )
            continue;
          retracted.add(m.message_id);
          const key = JSON.stringify([projectId, m.message_id]);
          const previous = observations.get(key)?.item;
          if (
            previous?.appId === binding.appId &&
            previous.senderId === binding.ownerId &&
            previous.chatId === binding.chatId &&
            previous.chatType === binding.chatType
          )
            observations.delete(key);
        }
        // This response can publish its own bounded page, but any request that
        // started under the previous epoch must not restore an older snapshot.
        if (retracted.size) {
          const next = Symbol();
          readFences.set(c, next);
          if (currentRead) readFence = next;
        }
        // A stale response can still supply explicit same-source negative
        // evidence, but must never adopt a new epoch and publish positive text.
        assertRead();
        const items = [],
          seen = new Set();
        const recorded = new Set(
          store
            .snapshot()
            .messages.filter((local) => local.projectId === projectId)
            .map((local) => local.source?.messageId),
        );
        let bytes = 0;
        for (const m of data.items) {
          if (!object(m)) throw failure("INVALID_RESPONSE");
          if (retracted.has(m.message_id)) continue;
          if (
            m.deleted ||
            m.msg_type !== "text" ||
            m.sender?.sender_type !== "user" ||
            m.sender?.id_type !== "open_id" ||
            m.sender?.id !== binding.ownerId
          )
            continue;
          if (
            !id(m.message_id) ||
            !ownerMessage(m, binding) ||
            (m.chat_type !== undefined && m.chat_type !== binding.chatType)
          )
            throw failure("SOURCE_UNVERIFIED");
          if (seen.has(m.message_id)) throw failure("INVALID_RESPONSE");
          seen.add(m.message_id);
          if (
            typeof m.body?.content !== "string" ||
            (bytes += Buffer.byteLength(m.body.content)) > MAX_PAGE_BYTES
          )
            throw failure("CAPACITY");
          let body;
          try {
            body = JSON.parse(m.body.content);
          } catch {
            throw failure("INVALID_RESPONSE");
          }
          const text = body?.text,
            createdAt = Number(m.create_time);
          if (
            typeof text !== "string" ||
            !text.trim() ||
            !text.isWellFormed() ||
            text.length > 50_000 ||
            Buffer.byteLength(text) > 200_000 ||
            /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ||
            typeof m.create_time !== "string" ||
            !/^[0-9]{1,16}$/.test(m.create_time) ||
            !Number.isSafeInteger(createdAt) ||
            createdAt < 0 ||
            createdAt > clock()
          )
            throw failure("INVALID_RESPONSE");
          if (legacy && createdAt < since) continue;
          items.push({
            ...(legacy ? { provenance: "legacy-v1-remote-verified" } : {}),
            messageId: m.message_id,
            chatId: binding.chatId,
            chatType: binding.chatType,
            senderId: m.sender.id,
            ownerId: binding.ownerId,
            appId: binding.appId,
            text,
            createdAt,
            recorded: recorded.has(m.message_id),
          });
        }
        assertRead();
        for (const item of items) {
          const key = JSON.stringify([projectId, item.messageId]),
            previous = observations.get(key);
          if (
            previous &&
            ["text", "chatId", "senderId", "createdAt", "appId"].some(
              (k) => previous.item[k] !== item[k],
            )
          ) {
            observations.delete(key);
            throw failure("SOURCE_UNVERIFIED");
          }
        }
        for (const item of items)
          observations.set(JSON.stringify([projectId, item.messageId]), {
            binding,
            item: structuredClone(item),
            observedAt: clock(),
          });
        while (observations.size > MAX_OBSERVATIONS)
          observations.delete(observations.keys().next().value);
        return {
          chatId: binding.chatId,
          items,
          hasMore: data.has_more,
          ...(legacy
            ? {
                provenance: "legacy-v1-remote-verified",
                pageLimitReached: data.has_more,
              }
            : { pageToken: data.page_token }),
        };
      } catch (error) {
        throw safe(error);
      }
    },
  };
  return {
    inspect: (input) => inspector.inspect(input),
    inspectLegacy: (input) => inspector.inspect(input, true),
    async recover(input) {
      try {
        args(input, ["id", "messageId"]);
        if (!id(input.messageId)) throw failure("INVALID_INPUT");
        const key = JSON.stringify([input.id, input.messageId]);
        const observation = observations.get(key);
        if (!observation) throw failure("SOURCE_UNVERIFIED");
        const { item, binding, observedAt } = observation;
        const check = () => {
          assertBinding(binding);
          if (observations.get(key) !== observation)
            throw failure("SOURCE_UNVERIFIED");
          const age = clock() - observedAt;
          if (age < 0 || age > TTL) throw failure("EXPIRED");
        };
        check();
        if (item.text.trim().startsWith("/"))
          throw failure("HISTORICAL_COMMAND");
        const result = await runtime.incoming(
          input.id,
          {
            eventId: `history:${item.messageId}`,
            messageId: item.messageId,
            chatId: item.chatId,
            chatType: item.chatType,
            actorId: item.senderId,
            senderType: "user",
            text: item.text,
            source: "feishu-recovered",
            originalCreatedAt: item.createdAt,
          },
          { check },
        );
        if (binding.legacy) check();
        return result;
      } catch (error) {
        throw safe(error);
      }
    },
    dispose() {
      closed = true;
      observations.clear();
      readFences = new WeakMap();
    },
  };
}
