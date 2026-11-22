import assert from "node:assert/strict";
import { createRequire } from "node:module";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { Writable, Readable } from "node:stream";
import { types } from "node:util";

// Child-only physical network fence, installed before loading SDK/dependencies.
const P = Promise, then = P.prototype.then, apply = Reflect.apply;
let stage = "guard", networkAttempts = 0;
const denyNetwork = () => { networkAttempts++; throw Error("FIXTURE_NETWORK_FORBIDDEN"); };
for (const [object, key] of [
  [http, "request"], [http, "get"], [https, "request"], [https, "get"],
  [net, "connect"], [net, "createConnection"], [tls, "connect"],
  [net.Socket.prototype, "connect"],
]) Object.defineProperty(object, key, { value: denyNetwork });

const scenario = process.argv[2];
const allowed = new Set([
  "ordinary-one", "methods", "rest-workflows", "cache", "early-errors",
  "token-missing", "token-business-error", "token-http-error", "pending-token",
  "timeout-late-receipt", "late-http-error", "transform-error", "http-transport",
  "unsupported-hook", "unsupported-cache", "unknown-route",
  "wrapper-reject-pending",
]);
assert.ok(allowed.has(scenario));
const require = createRequire(import.meta.url);
// Actual Node CJS resolution; never inject/replace SDK Client or API methods.
const sdk = require("@larksuiteoapi/node-sdk");
const axios = require("axios");
assert.equal(require.resolve("@larksuiteoapi/node-sdk"), require.resolve("@larksuiteoapi/node-sdk/lib/index.js"));
assert.equal(require("@larksuiteoapi/node-sdk/package.json").version, "1.76.0");
assert.equal(axios.VERSION, "1.21.0");
const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const appId = "fixture-handoff-app", appSecret = "SYNTHETIC_HANDOFF_SECRET";
const privateProse = "SYNTHETIC_PRIVATE_ERROR_PROSE";
const order = [], counts = { auth: 0, business: 0 };
const routes = new Set(), records = [], operations = [];
let phase = "idle", enforceDirectOrder = false, unknownPaths = 0, fixedErrors = 0;
let control = null, hookCalls = 0;
const metrics = {};
const originalRequest = sdk.defaultHttpInstance.request;
const requestInterceptors = sdk.defaultHttpInstance.interceptors.request;
const responseInterceptors = sdk.defaultHttpInstance.interceptors.response;

function owned() {
  let resolve, reject;
  const promise = new P((yes, no) => { resolve = yes; reject = no; });
  const holder = Object.freeze(Object.defineProperty(Object.create(null), Symbol.species, { value: P }));
  Object.defineProperty(promise, "constructor", { value: holder });
  apply(then, promise, [() => {}, () => {}]);
  return { promise, resolve, reject };
}
function response(config, body) {
  return { config, data: body, status: 200, statusText: "OK", headers: {} };
}
function rawBody(config) {
  return typeof config.data === "string" ? JSON.parse(config.data) : config.data;
}
function route(path, method) {
  const verb = method.toLowerCase();
  if (verb === "post" && path === "/open-apis/auth/v3/tenant_access_token/internal") return "auth";
  const exact = {
    "get /open-apis/bot/v3/info": "identity",
    "post /open-apis/im/v1/messages": "message-create",
    "patch /open-apis/im/v1/messages/fixture-message": "message-patch",
    "get /open-apis/im/v1/messages/fixture-message": "message-get",
    "get /open-apis/im/v1/messages": "message-list",
    "post /open-apis/im/v1/images": "image",
    "post /open-apis/im/v1/files": "file",
    "post /open-apis/docx/v1/documents/blocks/convert": "convert",
    "post /open-apis/docx/v1/documents": "document",
    "post /open-apis/docx/v1/documents/fixture-doc/blocks/fixture-doc/descendant": "descendant",
    "post /open-apis/drive/v1/permissions/fixture-doc/members": "member-create",
    "get /open-apis/drive/v1/permissions/fixture-doc/members": "member-list",
    "post /open-apis/drive/v1/metas/batch_query": "metadata",
    "get /open-apis/application/v6/scopes": "scopes",
    "post /open-apis/drive/v1/files/fixture-doc/comments/batch_query": "comment",
    "get /open-apis/drive/v1/files/fixture-doc/comments/fixture-comment/replies": "reply-list",
    "post /open-apis/drive/v1/files/fixture-doc/comments/fixture-comment/replies": "reply-create",
  };
  return exact[verb + " " + path];
}
function enter(config) {
  const url = new URL(config.url);
  assert.equal(url.protocol, "https:");
  assert.equal(url.hostname, "open.feishu.cn");
  const name = route(url.pathname, config.method);
  if (!name) { unknownPaths++; throw Error("FIXTURE_UNKNOWN_ROUTE"); }
  if (enforceDirectOrder) assert.equal(phase, "observed");
  if (name === "auth") {
    counts.auth++;
    assert.deepEqual(rawBody(config), { app_id: appId, app_secret: appSecret });
  } else {
    counts.business++;
    routes.add(name);
    order.push("adapter");
    assert.equal(config.headers.get("Authorization"), "Bearer synthetic-token");
  }
  return name;
}
function bodyFor(name, config) {
  switch (name) {
    case "auth": return { code: 0, tenant_access_token: "synthetic-token", expire: 7200 };
    case "identity": return { code: 0, bot: { open_id: "fixture-bot" } };
    case "message-create": {
      const body = rawBody(config);
      assert.equal(body.receive_id, "fixture-owner");
      assert.equal(body.uuid, "fixture-once");
      assert.ok(["text", "image", "file", "interactive"].includes(body.msg_type));
      assert.equal(typeof JSON.parse(body.content), "object");
      assert.equal(config.params.receive_id_type, "open_id");
      return { code: 0, data: { message_id: "fixture-receipt" } };
    }
    case "message-get":
    case "message-list": return { code: 0, data: { items: [{ message_id: "fixture-message", chat_id: "fixture-chat", msg_type: "text" }], has_more: false } };
    case "message-patch": return { code: 0, data: {} };
    case "image": return { code: 0, data: { image_key: "fixture-image" } };
    case "file": return { code: 0, data: { file_key: "fixture-file" } };
    case "convert": return { code: 0, data: {
      first_level_block_ids: ["root"],
      blocks: [{ block_id: "root", block_type: 2, text: { elements: [{ text_run: { content: "fixture" } }] } }],
    } };
    case "document": return { code: 0, data: { document: { document_id: "fixture-doc" } } };
    case "descendant": {
      assert.deepEqual(rawBody(config).children_id, ["root"]);
      return { code: 0, data: { children: [] } };
    }
    case "member-list": return { code: 0, data: { items: [] } };
    case "member-create":
      assert.equal(rawBody(config).member_id, "fixture-owner");
      assert.equal(config.params.need_notification, false);
      return { code: 0, data: { member: { member_id: "fixture-owner", perm: "view" } } };
    case "metadata": return { code: 0, data: { metas: [{ doc_token: "fixture-doc", url: "https://fixture.feishu.cn/docx/fixture-doc" }] } };
    case "scopes": return { code: 0, data: { scopes: [{ scope_name: "docx:document:create", grant_status: 1, scope_type: "tenant" }] } };
    case "comment": return { code: 0, data: { items: [{ comment_id: "fixture-comment", reply_list: { replies: [] }, has_more: true, page_token: "fixture-page" }] } };
    case "reply-list": return { code: 0, data: { items: [{ reply_id: "fixture-reply" }], has_more: false } };
    case "reply-create": return { code: 0, data: { reply_id: "fixture-reply" } };
    default: throw Error("FIXTURE_UNKNOWN_ROUTE");
  }
}
// Deliberate, private fixture exception: replace only Axios's final adapter.
// Actual Client, formatPayload, TokenManager/DefaultCache, Axios request,
// serialization, SDK/default response interceptors and Promise chains remain.
sdk.defaultHttpInstance.defaults.adapter = (config) => {
  const work = owned();
  try {
    const name = enter(config);
    if (name === "image" || name === "file") {
      assert.equal(typeof config.data.getHeaders, "function");
      assert.ok(config.data.getBuffer().includes(Buffer.from("fixture-bytes")));
      assert.equal(config.headers.getContentType(), "multipart/form-data");
    }
    if (control && control.name === name) {
      control.entered.resolve();
      apply(then, control.gate.promise, [
        () => work.resolve(response(config, bodyFor(name, config))),
        work.reject,
      ]);
    } else if (scenario === "token-missing" && name === "auth") {
      work.resolve(response(config, { code: 0, expire: 7200 }));
    } else if (scenario === "token-business-error" && name === "auth") {
      work.resolve(response(config, { code: 998877, msg: privateProse }));
    } else if (scenario === "token-http-error" && name === "auth") {
      const failed = response(config, { code: 998877, msg: privateProse });
      failed.status = 503;
      failed.statusText = "Service Unavailable";
      work.reject(new axios.AxiosError(privateProse, "ERR_BAD_RESPONSE", config, {}, failed));
    } else work.resolve(response(config, bodyFor(name, config)));
  } catch (error) { work.reject(error); }
  return work.promise;
};
const client = new sdk.Client({ appId, appSecret, logger: quiet, appType: sdk.AppType.SelfBuild });
function sendPayload() {
  return {
    params: { receive_id_type: "open_id" },
    data: { receive_id: "fixture-owner", msg_type: "text", content: '{"text":"fixture"}', uuid: "fixture-once" },
  };
}
function sourceOperation(invoke) {
  const record = { phase: "registered", source: null };
  const receipt = owned(); // before source creation, never in the handoff interval
  operations.push(record);
  order.push("registered");
  phase = "registered";
  const original = invoke(); // ordinary SDK source is never metadata-mutated.
  record.source = original;
  assert.equal(types.isPromise(original), true);
  order.push("returned");
  phase = "returned";
  apply(then, original, [
    (raw) => { record.phase = "fulfilled"; order.push("fulfilled"); receipt.resolve(raw); },
    (error) => { record.phase = "rejected"; receipt.reject(error); },
  ]);
  phase = "observed";
  order.push("observed");
  record.phase = "observed";
  return receipt.promise;
}
async function cached() {
  await sdk.internalCache.set(sdk.CTenantAccessToken, "synthetic-token", Date.now() + 60000, { namespace: appId });
}
function ownRequest(invoke) {
  const work = owned();
  const record = { phase: "registered", invoke, promise: null, result: null, handoff: work };
  records.push(record); // BEFORE invoke, unlike a post-invocation DTO assertion.
  try {
    record.promise = invoke(); // This is REST's private observation, NOT SDK P0.
    record.phase = "pending";
    apply(then, record.promise, [
      (raw) => { record.result = raw; record.phase = "fulfilled"; work.resolve(raw); },
      (error) => { record.phase = "rejected"; work.reject(error); },
    ]);
  } catch { record.phase = "unknown"; work.reject(Error("FIXTURE_OBSERVATION_UNKNOWN")); }
  return work.promise;
}
async function restClient() {
  const { FeishuRestClient } = await import("../../src/feishu-rest.mjs");
  const rest = new FeishuRestClient({ appId, appSecret, ownRequest });
  assert.ok(rest.client instanceof sdk.Client);
  assert.equal(rest.client.httpInstance, sdk.defaultHttpInstance);
  assert.equal(rest.client.cache, sdk.internalCache);
  return rest;
}
async function fixedFailure(promise, operation, code = "TRANSPORT_ERROR") {
  const outcome = owned();
  apply(then, promise, [
    () => outcome.reject(Error("FIXTURE_EXPECTED_REJECTION")),
    (error) => {
      try {
        assert.equal(error.code, code);
        assert.equal(error.message, "Feishu " + operation + " failed (" + code + ")");
        assert.equal(JSON.stringify(error).includes(appSecret), false);
        assert.equal(JSON.stringify(error).includes(privateProse), false);
        assert.equal(Object.hasOwn(error, "cause"), false);
        fixedErrors++;
        outcome.resolve();
      } catch (e) { outcome.reject(e); }
    },
  ]);
  return outcome.promise;
}
function hold(name) { return control = { name, gate: owned(), entered: owned() }; }
async function earlyErrors() {
  await cached();
  for (const [invoke, expected] of [
    [() => client.request(null), TypeError], // synchronous generator rejection
    [() => client.im.message.get({}), Error], // missing path, after formatPayload
    [() => client.request({ url: "/open-apis/im/v1/messages", method: "post", data: { value: 1n } }), TypeError], // actual JSON serializer
  ]) {
    let rejected;
    try { await sourceOperation(invoke); } catch (error) { rejected = error; }
    assert.ok(rejected instanceof expected);
    assert.equal(operations.at(-1).phase, "rejected", "must be the SDK source observer, not a fixture assertion");
  }
  assert.equal(counts.auth, 0);
  assert.equal(counts.business, 0);
  metrics.rejections = 3;
}
async function methods() {
  const cases = [
    [() => client.request({ url: "/open-apis/bot/v3/info", method: "GET" }), (r) => assert.equal(r.bot.open_id, "fixture-bot")],
    [() => client.im.message.create(sendPayload()), (r) => assert.equal(r.data.message_id, "fixture-receipt")],
    [() => client.im.message.patch({ path: { message_id: "fixture-message" }, data: { content: '{"elements":[]}' } }), (r) => assert.equal(r.code, 0)],
    [() => client.im.message.get({ path: { message_id: "fixture-message" } }), (r) => assert.equal(r.data.items[0].message_id, "fixture-message")],
    [() => client.im.message.list({ params: { container_id_type: "chat", container_id: "fixture-chat", page_size: 50 } }), (r) => assert.equal(r.data.has_more, false)],
    [() => client.im.image.create({ data: { image_type: "message", image: Buffer.from("fixture-bytes") } }), (r) => assert.deepEqual(r, { image_key: "fixture-image" })],
    [() => client.im.file.create({ data: { file_type: "stream", file_name: "fixture.txt", file: Buffer.from("fixture-bytes") } }), (r) => assert.deepEqual(r, { file_key: "fixture-file" })],
    [() => client.docx.document.convert({ data: { content_type: "markdown", content: "fixture" } }), (r) => assert.deepEqual(r.data.first_level_block_ids, ["root"])],
    [() => client.docx.document.create({ data: { title: "fixture" } }), (r) => assert.equal(r.data.document.document_id, "fixture-doc")],
    [() => client.docx.documentBlockDescendant.create({ path: { document_id: "fixture-doc", block_id: "fixture-doc" }, data: { children_id: ["root"], descendants: [] } }), (r) => assert.equal(r.code, 0)],
    [() => client.drive.permissionMember.create({ path: { token: "fixture-doc" }, params: { type: "docx", need_notification: false }, data: { member_id: "fixture-owner" } }), (r) => assert.equal(r.data.member.perm, "view")],
    [() => client.drive.permissionMember.list({ path: { token: "fixture-doc" }, params: { type: "docx" } }), (r) => assert.deepEqual(r.data.items, [])],
    [() => client.drive.meta.batchQuery({ data: { request_docs: [{ doc_token: "fixture-doc", doc_type: "docx" }] } }), (r) => assert.equal(r.data.metas[0].doc_token, "fixture-doc")],
    [() => client.application.scope.list({}), (r) => assert.equal(r.data.scopes[0].scope_name, "docx:document:create")],
    [() => client.drive.fileComment.batchQuery({ path: { file_token: "fixture-doc" }, data: { comment_ids: ["fixture-comment"] } }), (r) => assert.equal(r.data.items[0].comment_id, "fixture-comment")],
    [() => client.drive.fileCommentReply.list({ path: { file_token: "fixture-doc", comment_id: "fixture-comment" }, params: { page_token: "fixture-page" } }), (r) => assert.equal(r.data.items[0].reply_id, "fixture-reply")],
    [() => client.drive.fileCommentReply.create({ path: { file_token: "fixture-doc", comment_id: "fixture-comment" }, data: { content: { elements: [] } } }), (r) => assert.equal(r.data.reply_id, "fixture-reply")],
  ];
  enforceDirectOrder = true;
  for (const [invoke, check] of cases) check(await sourceOperation(invoke));
  assert.equal(operations.length, 17);
  assert.ok(operations.every((r) => r.phase === "fulfilled"));
  assert.equal(routes.size, 17);
  metrics.methods = 17;
}
async function restWorkflows() {
  const rest = await restClient();
  const target = { receiveId: "fixture-owner", uuid: "fixture-once" };
  const comment = { fileToken: "fixture-doc", fileType: "docx", commentId: "fixture-comment" };
  assert.deepEqual(await rest.getBotIdentity(), { botId: "fixture-bot" });
  assert.deepEqual(await rest.send({ ...target, msgType: "text", content: { text: "fixture" } }), { messageId: "fixture-receipt" });
  assert.deepEqual(await rest.sendText({ ...target, text: "fixture" }), { messageId: "fixture-receipt" });
  assert.deepEqual(await rest.uploadImage({ data: Buffer.from("fixture-bytes") }), { imageKey: "fixture-image" });
  await rest.sendImage({ ...target, data: Buffer.from("fixture-bytes") });
  assert.deepEqual(await rest.uploadFile({ data: Buffer.from("fixture-bytes"), fileName: "fixture.txt" }), { fileKey: "fixture-file" });
  await rest.sendFile({ ...target, data: Buffer.from("fixture-bytes"), fileName: "fixture.txt" });
  const document = await rest.publishDocument({ title: "fixture", markdown: "fixture", ownerId: "fixture-owner" });
  assert.equal(document.documentId, "fixture-doc");
  assert.equal(document.format, "rich_text");
  assert.equal((await rest.finishDocument({ documentId: "fixture-doc", ownerId: "fixture-owner" })).ownerAccess, "granted");
  assert.equal((await rest.inspectDocument({ documentId: "fixture-doc", ownerId: "fixture-owner" })).scopes.status, "available");
  await rest.sendCard({ ...target, card: { elements: [] } });
  await rest.updateCard({ messageId: "fixture-message", card: { elements: [] } });
  assert.equal((await rest.readComment(comment)).reply_list.replies[0].reply_id, "fixture-reply");
  assert.equal((await rest.replyComment({ ...comment, text: "fixture" })).reply_id, "fixture-reply");
  assert.equal((await rest.call("inbox-message", () => rest.client.im.message.get({ path: { message_id: "fixture-message" } }))).data.items[0].message_id, "fixture-message");
  assert.equal((await rest.call("outbound-list", () => rest.client.im.message.list({ params: { container_id_type: "chat", container_id: "fixture-chat" } }))).data.has_more, false);
  assert.equal(records.length, 28);
  assert.ok(records.every((r) => r.phase === "fulfilled"));
  assert.equal(routes.size, 17);
  Object.assign(metrics, { workflows: 16, methods: 17 });
}
async function pendingToken() {
  const rest = await restClient(), pending = hold("auth");
  const publicResult = rest.getBotIdentity();
  await pending.entered.promise;
  assert.equal(records.length, 1);
  assert.equal(records[0].phase, "pending");
  assert.equal(counts.business, 0);
  metrics.retainedWhilePending = true;
  pending.gate.resolve();
  assert.deepEqual(await publicResult, { botId: "fixture-bot" });
  assert.equal(records[0].phase, "fulfilled");
}
async function timeoutLateReceipt() {
  const rest = await restClient(), pending = hold("message-create");
  const nativeSetTimeout = globalThis.setTimeout, nativeClearTimeout = globalThis.clearTimeout;
  let fire, timerId;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms !== 20000) return nativeSetTimeout(fn, ms, ...args);
    assert.equal(fire, undefined);
    fire = fn; timerId = {};
    return timerId;
  };
  globalThis.clearTimeout = (id) => { if (id !== timerId) nativeClearTimeout(id); };
  let original, originalPhase = "not-entered";
  try {
    const publicResult = rest.call("send", () => {
      assert.equal(records.length, 1);
      assert.equal(records[0].phase, "registered");
      original = rest.client.im.message.create(sendPayload());
      originalPhase = "pending";
      return original;
    });
    const rejected = fixedFailure(publicResult, "send", "TIMEOUT");
    await pending.entered.promise;
    assert.equal(types.isPromise(original), true);
    const sourceReceipt = owned();
    // Additional observer only AFTER the unchanged REST first observer.
    apply(then, original, [
      (r) => { originalPhase = "fulfilled"; sourceReceipt.resolve(r); },
      sourceReceipt.reject,
    ]);
    assert.equal(typeof fire, "function");
    fire(); // one exact 20s public wait; no wall-clock wait/deadline refresh.
    await rejected;
    assert.equal(originalPhase, "pending");
    assert.equal(records[0].phase, "pending");
    assert.equal(typeof records[0].invoke, "function");
    metrics.retainedAfterTimeout = true;
    pending.gate.resolve();
    assert.equal((await sourceReceipt.promise).data.message_id, "fixture-receipt");
    await new P((resolve) => setImmediate(resolve));
    assert.equal(records[0].phase, "fulfilled");
    assert.equal(records[0].result.data.message_id, "fixture-receipt");
    assert.throws(records[0].invoke, { code: "TIMEOUT" });
    assert.equal(counts.business, 1);
    metrics.lateReceipt = true;
  } finally {
    globalThis.setTimeout = nativeSetTimeout;
    globalThis.clearTimeout = nativeClearTimeout;
  }
}
async function httpTransport() {
  // Separate fault characterization: execute real Axios HTTP adapter+FormData.
  // No OS transport: only this private Writable/Readable pair can send/receive.
  const FormData = require("form-data"), closed = [];
  let getLengthErrors = 0, closedRequests = 0;
  FormData.prototype.getLength = function (callback) {
    getLengthErrors++;
    process.nextTick(callback, Error(privateProse));
  };
  sdk.defaultHttpInstance.defaults.adapter = axios.getAdapter("http");
  sdk.defaultHttpInstance.defaults.transport = {
    request(options, onResponse) {
      const method = options.method, path = options.path;
      const name = route(path, method);
      assert.ok(name);
      const chunks = [];
      const done = owned();
      closed.push(done.promise);
      const req = new Writable({
        autoDestroy: false,
        write(chunk, _encoding, cb) { chunks.push(Buffer.from(chunk)); cb(); },
        final(cb) {
          const config = {
            url: "https://open.feishu.cn" + path, method,
            data: Buffer.concat(chunks).toString(),
            headers: axios.AxiosHeaders.from(options.headers),
          };
          enter(config);
          setImmediate(() => {
            if (name === "file") { req.destroy(Error(privateProse)); return; }
            const data = Buffer.from(JSON.stringify(bodyFor(name, config)));
            const res = Readable.from([data]);
            Object.assign(res, { statusCode: 200, statusMessage: "OK", headers: { "content-type": "application/json" }, req });
            res.once("end", () => setImmediate(() => req.destroy()));
            onResponse(res);
          });
          cb();
        },
      });
      req.setTimeout = () => req;
      req.once("close", () => { closedRequests++; done.resolve(); });
      return req;
    },
  };
  const rest = await restClient();
  assert.deepEqual(await rest.uploadImage({ data: Buffer.from("fixture-bytes") }), { imageKey: "fixture-image" });
  await fixedFailure(rest.uploadFile({ data: Buffer.from("fixture-bytes"), fileName: "fixture.txt" }), "upload-file");
  await P.all(closed);
  assert.equal(getLengthErrors, 2);
  assert.equal(closedRequests, 3); // auth + successful image + errored file
  Object.assign(metrics, { getLengthErrors, closedRequests });
}
async function wrapperRejectPending() {
  const rest = await restClient(), pending = hold("message-create");
  let original;
  const failed = fixedFailure(rest.call("send", () => {
    assert.equal(records[0].phase, "registered");
    original = rest.client.im.message.create(sendPayload());
    return original;
  }), "send");
  await pending.entered.promise;
  let sourcePhase = "pending";
  const sourceReceipt = owned();
  apply(then, original, [
    (raw) => { sourcePhase = "fulfilled"; sourceReceipt.resolve(raw); },
    sourceReceipt.reject,
  ]);
  records[0].handoff.reject(Error(privateProse));
  await failed;
  assert.equal(sourcePhase, "pending");
  assert.equal(records[0].phase, "pending");
  metrics.retainedAfterWrapper = true;
  pending.gate.resolve();
  assert.equal((await sourceReceipt.promise).data.message_id, "fixture-receipt");
  await new P((resolve) => setImmediate(resolve));
  assert.equal(records[0].phase, "fulfilled");
  assert.equal(records[0].result.data.message_id, "fixture-receipt");
  assert.equal(counts.business, 1);
  metrics.lateReceipt = true;
}
try {
  stage = scenario;
  switch (scenario) {
    case "ordinary-one":
      enforceDirectOrder = true;
      assert.deepEqual(await sourceOperation(() => client.im.message.create(sendPayload())), { code: 0, data: { message_id: "fixture-receipt" } });
      break;
    case "methods": await methods(); break;
    case "rest-workflows": await restWorkflows(); break;
    case "cache":
      await sourceOperation(() => client.request({ url: "/open-apis/bot/v3/info", method: "GET" }));
      assert.equal(counts.auth, 1);
      await sourceOperation(() => client.request({ url: "/open-apis/bot/v3/info", method: "GET" }));
      assert.equal(counts.auth, 1);
      await sdk.internalCache.set(sdk.CTenantAccessToken, "expired-token", Date.now() - 1, { namespace: appId });
      await sourceOperation(() => client.request({ url: "/open-apis/bot/v3/info", method: "GET" }));
      assert.equal(counts.auth, 2);
      break;
    case "early-errors": await earlyErrors(); break;
    case "token-missing":
    case "token-business-error":
    case "token-http-error":
      await fixedFailure((await restClient()).getBotIdentity(), "identity", scenario === "token-http-error" ? "API_998877" : "TRANSPORT_ERROR");
      assert.equal(records[0].phase, "rejected");
      break;
    case "pending-token": await pendingToken(); break;
    case "timeout-late-receipt": await timeoutLateReceipt(); break;
    case "wrapper-reject-pending": await wrapperRejectPending(); break;
    case "late-http-error": {
      const rest = await restClient(), pending = hold("message-create");
      const failed = fixedFailure(rest.sendText({ receiveId: "fixture-owner", uuid: "fixture-once", text: "fixture" }), "send");
      await pending.entered.promise;
      assert.equal(records[0].phase, "pending");
      pending.gate.reject(Error(privateProse));
      await failed;
      assert.equal(records[0].phase, "rejected");
      break;
    }
    case "transform-error": {
      await cached();
      sdk.defaultHttpInstance.defaults.transformResponse.push(() => { hookCalls++; throw Error(privateProse); });
      await fixedFailure((await restClient()).getBotIdentity(), "identity");
      metrics.outsideOrdinaryConfiguration = true;
      break;
    }
    case "http-transport": await httpTransport(); break;
    case "unsupported-hook":
      sdk.defaultHttpInstance.interceptors.request.use(() => { hookCalls++; throw Error(privateProse); });
      await fixedFailure((await restClient()).getBotIdentity(), "identity");
      metrics.outsideOrdinaryConfiguration = true;
      break;
    case "unsupported-cache": {
      let getterCalls = 0, thenCalls = 0;
      const cachedValue = {};
      Object.defineProperty(cachedValue, "then", { get() {
        getterCalls++;
        assert.equal(phase, "registered"); // JS executes BEFORE SDK return/observer.
        return (resolve) => { thenCalls++; resolve("synthetic-token"); };
      } });
      sdk.internalCache.values.set(sdk.internalCache.getCacheKey(sdk.CTenantAccessToken, appId), { value: cachedValue, expiredTime: Date.now() + 60000 });
      await sourceOperation(() => client.request({ url: "/open-apis/bot/v3/info", method: "GET" }));
      assert.equal(getterCalls, 1);
      assert.equal(thenCalls, 1);
      Object.assign(metrics, { getterCalls, thenCalls, outsideOrdinaryConfiguration: true });
      break;
    }
    case "unknown-route":
      await assert.rejects(sourceOperation(() => client.request({ url: "/open-apis/fixture-unknown", method: "GET" })));
      break;
  }
  // There is no parent/global rejection-swallowing listener. Strict child exit
  // after real event-loop turns is also the discarded-rejection control.
  await new P((resolve) => setImmediate(resolve));
  await new P((resolve) => setImmediate(resolve));
  assert.equal(Promise, P);
  assert.equal(P.prototype.then, then);
  assert.equal(sdk.defaultHttpInstance.request, originalRequest);
  assert.equal(sdk.defaultHttpInstance.interceptors.request, requestInterceptors);
  assert.equal(sdk.defaultHttpInstance.interceptors.response, responseInterceptors);
  assert.equal(networkAttempts, 0);
  process.stdout.write(JSON.stringify({
    ok: true, ...counts, networkAttempts, records: records.length, fixedErrors,
    node: process.version,
    hookCalls, unknownPaths, ...metrics, ...(scenario === "ordinary-one" ? { order } : {}),
  }));
} catch {
  // No raw assertion/error/config/credential prose crosses the child boundary.
  process.stdout.write(JSON.stringify({ ok: false, stage, networkAttempts }));
  process.exitCode = 1;
}
