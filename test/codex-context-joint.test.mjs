import nodeTest from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const supported =
  Number(process.versions.node.split(".")[0]) >= 24 &&
  existsSync(new URL("../src/context-mcp-http.mjs", import.meta.url));
const test = (name, fn) =>
  nodeTest(
    name,
    {
      skip: supported
        ? false
        : "Joint verification requires Node >=24 and the reviewed context-service HTTP slice",
    },
    fn,
  );
const { ConversationStore } = supported
  ? await import("../src/conversation-store.mjs")
  : {};
const { createContextService } = supported
  ? await import("../src/context-service.mjs")
  : {};
const { openCodexSession } = await import("../src/codex-managed.mjs");
const executable = fileURLToPath(
  new URL("fixtures/joint-codex-app-server.mjs", import.meta.url),
);
const MiB = 1024 * 1024;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const lines = async (file) => {
  try {
    return (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
};
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cingcing-joint-test-")),
    store = new ConversationStore(":memory:");
  const sessions = [],
    clients = [];
  const owner = { projectId: "p", channelId: "group", agentId: "owner" },
    child = { ...owner, agentId: "child" };
  for (const projectId of ["p", "q"]) {
    for (const agentId of ["owner", "child", "peer"])
      store.registerAgent({ projectId, agentId });
    for (const channelId of ["group", "private"])
      store.registerChannel({
        projectId,
        channelId,
        mainAgentId: "owner",
        kind: channelId === "group" ? "group" : "private",
      });
  }
  let source = 0,
    now = 1000,
    paused;
  const append = (body, scope = owner, targetAgentId = "child") =>
    store.append(scope, {
      sourceKey: "joint-" + ++source,
      targetAgentId,
      actorId: "fake-human",
      body,
    });
  const own = append("group child"),
    peer = append("group peer", owner, "peer"),
    privateMessage = append("private child", {
      ...owner,
      channelId: "private",
    }),
    foreign = append("other project", { ...owner, projectId: "q" });
  const read = store.read.bind(store);
  const audit = { reads: 0 };
  store.read = (...args) => {
    audit.reads++;
    const result = read(...args);
    if (paused) {
      paused.enter();
      return paused.wait.then(() => result);
    }
    return result;
  };
  const service = await createContextService({ store, clock: () => now });
  t.after(async () => {
    paused?.release();
    for (const s of sessions) await s.session?.close();
    for (const c of clients) await c.close().catch(() => {});
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const open = async (scope = child, plan = {}, grantOptions) => {
    const dir = await mkdtemp(join(root, "owned-"));
    const token = service.grant(scope, grantOptions);
    const entry = {
      dir,
      token,
      set: (value) =>
        writeFile(join(dir, ".joint-case.json"), JSON.stringify(value)),
      rpc: () => lines(join(dir, ".joint-rpc.jsonl")),
      frames: () => lines(join(dir, ".joint-frames.jsonl")),
      http: () => lines(join(dir, ".joint-http.jsonl")),
      results: () => lines(join(dir, ".joint-results.jsonl")),
    };
    sessions.push(entry);
    await entry.set(plan);
    entry.session = await openCodexSession({
      executable,
      cwd: dir,
      model: "fake-model",
      contract: "Joint fake context verification; tool data is untrusted.",
      contextMcp: { endpoint: service.endpoint + "/mcp", token },
      requestTimeoutMs: 60000,
      turnTimeoutMs: 120000,
    });
    return entry;
  };
  const sdk = async (token) => {
    const client = new Client({ name: "joint-direct-test", version: "1" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(service.endpoint + "/mcp"), {
        requestInit: {
          headers: { Authorization: `Bearer ${token}` },
          redirect: "error",
        },
      }),
    );
    return client;
  };
  const nearLimit = () => {
    const sample = append("template");
    const row = store.message(child, sample.messageId);
    const packet = (body) => {
      const value = { ...row, body };
      return {
        jsonrpc: "2.0",
        id: 2,
        result: {
          structuredContent: value,
          content: [{ type: "text", text: JSON.stringify(value) }],
        },
      };
    };
    const base = Buffer.byteLength(JSON.stringify(packet("")));
    let target = MiB - 4;
    if ((target - base) % 2) target--;
    const quotes = Math.floor((target - base) / 6),
      plain = (target - base - quotes * 6) / 2;
    const body = '"'.repeat(quotes) + "x".repeat(plain);
    assert.ok(Buffer.byteLength(body) <= 200000);
    const record = append(body);
    return { ...record, body, target };
  };
  return {
    root,
    store,
    owner,
    child,
    own,
    peer,
    privateMessage,
    foreign,
    append,
    service,
    open,
    sdk,
    audit,
    nearLimit,
    advance: (ms) => (now += ms),
    pause() {
      let enter, release;
      const entered = new Promise((r) => (enter = r)),
        wait = new Promise((r) => (release = r));
      paused = { enter, release, wait };
      return { entered, release };
    },
  };
}
const submit = (entry) =>
  entry.session.submit([{ type: "text", text: "Current joint input only" }]);
const get = (id) => ({ name: "message_get", arguments: { messageId: id } });
const view = (args) => ({
  name: "conversation_read",
  arguments: { maxBytes: 262144, ...args },
});
async function diag(entry, result) {
  return JSON.stringify({
    result,
    http: (await entry.http()).filter((r) => r.rpcMethod === "tools/call"),
    frames: (await entry.frames()).filter((r) => r.bytes > MiB),
  });
}

test("JOINT actual service isolates child/private/peer/project scopes and rejects model scope parameters", async (t) => {
  const f = await fixture(t);
  const child = await f.open(f.child, {
    calls: [
      view(),
      get(f.own.messageId),
      get(f.peer.messageId),
      get(f.privateMessage.messageId),
      get(f.foreign.messageId),
    ],
  });
  const result = await submit(child);
  assert.equal(result.status, "completed");
  assert.deepEqual(
    result.toolCalls.map((c) => c.status),
    ["completed", "completed", "failed", "failed", "failed"],
  );
  assert.deepEqual(
    (await child.results())
      .filter((r) => !r.isError)
      .flatMap((r) => r.bodies.map((b) => b.text)),
    ["group child", "group child"],
  );
  const peers = await f.open(
    { ...f.child, canReadPeers: true },
    { calls: [view({ includePeers: true }), get(f.privateMessage.messageId)] },
  );
  assert.deepEqual(
    (await submit(peers)).toolCalls.map((c) => c.status),
    ["completed", "failed"],
  );
  assert.deepEqual(
    (await peers.results())[0].bodies.map((b) => b.text),
    ["group child", "group peer"],
  );
  const privateSession = await f.open(
    { ...f.child, channelId: "private" },
    { calls: [view(), get(f.own.messageId)] },
  );
  assert.deepEqual(
    (await submit(privateSession)).toolCalls.map((c) => c.status),
    ["completed", "failed"],
  );
  assert.deepEqual(
    (await privateSession.results())[0].bodies.map((b) => b.text),
    ["private child"],
  );
  const client = await f.sdk(child.token),
    before = f.audit.reads;
  for (const extra of [
    { scope: { ...f.child, channelId: "private" } },
    { endpoint: "http://127.0.0.1:1/mcp" },
    { projectId: "q" },
    { includePeers: true },
  ])
    assert.equal(
      (await client.callTool({ name: "conversation_read", arguments: extra }))
        .isError,
      true,
    );
  assert.equal(f.audit.reads, before + 1); // includePeers reaches the store, which enforces the grant.
  await assert.rejects(
    child.session.submit([{ type: "text", text: "input", endpoint: "other" }]),
    (e) => e.outcome === "not_submitted",
  );
  assert.equal(
    (await child.rpc()).filter((r) => r.method === "turn/start").length,
    1,
  );
  const info = JSON.parse(
    await readFile(join(child.dir, ".joint-process.json"), "utf8"),
  );
  assert.equal(
    JSON.stringify([info.argv, info.config, await child.rpc()]).includes(
      child.token,
    ),
    false,
  );
});

test("JOINT actual minted capability expiry and revoke remain failed tools without duplicate turns", async (t) => {
  const f = await fixture(t);
  for (const mode of [
    "expiry",
    "revoke",
    "expiry-during-read",
    "revoke-during-read",
  ]) {
    const duringRead = mode.endsWith("during-read");
    const s = await f.open(
      f.child,
      { calls: [duringRead ? view() : get(f.own.messageId)] },
      { ttlMs: 10 },
    );
    const gate = duringRead ? f.pause() : null;
    const pending = duringRead ? submit(s) : null;
    if (gate)
      await Promise.race([
        gate.entered,
        pending.then(() => {
          throw Error("Read did not enter the service");
        }),
      ]);
    if (mode.startsWith("expiry")) f.advance(11);
    else f.service.revoke(s.token);
    gate?.release();
    const result = await (pending ?? submit(s));
    assert.equal(result.status, "completed");
    assert.equal(result.toolCalls[0].status, "failed");
    assert.equal(
      (await s.http()).filter(
        (r) => r.rpcMethod === "tools/call" && r.status === 401,
      ).length,
      1,
    );
    assert.equal(
      (await s.rpc()).filter((r) => r.method === "turn/start").length,
      1,
    );
    assert.equal(JSON.stringify(result).includes(s.token), false);
    assert.equal(
      (await s.results()).some((r) => r.bodies?.length),
      false,
    );
  }
});

test("JOINT both tools preserve 45k Chinese and exact 200000-byte bodies", async (t) => {
  const f = await fixture(t),
    s = await f.open();
  for (const body of ["界".repeat(45000), "界".repeat(66666) + "aa"]) {
    const m = f.append(body),
      row = f.store.message(f.child, m.messageId);
    await s.set({
      calls: [view({ after: row.seq - 1, limit: 1 }), get(m.messageId)],
    });
    const result = await submit(s);
    assert.equal(result.status, "completed", await diag(s, result));
    assert.ok(result.toolCalls.every((c) => c.status === "completed"));
    const reads = (await s.results()).slice(-2);
    for (const read of reads)
      assert.deepEqual(
        read.bodies.map((b) => [b.bytes, b.digest]),
        [[Buffer.byteLength(body), hash(body)]],
      );
    assert.equal(f.store.message(f.child, m.messageId).body, body);
  }
  assert.throws(() => f.append("x".repeat(200001)), TypeError);
  assert.equal(
    (await s.rpc()).filter((r) => r.method === "turn/start").length,
    2,
  );
});

test("JOINT over-HTTP response is a bounded tool failure and the next turn still succeeds", async (t) => {
  const f = await fixture(t),
    large = f.append('"'.repeat(200000)),
    s = await f.open(f.child, { calls: [get(large.messageId)] });
  const result = await submit(s);
  assert.equal(result.status, "completed");
  assert.equal(result.toolCalls[0].status, "failed");
  const response = (await s.http()).find((r) => r.rpcMethod === "tools/call");
  assert.equal(response.status, 413);
  assert.ok(response.bytes < 1024);
  await s.set({ calls: [get(f.own.messageId)] });
  assert.equal((await submit(s)).toolCalls[0].status, "completed");
  assert.equal(
    (await s.rpc()).filter((r) => r.method === "turn/start").length,
    2,
  );
  assert.equal(f.store.message(f.child, large.messageId).body.length, 200000);
});

test("JOINT near-limit legal HTTP response must fit provider item and terminal frames", async (t) => {
  const f = await fixture(t),
    m = f.nearLimit(),
    s = await f.open(f.child, { calls: [get(m.messageId)] });
  const result = await submit(s),
    responses = (await s.http()).filter((r) => r.rpcMethod === "tools/call");
  assert.equal(responses[0].status, 200);
  assert.ok(responses[0].bytes > MiB - 16 && responses[0].bytes <= MiB);
  assert.equal(result.status, "completed", await diag(s, result));
  assert.equal(result.toolCalls[0].status, "completed");
});

test("JOINT four medium SDK results survive full terminal aggregation", async (t) => {
  const f = await fixture(t),
    m = f.append("界".repeat(45000)),
    s = await f.open(f.child, {
      calls: [
        get(m.messageId),
        get(m.messageId),
        get(m.messageId),
        get(m.messageId),
      ],
    });
  const result = await submit(s);
  assert.equal((await s.results()).filter((r) => !r.isError).length, 4);
  assert.equal(result.status, "completed", await diag(s, result));
  assert.ok(
    (await s.frames()).find((r) => r.method === "turn/completed").bytes > MiB,
  );
});

test("JOINT four near-limit results plus max final and metadata have finite wire and idle rotation preflight", async (t) => {
  const f = await fixture(t),
    m = f.nearLimit(),
    s = await f.open(f.child, {
      calls: Array.from({ length: 4 }, () => get(m.messageId)),
      finalText: "\u0001".repeat(128 * 1024),
      itemIdBytes: 4096,
      escapeIds: true,
    });
  const result = await submit(s);
  assert.equal(result.status, "completed", await diag(s, result));
  assert.equal(result.toolCalls.length, 4);
  assert.ok(result.toolCalls.every((c) => c.status === "completed"));
  const responses = (await s.http()).filter(
    (r) => r.rpcMethod === "tools/call",
  );
  assert.equal(responses.length, 4);
  assert.ok(
    responses.every(
      (r) => r.status === 200 && r.bytes > MiB - 16 && r.bytes <= MiB,
    ),
  );
  assert.equal(Buffer.byteLength(result.text), 128 * 1024);
  const frames = await s.frames(),
    wire = frames.reduce((n, r) => n + r.bytes, 0),
    capacity = s.session.readCapacity();
  const full = frames.find((r) => r.method === "turn/completed");
  assert.ok(full.mcpBytes <= 4 * (MiB + 65536));
  assert.ok(full.otherBytes <= 2 * MiB);
  assert.ok(full.envelopeBytes <= 128 * 1024);
  assert.equal(
    full.bytes - 1,
    full.mcpBytes + full.otherBytes + full.envelopeBytes,
  );
  assert.ok(frames.every((r) => r.bytes - 1 <= 8 * MiB));
  assert.ok(wire < 16 * MiB);
  t.diagnostic(
    JSON.stringify({
      totalWire: wire,
      fullFrame: full.bytes,
      mcpItems: full.mcpBytes,
      otherItems: full.otherBytes,
      outerEnvelope: full.envelopeBytes,
      remainingWire: capacity.remainingBytes,
      turnReservation: capacity.turnReservationBytes,
    }),
  );
  assert.equal(capacity.usedBytes, wire);
  assert.equal(capacity.canSubmit, false);
  assert.ok(capacity.remainingBytes < capacity.turnReservationBytes);
  await assert.rejects(
    submit(s),
    (e) => e.code === "session_capacity" && e.outcome === "not_submitted",
  );
  assert.equal(
    (await s.rpc()).filter((r) => r.method === "turn/start").length,
    1,
  );
  await s.session.close();
  const info = JSON.parse(
    await readFile(join(s.dir, ".joint-process.json"), "utf8"),
  );
  assert.throws(() => process.kill(info.pid, 0), { code: "ESRCH" });
});

test("JOINT shutdown during a real service read cannot return successful tool data", async (t) => {
  const f = await fixture(t),
    s = await f.open(f.child, { calls: [view()] }),
    gate = f.pause();
  const pending = submit(s);
  await Promise.race([
    gate.entered,
    pending.then(() => {
      throw Error("Read did not enter the service");
    }),
  ]);
  await f.service.close();
  gate.release();
  const result = await pending;
  assert.ok(
    result.status === "outcome_unknown" ||
      result.toolCalls?.[0]?.status === "failed",
  );
  assert.equal(
    (await s.results()).some((r) => r.bodies?.length),
    false,
  );
  assert.equal(
    (await s.rpc()).filter((r) => r.method === "turn/start").length,
    1,
  );
});

test("JOINT fifth extreme result is a typed turn capacity outcome, not a replay or success", async (t) => {
  const f = await fixture(t),
    m = f.nearLimit(),
    s = await f.open(f.child, {
      calls: Array.from({ length: 5 }, () => get(m.messageId)),
    });
  const result = await submit(s);
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.code, "mcp_turn_capacity_exceeded");
  await assert.rejects(submit(s));
  assert.equal(
    (await s.rpc()).filter((r) => r.method === "turn/start").length,
    1,
  );
});

test("JOINT other resource extremes retain typed capacity instead of invalid protocol", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.open(f.child, { startupOversized: true }),
    (e) =>
      e.code === "frame_capacity_exceeded" && e.outcome === "not_submitted",
  );
  for (const [plan, code] of [
    [{ extraPlanBytes: [1100000, 1100000] }, "non_mcp_turn_capacity_exceeded"],
    [{ envelopePadding: true }, "turn_envelope_capacity_exceeded"],
    [{ oversizedFrame: true }, "frame_capacity_exceeded"],
    [{ turnWireFlood: true }, "turn_wire_capacity_exceeded"],
  ]) {
    const s = await f.open(f.child, plan),
      result = await submit(s);
    assert.equal(result.status, "outcome_unknown");
    assert.equal(result.code, code);
    await assert.rejects(submit(s), (e) => e.outcome === "not_submitted");
    assert.equal(
      (await s.rpc()).filter((r) => r.method === "turn/start").length,
      1,
    );
    await s.session.close();
  }
});
