import * as defaultSdk from "@larksuiteoapi/node-sdk";
import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { formatChatText } from "./message-format.mjs";
import {
  observeFeishuEgressHttp,
  startFeishuTextAttempt,
} from "./feishu-egress-diagnostics.mjs";

const restTimeoutMs = 20_000;

// Shared REST implementation. Only trusted construction may inject admission.
const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const safeErrors = new WeakSet();
const identityNetworkErrors = new WeakSet();
const settledNetworkCodes = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "ENETUNREACH", "EHOSTUNREACH"]);
function failure(operation, code = "TRANSPORT_ERROR") {
  const error = new Error(`Feishu ${operation} failed (${code})`);
  error.code = code;
  safeErrors.add(error);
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
  const supplied = ownData(error, "code");
  const code =
    known.includes(supplied) ||
    (typeof supplied === "string" && /^API_[0-9]+$/.test(supplied))
      ? supplied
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
async function bounded(operation, fn, timeoutMs = 20_000, onTimeout) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(failure(operation, "TIMEOUT"));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    if (safeErrors.has(error)) throw error;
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
const NativePromise = Promise,
  intrinsicThen = NativePromise.prototype.then,
  apply = Reflect.apply;
const nativeSpecies = Object.freeze(
  Object.defineProperty(Object.create(null), Symbol.species, {
    value: NativePromise,
  }),
);
// Only promises CREATED HERE are hardened, before any SDK/port callback or
// escape. Rejection ownership is installed before a caller can abandon handoff.
// This is not a promise brand/API and gives no proof about an SDK original.
function ownedPromise() {
  let resolve, reject;
  const promise = new NativePromise((a, b) => {
    resolve = a;
    reject = b;
  });
  Object.defineProperty(promise, "constructor", { value: nativeSpecies });
  void apply(intrinsicThen, promise, [() => {}, () => {}]);
  return { promise, resolve, reject };
}
function ownData(value, key) {
  if (
    !value ||
    !["object", "function"].includes(typeof value) ||
    types.isProxy(value)
  )
    return;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}
function sdkError(operation, error) {
  // A thrown promise is an unsupported SDK/port return contract. Its producer
  // must own rejection under the qualified source contract; do not retry observation, mutate arbitrary
  // originals or claim generic consumption when intrinsic observation can fail.
  if (safeErrors.has(error)) return error;
  if (
    ownData(error, "message") === `Feishu ${operation} failed (TIMEOUT)` &&
    ownData(error, "code") === "TIMEOUT"
  )
    return failure(operation, "TIMEOUT");
  const code = ownData(ownData(ownData(error, "response"), "data"), "code");
  return failure(
    operation,
    Number.isSafeInteger(code) && code > 0 ? `API_${code}` : "TRANSPORT_ERROR",
  );
}
// Capture plain data before admission, including owned upload bytes. Iteration
// avoids a new protocol depth/node quota or call-stack dependence. Copies are
// linear in the existing DTO graph; sharing is preserved and cycles refuse.
function plainData(value) {
  const copies = new WeakMap(),
    active = new WeakSet(),
    stack = [];
  const copy = (value) => {
    if (
      value === null ||
      value === undefined ||
      ["string", "boolean"].includes(typeof value)
    )
      return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (!value || typeof value !== "object" || types.isProxy(value))
      throw failure("capture");
    if (active.has(value)) throw failure("capture");
    if (copies.has(value)) return copies.get(value);
    if (Buffer.isBuffer(value)) {
      const result = Buffer.from(value);
      copies.set(value, result);
      return result;
    }
    const array = Array.isArray(value),
      prototype = Object.getPrototypeOf(value);
    if (
      array
        ? prototype !== Array.prototype
        : ![Object.prototype, null].includes(prototype)
    )
      throw failure("capture");
    const result = array
      ? new Array(Object.getOwnPropertyDescriptor(value, "length").value)
      : {};
    copies.set(value, result);
    active.add(value);
    stack.push({
      source: value,
      result,
      keys: Reflect.ownKeys(value),
      index: 0,
      array,
    });
    return result;
  };
  const result = copy(value);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.index === frame.keys.length) {
      active.delete(frame.source);
      stack.pop();
      continue;
    }
    const key = frame.keys[frame.index++];
    if (frame.array && key === "length") continue;
    const d = Object.getOwnPropertyDescriptor(frame.source, key);
    if (
      typeof key !== "string" ||
      !d ||
      !Object.hasOwn(d, "value") ||
      !d.enumerable
    )
      throw failure("capture");
    Object.defineProperty(frame.result, key, {
      value: copy(d.value),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return result;
}

function payloadJson(value) {
  try {
    return JSON.stringify(plainData(value));
  } catch {
    throw failure("validation", "INVALID_INPUT");
  }
}

// INTERNAL identity evidence only, never an I/O permission. The exact closure
// must itself have refused before entering its captured SDK call. No current
// error code, elapsed deadline, wrapper outcome or caller assertion proves this.
const dispatchEvidence = new WeakMap();
const pickerSdkObservations = new WeakMap();

// INTERNAL identity of the first observation installed on the actual SDK
// result. A bounded public REST promise or another receiver cannot claim it.
export function originalFeishuPickerSdkResult(observation, receiver, operation) {
  const saved = pickerSdkObservations.get(observation);
  if (!saved || saved.receiver !== receiver || saved.operation !== operation)
    throw failure("picker", "CAPABILITY_UNAVAILABLE");
  return saved.original;
}
export function assertFeishuRestPredispatchRefusal(input) {
  const refuse = () => {
    throw Object.assign(new Error("REST predispatch evidence unavailable"), {
      code: "rest_predispatch_unproven",
    });
  };
  if (
    !input ||
    types.isProxy(input) ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== 1
  )
    return refuse();
  const field = Object.getOwnPropertyDescriptor(input, "invoke");
  if (!field || !Object.hasOwn(field, "value")) return refuse();
  const state = dispatchEvidence.get(field.value);
  if (!state || state.entered || !state.predispatchRefused) return refuse();
}

export class FeishuRestClient {
  #ownRequest;
  #textEgress;
  constructor({
    appId,
    appSecret,
    sdk = defaultSdk,
    ownRequest,
    observeTextEgress = false,
  }) {
    if (ownRequest !== undefined && typeof ownRequest !== "function")
      throw failure("validation", "INVALID_INPUT");
    this.#ownRequest = ownRequest;
    this.sdk = sdk;
    this.options = {
      appId: required(appId),
      appSecret: required(appSecret),
      appType: sdk.AppType?.SelfBuild,
      logger: quiet,
    };
    const httpInstance = observeTextEgress
      ? observeFeishuEgressHttp(sdk.defaultHttpInstance)
      : undefined;
    if (httpInstance) this.#textEgress = new AbortController();
    this.client = new sdk.Client(
      httpInstance ? { ...this.options, httpInstance } : this.options,
    );
  }
  openTextEgress() {
    if (this.#textEgress?.signal.aborted)
      this.#textEgress = new AbortController();
  }
  closeTextEgress() {
    this.#textEgress?.abort();
  }
  async #sdkCall(operation, path, methodName, payload, attempt) {
    let receiver, method, data;
    try {
      receiver = this.client;
      for (const key of path) receiver = receiver[key];
      method = receiver[methodName];
      if (typeof method !== "function" || types.isProxy(method))
        throw failure(operation);
      data = plainData(payload);
    } catch {
      throw failure(operation);
    }
    return this.call(operation, () => apply(method, receiver, [data]), attempt);
  }
  async call(operation, fn, attempt) {
    if (
      typeof operation !== "string" ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(operation) ||
      typeof fn !== "function"
    )
      throw failure("validation", "INVALID_INPUT");
    const state = { open: true, entered: false, original: null };
    // Preallocate/harden before admission, leaving the final dispatch check next
    // to the captured call and never replacing the first observation on reentry.
    const observation = ownedPromise();
    state.observation = observation.promise;
    const invoke = () => {
      if (!state.open) {
        if (!state.entered) state.predispatchRefused = true;
        throw failure(operation, "TIMEOUT");
      }
      if (state.entered) throw failure(operation);
      state.entered = true;
      let result;
      try {
        result = attempt ? attempt.run(fn) : fn();
      } catch (error) {
        state.original = error;
        const safe = sdkError(operation, error);
        observation.reject(safe);
        throw safe;
      }
      state.original = result;
      if (!types.isPromise(result)) {
        const safe = failure(operation);
        observation.reject(safe);
        throw safe;
      }
      // Trusted SDK producers supply a qualified OBSERVABLE native handoff,
      // with preownership or a proved closed same-stack interval. Brand does not establish
      // that: a poisoned/unobservable original refuses with unknown lifetime.
      try {
        void apply(intrinsicThen, result, [
          (raw) => {
            try {
              observation.resolve(plainData(raw));
            } catch {
              observation.reject(failure(operation));
            }
          },
          (error) => {
            let safe = sdkError(operation, error);
            // Only a rejection of this original SDK identity GET is eligible.
            // Admission failures, lost handoffs and local deadlines have no such receipt.
            if (operation === "identity" && safe.code === "TRANSPORT_ERROR" &&
                settledNetworkCodes.has(ownData(error, "code"))) {
              safe = failure(operation, "IDENTITY_NETWORK");
              identityNetworkErrors.add(safe);
            }
            observation.reject(safe);
          },
        ]);
        if (operation === "update" || operation === "send")
          pickerSdkObservations.set(observation.promise, {
            receiver: this, operation, original: result,
          });
      } catch {
        const safe = failure(operation);
        observation.reject(safe);
        throw safe;
      }
      return observation.promise;
    };
    dispatchEvidence.set(invoke, state);
    try {
      const response = await bounded(
        operation,
        () => {
          const work = ownedPromise();
          if (!state.open) {
            work.reject(failure(operation, "TIMEOUT"));
            return work.promise;
          }
          try {
            // The trusted port owns a record BEFORE invoke and retains rejection
            // ownership for its own OBSERVABLE native result. Unknown
            // I/O/handoff is retained, never converted into cleanup or a retry.
            const result = this.#ownRequest
              ? this.#ownRequest(invoke)
              : invoke();
            if (!types.isPromise(result)) throw failure(operation);
            void apply(intrinsicThen, result, [
              (raw) => {
                try {
                  work.resolve(plainData(raw));
                } catch {
                  work.reject(failure(operation));
                }
              },
              (error) => work.reject(sdkError(operation, error)),
            ]);
          } catch (error) {
            work.reject(sdkError(operation, error));
          }
          return work.promise;
        },
        restTimeoutMs,
        () => {
          state.open = false;
          attempt?.cancel();
        },
      );
      if (!response || (response.code !== undefined && response.code !== 0))
        throw failure(
          operation,
          Number.isInteger(response?.code)
            ? `API_${response.code}`
            : "INVALID_RESPONSE",
        );
      return response;
    } finally {
      state.open = false;
      attempt?.finish();
    }
  }
  async getBotIdentity({ retryNetworkFailure = false } = {}) {
    const read = () => this.#sdkCall("identity", [], "request", {
      url: "/open-apis/bot/v3/info",
      method: "GET",
    });
    let response;
    try {
      response = await read();
    } catch (error) {
      if (!retryNetworkFailure || !identityNetworkErrors.has(error)) throw error;
      response = await read();
    }
    const botId = response.bot?.open_id;
    if (
      typeof botId !== "string" ||
      !botId.trim() ||
      !botId.isWellFormed() ||
      botId.includes("\0") ||
      Buffer.byteLength(botId, "utf8") > 512
    )
      throw failure("identity", "INVALID_RESPONSE");
    return { botId };
  }
  async send({ receiveId, receiveIdType = "open_id", content, msgType, uuid }) {
    validateTarget({ receiveId, receiveIdType, uuid });
    const data = {
      receive_id: receiveId,
      msg_type: msgType,
      content: payloadJson(content),
      ...(uuid ? { uuid: required(uuid) } : {}),
    };
    const attempt =
      msgType === "text" && this.#textEgress
        ? startFeishuTextAttempt(uuid, this.#textEgress.signal, restTimeoutMs)
        : undefined;
    const response = await this.#sdkCall(
      "send",
      ["im", "message"],
      "create",
      { params: { receive_id_type: receiveIdType }, data },
      attempt,
    );
    if (!response.data?.message_id) throw failure("send", "MISSING_RECEIPT");
    // The real create receipt also names the chat the message landed in
    // (data.chat_id, present for p2p too) — pass it through so the caller
    // can pin later callbacks to that chat.
    return {
      messageId: response.data.message_id,
      ...(typeof response.data.chat_id === "string" && response.data.chat_id
        ? { chatId: response.data.chat_id }
        : {}),
    };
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
    const response = await this.#sdkCall(
      "upload-image",
      ["im", "image"],
      "create",
      {
        data: { image_type: "message", image: data },
      },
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
    const response = await this.#sdkCall(
      "upload-file",
      ["im", "file"],
      "create",
      {
        data: { file_type: "stream", file_name: fileName, file: data },
      },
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
        const converted = await this.#sdkCall(
          "convert-document",
          ["docx", "document"],
          "convert",
          {
            data: { content_type: "markdown", content: markdown },
            params: { user_id_type: "open_id" },
          },
        );
        batches = documentBatches(converted.data);
        if (batches) format = "rich_text";
      }
      batches ??= plainDocument(formatChatText(markdown));
      stage = "create";
      const created = await this.#sdkCall(
        "create-document",
        ["docx", "document"],
        "create",
        { data: { title } },
      );
      const id = created.data?.document?.document_id;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(id))
        throw failure("create-document", "MISSING_RECEIPT");
      documentId = id;
      stage = "write";
      for (const [index, data] of batches.entries()) {
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, 350));
        await this.#sdkCall(
          "write-document",
          ["docx", "documentBlockDescendant"],
          "create",
          {
            path: { document_id: documentId, block_id: documentId },
            params: {
              document_revision_id: -1,
              user_id_type: "open_id",
              client_token: randomUUID(),
            },
            data,
          },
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
            const shared = await this.#sdkCall(
              "share-document",
              ["drive", "permissionMember"],
              "create",
              {
                path: { token: documentId },
                params: { type: "docx", need_notification: false },
                data: {
                  member_type: "openid",
                  member_id: ownerId,
                  perm: "view",
                  type: "user",
                },
              },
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
      const result = await this.#sdkCall(
        "document-members",
        ["drive", "permissionMember"],
        "list",
        {
          path: { token: documentId },
          params: { type: "docx" },
        },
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
    const metadata = await this.#sdkCall(
      "document-metadata",
      ["drive", "meta"],
      "batchQuery",
      {
        data: {
          request_docs: [{ doc_token: documentId, doc_type: "docx" }],
          with_url: true,
        },
        params: { user_id_type: "open_id" },
      },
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
        const result = await this.#sdkCall(
          "document-scopes",
          ["application", "scope"],
          "list",
          {},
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
    await this.#sdkCall("update", ["im", "message"], "patch", {
      path: { message_id: messageId },
      data: { content: payloadJson(card) },
    });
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
    const response = await this.#sdkCall(
      "read-comment",
      ["drive", "fileComment"],
      "batchQuery",
      {
        path: { file_token: payload.path.file_token },
        params: payload.params,
        data: { comment_ids: [payload.path.comment_id] },
      },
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
      const next = await this.#sdkCall(
        "read-replies",
        ["drive", "fileCommentReply"],
        "list",
        {
          ...payload,
          params: { ...payload.params, page_size: 100, page_token: token },
        },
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
    const response = await this.#sdkCall(
      "reply-comment",
      ["drive", "fileCommentReply"],
      "create",
      payload,
    );
    return response.data ?? {};
  }
}

// INTERNAL shared helpers; the legacy WS/registration boundary keeps its policy.
export {
  quiet as quietFeishuLogger,
  failure as feishuFailure,
  required as requiredFeishuValue,
  bounded as boundedFeishuOperation,
};
