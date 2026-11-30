import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FeishuConnection } from "../src/feishu.mjs";
const moduleUrl = new URL("../src/feishu-rest.mjs", import.meta.url);
let rest = {};
try {
  rest = await import(moduleUrl);
} catch (error) {
  if (error.code !== "ERR_MODULE_NOT_FOUND" || error.url !== moduleUrl.href)
    throw error;
}
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
};
const then = Promise.prototype.then;
function ownerPort({ gate } = {}) {
  const records = [],
    entered = deferred(),
    finished = deferred();
  let active = true;
  return {
    records,
    entered,
    finished,
    revoke() {
      active = false;
    },
    ownRequest(invoke) {
      const record = { phase: "queued", invoke };
      records.push(record);
      entered.resolve();
      const start = () => {
        try {
          if (!active) throw Error("FAKE authority revoked");
          const p = invoke();
          record.promise = p;
          record.phase = "pending";
          Reflect.apply(then, p, [
            (raw) => {
              record.result = raw;
              record.phase = "fulfilled";
              finished.resolve();
            },
            (e) => {
              record.error = e;
              record.phase = "rejected";
              finished.resolve();
            },
          ]);
          return p;
        } catch (error) {
          record.phase = "unknown";
          record.error = error;
          finished.resolve();
          throw error;
        }
      };
      return gate ? gate.promise.then(start) : start();
    },
  };
}
async function boundary(options = {}) {
  assert.equal(
    typeof rest.FeishuRestClient,
    "function",
    "REST extraction must export FeishuRestClient",
  );
  const calls = [],
    state = { ws: 0, clients: 0, result: null };
  const api = (name) => (p) => {
    calls.push([name, p]);
    if (state.throw !== undefined) throw state.throw;
    return (
      state.result ??
      Promise.resolve(
        name === "identity"
          ? { code: 0, bot: { open_id: "FAKE-BOT" } }
          : { code: 0, data: { message_id: "FAKE-MESSAGE" } },
      )
    );
  };
  const sdk = {
    AppType: { SelfBuild: 0 },
    Client: class {
      constructor(opts) {
        state.clients++;
        state.options = opts;
        this.request = api("identity");
        this.im = {
          message: { create: api("send"), patch: api("patch") },
          image: { create: api("image") },
          file: { create: api("file") },
        };
        this.drive = {
          fileComment: { batchQuery: api("comment") },
          fileCommentReply: { create: api("reply"), list: api("replies") },
          permissionMember: { create: api("share"), list: api("members") },
          meta: { batchQuery: api("metadata") },
        };
        this.docx = {
          document: { create: api("document"), convert: api("convert") },
          documentBlockDescendant: { create: api("blocks") },
        };
        this.application = { scope: { list: api("scopes") } };
      }
    },
    WSClient: class {
      constructor() {
        state.ws++;
        throw Error("must not construct WS");
      }
    },
    EventDispatcher: class {
      constructor() {
        throw Error("must not construct dispatcher");
      }
    },
  };
  const c = new rest.FeishuRestClient({
    appId: "FAKE-APP",
    appSecret: "FAKE-SECRET",
    sdk,
    ...options,
  });
  return { c, sdk, state, calls };
}

test("independent REST identity never constructs WS and legacy inherits the shared REST implementation", async () => {
  const f = await boundary();
  assert.deepEqual(await f.c.getBotIdentity(), { botId: "FAKE-BOT" });
  assert.deepEqual(f.calls, [
    ["identity", { url: "/open-apis/bot/v3/info", method: "GET" }],
  ]);
  assert.equal(f.state.clients, 1);
  assert.equal(f.state.ws, 0);
  for (const key of ["trace", "debug", "info", "warn", "error"])
    assert.equal(typeof f.state.options.logger[key], "function");
  assert.equal(f.state.options.appType, 0);
  assert.equal(f.state.options.appSecret, "FAKE-SECRET");
  assert(!Object.hasOwn(f.state.options, "retry"));
  const legacy = new FeishuConnection({
    appId: "FAKE-APP",
    appSecret: "FAKE-SECRET",
    sdk: f.sdk,
  });
  assert(legacy instanceof rest.FeishuRestClient);
  for (const name of [
    "send",
    "sendText",
    "uploadImage",
    "sendImage",
    "uploadFile",
    "sendFile",
    "publishDocument",
    "finishDocument",
    "inspectDocument",
    "sendCard",
    "updateCard",
    "readComment",
    "replyComment",
  ])
    assert.equal(legacy[name], f.c[name]);
  assert.equal(legacy.ws, null);
});

for (const id of [null, 4, "", " ", "bad\0id", "\ud800", "x".repeat(513)])
  test(`invalid identity ${typeof id}-${String(id).length} is not a bot receipt`, async () => {
    const f = await boundary();
    f.state.result = Promise.resolve({
      code: 0,
      bot: { open_id: id },
      app_id: "not authority",
    });
    await assert.rejects(f.c.getBotIdentity(), { code: "INVALID_RESPONSE" });
    assert.equal(f.calls.length, 1);
  });

test("literal recipient, UUID, card, update and comment payloads remain exact", async () => {
  const f = await boundary();
  assert.deepEqual(
    await f.c.sendText({
      receiveId: "FAKE-CHAT",
      receiveIdType: "chat_id",
      uuid: "once",
      text: "hello",
    }),
    { messageId: "FAKE-MESSAGE" },
  );
  assert.deepEqual(f.calls.shift(), [
    "send",
    {
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: "FAKE-CHAT",
        msg_type: "text",
        content: '{"text":"hello"}',
        uuid: "once",
      },
    },
  ]);
  await f.c.sendCard({ receiveId: "FAKE-OWNER", card: { schema: "2.0" } });
  assert.deepEqual(f.calls.shift(), [
    "send",
    {
      params: { receive_id_type: "open_id" },
      data: {
        receive_id: "FAKE-OWNER",
        msg_type: "interactive",
        content: '{"schema":"2.0"}',
      },
    },
  ]);
  await f.c.updateCard({ messageId: "m", card: { schema: "2.0" } });
  assert.deepEqual(f.calls.shift(), [
    "patch",
    { path: { message_id: "m" }, data: { content: '{"schema":"2.0"}' } },
  ]);
  f.state.result = Promise.resolve({
    code: 0,
    data: { items: [{ comment_id: "c", reply_list: { replies: [] } }] },
  });
  await f.c.readComment({ fileToken: "f", fileType: "docx", commentId: "c" });
  assert.deepEqual(f.calls.shift(), [
    "comment",
    {
      path: { file_token: "f" },
      params: { file_type: "docx", user_id_type: "open_id" },
      data: { comment_ids: ["c"] },
    },
  ]);
  // The real create receipt names the chat the message landed in; the
  // client passes it through next to the message id (R-a: the decision
  // records it to pin later callbacks).
  f.state.result = Promise.resolve({
    code: 0,
    data: { message_id: "OM-1", chat_id: "oc-landed-here" },
  });
  assert.deepEqual(
    await f.c.sendText({ receiveId: "o", text: "x" }),
    { messageId: "OM-1", chatId: "oc-landed-here" },
  );
  f.state.result = Promise.resolve({ code: 0, data: { message_id: "OM-2" } });
  assert.deepEqual(
    await f.c.sendCard({ receiveId: "o", card: { schema: "2.0" } }),
    { messageId: "OM-2" },
  );
  f.calls.shift();
  f.calls.shift();
  f.state.result = Promise.resolve({ code: 0, data: { reply_id: "reply" } });
  assert.deepEqual(
    await f.c.replyComment({
      fileToken: "f",
      fileType: "docx",
      commentId: "c",
      text: "ok",
    }),
    { reply_id: "reply" },
  );
  assert.deepEqual(f.calls.shift(), [
    "reply",
    {
      path: { file_token: "f", comment_id: "c" },
      params: { file_type: "docx", user_id_type: "open_id" },
      data: {
        content: { elements: [{ type: "text_run", text_run: { text: "ok" } }] },
      },
    },
  ]);
  assert.equal(f.calls.length, 0);
});

test("uploads keep exact buffers, resource keys and single send UUID", async () => {
  const f = await boundary();
  f.c.client.im.image.create = (p) => {
    f.calls.push(["image", p]);
    return Promise.resolve({ image_key: "img" });
  };
  f.c.client.im.file.create = (p) => {
    f.calls.push(["file", p]);
    return Promise.resolve({ file_key: "file" });
  };
  await f.c.sendImage({
    receiveId: "o",
    data: Buffer.from("image"),
    uuid: "image-once",
  });
  await f.c.sendFile({
    receiveId: "g",
    receiveIdType: "chat_id",
    data: Buffer.from("file"),
    fileName: "x.txt",
    uuid: "file-once",
  });
  assert.deepEqual(f.calls, [
    ["image", { data: { image_type: "message", image: Buffer.from("image") } }],
    [
      "send",
      {
        params: { receive_id_type: "open_id" },
        data: {
          receive_id: "o",
          msg_type: "image",
          content: '{"image_key":"img"}',
          uuid: "image-once",
        },
      },
    ],
    [
      "file",
      {
        data: {
          file_type: "stream",
          file_name: "x.txt",
          file: Buffer.from("file"),
        },
      },
    ],
    [
      "send",
      {
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: "g",
          msg_type: "file",
          content: '{"file_key":"file"}',
          uuid: "file-once",
        },
      },
    ],
  ]);
});

test("method/receiver getters finish capture before admission; revocation prevents SDK dispatch", async () => {
  const port = ownerPort(),
    f = await boundary({ ownRequest: port.ownRequest });
  let invoked = 0,
    getters = 0;
  Object.defineProperty(f.c.client.im.message, "create", {
    get() {
      getters++;
      port.revoke();
      return () => {
        invoked++;
        return Promise.resolve({ code: 0 });
      };
    },
  });
  await assert.rejects(f.c.sendText({ receiveId: "o", text: "x" }), {
    code: "TRANSPORT_ERROR",
  });
  assert.equal(getters, 1);
  assert.equal(invoked, 0);
  assert.equal(port.records.length, 1);
});

test("method capture sanitizes throwing getters before any owner/SDK invocation", async () => {
  const port = ownerPort(),
    f = await boundary({ ownRequest: port.ownRequest });
  let errorsRead = 0;
  const error = {
    get code() {
      errorsRead++;
      throw Error("PRIVATE");
    },
    get message() {
      errorsRead++;
      throw Error("PRIVATE");
    },
  };
  Object.defineProperty(f.c.client.im, "message", {
    get() {
      throw error;
    },
  });
  await assert.rejects(
    f.c.sendText({ receiveId: "o", text: "x" }),
    (e) =>
      e.code === "TRANSPORT_ERROR" && !JSON.stringify(e).includes("PRIVATE"),
  );
  assert.equal(port.records.length, 0);
  assert.equal(errorsRead, 0);
  assert.equal(f.calls.length, 0);
});

test("queued admission expires after 20 seconds and cannot invoke SDK when later released", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = deferred(),
    port = ownerPort({ gate }),
    f = await boundary({ ownRequest: port.ownRequest });
  const p = f.c.sendText({ receiveId: "o", text: "x" });
  void p.catch(() => {});
  await port.entered.promise;
  t.mock.timers.tick(20000);
  await assert.rejects(p, { code: "TIMEOUT" });
  assert.equal(f.calls.length, 0);
  gate.resolve();
  await port.finished.promise;
  assert.equal(f.calls.length, 0);
  assert.equal(port.records.length, 1);
});

test("entered native SDK request remains owned after timeout and preserves actual late receipt without replay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const port = ownerPort(),
    f = await boundary({ ownRequest: port.ownRequest }),
    gate = deferred();
  f.state.result = gate.promise;
  const p = f.c.sendText({ receiveId: "o", text: "x", uuid: "once" });
  void p.catch(() => {});
  await port.entered.promise;
  t.mock.timers.tick(20000);
  await assert.rejects(p, { code: "TIMEOUT" });
  assert.equal(port.records[0].phase, "pending");
  assert.equal(f.calls.length, 1);
  gate.resolve({ code: 0, data: { message_id: "actual-late" } });
  await port.finished.promise;
  assert.deepEqual(port.records[0].result, {
    code: 0,
    data: { message_id: "actual-late" },
  });
  assert.equal(port.records[0].phase, "fulfilled");
  assert.equal(f.calls.length, 1);
});

for (const mode of ["void", "raw", "thenable", "proxy", "throw", "observer"])
  test(`unsupported SDK ${mode} retains unknown owner record and never manufactures cleanup`, async () => {
    const port = ownerPort(),
      f = await boundary({ ownRequest: port.ownRequest });
    let thenCalls = 0;
    const response = { code: 0, data: { message_id: "fake" } };
    if (mode === "void") f.state.result = undefined;
    if (mode === "raw") f.state.result = response;
    if (mode === "thenable")
      f.state.result = {
        then() {
          thenCalls++;
        },
      };
    if (mode === "proxy")
      f.state.result = new Proxy(Promise.resolve(response), {});
    if (mode === "throw") f.state.throw = Error("PRIVATE raw SDK error");
    if (mode === "observer") {
      const p = Promise.resolve(response);
      Object.defineProperty(p, "constructor", {
        get() {
          throw Error("PRIVATE constructor");
        },
      });
      f.state.result = p;
    }
    if (mode === "void")
      f.c.client.im.message.create = () => {
        f.calls.push(["void"]);
        return undefined;
      };
    await assert.rejects(
      f.c.sendText({ receiveId: "o", text: "x" }),
      (e) => e.code === "TRANSPORT_ERROR" && !e.message.includes("PRIVATE"),
    );
    assert.equal(port.records.length, 1);
    assert.equal(port.records[0].phase, "unknown");
    assert.equal(thenCalls, 0);
    assert.equal(f.calls.length, 1);
  });

test("native response is validated before any wrapper can reassimilate a mutable thenable receipt", async () => {
  const port = ownerPort(),
    f = await boundary({ ownRequest: port.ownRequest });
  let thenCalls = 0;
  const response = { code: 0, data: { message_id: "fake" } },
    p = Promise.resolve(response);
  response.then = (resolve) => {
    thenCalls++;
    resolve({ code: 0, data: { message_id: "WRONG" } });
  };
  f.state.result = p;
  await assert.rejects(f.c.sendText({ receiveId: "o", text: "x" }));
  assert.equal(thenCalls, 0);
  assert.equal(f.calls.length, 1);
});

test("native Promise shadowing then does not run its getter and supported response still succeeds", async () => {
  const f = await boundary();
  let getters = 0;
  const p = Promise.resolve({ code: 0, data: { message_id: "native" } });
  Object.defineProperty(p, "then", {
    get() {
      getters++;
      throw Error("PRIVATE");
    },
  });
  f.state.result = p;
  assert.deepEqual(await f.c.sendText({ receiveId: "o", text: "x" }), {
    messageId: "native",
  });
  assert.equal(getters, 0);
});

test("SDK errors expose only numeric API categories without running error getters", async () => {
  const f = await boundary();
  f.state.throw = {
    response: { data: { code: 99991672, msg: "PRIVATE" } },
    config: { headers: { Authorization: "PRIVATE" } },
  };
  await assert.rejects(
    f.c.sendText({ receiveId: "o", text: "x" }),
    (e) =>
      e.code === "API_99991672" &&
      !JSON.stringify(e).includes("PRIVATE") &&
      !e.cause,
  );
  let getters = 0;
  f.state.throw = {
    get response() {
      getters++;
      throw Error("PRIVATE");
    },
  };
  await assert.rejects(f.c.sendText({ receiveId: "o", text: "x" }), {
    code: "TRANSPORT_ERROR",
  });
  assert.equal(getters, 0);
});

test("REST extraction does not add a response-node quota that truncates legacy plain SDK data", async () => {
  const f = await boundary();
  f.state.result = Promise.resolve({
    code: 0,
    data: { items: Array.from({ length: 100001 }, (_, i) => i) },
  });
  const result = await f.c.replyComment({
    fileToken: "f",
    fileType: "docx",
    commentId: "c",
    text: "ok",
  });
  assert.equal(result.items.length, 100001);
  assert.equal(result.items.at(-1), 100000);
});

test("queued upload captures original bytes, method and receiver before admission", async () => {
  const gate = deferred(),
    port = ownerPort({ gate }),
    f = await boundary({ ownRequest: port.ownRequest });
  const image = Buffer.from("original");
  let replacementCalls = 0;
  const receiver = f.c.client.im.image;
  receiver.create = function (p) {
    assert.equal(this, receiver);
    f.calls.push(["image", p]);
    return Promise.resolve({ image_key: "key" });
  };
  const run = f.c.uploadImage({ data: image });
  await port.entered.promise;
  image.fill(120);
  receiver.create = () => {
    replacementCalls++;
    return Promise.resolve({ image_key: "WRONG" });
  };
  gate.resolve();
  assert.deepEqual(await run, { imageKey: "key" });
  assert.deepEqual(f.calls, [
    [
      "image",
      { data: { image_type: "message", image: Buffer.from("original") } },
    ],
  ]);
  assert.equal(replacementCalls, 0);
});

test("producer-owned thrown native rejection refuses without adopting the thrown value", async () => {
  const port = ownerPort(),
    f = await boundary({ ownRequest: port.ownRequest });
  const original = Promise.reject(Error("PRIVATE"));
  Reflect.apply(then, original, [() => {}, () => {}]);
  f.state.throw = original;
  await assert.rejects(f.c.sendText({ receiveId: "o", text: "x" }), {
    code: "TRANSPORT_ERROR",
  });
  assert.equal(port.records[0].phase, "unknown");
  assert.equal(f.calls.length, 1);
});

for (const name of ["sendCard", "updateCard"])
  test(`${name} rejects payload capture accessors without executing or leaking them`, async () => {
    const port = ownerPort(),
      f = await boundary({ ownRequest: port.ownRequest });
    let getters = 0;
    const card = { schema: "2.0" };
    Object.defineProperty(card, "body", {
      enumerable: true,
      get() {
        getters++;
        throw Error("PRIVATE capture");
      },
    });
    await assert.rejects(
      f.c[name]({ receiveId: "o", messageId: "m", card }),
      (e) => e.code === "INVALID_INPUT" && !e.message.includes("PRIVATE"),
    );
    assert.equal(getters, 0);
    assert.equal(f.calls.length, 0);
    assert.equal(port.records.length, 0);
  });

test("legacy diagnostics call keeps original closure checks and numeric response semantics", async () => {
  const port = ownerPort(),
    f = await boundary({ ownRequest: port.ownRequest });
  let guards = 0;
  f.c.client.im.message.get = (p) => {
    f.calls.push(["get", p]);
    return Promise.resolve({ code: 0, data: { items: [] } });
  };
  const response = await f.c.call("inbox-message", () => {
    guards++;
    return f.c.client.im.message.get({ path: { message_id: "m" } });
  });
  assert.deepEqual(response, { code: 0, data: { items: [] } });
  assert.equal(guards, 1);
  assert.deepEqual(f.calls, [["get", { path: { message_id: "m" } }]]);
  assert.equal(port.records.length, 1);
});

test("a faulty admission callback cannot invoke one SDK request twice", async () => {
  const f = await boundary({
    ownRequest(invoke) {
      const original = invoke();
      assert.throws(() => invoke(), { code: "TRANSPORT_ERROR" });
      return original;
    },
  });
  assert.deepEqual(
    await f.c.sendText({ receiveId: "o", text: "x", uuid: "once" }),
    { messageId: "FAKE-MESSAGE" },
  );
  assert.equal(f.calls.length, 1);
});

// A bounded standalone Node child is the ONLY place this suite observes the
// deliberately unsupported unowned-original counterexample. No host/test-parent
// unhandled handler, SDK/caller promise mutation by production, or live API use.
// Supported-producer children use strict rejection mode: exit 0 is the measured
// no-new-unhandled evidence; only unsupported cases report observed event counts.
async function promiseHandoffProbe({
  mode = "returned",
  producerOwned = true,
  port = "normal",
} = {}) {
  const source = `
    import {FeishuRestClient} from ${JSON.stringify(moduleUrl.href)};
    const mode=${JSON.stringify(mode)},producerOwned=${JSON.stringify(producerOwned)},port=${JSON.stringify(port)};
    const nativeThen=Promise.prototype.then,events=[];
    let original,calls=0,phase="entered",wrapper,blocked=false,attributes;
    const preown=p=>{Reflect.apply(nativeThen,p,[()=>{},()=>{}]);return p;};
    const observer=(reason,p)=>events.push({original:p===original,privateReason:reason?.message==="SYNTHETIC_PRIVATE_SENTINEL"});
    if(!producerOwned)process.on("unhandledRejection",observer);
    const sdk={Client:class {constructor(){this.im={message:{create(){
      calls++;
      original=mode==="success"?Promise.resolve({code:0,data:{message_id:"FAKE-MESSAGE"}}):Promise.reject(Error("SYNTHETIC_PRIVATE_SENTINEL"));
      if(producerOwned)preown(original);
      if(mode==="returned"||mode==="thrown")Object.defineProperty(original,"constructor",{get(){throw Error("SYNTHETIC_CONSTRUCTOR_SENTINEL");}});
      if(mode==="thrown")throw original;
      return original;
    }}};}}};
    const c=new FeishuRestClient({appId:"FAKE",appSecret:"FAKE",sdk,ownRequest(invoke){
      try{
        wrapper=invoke();
        const d=Object.getOwnPropertyDescriptor(wrapper,"constructor");
        attributes={fixed:!!d&&!d.writable&&!d.configurable,frozen:!!d&&Object.isFrozen(d.value),nativeSpecies:!!d&&Object.getOwnPropertyDescriptor(d.value,Symbol.species)?.value===Promise};
        if(port==="throws")throw Error("SYNTHETIC_PORT_REFUSAL");
        if(port==="unobservable-return"||port==="unobservable-throw") {
          const produced=preown(Promise.reject(Error("SYNTHETIC_PORT_SENTINEL")));
          Object.defineProperty(produced,"constructor",{get(){throw Error("SYNTHETIC_PORT_CONSTRUCTOR");}});
          phase="unknown";
          if(port==="unobservable-throw")throw produced;
          return produced;
        }
        if(port==="poisons")try{Object.defineProperty(wrapper,"constructor",{get(){throw Error("SYNTHETIC_WRAPPER_SENTINEL");}});}catch{blocked=true;}
        return wrapper;
      }catch(error){phase="unknown";throw error;}
    }});
    let code,messageId;
    try{messageId=(await c.sendText({receiveId:"FAKE",text:"FAKE"})).messageId;}catch(error){code=error.code;}
    await new Promise(resolve=>setImmediate(resolve));
    console.log(JSON.stringify({calls,code,messageId,phase,blocked,attributes,unhandled:producerOwned?null:events.length,originalUnhandled:producerOwned?null:events.filter(e=>e.original).length,privateUnhandled:producerOwned?null:events.filter(e=>e.privateReason).length}));
    if(!producerOwned)process.off("unhandledRejection",observer);
  `;
  try {
    const result = await promisify(execFile)(
      process.execPath,
      [
        ...(producerOwned ? ["--unhandled-rejections=strict"] : []),
        "--input-type=module",
        "-e",
        source,
      ],
      {
        env: {},
        shell: false,
        timeout: 10000,
        killSignal: "SIGKILL",
        maxBuffer: 16384,
      },
    );
    return { exit: 0, ...JSON.parse(result.stdout.trim()) };
  } catch (error) {
    // Fixed fixture-only diagnostics; never forward the generic exec error,
    // full argv, arbitrary upstream reason, parent environment or customer data.
    return {
      exit: error.code,
      signal: error.signal,
      syntheticUnhandled: /triggerUncaughtException/.test(error.stderr ?? ""),
    };
  }
}
for (const mode of ["returned", "thrown"]) {
  test(`unsupported unowned poisoned ${mode} original remains an honest child-only counterexample`, async () => {
    const result = await promiseHandoffProbe({ mode, producerOwned: false });
    assert.equal(result.exit, 0);
    assert.equal(result.calls, 1);
    assert.equal(result.code, "TRANSPORT_ERROR");
    assert.equal(result.phase, "unknown");
    assert.equal(result.unhandled, 1);
    assert.equal(result.originalUnhandled, 1);
    assert.equal(result.privateUnhandled, 1);
  });
  test(`producer-owned then poisoned ${mode} original refuses with no new unhandled`, async () => {
    const result = await promiseHandoffProbe({ mode });
    assert.equal(result.exit, 0);
    assert.equal(result.calls, 1);
    assert.equal(result.code, "TRANSPORT_ERROR");
    assert.equal(result.phase, "unknown");
  });
}
for (const port of ["throws", "poisons"])
  test(`private wrapper retains rejection ownership when admitted port ${port}`, async () => {
    const result = await promiseHandoffProbe({ mode: "ordinary", port });
    assert.equal(
      result.exit,
      0,
      "synthetic private wrapper must not leak a new rejection",
    );
    assert.equal(result.calls, 1);
    assert.equal(result.code, "TRANSPORT_ERROR");
    assert.deepEqual(result.attributes, {
      fixed: true,
      frozen: true,
      nativeSpecies: true,
    });
    if (port === "poisons") assert.equal(result.blocked, true);
    else assert.equal(result.phase, "unknown");
  });
test("private observable wrapper has fixed native species before successful handoff", async () => {
  const result = await promiseHandoffProbe({ mode: "success" });
  assert.equal(result.exit, 0);
  assert.equal(result.calls, 1);
  assert.equal(result.messageId, "FAKE-MESSAGE");
  assert.deepEqual(result.attributes, {
    fixed: true,
    frozen: true,
    nativeSpecies: true,
  });
});

for (const port of ["unobservable-return", "unobservable-throw"])
  test(`producer-owned port ${port} retains unknown without abandoning its private SDK observation`, async () => {
    const result = await promiseHandoffProbe({ mode: "ordinary", port });
    assert.equal(result.exit, 0);
    assert.equal(result.calls, 1);
    assert.equal(result.code, "TRANSPORT_ERROR");
    assert.equal(result.phase, "unknown");
  });

function proveNoDispatch(invoke) {
  assert.equal(
    typeof rest.assertFeishuRestPredispatchRefusal,
    "function",
    "Task5 internal dispatch-evidence producer must exist",
  );
  return rest.assertFeishuRestPredispatchRefusal({ invoke });
}

test("exact timed-out invoke proves local predispatch refusal only after its own zero-SDK guard", async (t) => {
  assert.equal(typeof rest.assertFeishuRestPredispatchRefusal, "function");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = deferred(),
    port = ownerPort({ gate }),
    f = await boundary({ ownRequest: port.ownRequest });
  const send = f.c.sendText({ receiveId: "owner", text: "once" });
  void send.catch(() => {});
  await port.entered.promise;
  const invoke = port.records[0].invoke;
  assert.throws(() => proveNoDispatch(invoke), {
    code: "rest_predispatch_unproven",
  });
  t.mock.timers.tick(20000);
  await assert.rejects(send, { code: "TIMEOUT" });
  assert.throws(() => proveNoDispatch(invoke), {
    code: "rest_predispatch_unproven",
  });
  gate.resolve();
  await port.finished.promise;
  assert.equal(proveNoDispatch(invoke), undefined);
  assert.equal(f.calls.length, 0);
  assert.throws(invoke, { code: "TIMEOUT" });
  assert.equal(proveNoDispatch(invoke), undefined);
  assert.equal(f.calls.length, 0);
});

test("entered actual source remains unproven while pending, timed out and actually fulfilled", async (t) => {
  assert.equal(typeof rest.assertFeishuRestPredispatchRefusal, "function");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = deferred(),
    port = ownerPort(),
    f = await boundary({ ownRequest: port.ownRequest });
  f.state.result = pending.promise;
  const send = f.c.sendText({ receiveId: "owner", text: "once" });
  void send.catch(() => {});
  await port.entered.promise;
  const invoke = port.records[0].invoke;
  assert.equal(f.calls.length, 1);
  assert.throws(() => proveNoDispatch(invoke), {
    code: "rest_predispatch_unproven",
  });
  t.mock.timers.tick(20000);
  await assert.rejects(send, { code: "TIMEOUT" });
  assert.throws(() => proveNoDispatch(invoke), {
    code: "rest_predispatch_unproven",
  });
  pending.resolve({ code: 0, data: { message_id: "actual" } });
  await port.finished.promise;
  assert.throws(() => proveNoDispatch(invoke), {
    code: "rest_predispatch_unproven",
  });
  assert.equal(f.calls.length, 1);
});

for (const mode of ["throw", "void", "thenable", "unobservable"])
  test(`entered SDK ${mode} cannot become local predispatch refusal`, async () => {
    assert.equal(typeof rest.assertFeishuRestPredispatchRefusal, "function");
    const port = ownerPort(),
      f = await boundary({ ownRequest: port.ownRequest });
    let thenCalls = 0;
    const original = Promise.reject(Error("SYNTHETIC_PRIVATE_SDK"));
    Reflect.apply(Promise.prototype.then, original, [() => {}, () => {}]);
    Object.defineProperty(original, "constructor", {
      get() {
        throw Error("SYNTHETIC_PRIVATE_POISON");
      },
    });
    f.c.client.im.message.create = (p) => {
      f.calls.push(["one", p]);
      if (mode === "throw") throw original;
      if (mode === "void") return undefined;
      if (mode === "thenable")
        return {
          then() {
            thenCalls++;
          },
        };
      return original;
    };
    await assert.rejects(f.c.sendText({ receiveId: "owner", text: "once" }), {
      code: "TRANSPORT_ERROR",
    });
    assert.throws(() => proveNoDispatch(port.records[0].invoke), {
      code: "rest_predispatch_unproven",
    });
    assert.equal(f.calls.length, 1);
    assert.equal(thenCalls, 0);
  });

test("dispatch evidence rejects copied, foreign and callback-bearing inputs without reads", async (t) => {
  assert.equal(typeof rest.assertFeishuRestPredispatchRefusal, "function");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = deferred(),
    port = ownerPort({ gate }),
    f = await boundary({ ownRequest: port.ownRequest });
  const send = f.c.sendText({ receiveId: "owner", text: "one" });
  void send.catch(() => {});
  await port.entered.promise;
  t.mock.timers.tick(20000);
  await assert.rejects(send);
  gate.resolve();
  await port.finished.promise;
  const invoke = port.records[0].invoke;
  let reads = 0;
  Object.defineProperty(invoke, "then", {
    get() {
      reads++;
      throw Error("must not inspect");
    },
  });
  assert.equal(proveNoDispatch(invoke), undefined);
  for (const bad of [
    { invoke: invoke.bind(null) },
    { invoke: () => invoke() },
    { invoke: new Proxy(invoke, {}) },
    { invoke, extra: true },
    Object.create({ invoke }),
    {
      get invoke() {
        reads++;
        return invoke;
      },
    },
    new Proxy(
      { invoke },
      {
        get() {
          reads++;
        },
        ownKeys() {
          reads++;
          return [];
        },
      },
    ),
    {
      invoke: {
        then() {
          reads++;
        },
      },
    },
  ])
    assert.throws(() => rest.assertFeishuRestPredispatchRefusal(bad), {
      code: "rest_predispatch_unproven",
    });
  const foreign = await import(
    new URL("../src/feishu-rest.mjs?task5-foreign-producer", import.meta.url)
  );
  assert.throws(() => foreign.assertFeishuRestPredispatchRefusal({ invoke }), {
    code: "rest_predispatch_unproven",
  });
  assert.equal(reads, 0);
  assert.equal(f.calls.length, 0);
});

test("picker settlement producer names only the exact first SDK observation", async () => {
  let observation;
  const f = await boundary({
    ownRequest(invoke) {
      observation = invoke();
      return observation;
    },
  });
  const other = await boundary(), receipt = deferred();
  f.state.result = receipt.promise;
  const logical = f.c.sendText({ receiveId: "chat", text: "selection saved" });
  receipt.resolve({ code: 0, data: { message_id: "PICKER-CONFIRMATION" } });
  assert.deepEqual(await logical, { messageId: "PICKER-CONFIRMATION" });
  assert.equal(
    rest.originalFeishuPickerSdkResult(observation, f.c, "send"),
    receipt.promise,
  );
  for (const [result, receiver, operation] of [
    [logical, f.c, "send"],
    [observation, other.c, "send"],
    [observation, f.c, "update"],
    [receipt.promise, f.c, "send"],
  ])
    assert.throws(
      () => rest.originalFeishuPickerSdkResult(result, receiver, operation),
      { code: "CAPABILITY_UNAVAILABLE" },
    );
  assert.equal(f.calls.length, 1);
});
