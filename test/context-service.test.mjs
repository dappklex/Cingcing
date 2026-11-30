import nodeTest from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
const supported = Number(process.versions.node.split(".")[0]) >= 24;
const test = (name, fn) =>
  nodeTest(
    name,
    { skip: supported ? false : "Context service requires Node >=24" },
    fn,
  );
const { ConversationStore } = supported
  ? await import("../src/conversation-store.mjs")
  : {};
const { createContextService } = supported
  ? await import("../src/context-service.mjs")
  : {};
async function fixture(t) {
  const store = new ConversationStore(":memory:");
  for (const agentId of ["owner", "child", "peer"])
    store.registerAgent({ projectId: "p", agentId });
  for (const channelId of ["group", "private"])
    store.registerChannel({
      projectId: "p",
      channelId,
      mainAgentId: "owner",
      kind: channelId === "group" ? "group" : "private",
    });
  const scope = { projectId: "p", channelId: "group", agentId: "owner" };
  const a = store.append(scope, {
    sourceKey: "one",
    targetAgentId: "child",
    actorId: "human",
    body: "own text",
  });
  const b = store.append(scope, {
    sourceKey: "two",
    targetAgentId: "peer",
    actorId: "human",
    body: "peer text",
  });
  const hidden = store.append(
    { ...scope, channelId: "private" },
    {
      sourceKey: "secret",
      targetAgentId: "child",
      actorId: "human",
      body: "private text",
    },
  );
  let now = 1000;
  const service = await createContextService({ store, clock: () => now });
  t.after(async () => {
    await service.close();
    store.close();
  });
  const token = service.grant({ ...scope, agentId: "child" });
  const call = async (input, credential = token, headers = {}) => {
    const r = await fetch(service.endpoint + "/v1/context", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + credential,
        ...headers,
      },
      body: JSON.stringify(input),
    });
    return { status: r.status, body: await r.json() };
  };
  return {
    service,
    scope,
    token,
    call,
    a,
    b,
    hidden,
    advance: (ms) => {
      now += ms;
    },
  };
}
test("HTTP context reads use server-bound scope and cannot forge other audiences", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(
    (await f.call({ tool: "read" })).body.result.items.map((x) => x.body),
    ["own text"],
  );
  for (const extra of [
    { scope: { ...f.scope, channelId: "private" } },
    { projectId: "other" },
    { agentId: "owner" },
    { channelId: "private" },
  ])
    assert.equal((await f.call({ tool: "read", ...extra })).status, 400);
  assert.equal(
    (await f.call({ tool: "message", messageId: f.hidden.messageId })).status,
    403,
  );
  assert.equal(
    (await f.call({ tool: "message", messageId: f.b.messageId })).status,
    403,
  );
});
test("explicit peer grants stay within their original channel and are copied at issuance", async (t) => {
  const f = await fixture(t),
    scope = { ...f.scope, agentId: "child", canReadPeers: true };
  const token = f.service.grant(scope);
  scope.channelId = "private";
  const r = await f.call({ tool: "read", includePeers: true }, token);
  assert.equal(r.body.result.items.length, 2);
  assert.equal(
    (await f.call({ tool: "read", includePeers: true })).status,
    403,
  );
});
test("missing expired and revoked credentials cannot read and channel revocation is immediate", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call({ tool: "read" }, "wrong")).status, 401);
  const short = f.service.grant(
    { ...f.scope, agentId: "child" },
    { ttlMs: 10 },
  );
  f.advance(11);
  assert.equal((await f.call({ tool: "read" }, short)).status, 401);
  f.service.revoke(f.token);
  assert.equal((await f.call({ tool: "read" })).status, 401);
  const later = f.service.grant(f.scope);
  f.service.revokeChannel(f.scope);
  assert.equal((await f.call({ tool: "read" }, later)).status, 401);
});
test("browser requests unknown tools and mutation attempts are rejected", async (t) => {
  const f = await fixture(t);
  assert.equal(
    (
      await f.call({ tool: "read" }, f.token, {
        origin: "https://untrusted.example",
      })
    ).status,
    403,
  );
  const status = await new Promise((resolve, reject) => {
    const r = request(
      f.service.endpoint + "/v1/context",
      {
        method: "POST",
        headers: {
          host: "untrusted.example",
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
    r.end(JSON.stringify({ tool: "read" }));
  });
  assert.equal(status, 403);
  for (const tool of [
    "append",
    "grant",
    "registerChannel",
    "close",
    "__proto__",
  ])
    assert.equal((await f.call({ tool })).status, 400);
});

test("request and argument limits fail safely without leaking data", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call({ tool: "read", limit: 101 })).status, 400);
  assert.equal(
    (await f.call({ tool: "read", includePeers: "true" })).status,
    400,
  );
  assert.equal(
    (await f.call({ tool: "read", unused: "x".repeat(9000) })).status,
    413,
  );
  assert.equal(
    (await f.call({ tool: "message", messageId: f.a.messageId })).body.result
      .body,
    "own text",
  );
});

test("capability issuance has a bound and reclaims expired grants", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 511; i++) f.service.grant(f.scope, { ttlMs: 1 });
  assert.throws(() => f.service.grant(f.scope), /capacity/);
  f.advance(2);
  assert.equal(typeof f.service.grant(f.scope), "string");
});
