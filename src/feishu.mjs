import { sdkHealth } from "./component-health.mjs";
import * as defaultSdk from "@larksuiteoapi/node-sdk";
import { randomUUID } from "node:crypto";
import { formatChatText } from "./message-format.mjs";
import {
  parseFeishuInbound,
  inboundFailureDiagnostic,
  sanitizeIngressDiagnostics,
  ingressChannels,
  ingressPhases,
} from "./feishu-inbound.mjs";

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
  "docx:document:create",
  "docx:document:write_only",
  "docx:document.block:convert",
  "docs:permission.member:create",
  "drive:drive.metadata:readonly",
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
function documentFailure(error, stage, documentId, format) {
  const known = [
    "TIMEOUT",
    "TRANSPORT_ERROR",
    "INVALID_RESPONSE",
    "MISSING_RECEIPT",
    "CAPABILITY_UNAVAILABLE",
    "INVALID_INPUT",
  ];
  const code =
    known.includes(error?.code) || /^API_[0-9]+$/.test(error?.code ?? "")
      ? error.code
      : "TRANSPORT_ERROR";
  const safe = failure("publish-document", code);
  safe.stage = stage;
  if (documentId) safe.documentId = documentId;
  if (["rich_text", "plain_text"].includes(format)) safe.format = format;
  // A saved ID proves only creation; it never permits automatic content replay.
  safe.creationAttempted = ["create", "write", "share", "metadata"].includes(
    stage,
  );
  return safe;
}

// Report only the document capabilities this transport uses; never expose unrelated app grants.
const documentScopeNames = new Set([
  "docx:document:create",
  "docx:document:write_only",
  "docx:document.block:convert",
  "docs:permission.member:create",
  "docs:permission.member:retrieve",
  "drive:drive.metadata:readonly",
]);
async function documentDiagnostic(stage, lookup) {
  try {
    return { stage, ...(await lookup()) };
  } catch (error) {
    return {
      stage,
      status: "unknown",
      code: documentFailure(error, stage).code,
    };
  }
}
function validateDocumentIdentity(documentId, ownerId) {
  if (
    typeof documentId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,256}$/.test(documentId) ||
    typeof ownerId !== "string" ||
    !ownerId.trim()
  )
    throw failure("inspect-document", "INVALID_INPUT");
}

function documentBatches(data) {
  const roots = data?.first_level_block_ids,
    blocks = data?.blocks;
  if (
    !Array.isArray(roots) ||
    !roots.length ||
    !Array.isArray(blocks) ||
    !blocks.length ||
    blocks.length > 10000
  )
    throw failure("convert-document", "INVALID_RESPONSE");
  const supported = new Set([
    2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17, 22, 31, 32, 34,
  ]);
  if (blocks.some((b) => !supported.has(b.block_type))) return null;
  const map = new Map(),
    seen = new Set();
  for (const block of blocks) {
    if (
      typeof block.block_id !== "string" ||
      !block.block_id ||
      map.has(block.block_id)
    )
      throw failure("convert-document", "INVALID_RESPONSE");
    const copy = structuredClone(block);
    delete copy.parent_id;
    if (copy.table) {
      delete copy.table.merge_info;
      if (copy.table.property) delete copy.table.property.merge_info;
    }
    map.set(copy.block_id, copy);
  }
  const batches = [];
  let batch = { children_id: [], descendants: [], index: -1 };
  const visit = (id, tree, depth = 0) => {
    if (depth > 50 || seen.has(id) || !map.has(id))
      throw failure("convert-document", "INVALID_RESPONSE");
    seen.add(id);
    const block = map.get(id);
    tree.push(block);
    if (block.children !== undefined && !Array.isArray(block.children))
      throw failure("convert-document", "INVALID_RESPONSE");
    for (const child of block.children ?? []) visit(child, tree, depth + 1);
  };
  for (const root of roots) {
    const tree = [];
    visit(root, tree);
    // Use a readable plain-text fallback instead of splitting an indivisible table.
    if (tree.length > 1000) return null;
    if (batch.descendants.length + tree.length > 1000) {
      batches.push(batch);
      batch = { children_id: [], descendants: [], index: -1 };
    }
    batch.children_id.push(root);
    batch.descendants.push(...tree);
  }
  if (seen.size !== map.size)
    throw failure("convert-document", "INVALID_RESPONSE");
  if (batch.descendants.length) batches.push(batch);
  return batches;
}
function plainDocument(markdown) {
  const chars = Array.from(markdown),
    blocks = [];
  for (let i = 0; i < chars.length; i += 2000)
    blocks.push({
      block_id: `text_${blocks.length}`,
      block_type: 2,
      text: {
        elements: [
          { text_run: { content: chars.slice(i, i + 2000).join("") } },
        ],
      },
    });
  return [
    {
      children_id: blocks.map((b) => b.block_id),
      descendants: blocks,
      index: -1,
    },
  ];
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
    clock = Date.now,
  }) {
    this.sdk = sdk;
    this.clock = clock;
    this.generation = 0;
    this.lifecycleStatus = "unknown";
    this.healthClosed = false;
    this.handlers = { onMessage, onCard, onComment, onError, onHealth };
    this.lastEventAt = null;
    this.ingressDiagnostics = {
      counters: Object.fromEntries(
        ingressChannels.map((c) => [
          c,
          Object.fromEntries(ingressPhases.map((p) => [p, 0])),
        ]),
      ),
      last: null,
      runtime: {
        node: typeof process === "object" ? process.versions?.node : null,
        v8: typeof process === "object" ? process.versions?.v8 : null,
        isWellFormed: typeof String.prototype.isWellFormed === "function",
      },
    };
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
  getHealthSnapshot() {
    return {
      ...sdkHealth(this.ws, {
        generation: this.generation,
        lastCanonicalEventAt: this.lastEventAt,
        closed: this.healthClosed,
      }),
      ingressDiagnostics: sanitizeIngressDiagnostics(this.ingressDiagnostics),
    };
  }
  diagnose(channel, phase, detail = {}) {
    const counters = this.ingressDiagnostics.counters[channel];
    counters[phase] = Math.min(Number.MAX_SAFE_INTEGER, counters[phase] + 1);
    this.ingressDiagnostics.last = {
      channel,
      phase,
      path: detail.path ?? null,
      reason: detail.reason ?? null,
      ...(detail.detail ? { detail: detail.detail } : {}),
      at: this.clock(),
      generation: this.generation,
    };
    this.health(this.lifecycleStatus);
  }
  report(code = "EVENT_ERROR", stage = "ingress") {
    try {
      const error = failure("event", code);
      error.stage = stage;
      if (stage === "ingress")
        error.ingressDiagnostic = sanitizeIngressDiagnostics(
          this.ingressDiagnostics,
        ).last;
      Promise.resolve(this.handlers.onError?.(error)).catch(() => {});
    } catch {
      /* Error observers cannot break acknowledgment. */
    }
  }
  health(status, extra = {}) {
    this.lifecycleStatus = status;
    try {
      Promise.resolve(
        this.handlers.onHealth?.({
          status,
          generation: this.generation,
          lastEventAt: this.lastEventAt,
          ingressDiagnostics: sanitizeIngressDiagnostics(
            this.ingressDiagnostics,
          ),
          ...extra,
        }),
      ).catch(() => {});
    } catch {
      /* Health observers cannot disrupt SDK reconnect or acknowledgment. */
    }
  }
  dispatch(name, event) {
    const generation = this.generation;
    if (name === "onMessage") {
      this.lastEventAt = this.clock();
      this.health(this.lifecycleStatus);
    }
    Promise.resolve()
      .then(() => this.handlers[name]?.(event))
      .catch(() => {
        if (generation === this.generation && !this.healthClosed) {
          this.diagnose(
            { onMessage: "message", onCard: "card", onComment: "comment" }[
              name
            ],
            "handler_failed",
          );
          this.report();
        }
      });
  }
  async connect() {
    if (this.ws) return;
    this.healthClosed = false;
    const generation = ++this.generation;
    this.lifecycleStatus = "connecting";
    const identity = await this.call("identity", () =>
      this.client.request({ url: "/open-apis/bot/v3/info", method: "GET" }),
    );
    if (generation !== this.generation || this.healthClosed)
      throw failure("connect", "CANCELLED");
    if (!identity.bot?.open_id) throw failure("identity", "INVALID_RESPONSE");
    const botId = identity.bot.open_id;
    let ws;
    const active = () =>
      Boolean(
        ws &&
          this.ws === ws &&
          generation === this.generation &&
          !this.healthClosed,
      );
    const eventSeen = () => {
      if (!active()) return false;
      return true;
    };
    // SDK decode/fragment errors only reach its logger, not onError. Retain
    // observability without recording arguments (which can contain credentials).
    const transportLogger = {
      ...quiet,
      error: () => {
        if (!active()) return;
        this.health(this.lifecycleStatus, {
          faultStage: "ingress",
          errorCode: "WS_TRANSPORT_ERROR",
        });
        this.report("WS_TRANSPORT_ERROR");
      },
    };
    const dispatcher = new this.sdk.EventDispatcher({
      logger: transportLogger,
    }).register({
      "im.message.receive_v1": (raw) => {
        if (!eventSeen()) return {};
        this.diagnose("message", "seen");
        try {
          const event = parseFeishuInbound(raw, botId);
          this.diagnose("message", event ? "parsed" : "ignored");
          if (event) this.dispatch("onMessage", event);
        } catch (error) {
          this.diagnose(
            "message",
            "parse_rejected",
            inboundFailureDiagnostic(error),
          );
          this.report();
        }
        return {};
      },
      "card.action.trigger": (raw) => {
        if (!eventSeen()) return {};
        this.diagnose("card", "seen");
        try {
          const event = {
            eventId: required(raw.event_id),
            actorId: required(raw.operator?.open_id),
            chatId: required(raw.context?.open_chat_id ?? raw.open_chat_id),
            messageId: required(
              raw.context?.open_message_id ?? raw.open_message_id,
            ),
            value: raw.action?.value,
            formValue: raw.action?.form_value ?? {},
          };
          this.diagnose("card", "parsed");
          this.dispatch("onCard", event);
        } catch {
          this.diagnose("card", "parse_rejected", {
            path: "raw",
            reason: "invalid_type",
          });
          this.report();
        }
        // Card acknowledgment must finish inside Feishu's three-second window.
        return {};
      },
      "drive.notice.comment_add_v1": (raw) => {
        if (!eventSeen()) return {};
        this.diagnose("comment", "seen");
        try {
          const meta = raw.notice_meta;
          const event = {
            eventId: required(raw.event_id),
            actorId: required((meta?.from_user_id ?? raw.user_id)?.open_id),
            fileToken: required(raw.file_token ?? meta?.file_token),
            fileType: required(raw.file_type ?? meta?.file_type),
            commentId: required(raw.comment_id),
            replyId: raw.reply_id,
            isMentioned: Boolean(
              raw.is_mentioned ?? meta?.is_mentioned ?? raw.is_mention,
            ),
          };
          this.diagnose("comment", "parsed");
          this.dispatch("onComment", event);
        } catch {
          this.diagnose("comment", "parse_rejected", {
            path: "raw",
            reason: "invalid_type",
          });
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
        this.report("WS_CONNECTION_FAILED", "transport");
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
    this.healthClosed = true;
    this.generation++;
    this.lifecycleStatus = "closed";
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
    return this.send({
      ...options,
      content: { text: formatChatText(text) },
      msgType: "text",
    });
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
  async publishDocument({ title, markdown, ownerId }) {
    required(title);
    required(markdown);
    if (
      title.length > 800 ||
      markdown.length > 200000 ||
      (ownerId !== undefined &&
        (typeof ownerId !== "string" || !ownerId.trim()))
    )
      throw failure("validation", "INVALID_INPUT");
    let stage = "prepare",
      documentId,
      format = "plain_text";
    try {
      if (
        typeof this.client.docx?.document?.create !== "function" ||
        typeof this.client.docx?.documentBlockDescendant?.create !==
          "function" ||
        typeof this.client.drive?.meta?.batchQuery !== "function" ||
        (ownerId &&
          typeof this.client.drive?.permissionMember?.create !== "function")
      )
        throw failure("publish-document", "CAPABILITY_UNAVAILABLE");
      let batches = null;
      if (typeof this.client.docx.document.convert === "function") {
        stage = "convert";
        const converted = await this.call("convert-document", () =>
          this.client.docx.document.convert({
            data: { content_type: "markdown", content: markdown },
            params: { user_id_type: "open_id" },
          }),
        );
        batches = documentBatches(converted.data);
        if (batches) format = "rich_text";
      }
      batches ??= plainDocument(formatChatText(markdown));
      stage = "create";
      const created = await this.call("create-document", () =>
        this.client.docx.document.create({ data: { title } }),
      );
      const id = created.data?.document?.document_id;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(id))
        throw failure("create-document", "MISSING_RECEIPT");
      documentId = id;
      stage = "write";
      for (const [index, data] of batches.entries()) {
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, 350));
        await this.call("write-document", () =>
          this.client.docx.documentBlockDescendant.create({
            path: { document_id: documentId, block_id: documentId },
            params: {
              document_revision_id: -1,
              user_id_type: "open_id",
              client_token: randomUUID(),
            },
            data,
          }),
        );
      }
    } catch (error) {
      throw documentFailure(error, stage, documentId, format);
    }
    return this.finishDocument({ documentId, ownerId, format });
  }
  // Complete only the already-written document. This boundary never creates or writes content.
  async finishDocument({
    documentId,
    ownerId,
    format = "plain_text",
    startStage = "share",
    accessCheckCode,
  }) {
    if (
      typeof documentId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,256}$/.test(documentId) ||
      !["rich_text", "plain_text"].includes(format) ||
      !["share", "metadata"].includes(startStage) ||
      (accessCheckCode !== undefined && accessCheckCode !== "API_99991672") ||
      (ownerId !== undefined &&
        (typeof ownerId !== "string" || !ownerId.trim()))
    )
      throw failure("finish-document", "INVALID_INPUT");
    let stage = startStage;
    try {
      if (startStage === "share" && ownerId) {
        stage = "share";
        const access = await this.documentOwnerAccess(documentId, ownerId);
        if (access.status !== "verified") {
          if (typeof this.client.drive?.permissionMember?.create !== "function")
            throw failure("finish-document", "CAPABILITY_UNAVAILABLE");
          try {
            const shared = await this.call("share-document", () =>
              this.client.drive.permissionMember.create({
                path: { token: documentId },
                params: { type: "docx", need_notification: false },
                data: {
                  member_type: "openid",
                  member_id: ownerId,
                  perm: "view",
                  type: "user",
                },
              }),
            );
            if (
              shared.data?.member?.member_id !== ownerId ||
              !["view", "edit", "full_access"].includes(shared.data.member.perm)
            )
              throw failure("share-document", "MISSING_RECEIPT");
          } catch (error) {
            // Missing optional share scope is not evidence that the owner cannot read.
            if (error?.code !== "API_99991672") throw error;
            accessCheckCode = error.code;
          }
        }
      }
      stage = "metadata";
      const url = await this.documentMetadata(documentId);
      return {
        documentId,
        url,
        format,
        ownerAccess: accessCheckCode
          ? "unverified"
          : ownerId
            ? "granted"
            : "not_requested",
        ...(accessCheckCode ? { accessCheckCode } : {}),
      };
    } catch (error) {
      const safe = documentFailure(error, stage, documentId, format);
      if (accessCheckCode) safe.accessCheckCode = accessCheckCode;
      throw safe;
    }
  }
  async documentOwnerAccess(documentId, ownerId) {
    return documentDiagnostic("members", async () => {
      if (typeof this.client.drive?.permissionMember?.list !== "function")
        throw failure("document-members", "CAPABILITY_UNAVAILABLE");
      const result = await this.call("document-members", () =>
        this.client.drive.permissionMember.list({
          path: { token: documentId },
          params: { type: "docx" },
        }),
      );
      const items = result.data?.items;
      if (
        !Array.isArray(items) ||
        items.length > 10000 ||
        items.some(
          (m) =>
            !m ||
            ![
              "email",
              "openid",
              "unionid",
              "openchat",
              "opendepartmentid",
              "userid",
              "groupid",
              "wikispaceid",
              "appid",
            ].includes(m.member_type) ||
            typeof m.member_id !== "string" ||
            !m.member_id.trim() ||
            (m.type !== undefined &&
              ![
                "user",
                "chat",
                "department",
                "group",
                "wiki_space_member",
                "wiki_space_viewer",
                "wiki_space_editor",
              ].includes(m.type)) ||
            !["view", "edit", "full_access"].includes(m.perm),
        )
      )
        throw failure("document-members", "INVALID_RESPONSE");
      const owner = items.find(
        (m) =>
          m.member_type === "openid" &&
          m.member_id === ownerId &&
          (m.type === undefined || m.type === "user"),
      );
      return owner
        ? { status: "verified", permission: owner.perm }
        : { status: "not_listed" };
    });
  }
  async documentMetadata(documentId) {
    if (typeof this.client.drive?.meta?.batchQuery !== "function")
      throw failure("document-metadata", "CAPABILITY_UNAVAILABLE");
    const metadata = await this.call("document-metadata", () =>
      this.client.drive.meta.batchQuery({
        data: {
          request_docs: [{ doc_token: documentId, doc_type: "docx" }],
          with_url: true,
        },
        params: { user_id_type: "open_id" },
      }),
    );
    const rawUrl = metadata.data?.metas?.find(
      (meta) => meta.doc_token === documentId,
    )?.url;
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      throw failure("document-metadata", "MISSING_RECEIPT");
    }
    if (
      url.protocol !== "https:" ||
      !/(^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname) ||
      url.username ||
      url.password ||
      url.pathname !== `/docx/${documentId}`
    )
      throw failure("document-metadata", "INVALID_RESPONSE");
    return url.href;
  }
  async inspectDocument({ documentId, ownerId }) {
    validateDocumentIdentity(documentId, ownerId);
    const [scopes, ownerAccess, metadata] = await Promise.all([
      documentDiagnostic("scopes", async () => {
        if (typeof this.client.application?.scope?.list !== "function")
          throw failure("document-scopes", "CAPABILITY_UNAVAILABLE");
        const result = await this.call("document-scopes", () =>
          this.client.application.scope.list({}),
        );
        const rows = result.data?.scopes;
        if (!Array.isArray(rows) || rows.length > 10000)
          throw failure("document-scopes", "INVALID_RESPONSE");
        const items = rows
          .filter((r) => documentScopeNames.has(r?.scope_name))
          .map((r) => {
            if (
              !Number.isInteger(r.grant_status) ||
              (r.scope_type !== undefined &&
                !["tenant", "user"].includes(r.scope_type))
            )
              throw failure("document-scopes", "INVALID_RESPONSE");
            return {
              name: r.scope_name,
              grantStatus: r.grant_status,
              ...(r.scope_type ? { type: r.scope_type } : {}),
            };
          });
        return { status: "available", items };
      }),
      this.documentOwnerAccess(documentId, ownerId),
      documentDiagnostic("metadata", async () => ({
        status: "available",
        url: await this.documentMetadata(documentId),
      })),
    ]);
    return { scopes, ownerAccess, metadata };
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
