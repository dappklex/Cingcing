import * as defaultSdk from "@larksuiteoapi/node-sdk";

// Raw canonical events only. Runtime owns authorization, deduplication and persistence.
// SDK logging is deliberately disabled: upstream HTTP errors may contain credentials.
const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const scopes = [
  "im:message:send_as_bot",
  "im:resource:upload",
  "im:message.p2p_msg:readonly",
  "im:message.group_at_msg:readonly",
  "docs:document.comment:read",
  "docs:document.comment:create",
];
function failure(operation, code = "TRANSPORT_ERROR") {
  const error = new Error(`Feishu ${operation} failed (${code})`);
  error.code = code;
  return error;
}
function required(value) {
  if (typeof value !== "string" || !value.trim())
    throw failure("validation", "INVALID_INPUT");
  return value;
}
function validateTarget({ receiveId, receiveIdType = "open_id", uuid }) {
  required(receiveId);
  if (
    !["open_id", "chat_id", "user_id", "union_id", "email"].includes(
      receiveIdType,
    )
  )
    throw failure("validation", "INVALID_INPUT");
  if (uuid) required(uuid);
}
function attachmentData(data, limit) {
  if (!Buffer.isBuffer(data) || data.length === 0 || data.length > limit)
    throw failure("validation", "INVALID_INPUT");
}
async function bounded(operation, fn, timeoutMs = 20_000) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(failure(operation, "TIMEOUT")),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    // Preserve only a numeric Feishu API category, never response text, cause,
    // request config, headers, or arbitrary upstream error codes.
    if (error?.message === `Feishu ${operation} failed (TIMEOUT)`) throw error;
    const apiCode = error?.response?.data?.code;
    if (Number.isSafeInteger(apiCode) && apiCode > 0)
      throw failure(operation, `API_${apiCode}`);
    throw failure(operation);
  } finally {
    clearTimeout(timer);
  }
}
export class FeishuConnection {
  constructor({
    appId,
    appSecret,
    onMessage,
    onCard,
    onComment,
    onError,
    onHealth,
    sdk = defaultSdk,
  }) {
    this.sdk = sdk;
    this.handlers = { onMessage, onCard, onComment, onError, onHealth };
    this.lastEventAt = null;
    this.options = {
      appId: required(appId),
      appSecret: required(appSecret),
      appType: sdk.AppType?.SelfBuild,
      logger: quiet,
    };
    this.client = new sdk.Client(this.options);
    this.ws = null;
  }
  async call(operation, fn) {
    const response = await bounded(operation, fn);
    if (!response || (response.code !== undefined && response.code !== 0)) {
      throw failure(
        operation,
        Number.isInteger(response?.code)
          ? `API_${response.code}`
          : "INVALID_RESPONSE",
      );
    }
    return response;
  }
  report(code = "EVENT_ERROR") {
    try {
      Promise.resolve(this.handlers.onError?.(failure("event", code))).catch(
        () => {},
      );
    } catch {
      /* Error observers cannot break acknowledgment. */
    }
  }
  health(status, extra = {}) {
    try {
      Promise.resolve(
        this.handlers.onHealth?.({
          status,
          lastEventAt: this.lastEventAt,
          ...extra,
        }),
      ).catch(() => {});
    } catch {
      /* Health observers cannot disrupt SDK reconnect or acknowledgment. */
    }
  }
  dispatch(name, event) {
    Promise.resolve()
      .then(() => this.handlers[name]?.(event))
      .catch(() => this.report());
  }
  async connect() {
    if (this.ws) return;
    const identity = await this.call("identity", () =>
      this.client.request({ url: "/open-apis/bot/v3/info", method: "GET" }),
    );
    if (!identity.bot?.open_id) throw failure("identity", "INVALID_RESPONSE");
    const botId = identity.bot.open_id;
    let ws;
    const active = () => Boolean(ws && this.ws === ws);
    const eventSeen = () => {
      if (!active()) return false;
      this.lastEventAt = Date.now();
      this.health("connected");
      return true;
    };
    // SDK decode/fragment errors only reach its logger, not onError. Retain
    // observability without recording arguments (which can contain credentials).
    const transportLogger = {
      ...quiet,
      error: () => {
        if (!active()) return;
        this.health("error", { errorCode: "WS_TRANSPORT_ERROR" });
        this.report("WS_TRANSPORT_ERROR");
      },
    };
    const dispatcher = new this.sdk.EventDispatcher({
      logger: transportLogger,
    }).register({
      "im.message.receive_v1": (raw) => {
        if (!eventSeen()) return {};
        try {
          const message = raw.message;
          if (
            raw.sender?.sender_type !== "user" ||
            message?.message_type !== "text"
          )
            return {};
          const actorId = required(raw.sender?.sender_id?.open_id);
          const content = JSON.parse(message.content);
          if (typeof content.text !== "string")
            throw failure("event", "INVALID_INPUT");
          this.dispatch("onMessage", {
            eventId: required(raw.event_id),
            messageId: required(message.message_id),
            chatId: required(message.chat_id),
            chatType: message.chat_type,
            actorId,
            text: content.text,
            mentionedBot: (message.mentions || []).some(
              (m) => m.id?.open_id === botId,
            ),
            source: "feishu",
          });
        } catch {
          this.report();
        }
        return {};
      },
      "card.action.trigger": (raw) => {
        if (!eventSeen()) return {};
        try {
          this.dispatch("onCard", {
            eventId: required(raw.event_id),
            actorId: required(raw.operator?.open_id),
            chatId: required(raw.context?.open_chat_id ?? raw.open_chat_id),
            messageId: required(
              raw.context?.open_message_id ?? raw.open_message_id,
            ),
            value: raw.action?.value,
            formValue: raw.action?.form_value ?? {},
          });
        } catch {
          this.report();
        }
        // Card acknowledgment must finish inside Feishu's three-second window.
        return {};
      },
      "drive.notice.comment_add_v1": (raw) => {
        if (!eventSeen()) return {};
        try {
          const meta = raw.notice_meta;
          this.dispatch("onComment", {
            eventId: required(raw.event_id),
            actorId: required((meta?.from_user_id ?? raw.user_id)?.open_id),
            fileToken: required(raw.file_token ?? meta?.file_token),
            fileType: required(raw.file_type ?? meta?.file_type),
            commentId: required(raw.comment_id),
            replyId: raw.reply_id,
            isMentioned: Boolean(
              raw.is_mentioned ?? meta?.is_mentioned ?? raw.is_mention,
            ),
          });
        } catch {
          this.report();
        }
        return {};
      },
    });
    let ready, failed;
    const readiness = new Promise((resolve, reject) => {
      ready = resolve;
      failed = reject;
    });
    ws = new this.sdk.WSClient({
      ...this.options,
      logger: transportLogger,
      // SDK watchdog is disabled by default. Missing pong after a ping must
      // terminate half-open sockets so its own reconnect flow can recover.
      wsConfig: { pingTimeout: 30 },
      onReady: () => {
        if (!active()) return;
        this.health("connected");
        ready();
      },
      onReconnecting: () => {
        if (active()) this.health("reconnecting");
      },
      onReconnected: () => {
        if (active()) this.health("connected");
      },
      onError: () => {
        if (!active()) return;
        failed(failure("connect"));
        this.health("error", { errorCode: "WS_CONNECTION_FAILED" });
        this.report("WS_CONNECTION_FAILED");
      },
    });
    this.ws = ws;
    try {
      await bounded("connect", () => {
        Promise.resolve(ws.start({ eventDispatcher: dispatcher })).catch(() =>
          failed(failure("connect")),
        );
        return readiness;
      });
    } catch (error) {
      this.ws = null;
      ws.close({ force: true });
      throw error;
    }
  }
  async close() {
    const ws = this.ws;
    this.ws = null;
    if (ws) await bounded("close", () => ws.close({ force: true }));
  }
  async send({ receiveId, receiveIdType = "open_id", content, msgType, uuid }) {
    validateTarget({ receiveId, receiveIdType, uuid });
    const data = {
      receive_id: receiveId,
      msg_type: msgType,
      content: JSON.stringify(content),
      ...(uuid ? { uuid: required(uuid) } : {}),
    };
    const response = await this.call("send", () =>
      this.client.im.message.create({
        params: { receive_id_type: receiveIdType },
        data,
      }),
    );
    if (!response.data?.message_id) throw failure("send", "MISSING_RECEIPT");
    return { messageId: response.data.message_id };
  }
  async sendText({ text, ...options }) {
    required(text);
    return this.send({ ...options, content: { text }, msgType: "text" });
  }
  async uploadImage({ data }) {
    // Conservative decimal-byte caps stay within the API's documented MB limits.
    attachmentData(data, 10_000_000);
    const response = await this.call("upload-image", () =>
      this.client.im.image.create({
        data: { image_type: "message", image: data },
      }),
    );
    const key = response.image_key;
    if (typeof key !== "string" || !key.trim())
      throw failure("upload-image", "MISSING_RECEIPT");
    return { imageKey: key };
  }
  async sendImage({ data, ...options }) {
    validateTarget(options);
    const { imageKey } = await this.uploadImage({ data });
    return this.send({
      ...options,
      msgType: "image",
      content: { image_key: imageKey },
    });
  }
  async uploadFile({ data, fileName }) {
    attachmentData(data, 30_000_000);
    required(fileName);
    if (
      Buffer.byteLength(fileName, "utf8") > 255 ||
      /[\\/\x00-\x1f\x7f]/.test(fileName) ||
      [".", ".."].includes(fileName)
    )
      throw failure("validation", "INVALID_INPUT");
    const response = await this.call("upload-file", () =>
      this.client.im.file.create({
        data: { file_type: "stream", file_name: fileName, file: data },
      }),
    );
    const key = response.file_key;
    if (typeof key !== "string" || !key.trim())
      throw failure("upload-file", "MISSING_RECEIPT");
    return { fileKey: key };
  }
  async sendFile({ data, fileName, ...options }) {
    validateTarget(options);
    const { fileKey } = await this.uploadFile({ data, fileName });
    return this.send({
      ...options,
      msgType: "file",
      content: { file_key: fileKey },
    });
  }
  async sendCard({ card, ...options }) {
    if (!card || typeof card !== "object")
      throw failure("validation", "INVALID_INPUT");
    return this.send({ ...options, content: card, msgType: "interactive" });
  }
  async updateCard({ messageId, card }) {
    required(messageId);
    await this.call("update", () =>
      this.client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      }),
    );
    return { messageId };
  }
  commentPayload({ fileToken, fileType, commentId }) {
    return {
      path: {
        file_token: required(fileToken),
        comment_id: required(commentId),
      },
      params: { file_type: required(fileType), user_id_type: "open_id" },
    };
  }
  async readComment(options) {
    const payload = this.commentPayload(options);
    const response = await this.call("read-comment", () =>
      this.client.drive.fileComment.batchQuery({
        path: { file_token: payload.path.file_token },
        params: payload.params,
        data: { comment_ids: [payload.path.comment_id] },
      }),
    );
    const comment = response.data?.items?.find(
      (item) => item.comment_id === payload.path.comment_id,
    );
    if (!comment) throw failure("read-comment", "MISSING_COMMENT");
    const replies = [...(comment.reply_list?.replies ?? [])];
    let more = Boolean(comment.has_more),
      token = comment.page_token;
    let reason = null;
    const seenTokens = new Set();
    // Bound both calls and content. A read may consume at most 11 HTTP requests.
    for (let page = 0; more && page < 10; page++) {
      if (!token) {
        reason = "missing_page_token";
        break;
      }
      if (seenTokens.has(token)) {
        reason = "repeated_page_token";
        break;
      }
      seenTokens.add(token);
      const next = await this.call("read-replies", () =>
        this.client.drive.fileCommentReply.list({
          ...payload,
          params: { ...payload.params, page_size: 100, page_token: token },
        }),
      );
      if (!next.data || !Array.isArray(next.data.items))
        throw failure("read-replies", "INVALID_RESPONSE");
      replies.push(...next.data.items);
      more = Boolean(next.data.has_more);
      token = next.data.page_token;
      if (replies.length >= 1000) {
        reason = more || replies.length > 1000 ? "reply_limit" : null;
        break;
      }
    }
    if (more && !reason) reason = "page_limit";
    return {
      ...comment,
      reply_list: { ...comment.reply_list, replies: replies.slice(0, 1000) },
      has_more: more,
      page_token: more ? token : undefined,
      truncated: Boolean(reason),
      truncationReason: reason,
    };
  }
  async replyComment({ text, ...options }) {
    const payload = this.commentPayload(options);
    payload.data = {
      content: {
        elements: [{ type: "text_run", text_run: { text: required(text) } }],
      },
    };
    const response = await this.call("reply-comment", () =>
      this.client.drive.fileCommentReply.create(payload),
    );
    return response.data ?? {};
  }
}
export async function registerProjectBot({
  name,
  onUrl,
  signal,
  sdk = defaultSdk,
}) {
  required(name);
  if (typeof sdk.registerApp !== "function")
    throw failure("registration", "CAPABILITY_UNAVAILABLE");
  try {
    const response = await sdk.registerApp({
      source: "cingcing",
      createOnly: true,
      appPreset: { name },
      signal,
      onQRCodeReady: ({ url, expireIn }) => onUrl?.(url, { expireIn }),
      addons: {
        scopes: { tenant: scopes },
        events: {
          items: {
            tenant: ["im.message.receive_v1", "drive.notice.comment_add_v1"],
          },
        },
        callbacks: { items: ["card.action.trigger"] },
      },
    });
    return {
      appId: required(response.client_id),
      appSecret: required(response.client_secret),
      ownerId: required(response.user_info?.open_id),
      brand: response.user_info?.tenant_brand ?? "feishu",
    };
  } catch (error) {
    const code =
      error?.code === "expired_token"
        ? "REGISTRATION_EXPIRED"
        : error?.code === "access_denied"
          ? "REGISTRATION_DENIED"
          : "TRANSPORT_ERROR";
    throw failure("registration", code);
  }
}
