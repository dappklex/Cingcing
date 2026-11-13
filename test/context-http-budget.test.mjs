import nodeTest from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
const supported = Number(process.versions.node.split(".")[0]) >= 24;
const test = (name, fn) =>
  nodeTest(name, { skip: !supported, timeout: 12000 }, fn);
const { createContextService } = supported
  ? await import("../src/context-service.mjs")
  : {};
const rpcBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "conversation_read", arguments: {} },
});
async function fixture(t) {
  let reads = 0;
  const store = {
    conversation: () => {},
    read: () => {
      reads++;
      return { items: [] };
    },
    message: () => ({}),
  };
  const service = await createContextService({ store });
  const token = service.grant({
    projectId: "fake",
    channelId: "fake",
    agentId: "fake",
  });
  const sockets = [];
  t.after(async () => {
    sockets.forEach((s) => s.destroy());
    await service.close();
  });
  const complete = async () => {
    const r = await fetch(service.endpoint + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: rpcBody,
    });
    return { status: r.status, text: await r.text() };
  };
  const partial = async ({
    path = "/mcp",
    body = rpcBody,
    declared = Buffer.byteLength(body),
    chunked = false,
  } = {}) => {
    const url = new URL(service.endpoint);
    const socket = connect({ host: "127.0.0.1", port: Number(url.port) });
    sockets.push(socket);
    let text = "",
      closed = false;
    socket.on("data", (c) => {
      text += c;
    });
    socket.on("error", () => {});
    const closing = new Promise((r) =>
      socket.once("close", () => {
        closed = true;
        r();
      }),
    );
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.write(
      `POST ${path} HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nConnection: close\r\n${chunked ? "Transfer-Encoding: chunked" : `Content-Length: ${declared}`}\r\nExpect: 100-continue\r\n\r\n${chunked ? "1\r\n{\r\n" : "{"}`,
    );
    for (let i = 0; i < 200 && !text.includes("100 Continue") && !closed; i++)
      await delay(2);
    assert.ok(
      text.includes("100 Continue") || closed,
      "server did not parse headers",
    );
    return {
      socket,
      closing,
      get text() {
        return text;
      },
      get closed() {
        return closed;
      },
      finish: () =>
        socket.write(
          chunked
            ? `${Buffer.byteLength(body.slice(1)).toString(16)}\r\n${body.slice(1)}\r\n0\r\n\r\n`
            : body.slice(1),
          () => {},
        ),
    };
  };
  return {
    service,
    store,
    partial,
    complete,
    get reads() {
      return reads;
    },
  };
}

test("33 authorized partial MCP bodies occupy the 32-request budget and reject a 34th complete request", async (t) => {
  const f = await fixture(t),
    partials = [];
  for (let i = 0; i < 33; i++)
    partials.push(await f.partial({ declared: 100 }));
  assert.equal(
    (await f.complete()).status,
    503,
    "complete MCP request bypassed partial-body capacity",
  );
  assert.equal(f.reads, 0);
  for (let i = 0; i < 200 && !partials[32].closed; i++) await delay(2);
  assert.equal(
    partials[32].closed,
    true,
    "over-capacity slow body socket was not closed",
  );
  assert.match(partials[32].text, /503/);
  await delay(5600);
  assert.ok(
    partials.every((p) => p.closed),
    "admitted slow bodies survived their deadline",
  );
  assert.equal(f.reads, 0);
  partials.forEach((p) => p.socket.destroy());
  await Promise.all(partials.map((p) => p.closing));
  assert.equal(
    (await f.complete()).status,
    200,
    "aborted body slots were not released",
  );
});

test("partial MCP body has a five-second wall-clock deadline and late data never executes a tool", async (t) => {
  const f = await fixture(t),
    start = performance.now(),
    p = await f.partial();
  await delay(Math.max(0, 5600 - (performance.now() - start)));
  const closedAtDeadline = p.closed;
  p.finish();
  for (let i = 0; i < 200 && !p.closed && !p.text.includes("200 OK"); i++)
    await delay(2);
  assert.deepEqual(
    { closedAtDeadline, reads: f.reads, success: p.text.includes("200 OK") },
    { closedAtDeadline: true, reads: 0, success: false },
  );
  assert.equal(
    (await f.complete()).status,
    200,
    "timed-out request slot was not released",
  );
});

test("legacy context HTTP and MCP share capacity from headers through body receipt", async (t) => {
  const f = await fixture(t),
    partials = [];
  for (let i = 0; i < 32; i++)
    partials.push(await f.partial({ path: "/v1/context", declared: 100 }));
  assert.equal((await f.complete()).status, 503);
  partials.forEach((p) => p.socket.destroy());
  await Promise.all(partials.map((p) => p.closing));
  assert.equal((await f.complete()).status, 200);
});

test("body time counts toward the MCP backend deadline rather than granting a second five seconds", async (t) => {
  const f = await fixture(t),
    start = performance.now(),
    p = await f.partial();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  f.store.read = async () => {
    await gate;
    return { items: [] };
  };
  await delay(3000);
  p.finish();
  const closed = await Promise.race([
    p.closing.then(() => true),
    delay(3000).then(() => false),
  ]);
  release();
  assert.equal(closed, true, "body receipt restarted the request deadline");
  assert.ok(performance.now() - start < 6200);
  assert.ok(!p.text.includes("200 OK"));
  assert.equal((await f.complete()).status, 200);
});

test("body end, malformed JSON, streaming overflow, client reset and shutdown release request leases once", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 40; i++) {
    const p = await f.partial({ body: i % 2 ? "{not_json}" : "{}" });
    p.finish();
    await p.closing;
    assert.match(p.text, /400/);
  }
  const p = await f.partial({ declared: 10000 });
  await p.closing;
  assert.match(p.text, /413/);
  const streamed = await f.partial({
    body: "{" + "x".repeat(9000),
    chunked: true,
  });
  streamed.finish();
  await streamed.closing;
  assert.match(streamed.text, /413/);
  const reset = await f.partial();
  reset.socket.destroy();
  await reset.closing;
  assert.equal((await f.complete()).status, 200);
  const pending = await Promise.all(
    Array.from({ length: 16 }, () => f.partial()),
  );
  await f.service.close();
  await Promise.all(pending.map((p) => p.closing));
  for (const p of pending) {
    p.finish();
    assert.ok(!p.text.includes("200 OK"));
  }
  assert.equal(f.reads, 1);
});

test("deadline closes a pipelined response socket even after end has buffered its body", async (t) => {
  const f = await fixture(t);
  f.store.read = () => {
    calls++;
    return { body: "x" + "\t".repeat(199000) };
  };
  let calls = 0;
  const url = new URL(f.service.endpoint);
  const token = f.service.grant({
    projectId: "fake",
    channelId: "fake",
    agentId: "fake",
  });
  const socket = connect({ host: "127.0.0.1", port: Number(url.port) });
  socket.on("error", () => {});
  t.after(() => socket.destroy());
  const closing = new Promise((resolve) => socket.once("close", resolve));
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.pause();
  const packet = `POST /mcp HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(rpcBody)}\r\n\r\n${rpcBody}`;
  socket.write(packet.repeat(32));
  await delay(5700);
  socket.write(packet, () => {});
  await delay(100);
  assert.ok(
    calls <= 32,
    "a new request ran on the expired backpressured socket",
  );
  socket.on("data", () => {});
  socket.resume();
  assert.equal(
    await Promise.race([
      closing.then(() => true),
      delay(2500).then(() => false),
    ]),
    true,
    "expired buffered response socket did not close",
  );
  assert.equal(
    (await f.complete()).status,
    200,
    "closing buffered responses leaked capacity",
  );
});
