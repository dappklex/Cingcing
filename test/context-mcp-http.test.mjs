import nodeTest from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const supported = Number(process.versions.node.split(".")[0]) >= 24;
const test = (name, fn) =>
  nodeTest(name, { skip: !supported, timeout: 8000 }, fn);
const { ConversationStore } = supported
  ? await import("../src/conversation-store.mjs")
  : {};
const { createContextService } = supported
  ? await import("../src/context-service.mjs")
  : {};
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
async function fixture(t) {
  const store = new ConversationStore(":memory:");
  for (const projectId of ["p", "other"]) {
    for (const agentId of ["main", "child", "peer"])
      store.registerAgent({ projectId, agentId });
    for (const channelId of ["group", "private"])
      store.registerChannel({
        projectId,
        channelId,
        mainAgentId: "main",
        kind: channelId,
      });
  }
  const scope = { projectId: "p", channelId: "group", agentId: "child" };
  const add = (targetAgentId, body, patch = {}) =>
    store.append(
      { ...scope, agentId: "main", ...patch },
      { sourceKey: body, targetAgentId, actorId: "human", body },
    );
  const own = add("child", "own text"),
    peer = add("peer", "peer text"),
    hidden = add("child", "private text", { channelId: "private" }),
    other = add("child", "other project", { projectId: "other" });
  let now = 1000;
  const service = await createContextService({ store, clock: () => now });
  t.after(async () => {
    await service.close();
    store.close();
  });
  const token = service.grant(scope);
  const rpc = async (
    body,
    credential = token,
    headers = {},
    method = "POST",
  ) => {
    const r = await fetch(service.endpoint + "/mcp", {
      method,
      headers: {
        authorization: "Bearer " + credential,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      ...(method === "POST"
        ? { body: typeof body === "string" ? body : JSON.stringify(body) }
        : {}),
    });
    return { status: r.status, text: await r.text(), headers: r.headers };
  };
  return {
    store,
    service,
    scope,
    token,
    rpc,
    own,
    peer,
    hidden,
    other,
    advance: (ms) => {
      now += ms;
    },
  };
}
async function connect(t, f, token = f.token) {
  const transport = new StreamableHTTPClientTransport(
    new URL(f.service.endpoint + "/mcp"),
    { requestInit: { headers: { authorization: "Bearer " + token } } },
  );
  const client = new Client({ name: "official-http-test", version: "1" });
  t.after(() => client.close());
  await client.connect(transport);
  return { client, transport };
}
const call = (name, args = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});
const read = async (client, args = {}) =>
  client.callTool({ name: "conversation_read", arguments: args });

test("official HTTP Client initializes, discovers read tools and preserves fixed own/peer/channel/project scopes", async (t) => {
  const f = await fixture(t),
    { client, transport } = await connect(t, f);
  assert.equal(transport.sessionId, undefined);
  assert.deepEqual(
    (await client.listTools()).tools.map((t) => t.name),
    ["conversation_read", "message_get"],
  );
  assert.deepEqual(
    (await read(client)).structuredContent.items.map((x) => x.body),
    ["own text"],
  );
  assert.equal(
    (
      await client.callTool({
        name: "message_get",
        arguments: { messageId: f.own.messageId },
      })
    ).structuredContent.body,
    "own text",
  );
  for (const messageId of [
    f.peer.messageId,
    f.hidden.messageId,
    f.other.messageId,
  ])
    assert.equal(
      (await client.callTool({ name: "message_get", arguments: { messageId } }))
        .isError,
      true,
    );
  assert.equal((await read(client, { includePeers: true })).isError, true);
  const main = (
    await connect(t, f, f.service.grant({ ...f.scope, agentId: "main" }))
  ).client;
  assert.equal((await read(main)).structuredContent.items.length, 2);
  for (const scope of [f.scope, { ...f.scope, agentId: "main" }]) {
    const token = f.service.grant({ ...scope, canReadPeers: true }),
      otherClient = (await connect(t, f, token)).client;
    assert.equal(
      (await read(otherClient, { includePeers: true })).structuredContent.items
        .length,
      2,
    );
    assert.equal(
      (
        await otherClient.callTool({
          name: "message_get",
          arguments: { messageId: f.hidden.messageId, includePeers: true },
        })
      ).isError,
      true,
    );
  }
});

test("an initialized HTTP Client cannot retain access after expiry, revoke or channel revoke", async (t) => {
  const f = await fixture(t);
  for (const kind of ["expiry", "revoke", "channel"]) {
    const token = f.service.grant(f.scope, { ttlMs: 10 }),
      { client } = await connect(t, f, token);
    assert.equal((await read(client)).structuredContent.items.length, 1);
    if (kind === "expiry") f.advance(11);
    else if (kind === "revoke") f.service.revoke(token);
    else f.service.revokeChannel(f.scope);
    await assert.rejects(
      read(client),
      (e) => !String(e).includes(token) && !String(e).includes("own text"),
    );
    await assert.rejects(client.listTools());
  }
});

test("MCP rejects scope expansion, mutation and unrecognized RPC without reflecting hostile input", async (t) => {
  const f = await fixture(t),
    { client } = await connect(t, f);
  for (const args of [
    { projectId: "other" },
    { channelId: "private" },
    { agentId: "main" },
    { scope: f.scope },
    { limit: 101 },
    { includePeers: "true" },
  ])
    assert.equal((await read(client, args)).isError, true);
  for (const name of ["append", "grant", "revoke", "registerAgent", "close"])
    assert.equal(
      (await client.callTool({ name, arguments: {} })).isError,
      true,
    );
  for (const body of [
    { jsonrpc: "2.0", id: 1, method: "PRIVATE_RAW_TOKEN_SECRET", params: {} },
    { ...call("conversation_read"), projectId: "other" },
    {
      ...call("conversation_read"),
      params: { name: "conversation_read", scope: f.scope },
    },
    [call("conversation_read")],
  ]) {
    const r = await f.rpc(body);
    assert.equal(r.status, 400);
    assert.ok(!r.text.includes("PRIVATE_RAW_TOKEN_SECRET"));
    assert.ok(!r.text.includes(f.token));
  }
  assert.equal((await f.rpc(call("conversation_read"))).status, 200);
  for (const method of ["GET", "DELETE"])
    assert.equal((await f.rpc(null, f.token, {}, method)).status, 405);
});

test("MCP HTTP admission rejects browsers, bad Host/content type, sessions, body budget and missing capability", async (t) => {
  const f = await fixture(t),
    body = call("conversation_read");
  for (const [headers, status] of [
    [{ origin: "https://untrusted.invalid" }, 403],
    [{ "content-type": "application/json-evil" }, 415],
    [{ "mcp-session-id": "forged" }, 400],
    [{ "mcp-protocol-version": "PRIVATE_PROTOCOL_SECRET" }, 400],
  ]) {
    const r = await f.rpc(body, f.token, headers);
    assert.equal(r.status, status);
    assert.ok(!r.text.includes("PRIVATE_PROTOCOL_SECRET"));
  }
  assert.equal((await f.rpc(body, "project-cli-token")).status, 401);
  assert.equal((await f.rpc("x".repeat(8193))).status, 413);
  assert.equal((await f.rpc("{PRIVATE_INVALID_JSON")).status, 400);
  const status = await new Promise((resolve, reject) => {
    const r = request(
      f.service.endpoint + "/mcp",
      {
        method: "POST",
        headers: {
          host: "evil.invalid",
          authorization: "Bearer " + f.token,
          "content-type": "application/json",
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    r.on("error", reject);
    r.end(JSON.stringify(body));
  });
  assert.equal(status, 403);
});

test("MCP rechecks a revoked capability after the body and before returning asynchronous results", async (t) => {
  const f = await fixture(t),
    body = JSON.stringify(call("conversation_read"));
  const response = new Promise((resolve, reject) => {
    const r = request(
      f.service.endpoint + "/mcp",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + f.token,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => {
          text += c;
        });
        res.on("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    r.on("error", reject);
    r.write(body.slice(0, 10));
    setImmediate(() => {
      f.service.revoke(f.token);
      r.end(body.slice(10));
    });
  });
  assert.equal((await response).status, 401);
  const token = f.service.grant(f.scope),
    gate = deferred(),
    entered = deferred(),
    original = f.store.read.bind(f.store);
  f.store.read = async (...args) => {
    entered.resolve();
    await gate.promise;
    return original(...args);
  };
  const pending = f.rpc(call("conversation_read"), token);
  await entered.promise;
  f.service.revoke(token);
  gate.resolve();
  const r = await pending;
  assert.equal(r.status, 401);
  assert.ok(!r.text.includes("own text"));
});

test("MCP bounds response bytes, sanitizes backend errors and isolates concurrent client request IDs", async (t) => {
  const f = await fixture(t),
    a = (await connect(t, f)).client,
    b = (
      await connect(t, f, f.service.grant({ ...f.scope, channelId: "private" }))
    ).client;
  const results = await Promise.all([read(a), read(b)]);
  assert.equal(results[0].structuredContent.items[0].body, "own text");
  assert.equal(results[1].structuredContent.items[0].body, "private text");
  f.store.read = () => {
    throw new Error(f.token + " PRIVATE_BACKEND_SECRET");
  };
  const failed = await read(a);
  assert.equal(failed.isError, true);
  assert.ok(!JSON.stringify(failed).includes(f.token));
  assert.ok(!JSON.stringify(failed).includes("PRIVATE_BACKEND_SECRET"));
  f.store.message = () => ({ body: "PRIVATE_OVERSIZE".repeat(100000) });
  const large = await f.rpc(
    call("message_get", { messageId: f.own.messageId }),
  );
  assert.equal(large.status, 413);
  assert.ok(!large.text.includes("PRIVATE_OVERSIZE"));
});

test("service close terminates an in-flight MCP wait without a late result or unhandled rejection", async (t) => {
  const f = await fixture(t),
    entered = deferred(),
    gate = deferred();
  f.store.read = async () => {
    entered.resolve();
    await gate.promise;
    throw Error("PRIVATE_LATE_ERROR");
  };
  const pending = f
    .rpc(call("conversation_read"))
    .catch(() => ({ status: 503, text: "" }));
  await entered.promise;
  await f.service.close();
  gate.resolve();
  const result = await pending;
  assert.ok(!result.text.includes("PRIVATE_LATE_ERROR"));
  await new Promise((r) => setImmediate(r));
});

test("MCP per-request deadline releases a stalled backend without returning late private data", async (t) => {
  const f = await fixture(t),
    gate = deferred();
  f.store.read = async () => {
    await gate.promise;
    return { items: [{ body: "PRIVATE_LATE_BODY" }] };
  };
  const result = await f.rpc(call("conversation_read"));
  assert.equal(result.status, 503);
  assert.ok(!result.text.includes("PRIVATE_LATE_BODY"));
  gate.resolve();
  await new Promise((r) => setImmediate(r));
  f.store.read = () => ({ items: [] });
  assert.equal((await f.rpc(call("conversation_read"))).status, 200);
});

test("MCP active request capacity and disconnected-client cleanup stay bounded", async (t) => {
  const f = await fixture(t),
    gate = deferred(),
    entered = deferred();
  let calls = 0;
  f.store.read = async () => {
    if (++calls === 32) entered.resolve();
    await gate.promise;
    return { items: [] };
  };
  const pending = Array.from({ length: 32 }, () =>
    f.rpc(call("conversation_read")).catch(() => ({ status: 503 })),
  );
  await entered.promise;
  assert.equal((await f.rpc(call("conversation_read"))).status, 503);
  await f.service.close();
  gate.resolve();
  await Promise.all(pending);
});

test("closing an MCP client transport and aborting a request do not leak active server slots", async (t) => {
  const f = await fixture(t),
    entered = deferred(),
    gate = deferred();
  f.store.read = async () => {
    entered.resolve();
    await gate.promise;
    throw Error("PRIVATE_ABORTED_RESULT");
  };
  const controller = new AbortController();
  const response = fetch(f.service.endpoint + "/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer " + f.token,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(call("conversation_read")),
    signal: controller.signal,
  }).catch(() => null);
  await entered.promise;
  controller.abort();
  await response;
  gate.resolve();
  await new Promise((r) => setImmediate(r));
  f.store.read = () => ({ items: [] });
  const { client } = await connect(t, f);
  assert.equal((await read(client)).structuredContent.items.length, 0);
  await client.close();
  await f.service.close();
});

test("native full inventory accepts bounded progress tokens and reports unsupported resource methods", async (t) => {
  const f = await fixture(t);
  const list = (method, params) => f.rpc({ jsonrpc: "2.0", id: 7, method, params });
  for (const progressToken of [1, "progress-1"]) {
    const params = { _meta: { progressToken } };
    const inventory = await list("tools/list", params);
    assert.equal(inventory.status, 200);
    assert.deepEqual(JSON.parse(inventory.text).result.tools.map(t => t.name), ["conversation_read", "message_get"]);
    for (const method of ["resources/list", "resources/templates/list"]) {
      const reply = await list(method, params);
      assert.equal(reply.status, 200);
      assert.deepEqual(JSON.parse(reply.text), {jsonrpc:"2.0", id:7, error:{code:-32601, message:"Context request rejected"}});
    }
  }
  for (const params of [{cursor:"other"}, {_meta:{progressToken:{}}}, {_meta:{progressToken:"x".repeat(129)}},
    {_meta:{progressToken:1, project:"other"}}]) {
    assert.equal((await list("tools/list", params)).status, 400);
  }
  assert.equal((await list("resources/read", {})).status, 400);
});
