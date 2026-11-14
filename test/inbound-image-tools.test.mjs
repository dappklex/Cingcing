import test from "node:test";
import assert from "node:assert/strict";
import { imageFixture, PNG_BYTES } from "./helpers/inbound-image-fixtures.mjs";
import { createInboundImageMcp } from "../src/inbound-image-tools.mjs";

const unavailable = {
  isError: true,
  content: [{ type: "text", text: "Image unavailable" }],
};

test("unconnected image constructor and inventory cannot download or submit", async (t) => {
  const f = await imageFixture(t, { pipeline: true });
  const {
    mediaRefs: [ref],
  } = await f.receiveReady();
  const grant = f.issueGrant({ refs: [ref] });
  const before = f.transport.requests.length;
  const host = createInboundImageMcp({
    service: f.service,
    grant,
    callerProof: f.caller,
  });
  assert.equal(host.server.transport, undefined);
  await host.close();
  const tool = await f.connectTool({ grant });
  const tools = (await tool.client.listTools()).tools;
  assert.deepEqual(
    tools.map((x) => x.name),
    ["image_read"],
  );
  assert.equal(tools[0].inputSchema.additionalProperties, false);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal(f.transport.requests.length, before);
});

test("actual same-session MCP client reads a ready image without another download", async (t) => {
  const f = await imageFixture(t, { pipeline: true });
  const {
    mediaRefs: [ref],
  } = await f.receiveReady();
  const before = f.transport.requests.length,
    snapshot = f.store.snapshot();
  const tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) });
  const result = await tool.client.callTool({
    name: "image_read",
    arguments: { mediaRef: ref },
  });
  assert.deepEqual(result, {
    content: [
      {
        type: "image",
        mimeType: "image/png",
        data: PNG_BYTES.toString("base64"),
      },
    ],
  });
  assert.equal(f.transport.requests.length, before);
  assert.deepEqual(f.store.snapshot(), snapshot);
  assert.equal(f.catalog.stats().cleanupHolds, 0);
});

test("grant cannot authorize a different actual calling session", async (t) => {
  const f = await imageFixture(t, { pipeline: true });
  const {
    mediaRefs: [ref],
  } = await f.receiveReady();
  const tool = await f.connectTool({
    grant: f.issueGrant({ refs: [ref] }),
    caller: f.newCaller({ sessionId: "other-session", sessionGeneration: 2 }),
  });
  const before = f.transport.requests.length;
  assert.deepEqual(
    await tool.client.callTool({
      name: "image_read",
      arguments: { mediaRef: ref },
    }),
    unavailable,
  );
  assert.equal(f.transport.requests.length, before);
});

const call = (tool, ref, extra = {}) =>
  tool.client.callTool({
    name: "image_read",
    arguments: { mediaRef: ref, ...extra },
  });
const ready = async (f) => (await f.receiveReady()).mediaRefs[0];

for (const patch of [
  { agentId: "peer" },
  { sessionId: "other" },
  { sessionGeneration: 2 },
  { projectId: "other" },
  { audienceId: "group:group" },
  { targetId: "other" },
])
  test(`actual caller mismatch ${JSON.stringify(patch)} cannot revoke the authorized caller's grant`, async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      grant = f.issueGrant({ refs: [ref] });
    const wrong = await f.connectTool({ grant, caller: f.newCaller(patch) });
    assert.deepEqual(await call(wrong, ref), unavailable);
    const allowed = await f.connectTool({ grant });
    assert.equal((await call(allowed, ref)).content[0].type, "image");
  });

for (const key of [
  "includePeers",
  "projectId",
  "chatId",
  "agentId",
  "sessionId",
  "path",
  "url",
  "key",
  "token",
  "proof",
  "connection",
  "config",
])
  test(`image_read rejects extra ${key} without consuming a grant or reading`, async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) });
    assert.deepEqual(await call(tool, ref, { [key]: "private-marker" }), {
      isError: true,
      content: [{ type: "text", text: "Invalid image tool arguments" }],
    });
    assert.equal((await call(tool, ref)).content[0].type, "image");
    assert.equal(f.catalog.stats().cleanupHolds, 0);
  });

test("forged, copied, cross-service grants/callers and unknown refs are indistinguishable", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    other = await imageFixture(t, { pipeline: true });
  const ref = await ready(f),
    otherRef = await ready(other),
    grant = f.issueGrant({ refs: [ref] });
  for (const [g, caller] of [
    [{}, f.caller],
    [structuredClone(grant), f.caller],
    [other.issueGrant({ refs: [otherRef] }), f.caller],
    [grant, {}],
    [grant, other.caller],
  ]) {
    const tool = await f.connectTool({ grant: g, caller });
    assert.deepEqual(await call(tool, ref), unavailable);
  }
  const tool = await f.connectTool({ grant });
  assert.deepEqual(await call(tool, "z".repeat(43)), unavailable);
  assert.equal((await call(tool, ref)).content[0].type, "image");
});

test("non-ready refs cannot be granted or cause a tool prefetch", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  assert.throws(() => f.issueGrant({ refs: r.mediaRefs }), {
    code: "IMAGE_UNAVAILABLE",
  });
  const tool = await f.connectTool({ grant: {} });
  assert.deepEqual(await call(tool, r.mediaRefs[0]), unavailable);
  assert.equal(f.transport.requests.length, 0);
});

for (const scenario of [
  "owner",
  "app",
  "target",
  "allowlist-ABA",
  "source-ABA",
  "retraction",
  "connection",
  "session-generation",
  "service-close",
]) {
  test(`final actual MCP send fences ${scenario} after callback handoff`, async (t) => {
    const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
    const gate = deferred(),
      entered = deferred();
    const f = await imageFixture(t, { pipeline: true });
    if (scenario === "allowlist-ABA") f.reRoute({ audienceId: "group:group" });
    const r = await f.receiveReady(
        scenario === "allowlist-ABA"
          ? { chatType: "group", chatId: "group", mentionedBot: true }
          : {},
      ),
      ref = r.mediaRefs[0];
    const tool = await f.connectTool({
      grant: f.issueGrant({ refs: [ref] }),
      beforePublish: async () => {
        entered.resolve();
        await gate.promise;
      },
    });
    const pending = call(tool, ref);
    pending.catch(() => {});
    await entered.promise;
    assert.equal(f.cache.stats().bufferLeases, 1);
    let closeResult;
    try {
      if (scenario === "owner")
        await f.mutate((s) => {
          s.projects[0].ownerId = "other";
        });
      if (scenario === "app")
        await f.mutate((s) => {
          s.projects[0].appId = "other";
        });
      if (scenario === "target")
        await f.mutate((s) => {
          s.projects[0].defaultTarget = "owner";
        });
      if (scenario === "allowlist-ABA") {
        await f.mutate((s) => {
          s.projects[0].allowedChatIds = [];
        });
        await f.mutate((s) => {
          s.projects[0].allowedChatIds = ["group"];
        });
      }
      if (scenario === "source-ABA") {
        await f.mutate((s) => {
          s.messages[0].text = "changed";
        });
        await f.mutate((s) => {
          s.messages[0].text = "fixture media not delivered";
        });
      }
      if (scenario === "retraction")
        f.service.retract({
          projectId: "p",
          localInboundId: r.row.id,
          sourceGeneration: 1,
        });
      if (scenario === "connection") f.replaceConnection();
      if (scenario === "session-generation")
        f.reRoute({ sessionGeneration: 2 });
      if (scenario === "service-close")
        closeResult = await f.service.close().then(
          () => "closed",
          (e) => e.code,
        );
    } finally {
      gate.resolve();
    }
    assert.deepEqual(await pending, unavailable);
    if (scenario === "service-close")
      assert.equal(closeResult, "CLEANUP_UNCONFIRMED");
    assert.equal(f.catalog.stats().cleanupHolds, 0);
  });
}

test("fixed grant deadline permits last millisecond then expires without refresh", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    ref = await ready(f);
  const tool = await f.connectTool({
    grant: f.issueGrant({ refs: [ref], ttlMs: 999999 }),
  });
  f.clock.advance(59999);
  assert.equal((await call(tool, ref)).content[0].type, "image");
  f.clock.advance(1);
  assert.deepEqual(await call(tool, ref), unavailable);
  await f.drain();
  assert.equal(f.catalog.stats().cleanupHolds, 0);
});

test("asset expiry shortens fixed grant lifetime and fences a pending final send", async (t) => {
  const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
  const f = await imageFixture(t, {
      pipeline: true,
      limits: { assetTtlMs: 1000 },
    }),
    ref = await ready(f);
  const entered = deferred(),
    gate = deferred(),
    tool = await f.connectTool({
      grant: f.issueGrant({ refs: [ref] }),
      beforePublish: async () => {
        entered.resolve();
        await gate.promise;
      },
    });
  const pending = call(tool, ref);
  await entered.promise;
  try {
    f.clock.advance(1000);
    await assert.rejects(f.cache.gc(), { code: "CLEANUP_UNCONFIRMED" });
  } finally {
    gate.resolve();
  }
  assert.deepEqual(await pending, unavailable);
  await f.cache.gc();
  assert.equal(f.catalog.stats().reservedBytes, 0);
});

async function wire(tool) {
  const frames = [],
    waiters = [];
  tool.clientTransport.onmessage = (frame) => {
    frames.push(frame);
    for (const [test, resolve] of waiters) if (test(frame)) resolve(frame);
  };
  return {
    frames,
    wait(test = () => true) {
      const found = frames.find(test);
      return found
        ? Promise.resolve(found)
        : new Promise((resolve) => waiters.push([test, resolve]));
    },
    send: (frame) => tool.clientTransport.send(frame),
  };
}
const request = (id, ref, arguments_ = { mediaRef: ref }) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "image_read", arguments: arguments_ },
});

test(
  "numeric and bounded string RPC IDs bind actual replies, invalid IDs are rejected",
  { timeout: 5000 },
  async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    for (const id of [
      0,
      -Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
      "x".repeat(512),
    ]) {
      await w.send(request(id, ref));
      const frame = await w.wait((x) => x.id === id);
      assert.equal(frame.result.content[0].type, "image");
    }
    for (const id of [
      null,
      false,
      {},
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      "",
      "x".repeat(513),
      "\0",
    ]) {
      const previous = w.frames.length;
      await w.send(request(id, ref));
      assert.equal(w.frames.length, previous + 1);
      assert.deepEqual(w.frames.at(-1), {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid image tool arguments" },
      });
    }
  },
);

test(
  "accessor arguments are rejected without invoking accessors or cache reads",
  { timeout: 5000 },
  async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    let accessed = 0;
    const args = {};
    Object.defineProperty(args, "mediaRef", {
      enumerable: true,
      get() {
        accessed++;
        return ref;
      },
    });
    await w.send(request("getter", ref, args));
    assert.equal(accessed, 0);
    assert.equal(w.frames.at(-1).error.message, "Invalid image tool arguments");
    assert.equal(f.catalog.stats().cleanupHolds, 0);
  },
);

test(
  "duplicate active ID cancels its exact ticket without leaking slots or publishing the old image",
  { timeout: 5000 },
  async (t) => {
    const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
    const gate = deferred(),
      entered = deferred();
    let paused = true;
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({
        grant: f.issueGrant({ refs: [ref] }),
        beforePublish: async () => {
          if (paused) {
            entered.resolve();
            await gate.promise;
          }
        },
      }),
      w = await wire(tool);
    await w.send(request("duplicate", ref));
    await entered.promise;
    try {
      await w.send(request("duplicate", ref));
      assert.deepEqual(
        (await w.wait((x) => x.id === "duplicate")).result,
        unavailable,
      );
      assert.equal(f.catalog.stats().cleanupHolds, 0);
    } finally {
      paused = false;
      gate.resolve();
    }
    await f.drain();
    await w.send(request("second", ref));
    assert.equal(
      (await w.wait((x) => x.id === "second")).result.content[0].type,
      "image",
    );
    await f.drain();
    await w.send(request("third", ref));
    assert.equal(
      (await w.wait((x) => x.id === "third")).result.content[0].type,
      "image",
    );
    assert.equal(w.frames.filter((x) => x.id === "duplicate").length, 1);
  },
);

test(
  "cancel during a pending real FD read retains its cleanup hold until the late close receipt",
  { timeout: 5000 },
  async (t) => {
    const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
    const gate = deferred(),
      entered = deferred(),
      closed = deferred();
    const f = await imageFixture(t, {
        pipeline: true,
        cacheFaults: async (point, detail) => {
          if (point === "read-opened")
            detail.fh.once("close", () => closed.resolve());
          if (point === "read") {
            entered.resolve();
            await gate.promise;
          }
        },
      }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    await w.send(request(20, ref));
    await entered.promise;
    try {
      await w.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 20 },
      });
      assert.ok(f.catalog.stats().cleanupHolds > 0);
      await assert.rejects(f.cache.close(), { code: "CLEANUP_UNCONFIRMED" });
      assert.throws(() => f.catalog.close(), { code: "CLEANUP_UNCONFIRMED" });
    } finally {
      gate.resolve();
    }
    await closed.promise;
    await f.drain();
    assert.equal(f.cache.stats().pendingReads, 0);
    f.catalog.close();
    assert.equal(
      w.frames.filter((x) => x.result?.content?.[0]?.type === "image").length,
      0,
    );
  },
);

test(
  "uncertain actual send plus cancellation retains the private buffer until transport close",
  { timeout: 5000 },
  async (t) => {
    const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
    const entered = deferred(),
      send = deferred();
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    const original = tool.serverTransport.send.bind(tool.serverTransport);
    tool.serverTransport.send = (frame) => {
      if (frame.result?.content?.[0]?.type === "image") {
        entered.resolve();
        return send.promise;
      }
      return original(frame);
    };
    await w.send(request(21, ref));
    await entered.promise;
    await w.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 21 },
    });
    assert.ok(f.catalog.stats().cleanupHolds > 0);
    send.reject(Error("private send uncertainty"));
    await f.drain();
    assert.ok(f.catalog.stats().cleanupHolds > 0);
    const close = tool.serverTransport.close.bind(tool.serverTransport);
    tool.serverTransport.close = async () => {
      throw Error("private close detail");
    };
    try {
      await assert.rejects(tool.close(), { code: "CLEANUP_UNCONFIRMED" });
      assert.ok(f.catalog.stats().cleanupHolds > 0);
    } finally {
      tool.serverTransport.close = close;
    }
    await tool.close();
    assert.equal(f.catalog.stats().cleanupHolds, 0);
  },
);

test("project, private-chat and group scopes never share a grant", async (t) => {
  const { canonicalImage, privateManifest } = await import(
    "./helpers/inbound-image-fixtures.mjs"
  );
  const f = await imageFixture(t, { pipeline: true }),
    a = await f.receiveReady(),
    ref = a.mediaRefs[0];
  const route = f.routing.assertCurrent(f.route),
    references = [];
  for (const [chatType, chatId, mentionedBot] of [
    ["p2p", "another-private", false],
    ["group", "group", true],
  ]) {
    const c = canonicalImage({
      eventId: chatId,
      messageId: chatId,
      chatId,
      chatType,
      mentionedBot,
    });
    const proof = f.routing.capture({
      ...route,
      audienceId: `${chatType === "p2p" ? "private" : "group"}:${chatId}`,
    });
    const witness = f.service.captureReceive({
      projectId: "p",
      canonical: c,
      privateManifest: privateManifest(),
      routingProof: proof,
    });
    f.transport.setRemote(c, privateManifest());
    const row = await f.commit(c);
    const r = await f.service.observe({
      projectId: "p",
      localInboundId: row.id,
      witness,
    });
    await f.service.ensure({ mediaRef: r.mediaRefs[0] });
    references.push(r.mediaRefs[0]);
    assert.throws(() => f.issueGrant({ refs: [ref, r.mediaRefs[0]] }), {
      code: "IMAGE_UNAVAILABLE",
    });
  }
  const p2 = await f.addProject("p2"),
    other = await f.receiveInProject(
      "p2",
      p2,
      canonicalImage({ eventId: "p2", messageId: "p2" }),
    );
  await f.service.ensure({ mediaRef: other.mediaRefs[0] });
  references.push(other.mediaRefs[0]);
  const tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) });
  for (const denied of references)
    assert.deepEqual(await call(tool, denied), unavailable);
  assert.equal((await call(tool, ref)).content[0].type, "image");
});

test("group without native mention cannot mint an image source or grant", async (t) => {
  const f = await imageFixture(t, { pipeline: true });
  f.reRoute({ audienceId: "group:group" });
  await assert.rejects(
    f.receiveReady({ chatType: "group", chatId: "group", mentionedBot: false }),
    { code: "SOURCE_UNAVAILABLE" },
  );
  assert.equal(f.transport.requests.length, 0);
});

test("grant capacity is exactly sixteen per project and expired entries cannot grow history", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    ref = await ready(f);
  for (let n = 0; n < 16; n++) f.issueGrant({ refs: [ref] });
  assert.throws(() => f.issueGrant({ refs: [ref] }), {
    code: "CAPACITY_EXCEEDED",
  });
  f.clock.advance(60000);
  await f.drain();
  const tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) });
  assert.equal((await call(tool, ref)).content[0].type, "image");
});

test("grant capacity is exactly 128 globally across independent projects", async (t) => {
  const { canonicalImage } = await import(
    "./helpers/inbound-image-fixtures.mjs"
  );
  const f = await imageFixture(t, { pipeline: true });
  const entries = [[f.route, await ready(f)]];
  for (let n = 1; n < 9; n++) {
    const id = `p${n}`,
      proof = await f.addProject(id);
    const r = await f.receiveInProject(
      id,
      proof,
      canonicalImage({ messageId: id, eventId: id }),
    );
    await f.service.ensure({ mediaRef: r.mediaRefs[0] });
    entries.push([proof, r.mediaRefs[0]]);
  }
  for (const [route, ref] of entries.slice(0, 8))
    for (let n = 0; n < 16; n++) f.issueGrant({ refs: [ref], route });
  const [route, ref] = entries[8];
  assert.throws(() => f.issueGrant({ refs: [ref], route }), {
    code: "CAPACITY_EXCEEDED",
  });
  f.clock.advance(60000);
  await f.drain();
  const tool = await f.connectTool({
    grant: f.issueGrant({ refs: [ref], route }),
    caller: f.newCaller({}, route),
  });
  assert.equal((await call(tool, ref)).content[0].type, "image");
});

test("grant issuer rejects changed immutable fields and accessor fields before evaluation", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    ref = await ready(f);
  const input = {
    ...f.routing.assertCurrent(f.route),
    routingProof: f.route,
    mediaRefs: [ref],
    expiresAt: f.clock.now() + 60000,
  };
  for (const key of [
    "projectId",
    "audienceId",
    "targetId",
    "bindingRevision",
    "agentId",
    "sessionId",
    "sessionGeneration",
  ]) {
    assert.throws(
      () =>
        f.service.issueReadGrant({
          ...input,
          [key]: typeof input[key] === "number" ? 999 : "changed",
        }),
      { code: "IMAGE_UNAVAILABLE" },
    );
  }
  let evaluated = 0;
  const getter = { ...input };
  Object.defineProperty(getter, "agentId", {
    enumerable: true,
    get() {
      evaluated++;
      return "agent";
    },
  });
  assert.throws(() => f.service.issueReadGrant(getter), {
    code: "IMAGE_UNAVAILABLE",
  });
  assert.equal(evaluated, 0);
  assert.throws(
    () => f.service.issueReadGrant({ ...input, mediaRefs: [ref, ref] }),
    { code: "IMAGE_UNAVAILABLE" },
  );
});

test("standard MCP image response accepts exactly 600000 encoded bytes with a bounded whole envelope", async (t) => {
  const { isImageEnvelopeWithinLimit } = await import(
    "../src/inbound-image-tools.mjs"
  );
  const f = await imageFixture(t, { pipeline: true });
  const bytes = Buffer.alloc(600000);
  PNG_BYTES.copy(bytes);
  f.decoder.options.bytes = bytes;
  const ref = await ready(f),
    tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) });
  const result = await call(tool, ref);
  assert.equal(Buffer.from(result.content[0].data, "base64").length, 600000);
  assert.deepEqual(Buffer.from(result.content[0].data, "base64"), bytes);
  const frame = {
    jsonrpc: "2.0",
    id: "é".repeat(256),
    result,
    _meta: { padding: "" },
  };
  frame._meta.padding = "x".repeat(
    1048576 - Buffer.byteLength(JSON.stringify(frame)),
  );
  assert.equal(Buffer.byteLength(JSON.stringify(frame)), 1048576);
  assert.equal(isImageEnvelopeWithinLimit(frame), true);
  frame._meta.padding += "x";
  assert.equal(isImageEnvelopeWithinLimit(frame), false);
  frame._meta.padding = frame._meta.padding.slice(2);
  frame.extraRoot = "xx";
  assert.equal(isImageEnvelopeWithinLimit(frame), false);
});

for (const length of [600000, 600001])
  test(`tool cannot widen the ${length}-byte image boundary`, async (t) => {
    const { Client } = await import(
      "@modelcontextprotocol/sdk/client/index.js"
    );
    const { InMemoryTransport } = await import(
      "@modelcontextprotocol/sdk/inMemory.js"
    );
    const { bindInboundImageTransport } = await import(
      "../src/inbound-image-tools.mjs"
    );
    let disposed = 0;
    const bytes = Buffer.alloc(length);
    const host = createInboundImageMcp({
      service: {
        async read() {
          return {
            bytes,
            mimeType: "image/png",
            checkCurrent() {},
            dispose() {
              disposed++;
              bytes.fill(0);
            },
          };
        },
      },
      grant: {},
      callerProof: {},
    });
    const [a, b] = InMemoryTransport.createLinkedPair(),
      client = new Client({ name: "fixture", version: "1" });
    await host.server.connect(bindInboundImageTransport(host.server, a));
    await client.connect(b);
    try {
      const result = await client.callTool({
        name: "image_read",
        arguments: { mediaRef: "x".repeat(43) },
      });
      assert.equal(
        result.content[0].type,
        length === 600000 ? "image" : "text",
      );
    } finally {
      await host.close();
      await client.close();
    }
    assert.ok(disposed >= 1);
  });

test(
  "unknown SDK errors use fixed public text and no upstream prose",
  { timeout: 5000 },
  async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    await w.send({
      jsonrpc: "2.0",
      id: "unknown",
      method: "private-key-marker",
    });
    const reply = await w.wait((x) => x.id === "unknown");
    assert.equal(reply.error.message, "Image unavailable");
    assert.equal(JSON.stringify(reply).includes("private-key-marker"), false);
    for (const mediaRef of [
      null,
      123,
      "short",
      "x".repeat(44),
      "\0".repeat(43),
    ]) {
      const id = `bad-${w.frames.length}`;
      await w.send(request(id, ref, { mediaRef }));
      assert.equal(
        (await w.wait((x) => x.id === id)).result.content[0].text,
        "Invalid image tool arguments",
      );
    }
  },
);

test(
  "service read admission is global two/project one with no extra waiter or publication ticket",
  { timeout: 5000 },
  async (t) => {
    const { deferred, canonicalImage } = await import(
      "./helpers/inbound-image-fixtures.mjs"
    );
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      entries = [[f.route, ref]];
    for (const id of ["p2", "p3"]) {
      const route = await f.addProject(id),
        r = await f.receiveInProject(
          id,
          route,
          canonicalImage({ messageId: id, eventId: id }),
        );
      await f.service.ensure({ mediaRef: r.mediaRefs[0] });
      entries.push([route, r.mediaRefs[0]]);
    }
    const gate = deferred(),
      entered = [deferred(), deferred()],
      tools = [];
    for (let i = 0; i < 3; i++) {
      const [route, ref] = entries[i];
      tools.push(
        await f.connectTool({
          grant: f.issueGrant({ refs: [ref], route }),
          caller: f.newCaller({}, route),
          beforePublish:
            i < 2
              ? async () => {
                  entered[i].resolve();
                  await gate.promise;
                }
              : undefined,
        }),
      );
    }
    const one = call(tools[0], ref);
    await entered[0].promise;
    const sameProject = await f.connectTool({
      grant: f.issueGrant({ refs: [ref] }),
    });
    assert.deepEqual(await call(sameProject, ref), unavailable);
    const two = call(tools[1], entries[1][1]);
    await entered[1].promise;
    try {
      assert.equal(f.cache.stats().bufferLeases, 2);
      assert.ok(f.catalog.stats().cleanupHolds >= 2);
      assert.deepEqual(await call(tools[2], entries[2][1]), unavailable);
      assert.equal(f.cache.stats().bufferLeases, 2);
      assert.ok(f.catalog.stats().cleanupHolds >= 2);
    } finally {
      gate.resolve();
    }
    assert.equal((await one).content[0].type, "image");
    assert.equal((await two).content[0].type, "image");
    assert.equal(f.catalog.stats().cleanupHolds, 0);
  },
);

test(
  "reentrant caller check at the actual-send fence cannot publish after tool close",
  { timeout: 5000 },
  async (t) => {
    const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
    const entered = deferred();
    let closeResult, tool;
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f);
    const assertCaller = f.routing.assertCaller.bind(f.routing);
    tool = await f.connectTool({
      grant: f.issueGrant({ refs: [ref] }),
      beforePublish() {
        f.routing.assertCaller = (...args) => {
          f.routing.assertCaller = assertCaller;
          closeResult = tool.close();
          closeResult.catch(() => {});
          entered.resolve();
          return assertCaller(...args);
        };
      },
    });
    const w = await wire(tool);
    await w.send(request("reentry", ref));
    await entered.promise;
    await closeResult;
    await f.drain();
    assert.equal(
      w.frames.filter((x) => x.result?.content?.[0]?.type === "image").length,
      0,
    );
    assert.equal(f.catalog.stats().cleanupHolds, 0);
  },
);

test(
  "wrong response ID cannot borrow a pending publication ticket",
  { timeout: 5000 },
  async (t) => {
    const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
    const gate = deferred(),
      entered = deferred();
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({
        grant: f.issueGrant({ refs: [ref] }),
        beforePublish: async () => {
          entered.resolve();
          await gate.promise;
        },
      }),
      w = await wire(tool);
    await w.send(request("real", ref));
    await entered.promise;
    try {
      await tool.wrapped.send({
        jsonrpc: "2.0",
        id: "wrong",
        result: {
          content: [
            {
              type: "image",
              mimeType: "image/png",
              data: PNG_BYTES.toString("base64"),
            },
          ],
        },
      });
      assert.deepEqual(
        (await w.wait((x) => x.id === "wrong")).result,
        unavailable,
      );
      assert.equal(f.cache.stats().bufferLeases, 1);
      assert.ok(f.catalog.stats().cleanupHolds > 0);
    } finally {
      gate.resolve();
    }
    assert.equal(
      (await w.wait((x) => x.id === "real")).result.content[0].type,
      "image",
    );
  },
);

async function foreignReady(f) {
  const { canonicalImage } = await import(
    "./helpers/inbound-image-fixtures.mjs"
  );
  const proof = await f.addProject("foreign"),
    r = await f.receiveInProject(
      "foreign",
      proof,
      canonicalImage({ eventId: "foreign", messageId: "foreign" }),
    );
  f.decoder.options.bytes = Buffer.concat([
    PNG_BYTES,
    Buffer.from("foreign-fixture"),
  ]);
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  return r.mediaRefs[0];
}

test("read snapshots its authorized reference before a trusted caller callback can mutate arguments", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    ref = await ready(f),
    foreign = await foreignReady(f),
    grant = f.issueGrant({ refs: [ref] });
  const args = { mediaRef: ref },
    original = f.routing.assertCaller.bind(f.routing);
  f.routing.assertCaller = (...values) => {
    args.mediaRef = foreign;
    return original(...values);
  };
  const publication = await f.service.read(grant, f.caller, args);
  try {
    assert.deepEqual(publication.bytes, PNG_BYTES);
  } finally {
    publication.dispose();
  }
});

test("grant snapshots its reference set before trusted route callbacks can mutate issuer arguments", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    ref = await ready(f),
    foreign = await foreignReady(f);
  const input = {
    ...f.routing.assertCurrent(f.route),
    routingProof: f.route,
    mediaRefs: [ref],
    expiresAt: f.clock.now() + 60000,
  };
  const original = f.routing.assertCurrent.bind(f.routing);
  f.routing.assertCurrent = (proof) => {
    input.mediaRefs[0] = foreign;
    return original(proof);
  };
  const grant = f.service.issueReadGrant(input);
  let unexpected;
  try {
    await assert.rejects(
      f.service.read(grant, f.caller, { mediaRef: foreign }).then((p) => {
        unexpected = p;
        return p;
      }),
      { code: "IMAGE_UNAVAILABLE" },
    );
  } finally {
    unexpected?.dispose();
  }
  const publication = await f.service.read(grant, f.caller, { mediaRef: ref });
  try {
    assert.deepEqual(publication.bytes, PNG_BYTES);
  } finally {
    publication.dispose();
  }
});

test(
  "tool close fences immediately but reports a pending real FD read until its confirmed close",
  { timeout: 5000 },
  async (t) => {
    const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
    const gate = deferred(),
      entered = deferred(),
      closed = deferred();
    const f = await imageFixture(t, {
        pipeline: true,
        cacheFaults: async (point, detail) => {
          if (point === "read-opened")
            detail.fh.once("close", () => closed.resolve());
          if (point === "read") {
            entered.resolve();
            await gate.promise;
          }
        },
      }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    await w.send(request("closing", ref));
    await entered.promise;
    try {
      await assert.rejects(tool.close(), { code: "CLEANUP_UNCONFIRMED" });
      assert.ok(f.catalog.stats().cleanupHolds > 0);
      await assert.rejects(f.service.close(), { code: "CLEANUP_UNCONFIRMED" });
    } finally {
      gate.resolve();
    }
    await closed.promise;
    await f.drain();
    await tool.close();
    await f.service.close();
    assert.equal(f.catalog.stats().cleanupHolds, 0);
    assert.equal(
      w.frames.filter((x) => x.result?.content?.[0]?.type === "image").length,
      0,
    );
  },
);

for (const change of [
  "id",
  "root-envelope",
  "image-result",
  "rpc-version",
  "rpc-error",
  "rpc-method",
])
  test(
    `final send revalidates ${change} after the trusted publication callback`,
    { timeout: 5000 },
    async (t) => {
      const f = await imageFixture(t, { pipeline: true }),
        ref = await ready(f);
      let captured;
      const tool = await f.connectTool({
        grant: f.issueGrant({ refs: [ref] }),
        beforePublish() {
          if (change === "id") captured.id = "foreign-response";
          if (change === "rpc-version") captured.jsonrpc = "1.0";
          if (change === "rpc-error") captured.error = null;
          if (change === "rpc-method") captured.method = "tools/call";
          if (change === "root-envelope")
            captured.extraPadding = "x".repeat(1048576);
          if (change === "image-result")
            captured.result.content[0].data = "unbound image bytes";
        },
      });
      const original = tool.wrapped.send.bind(tool.wrapped);
      tool.wrapped.send = (frame, options) => {
        if (frame.result?.content?.[0]?.type === "image") captured = frame;
        return original(frame, options);
      };
      const w = await wire(tool);
      await w.send(request("expected", ref));
      const reply = await w.wait();
      assert.equal(reply.id, "expected");
      assert.deepEqual(reply.result, unavailable);
      await f.drain();
      assert.equal(f.catalog.stats().cleanupHolds, 0);
    },
  );

test(
  "an uncertain publication retains catalog ownership even if cache close disposes its own buffer",
  { timeout: 5000 },
  async (t) => {
    const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
    const entered = deferred(),
      send = deferred();
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    const original = tool.serverTransport.send.bind(tool.serverTransport);
    tool.serverTransport.send = (frame) => {
      if (frame.result?.content?.[0]?.type === "image") {
        entered.resolve();
        return send.promise;
      }
      return original(frame);
    };
    await w.send(request("cache-close", ref));
    await entered.promise;
    try {
      await f.cache.close();
      assert.equal(f.cache.stats().bufferLeases, 0);
      assert.throws(() => f.catalog.close(), { code: "CLEANUP_UNCONFIRMED" });
    } finally {
      await tool.close();
      send.resolve();
    }
    await f.drain();
    await f.service.close();
    f.catalog.close();
  },
);

test("synchronous issuer checks consume the original grant deadline before arming expiry", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    ref = await ready(f);
  const original = f.routing.assertCurrent.bind(f.routing),
    began = f.clock.now();
  const input = {
    ...original(f.route),
    routingProof: f.route,
    mediaRefs: [ref],
    expiresAt: began + 60000,
  };
  f.routing.assertCurrent = (proof) => {
    f.routing.assertCurrent = original;
    f.clock.advance(1000);
    return original(proof);
  };
  let expired = false;
  const timeout = f.clock.setTimeout;
  f.clock.setTimeout = (fn, ms) =>
    timeout(() => {
      expired = true;
      fn();
    }, ms);
  f.service.issueReadGrant(input);
  f.clock.advance(60000 - (f.clock.now() - began));
  assert.equal(expired, true);
  await f.drain();
});

test("inherited array toJSON code is rejected without execution at final publication", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    ref = await ready(f);
  let captured,
    calls = 0;
  const tool = await f.connectTool({
    grant: f.issueGrant({ refs: [ref] }),
    beforePublish() {
      const prototype = Object.create(Array.prototype);
      Object.defineProperty(prototype, "toJSON", {
        get() {
          calls++;
          f.routing.change({ sessionGeneration: 2 });
          return function () {
            return Array.from(this);
          };
        },
      });
      Object.setPrototypeOf(captured.result.content, prototype);
    },
  });
  const send = tool.wrapped.send.bind(tool.wrapped);
  tool.wrapped.send = (frame, options) => {
    if (frame.result?.content?.[0]?.type === "image") captured = frame;
    return send(frame, options);
  };
  assert.deepEqual(await call(tool, ref), unavailable);
  assert.equal(calls, 0);
  assert.equal(f.catalog.stats().cleanupHolds, 0);
});

test("malformed RPC roots never consume tickets or reads and a following actual client read succeeds", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    ref = await ready(f),
    tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) });
  assert.equal((await call(tool, ref)).content[0].type, "image");
  const before = f.transport.requests.length;
  for (const jsonrpc of ["1.0", undefined]) {
    const frame = request(jsonrpc === "1.0" ? 9000 : 9001, ref);
    if (jsonrpc === undefined) delete frame.jsonrpc;
    else frame.jsonrpc = jsonrpc;
    await tool.clientTransport.send(frame);
  }
  await f.drain();
  assert.equal(f.catalog.stats().cleanupHolds, 0);
  assert.equal(f.cache.stats().pendingReads, 0);
  assert.equal(f.transport.requests.length, before);
  assert.equal((await call(tool, ref)).content[0].type, "image");
});

test(
  "a plain array cannot be an RPC envelope even with named request fields",
  { timeout: 5000 },
  async (t) => {
    const { isImageEnvelopeWithinLimit } = await import(
      "../src/inbound-image-tools.mjs"
    );
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    assert.equal(isImageEnvelopeWithinLimit([]), false);
    for (let n = 0; n < 2; n++) {
      await w.send(Object.assign([], request(`array-${n}`, ref)));
      assert.equal(f.catalog.stats().cleanupHolds, 0);
    }
    await w.send(request("valid-after-arrays", ref));
    assert.equal(
      (await w.wait((x) => x.id === "valid-after-arrays")).result.content[0]
        .type,
      "image",
    );
  },
);

test(
  "SDK request correlation is isolated from the sender's original frame alias",
  { timeout: 5000 },
  async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    const frame = request("original-id", ref);
    await w.send(frame);
    frame.id = "mutated-id";
    frame.params.arguments.mediaRef = "z".repeat(43);
    const reply = await w.wait();
    assert.equal(reply.id, "original-id");
    assert.deepEqual(reply.result.content, [
      {
        type: "image",
        mimeType: "image/png",
        data: PNG_BYTES.toString("base64"),
      },
    ]);
    await f.drain();
    assert.equal(f.catalog.stats().cleanupHolds, 0);
  },
);

test(
  "the final authority callback cannot mutate the private validated send snapshot",
  { timeout: 5000 },
  async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f);
    let captured;
    const caller = f.routing.assertCaller.bind(f.routing);
    const tool = await f.connectTool({
      grant: f.issueGrant({ refs: [ref] }),
      beforePublish() {
        f.routing.assertCaller = (...args) => {
          f.routing.assertCaller = caller;
          captured.id = "changed-after-snapshot";
          captured.result.content[0].data = "unbound image";
          captured.extraPadding = "x".repeat(1048576);
          return caller(...args);
        };
      },
    });
    const send = tool.wrapped.send.bind(tool.wrapped);
    tool.wrapped.send = (frame, options) => {
      if (frame.result?.content?.[0]?.type === "image") captured = frame;
      return send(frame, options);
    };
    const w = await wire(tool);
    await w.send(request("snapshot-id", ref));
    const reply = await w.wait();
    assert.equal(reply.id, "snapshot-id");
    assert.deepEqual(reply.result.content, [
      {
        type: "image",
        mimeType: "image/png",
        data: PNG_BYTES.toString("base64"),
      },
    ]);
    await f.drain();
    assert.equal(f.catalog.stats().cleanupHolds, 0);
  },
);

test(
  "noncanonical method and params are rejected before ticket admission",
  { timeout: 5000 },
  async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    for (const patch of [
      { method: null },
      { method: "" },
      { params: [] },
      { params: "invalid" },
      { params: null },
      { extraRoot: "unsupported" },
    ]) {
      await w.send({ ...request(`bad-${w.frames.length}`, ref), ...patch });
      assert.equal(f.cache.stats().pendingReads, 0);
      assert.equal(f.catalog.stats().cleanupHolds, 0);
    }
    await w.send(request("after-malformed", ref));
    assert.equal(
      (await w.wait((x) => x.id === "after-malformed")).result.content[0].type,
      "image",
    );
  },
);

test(
  "proxy metadata traps are not evaluated during envelope rejection",
  { timeout: 5000 },
  async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      ref = await ready(f),
      tool = await f.connectTool({ grant: f.issueGrant({ refs: [ref] }) }),
      w = await wire(tool);
    let traps = 0;
    const proxy = new Proxy(request("proxy", ref), {
      getPrototypeOf() {
        traps++;
        return Object.prototype;
      },
      ownKeys(target) {
        traps++;
        return Reflect.ownKeys(target);
      },
      get(target, key) {
        traps++;
        return Reflect.get(target, key);
      },
    });
    await w.send(proxy);
    assert.equal(traps, 0);
    assert.equal(f.catalog.stats().cleanupHolds, 0);
    await w.send(request("after-proxy", ref));
    assert.equal(
      (await w.wait((x) => x.id === "after-proxy")).result.content[0].type,
      "image",
    );
  },
);

test("descriptor-safe envelope accounting matches escaped UTF8 and optional SDK fields", async () => {
  const { isImageEnvelopeWithinLimit } = await import(
    "../src/inbound-image-tools.mjs"
  );
  const frame = {
    jsonrpc: "2.0",
    id: "é".repeat(256),
    result: { content: [] },
    _meta: {
      'quote"\n': "💡\\\n",
      optional: undefined,
      values: [undefined, -0, false, null],
      padding: "",
    },
  };
  frame._meta.padding = "x".repeat(
    1048576 - Buffer.byteLength(JSON.stringify(frame)),
  );
  assert.equal(Buffer.byteLength(JSON.stringify(frame)), 1048576);
  assert.equal(isImageEnvelopeWithinLimit(frame), true);
  frame._meta.padding += "x";
  assert.equal(isImageEnvelopeWithinLimit(frame), false);
});
