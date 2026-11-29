// Long-turn reliability on the normal Claude route. The composition is
// src-direct createAtomicPlugin over the isolated Feishu stand-in and the
// loopback model (nothing reaches Feishu, a host or a live gateway). The
// facts pinned here:
//   1. the ingress callback settles on the route's durable receipt while the
//      model turn is still running — never fenced by the host's fixed
//      callback deadline — and the turn completes in the background;
//   2. what a crash orphaned as a receipt without a start resumes exactly
//      once on the next live transport, its redelivery deduped;
//   3. a committed source survives a reload as a duplicate (never re-run);
//   4. withdrawn and stranded receipts stay visible, never replayed;
//   5. several orphaned receipts resume in claim order, one receipt each.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createAtomicPlugin } from "../src/main.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import { CLAUDE_START_NOTICE_MAX_MS, startManagedClaudeRouting } from "../src/managed-claude-routing.mjs";
import { trailingStatusTag } from "../src/status-tag.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

// The wire element is the body, a blank line, and the trailing status tag:
// strip the tag, then demand exact equality with the body.
const bodyOf = (t) => {
  const tag = trailingStatusTag(t);
  return (tag === null ? t : t.slice(0, t.length - tag.length)).trim();
};

const executable = await (async () => {
  const run = promisify(execFile);
  for (const candidate of [
    process.env.CLAUDE_CODE_EXECUTABLE,
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter(Boolean)) {
    try {
      const binary = await realpath(candidate);
      const { stdout } = await run(binary, ["--version"], {
        env: { PATH: process.env.PATH },
        timeout: 20000,
      });
      if (stdout.trim().startsWith("2.1.81 ")) return binary;
    } catch {}
  }
  return null;
})();
const skip = executable ? false : "Claude Code 2.1.81 is not installed";

const target = { projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" };
const channel = "dm:FAKE-OWNER";
const approvalId =
  "claude-dm:" +
  createHash("sha256")
    .update(JSON.stringify(["claude-loopback", "p", channel, "FAKE-OWNER", "FAKE-APP"]))
    .digest("hex");
const otherApproval =
  "claude-dm:" +
  createHash("sha256")
    .update(JSON.stringify(["claude-loopback", "p", channel, "FAKE-OWNER", "ANOTHER-APP"]))
    .digest("hex");
const contract =
  "You answer the project owner's current Feishu message using only this conversation.";
const rawEventFor = (messageId, text) => ({
  event_id: "evt_" + messageId,
  sender: { sender_type: "user", sender_id: { open_id: "FAKE-OWNER" } },
  message: {
    message_id: messageId,
    chat_id: "oc_dm",
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text }),
  },
});
// The canonical event a claim carries: exactly what the route received, in
// the shape the route validates, so a resumed turn is the turn the owner
// sent — never a reconstruction.
const canonicalEventFor = (messageId, text) => ({
  eventId: "evt_" + messageId,
  messageId,
  chatId: "oc_dm",
  chatType: "p2p",
  actorId: "FAKE-OWNER",
  senderType: "user",
  source: "feishu",
  mentionedBot: false,
  mentions: [],
  messageType: "text",
  parts: [{ type: "text", text }],
  text,
});
const payloadFor = (messageId, text, approval = approvalId) =>
  JSON.stringify({ v: 1, approvalId: approval, event: canonicalEventFor(messageId, text) });

const cleanups = [];
let site;
after(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function harness() {
  if (site) return site;
  const base = await realpath(await mkdtemp(join(tmpdir(), "ws-long-turn-reliability-")));
  // The long model turn is om_ws1's request: it stays pending until
  // released; every other request answers at once. The pending request is
  // the turn that must not hold an ingress callback open.
  let modelRequests = 0,
    released = false,
    releaseFirst;
  const firstHeld = new Promise((r) => (releaseFirst = r));
  const model = await localModel((body) => {
    const wire = JSON.stringify(body.messages);
    // The session carries its history on every request: the word that matters
    // is the current message's, which arrives last on the wire.
    const word = [...wire.matchAll(/WORD-[0-9a-z]+/gi)].at(-1)?.[0] ?? "none";
    modelRequests++;
    if (!released && wire.includes("WORD-slow1"))
      return firstHeld.then(() => ({ type: "text", text: "late stored " + word }));
    return Promise.resolve({
      type: "text",
      text: (wire.includes("Return the remembered word") ? "recalled " : "stored ") + word,
    });
  });
  const outbound = [],
    gates = [],
    steps = [];
  const f = await fixture(null, {
    base,
    wsFixture(n) {
      return { gate: gates[n - 1].buffer, rawSteps: steps[n - 1] };
    },
    onRestClient(client) {
      client.im.message.create = async (request) => {
        outbound.push({ ...request, at: Date.now() });
        return { code: 0, data: { message_id: "om_out" + outbound.length } };
      };
    },
  });
  cleanups.push(async () => {
    await model.close();
    await rm(base, { recursive: true, force: true });
  });
  await f.seed();
  const replied = (text) =>
    outbound.some((o) => {
      try {
        return bodyOf(JSON.parse(o.data.content).text) === text;
      } catch {
        return false;
      }
    });
  const eventually = async (fn, label, timeout = 30000) => {
    const end = Date.now() + timeout;
    for (;;) {
      const result = await fn();
      if (result) return result;
      assert.ok(Date.now() < end, "waiting for " + label);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const hostHealth = () => f.hosts.at(-1)?.getHealthSnapshot?.() ?? null;
  const emit = (gate) => {
    Atomics.add(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  let claimClock = Date.now();
  const claimedAt = () => ++claimClock;
  const ledgerPath = join(f.domain.actualRoot, "managed-claude.sqlite");
  // The route-shaped ledger, even when this file's earlier tests never ran:
  // the schema (and its pending_event column) and the registered audience the
  // composition itself would have written before its first claim.
  const ensureLedger = () => {
    if (!existsSync(ledgerPath)) {
      const store = new ConversationStore(ledgerPath, { claudeRouting: true });
      try {
        store.registerAgent({ projectId: "p", agentId: "claude" });
        store.registerChannel({
          projectId: "p",
          channelId: channel,
          kind: "private",
          mainAgentId: "claude",
        });
      } finally {
        store.close();
      }
    }
  };
  const seedClaim = ({ messageId, text, approval = approvalId, withPending = true, at }) => {
    ensureLedger();
    const db = new DatabaseSync(ledgerPath, { timeout: 10000 });
    try {
      const columns = db
        .prepare("PRAGMA table_info(claude_dm_sources)")
        .all()
        .map((r) => r.name);
      const carries = withPending && columns.includes("pending_event");
      // The column is part of the behaviour under test; a schema without it
      // means the pre-seed carries no payload (the resume then strands).
      db.prepare(
        `INSERT INTO claude_dm_sources(project,channel,message_id,event_id,actor_id,claimed_at${carries ? ",pending_event" : ""})
         VALUES(?,?,?,?,?,?${carries ? ",?" : ""})`,
      ).run(
        "p",
        channel,
        messageId,
        "evt_" + messageId,
        "FAKE-OWNER",
        at,
        ...(carries ? [payloadFor(messageId, text, approval)] : []),
      );
      return { carries };
    } finally {
      db.close();
    }
  };
  const seedFence = (messageId, reason) => {
    ensureLedger();
    const db = new DatabaseSync(ledgerPath, { timeout: 10000 });
    try {
      db.prepare(
        "INSERT OR IGNORE INTO claude_fenced_sources(project,channel,message_id,event_id,reason,fenced_at) VALUES(?,?,?,?,?,?)",
      ).run("p", channel, messageId, "evt_" + messageId, reason, claimedAt());
    } finally {
      db.close();
    }
  };
  const ledger = async () => {
    if (!existsSync(ledgerPath)) return { claims: [], fenced: [], deliveries: [] };
    const db = new DatabaseSync(ledgerPath, { readOnly: true });
    const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
    try {
      return {
        claims: rows("SELECT message_id FROM claude_dm_sources ORDER BY claimed_at"),
        fenced: rows("SELECT message_id, reason FROM claude_fenced_sources ORDER BY fenced_at"),
        deliveries: rows(
          `SELECT y.state, y.external_message_id AS externalId FROM managed_deliveries y
           JOIN managed_outbox o ON y.outbox_id=o.id ORDER BY o.seq`,
        ),
      };
    } finally {
      db.close();
    }
  };
  const activate = async (pSteps) => {
    gates.push(new Int32Array(new SharedArrayBuffer(64)));
    steps.push(pSteps);
    const before = f.callbacks.length;
    const plugin = createAtomicPlugin(
      f.host,
      {
        ...f.config,
        assertOwnerPilotSiteCurrent() {},
        ownerPilotStartupInputs: {
          sourceCommit: launch.buildSourceCommit,
          stableAdministratorInputs: true,
          independentConfigServer: "absent",
        },
        managedClaudeRouting: {
          projects: [target],
          profile: {
            id: "claude-loopback",
            provider: "claude",
            mode: "fixture",
            executable,
            model: "claude-sonnet-4-6",
            contractVersion: "claude-dm-v1",
            contract,
            endpoint: model.endpoint,
          },
        },
      },
      {
        native: null,
        orca: {
          async workspaces() {
            return [];
          },
          async send() {
            return { status: "input_accepted" };
          },
        },
      },
    );
    f.handle = plugin;
    const instance = plugin.ready ? await plugin.ready : plugin;
    await instance.recovery;
    await eventually(() => f.callbacks.length >= before + 1, "connection", 20000);
    return { plugin, instance, gate: gates[gates.length - 1] };
  };
  const diagnostics = () =>
    JSON.stringify(
      (f.handle?.store?.snapshot()?.projects ?? []).map((p) => ({
        connectionStatus: p.connectionStatus,
        lastError: p.lastError,
        componentHealth: p.componentHealth,
      })),
    );
  site = {
    rawEventFor,
    replied,
    eventually,
    hostHealth,
    emit,
    claimedAt,
    seedClaim,
    seedFence,
    ledger,
    activate,
    diagnostics,
    get outbound() {
      return outbound;
    },
    get modelRequests() {
      return modelRequests;
    },
    get released() {
      return released;
    },
    releaseFirst() {
      released = true;
      releaseFirst();
    },
  };
  return site;
}

// A direct route composition for the withdrawal and queueing semantics: the
// real route, ledger, executor and Claude Code CLI against the loopback
// model, the Core snapshot a stand-in — nothing reaches Feishu, a host or a
// live gateway. The model mode switches at run time: "normal" answers at
// once, "held" holds every request until release(), "hung" never answers.
async function routeHarness({ turnTimeoutMs } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ws-long-turn-route-")));
  const workspace = join(dir, "private");
  await mkdir(workspace, { recursive: true });
  const file = join(dir, "managed-claude.sqlite");
  const mode = { model: "normal" };
  const outbound = [];
  let modelRequests = 0;
  const model = await localModel((body) => {
    const word = [...JSON.stringify(body.messages).matchAll(/WORD-[0-9a-z]+/gi)].at(-1)?.[0] ?? "none";
    modelRequests++;
    if (mode.model === "hung") return new Promise(() => {});
    return Promise.resolve({ type: "text", text: "stored " + word });
  });
  const snapshot = {
    projects: [
      {
        id: "p",
        status: "active",
        ownerId: "FAKE-OWNER",
        appId: "FAKE-APP",
        brand: "feishu",
        workspacePath: workspace,
      },
    ],
  };
  const core = {
    snapshot: () => snapshot,
    subscribeCommitted: () => () => {},
  };
  const services = [];
  const transport = {
    appId: "FAKE-APP",
    check() {},
    async sendText(input) {
      outbound.push({ text: input.text, at: Date.now() });
      return { messageId: "om_out" + outbound.length };
    },
  };
  const event = (messageId, text) =>
    parseFeishuInbound(
      {
        event_id: "evt_" + messageId,
        app_id: "FAKE-APP",
        sender: { sender_type: "user", sender_id: { open_id: "FAKE-OWNER" } },
        message: {
          message_id: messageId,
          chat_id: "oc_dm",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text }),
        },
      },
      "FAKE-BOT",
    );
  const eventually = async (probe, what, timeout = 30000) => {
    const until = Date.now() + timeout;
    for (;;) {
      const value = await probe();
      if (value) return value;
      assert.ok(Date.now() < until, "waiting for " + what);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const rows = (sql) => {
    if (!existsSync(file)) return [];
    const db = new DatabaseSync(file, { readOnly: true, timeout: 10000 });
    try {
      return db.prepare(sql).all().map((r) => ({ ...r }));
    } finally {
      db.close();
    }
  };
  const services_ = {
    dir,
    file,
    mode,
    outbound,
    transport,
    event,
    eventually,
    start: async (overrides = {}) => {
      const timeout = overrides.turnTimeoutMs === undefined ? turnTimeoutMs : overrides.turnTimeoutMs;
      const service = await startManagedClaudeRouting({
        file,
        core,
        projects: [{ projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" }],
        profile: {
          id: "claude-loopback",
          provider: "claude",
          mode: "fixture",
          executable,
          model: "claude-sonnet-4-6",
          contractVersion: "claude-dm-v1",
          contract,
          endpoint: model.endpoint,
        },
        ...(timeout ? { turnTimeoutMs: timeout } : {}),
        // The start notice is exercised by the routing-entry tests; these
        // long-turn timelines hold turns past the 15 s default, so the
        // harness keeps the notice non-triggering.
        startNoticeMs: CLAUDE_START_NOTICE_MAX_MS,
      });
      services.push(service);
      return service;
    },
    receive: (service, messageId, text) => service.receive("p", event(messageId, text), transport),
    outboundText: () => outbound.map((o) => o.text).join("\n"),
    dispatch: (messageId) =>
      rows("SELECT source_key, code, launch, session FROM managed_dispatches WHERE source_key = '" + messageId + "'").at(0),
    fencedRows: () => rows("SELECT message_id, reason FROM claude_fenced_sources ORDER BY fenced_at"),
    dispatches: () => rows("SELECT source_key, code, launch, session FROM managed_dispatches ORDER BY rowid"),
    turns: () =>
      rows(
        "SELECT d.source_key, t.status, t.uncertain_reason FROM managed_turns t LEFT JOIN managed_dispatches d ON d.task=t.task AND d.message=t.message ORDER BY t.id",
      ),
    closeAll: async () => {
      let failure;
      for (const service of services.splice(0)) {
        try {
          await service.close();
        } catch (error) {
          failure ??= error;
        }
      }
      await model.close();
      await rm(dir, { recursive: true, force: true });
      if (failure) throw failure;
    },
    get modelRequests() {
      return modelRequests;
    },
  };
  return services_;
}

test("the ingress callback settles on the durable receipt while the model turn is still running, the turn completes in the background, and the next source is served on the same transport", { timeout: 300000 }, async (t) => {
  if (skip) return t.skip(skip);
  const h = await harness();
  const a = await h.activate([
    h.rawEventFor("om_ws1", "Remember WORD-slow1. Reply OK."),
    h.rawEventFor("om_ws2", "another source on the same transport"),
  ]);
  try {
    const before = { requests: h.modelRequests, outbound: h.outbound.length };
    h.emit(a.gate); // step 1: om_ws1, its model reply held
    await h.eventually(() => Atomics.load(a.gate, 4) >= 1, "early ack within 15 s", 15000);
    // The ack settles while the turn is still running: the model request is
    // in flight and held — it arrived after the durable receipt, never
    // behind the callback.
    await h.eventually(
      () => h.modelRequests >= before.requests + 1,
      "the model request arrives and is held",
      30000,
    );
    assert.equal(h.released, false, "the model reply is still pending at the ack");
    assert.equal(h.hostHealth()?.faultCode ?? null, null, "the host never fenced the callback");
    h.releaseFirst();
    await h.eventually(
      () => h.replied("late stored WORD-slow1"),
      "the held reply leaves after the model completes",
      120000,
    );
    h.emit(a.gate); // step 2: om_ws2 on the same transport
    await h.eventually(
      () => h.outbound.length >= before.outbound + 2,
      "the second source is served on the same transport",
      120000,
    );
    assert.equal(h.hostHealth()?.faultCode ?? null, null, "still never fenced");
    const l = await h.ledger();
    assert.equal(l.claims.length, 2, "both sources claimed");
    assert.deepEqual(
      l.deliveries.slice(-2).map((d) => d.state),
      ["sent", "sent"],
      "both replies carry a durable receipt",
    );
  } finally {
    await a.plugin.close();
  }
});

test("what a crash orphaned as a receipt without a start resumes exactly once on the next live transport, its redelivery deduped, the body never in diagnostics", { timeout: 300000 }, async (t) => {
  if (skip) return t.skip(skip);
  const h = await harness();
  h.seedClaim({ messageId: "om_crash1", text: "Rescue WORD-crash1", at: h.claimedAt() });
  const before = { requests: h.modelRequests, outbound: h.outbound.length };
  const a = await h.activate([h.rawEventFor("om_crash1", "Rescue WORD-crash1")]);
  try {
    await h.eventually(
      () => h.outbound.length >= before.outbound + 1,
      "the orphaned source is served by the fresh transport",
      120000,
    );
    assert.equal(h.modelRequests, before.requests + 1, "exactly one model request served it");
    h.emit(a.gate); // Feishu-style redelivery of om_crash1
    await h.eventually(
      () => Atomics.load(a.gate, 4) >= 1,
      "the redelivery is acknowledged",
      30000,
    );
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal(
      h.modelRequests,
      before.requests + 1,
      "the redelivery is a duplicate, never a second model request",
    );
    assert.ok(
      !h.diagnostics().includes("Rescue WORD-crash1"),
      "the source body never enters diagnostics",
    );
    const l = await h.ledger();
    assert.ok(
      l.deliveries.filter((d) => d.state === "sent").length >= before.outbound + 1,
      "the resumed reply carries its durable receipt",
    );
  } finally {
    await a.plugin.close();
  }
});

test("a committed source survives a reload as a duplicate: no re-dispatch, no second model request", { timeout: 300000 }, async (t) => {
  if (skip) return t.skip(skip);
  const h = await harness();
  const before = { requests: h.modelRequests, outbound: h.outbound.length };
  const a = await h.activate([
    h.rawEventFor("om_ws1", "Remember WORD-slow1. Reply OK."), // completed earlier
  ]);
  try {
    h.emit(a.gate);
    await h.eventually(
      () => Atomics.load(a.gate, 4) >= 1,
      "the redelivery is acknowledged",
      30000,
    );
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal(h.modelRequests, before.requests, "no model request again");
    assert.equal(h.outbound.length, before.outbound, "no reply again");
  } finally {
    await a.plugin.close();
  }
});

test("a withdrawn source and a stranded payload stay visible without being replayed", { timeout: 300000 }, async (t) => {
  if (skip) return t.skip(skip);
  const h = await harness();
  h.seedClaim({ messageId: "om_gone1", text: "Gone WORD-gone1", at: h.claimedAt() });
  h.seedFence("om_gone1", "withdrawn_before_turn");
  h.seedClaim({
    messageId: "om_strand1",
    text: "Stranded WORD-strand1",
    approval: otherApproval,
    at: h.claimedAt(),
  });
  const before = { requests: h.modelRequests, outbound: h.outbound.length };
  const a = await h.activate([
    h.rawEventFor("om_strand1", "Stranded WORD-strand1"), // redelivery of the stranded source
  ]);
  try {
    h.emit(a.gate);
    await h.eventually(
      () => Atomics.load(a.gate, 4) >= 1,
      "the stranded redelivery is acknowledged",
      30000,
    );
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal(h.modelRequests, before.requests, "neither orphan served");
    assert.equal(h.outbound.length, before.outbound, "nothing replayed");
    const l = await h.ledger();
    assert.ok(
      l.fenced.some((r) => r.message_id === "om_gone1" && r.reason === "withdrawn_before_turn"),
      "the withdrawn source stays visibly fenced",
    );
    assert.ok(
      l.claims.some((r) => r.message_id === "om_strand1"),
      "the stranded source stays visibly claimed",
    );
    assert.ok(
      !l.fenced.some((r) => r.message_id === "om_strand1"),
      "a stranded payload is never fenced as served",
    );
  } finally {
    await a.plugin.close();
  }
});

test("two orphaned receipts resume in claim order, one receipt each, and a later connect never duplicates them", { timeout: 300000 }, async (t) => {
  if (skip) return t.skip(skip);
  const h = await harness();
  h.seedClaim({ messageId: "om_ord1", text: "First WORD-ord1", at: h.claimedAt() });
  h.seedClaim({ messageId: "om_ord2", text: "Second WORD-ord2", at: h.claimedAt() });
  const before = { requests: h.modelRequests, outbound: h.outbound.length };
  const a = await h.activate([]);
  try {
    await h.eventually(
      () => h.replied("stored WORD-ord1") && h.replied("stored WORD-ord2"),
      "both orphans served",
      120000,
    );
    const order = h.outbound.map((o) => JSON.parse(o.data.content).text);
    assert.ok(
      // Exact body equality (tag stripped): the ordered pair of wire elements
      // is ord1's body then ord2's body, nothing loosely containing them.
      order.findIndex((t) => bodyOf(t) === "stored WORD-ord1") <
        order.findIndex((t) => bodyOf(t) === "stored WORD-ord2"),
      "claim order kept: " + JSON.stringify(order),
    );
    assert.equal(h.modelRequests, before.requests + 2, "one model request each");
    const mid = await h.ledger();
    assert.deepEqual(
      mid.deliveries.slice(before.outbound).map((d) => d.state),
      ["sent", "sent"],
      "one durable receipt each",
    );
  } finally {
    await a.plugin.close();
  }
  // A second connect: both are provably started now; nothing re-serves.
  const b = await h.activate([]);
  try {
    const stable = { requests: h.modelRequests, outbound: h.outbound.length };
    await new Promise((r) => setTimeout(r, 5000));
    assert.equal(h.modelRequests, stable.requests, "no model request on the second connect");
    assert.equal(h.outbound.length, stable.outbound, "no reply on the second connect");
  } finally {
    await b.plugin.close();
  }
});

// A withdrawal whose drain will not confirm is refused — but its stop has
// already run: the in-flight turn is cut off (its reply lost, uncertain in
// the ledger) and the source queued right behind it was refused by the
// session the cut left blocked, before any launch. The refusal and the
// route's own status must name what THIS stop lost — its own cut turns and
// what became of the sources after it (refused before start, withdrawal-
// marked never served, or served through anyway), never an earlier stop's
// or timeout's accounting — so the operator reconciles from facts, not from
// absence.
test("a withdrawal refused after both bounds carries the stop's dispositions — the cut turn, the source refused by the blocked session, nothing marked, nothing drained — and status names the same while the route serves on", { timeout: 300000 }, async (t) => {
  if (skip) return t.skip(skip);
  const h = await routeHarness();
  try {
    h.mode.model = "hung"; // every turn hangs: only the stop can end one
    const service = await h.start();
    assert.deepEqual(await h.receive(service, "om_r1", "Remember WORD-r1. Reply OK."), {
      status: "received",
    });
    await h.eventually(() => h.modelRequests >= 1, "the first turn hung on the model", 30000);
    // Three more sources queue behind the hung turn: the first is refused by
    // the session the stop leaves blocked, the second opens a new hung turn
    // that keeps the chain busy past the bound, the third stays queued.
    for (const id of ["om_r2", "om_r3", "om_r4"])
      assert.deepEqual(
        await h.receive(service, id, "Remember WORD-" + id.slice(3) + ". Reply OK."),
        { status: "received" },
      );
    const refusal = await service.withdraw("p").then(
      () => null,
      (error) => error,
    );
    assert.equal(refusal?.code, "claude_handover_turn_in_flight");
    assert.equal(refusal.interrupted, 1, "the hung turn the stop cut off");
    assert.equal(refusal.refused, 1, "the source the blocked session refused before any launch");
    assert.equal(refusal.neverServed, 0, "a refused withdrawal marks nothing");
    assert.equal(refusal.drained, 0, "nothing was served through: the model hung");
    const during = service.status("p");
    assert.equal(during.status, "active", "a refused withdrawal leaves the route serving");
    assert.equal(during.interrupted, 1);
    assert.equal(during.refused, 1);
    assert.equal(during.neverServed, 0);
    assert.equal(during.drained, 0);
    // Of the claimed-never-started, only the still-queued source (om_r4, no
    // dispatch row yet) is resumable. om_r2 was refused session_conflict by
    // the blocked session before any launch — in the withdrawal's own lane —
    // and is never resumable: a dispatch refusal is a settled answer, in this
    // lane too, whatever the fence scoping.
    assert.deepEqual(during.resumable, 1, "only the queued source is resumable; the session_conflict-refused one is not");
    // The ledger agrees with the counts, claim by claim.
    assert.equal(h.turns().filter((x) => x.status === "uncertain").length, 1, "one cut turn");
    assert.deepEqual(
      h.dispatches().filter((d) => d.code === "session_conflict").map((d) => d.source_key),
      ["om_r2"],
    );
  } finally {
    await h.closeAll();
  }
});

// The source arriving right behind a timed-out turn is refused by the session
// the timeout left blocked — before any launch, never started, and, because
// the durable claim plus the executor's dedup make every later attempt a
// duplicate, never servable again on this binding. It must not be counted
// resumable (resume() is a no-op for it): the route fences it with the
// refusal's own code at its turn's own settlement — durable, visible,
// never replayed — and serves on with the source after the next.
test("the source behind a timed-out turn is refused by the blocked session and fenced with that refusal — not resumable, resume a no-op — and the route serves on with the source after it", { timeout: 180000 }, async (t) => {
  if (skip) return t.skip(skip);
  const h = await routeHarness({ turnTimeoutMs: 3000 });
  try {
    h.mode.model = "hung";
    const service = await h.start();
    assert.deepEqual(await h.receive(service, "om_s1", "Remember WORD-s1. Reply OK."), {
      status: "received",
    });
    await h.eventually(
      () => Boolean(h.dispatch("om_s1")?.code),
      "the timed-out turn's dispatch", 60000);
    h.mode.model = "normal"; // the model is back
    assert.deepEqual(await h.receive(service, "om_s2", "Remember WORD-s2. Reply OK."), {
      status: "received",
    });
    await h.eventually(
      () => h.dispatch("om_s2")?.code === "session_conflict",
      "the source behind the timed-out turn is refused before any launch", 60000);
    assert.equal(h.dispatch("om_s2")?.launch, null);
    const during = service.status("p");
    assert.equal(during.resumable, 0, "a dispatch-refused source is never resumable");
    // No withdrawal has ever run on this route: the stop-scoped dispositions
    // read zero — the timeout's cut and the refusal belong to no stop. The
    // refusal itself stays visible for its lifetime: refusedBeforeStart is
    // the ledger's count, so it survives this route and every restart.
    assert.deepEqual(
      { interrupted: during.interrupted, refused: during.refused, neverServed: during.neverServed, drained: during.drained },
      { interrupted: 0, refused: 0, neverServed: 0, drained: 0 },
      "without a withdrawal the four dispositions are zero",
    );
    assert.equal(during.refusedBeforeStart, 1, "the fenced refusal stays visible as the lifetime count");
    assert.deepEqual(
      h.fencedRows(),
      [{ message_id: "om_s2", reason: "session_conflict" }],
      "fenced with the refusal's own code",
    );
    // A resume on a live transport is a no-op for it: the dedup stands.
    service.resume("p", h.transport);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(h.modelRequests, 1, "no model request ever went to the refused source");
    // No reply ever went out; what replaces the old silence is the two
    // failure notices the route now owes: the timed-out turn's and the
    // refused source's own session-conflict notice.
    assert.deepEqual(
      h.outboundText(),
      "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。\n" +
        "【阻塞】这条消息没有执行：上一轮对话尚未结束。请稍后重新发送。",
    );
    // The route serves on: the source after the next opens a fresh session.
    assert.deepEqual(await h.receive(service, "om_s3", "Remember WORD-s3. Reply OK."), {
      status: "received",
    });
    await h.eventually(
      () => h.outboundText().includes("stored WORD-s3"),
      "the route serves on with the source after it", 60000);
    assert.equal(h.modelRequests, 2, "one request for the timed-out turn, one for the served one");
  } finally {
    await h.closeAll();
  }
});

// The dispositions name THIS stop's own work, not the project's lifetime: a
// turn an earlier route's own timeout cut, and a turn served through before
// the withdrawal ever began, are not the stop's doing. Only the turn this
// stop cut counts interrupted, only the sources refused after it count
// refused, only the turns completed after it count drained — and a route
// that never withdrew names zeros.
test("a refused withdrawal's dispositions narrow to its own stop: an earlier timed-out turn and an earlier served turn are not its doing — the refusal and status name only the turn this stop cut", { timeout: 300000 }, async (t) => {
  if (skip) return t.skip(skip);
  const h = await routeHarness({ turnTimeoutMs: 3000 });
  try {
    h.mode.model = "hung";
    const first = await h.start();
    // A turn the route's own timeout cuts — never a withdrawal's stop. The
    // source right behind it is refused by the blocked session (fenced with
    // that code), and the one after the next is served through: all before
    // any withdrawal began.
    await h.receive(first, "om_d1", "Remember WORD-d1. Reply OK.");
    await h.eventually(() => Boolean(h.dispatch("om_d1")?.code), "d1 timed out", 60000);
    h.mode.model = "normal";
    await h.receive(first, "om_d2", "Remember WORD-d2. Reply OK.");
    await h.eventually(() => h.dispatch("om_d2")?.code === "session_conflict", "d2 refused by the blocked session", 60000);
    await h.receive(first, "om_d3", "Remember WORD-d3. Reply OK.");
    await h.eventually(
      () => h.outboundText().includes("stored WORD-d3") &&
        h.turns().find((x) => x.source_key === "om_d3")?.status === "completed",
      "d3 served and settled", 60000);
    await first.close();
    // A fresh route over the same ledger, no turn timeout: d4's turn hangs
    // for this withdrawal's stop to cut; d5 queues behind it (refused by the
    // session the cut leaves blocked) and d6 opens a fresh hung turn that
    // keeps the chain busy past the bound.
    h.mode.model = "hung";
    const service = await h.start({ turnTimeoutMs: null });
    for (const id of ["om_d4", "om_d5", "om_d6"])
      await h.receive(service, id, "Remember WORD-" + id.slice(3) + ". Reply OK.");
    await h.eventually(() => h.modelRequests >= 3, "d4's turn hung on the model", 30000);
    const refusal = await service.withdraw("p").then(
      () => null,
      (error) => error,
    );
    assert.equal(refusal?.code, "claude_handover_turn_in_flight");
    assert.deepEqual(
      { interrupted: refusal.interrupted, refused: refusal.refused, neverServed: refusal.neverServed, drained: refusal.drained },
      { interrupted: 1, refused: 1, neverServed: 0, drained: 0 },
      "the refusal names only this stop's cut and refusal, not the earlier timeout, fenced source or served turn",
    );
    const during = service.status("p");
    assert.deepEqual(
      { interrupted: during.interrupted, refused: during.refused, neverServed: during.neverServed, drained: during.drained },
      { interrupted: 1, refused: 1, neverServed: 0, drained: 0 },
      "status names the same",
    );
  } finally {
    await h.closeAll();
  }
});

// A source refused behind a refused withdrawal — the withdrawing lane keeps
// the ordinary session_conflict fence out — survives the route's restart as
// an unmarked, unfenced claim with a session_conflict dispatch, and after
// the stop-scoped narrowing it belongs to no field of a fresh binding's
// four. refusedBeforeStart is the ruled lifetime read-only field: the
// ledger's count of sources refused before any launch by either lane, so it
// names the refusal where the stop-scoped fields read zero, across the
// restart, while resume serves nothing and nothing is fenced.
test("the source refused behind a refused withdrawal is still visible after the route's restart — refusedBeforeStart, the ledger's lifetime count, names it where the four stop-scoped fields read zero", { timeout: 300000 }, async (t) => {
  if (skip) return t.skip(skip);
  const h = await routeHarness();
  try {
    h.mode.model = "hung";
    const first = await h.start();
    await h.receive(first, "om_v1", "Remember WORD-v1. Reply OK.");
    await h.eventually(() => h.modelRequests >= 1, "v1's turn hung on the model", 30000);
    await h.receive(first, "om_v2", "Remember WORD-v2. Reply OK.");
    await h.receive(first, "om_v3", "Remember WORD-v3. Reply OK.");
    const refusal = await first.withdraw("p").then(() => null, (error) => error);
    assert.equal(refusal?.code, "claude_handover_turn_in_flight");
    assert.deepEqual(
      { interrupted: refusal.interrupted, refused: refusal.refused, neverServed: refusal.neverServed, drained: refusal.drained },
      { interrupted: 1, refused: 1, neverServed: 0, drained: 0 },
    );
    const during = first.status("p");
    assert.equal(during.refusedBeforeStart, 1, "the lane's refusal is visible while the binding lives");
    assert.deepEqual(
      { interrupted: during.interrupted, refused: during.refused, neverServed: during.neverServed, drained: during.drained },
      { interrupted: 1, refused: 1, neverServed: 0, drained: 0 },
    );
    await first.close();
    // A fresh binding over the same ledger: the four stop-scoped fields have
    // no stop of their own to name, and refusedBeforeStart is what still
    // names the refused source.
    const service = await h.start();
    const reopened = service.status("p");
    assert.equal(reopened.refusedBeforeStart, 1, "the refusal stays visible across the restart");
    assert.deepEqual(
      { interrupted: reopened.interrupted, refused: reopened.refused, neverServed: reopened.neverServed, drained: reopened.drained },
      { interrupted: 0, refused: 0, neverServed: 0, drained: 0 },
      "the fresh binding has no stop of its own",
    );
    assert.equal(reopened.fenced, 0, "the withdrawing lane fenced nothing");
    assert.equal(reopened.resumable, 0);
    assert.equal(reopened.stranded, 0);
    // Resume serves nothing: the dispatch refusal is the settled answer.
    service.resume("p", h.transport);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(
      h.modelRequests,
      2,
      "one request for the cut turn, one for the fresh hung turn the grace opened — none ever for the refused source",
    );
    // No reply ever went out; the two notices the route now owes replace the
    // old silence: the cut turn's and the refused source's session-conflict.
    assert.deepEqual(
      h.outboundText(),
      "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。\n" +
        "【阻塞】这条消息没有执行：上一轮对话尚未结束。请稍后重新发送。",
    );
    assert.deepEqual(
      h.dispatches().filter((d) => d.source_key === "om_v2").map((d) => [d.code, d.launch, d.session]),
      [["session_conflict", null, null]],
      "the ledger still holds the refusal",
    );
  } finally {
    await h.closeAll();
  }
});

// refusedBeforeStart counts both refusal lanes for their lifetime, and the
// two lanes leave it differently: the timeout lane's fenced session_conflict
// rows stay counted through a successful withdrawal (the withdrawal's
// never-started read runs unfenced claims only, so a fence is never
// re-marked), while the withdrawing lane's still-unmarked claim is marked
// withdrawn_before_turn by that withdrawal — neverServed taking it over and
// the count following it down.
test("refusedBeforeStart counts both refusal lanes: the timeout lane's fences stay through a successful withdrawal while its lane's source moves to neverServed", { timeout: 300000 }, async (t) => {
  if (skip) return t.skip(skip);
  const h = await routeHarness({ turnTimeoutMs: 3000 });
  try {
    // The timeout lane: two timed-out turns, each leaving the next source
    // refused and fenced session_conflict, the one after the next served.
    h.mode.model = "hung";
    const first = await h.start();
    await h.receive(first, "om_b1", "Remember WORD-b1. Reply OK.");
    await h.eventually(() => Boolean(h.dispatch("om_b1")?.code), "b1 timed out", 60000);
    h.mode.model = "normal";
    await h.receive(first, "om_b2", "Remember WORD-b2. Reply OK.");
    await h.eventually(() => h.dispatch("om_b2")?.code === "session_conflict", "b2 refused", 60000);
    await h.receive(first, "om_b3", "Remember WORD-b3. Reply OK.");
    await h.eventually(() => h.outboundText().includes("stored WORD-b3"), "b3 served", 60000);
    h.mode.model = "hung";
    await h.receive(first, "om_b4", "Remember WORD-b4. Reply OK.");
    await h.eventually(() => Boolean(h.dispatch("om_b4")?.code), "b4 timed out", 60000);
    h.mode.model = "normal";
    await h.receive(first, "om_b5", "Remember WORD-b5. Reply OK.");
    await h.eventually(() => h.dispatch("om_b5")?.code === "session_conflict", "b5 refused", 60000);
    await h.receive(first, "om_b6", "Remember WORD-b6. Reply OK.");
    await h.eventually(() => h.outboundText().includes("stored WORD-b6"), "b6 served", 60000);
    const lane = first.status("p");
    assert.equal(lane.refusedBeforeStart, 2, "the timeout lane's two fenced refusals, counted for their lifetime");
    assert.deepEqual(
      { interrupted: lane.interrupted, refused: lane.refused, neverServed: lane.neverServed, drained: lane.drained },
      { interrupted: 0, refused: 0, neverServed: 0, drained: 0 },
      "no withdrawal has ever run: the four stop-scoped fields read zero",
    );
    assert.deepEqual(h.fencedRows(), [
      { message_id: "om_b2", reason: "session_conflict" },
      { message_id: "om_b5", reason: "session_conflict" },
    ]);
    await first.close();
    // The withdrawing lane: a hung turn for the stop to cut, a source queued
    // behind it refused unfenced (the withdrawing lane keeps the ordinary
    // fence out), a third opening a fresh hung turn past the bound.
    h.mode.model = "hung";
    const second = await h.start({ turnTimeoutMs: null });
    await h.receive(second, "om_w1", "Remember WORD-w1. Reply OK.");
    await h.eventually(() => h.modelRequests >= 5, "w1's turn hung on the model", 30000);
    await h.receive(second, "om_w2", "Remember WORD-w2. Reply OK.");
    await h.receive(second, "om_w3", "Remember WORD-w3. Reply OK.");
    const refusal = await second.withdraw("p").then(() => null, (error) => error);
    assert.equal(refusal?.code, "claude_handover_turn_in_flight");
    await h.eventually(() => h.modelRequests >= 6, "w3 opened a fresh hung turn during the grace", 30000);
    assert.deepEqual(
      { interrupted: refusal.interrupted, refused: refusal.refused, neverServed: refusal.neverServed, drained: refusal.drained },
      { interrupted: 1, refused: 1, neverServed: 0, drained: 0 },
      "the refusal names only this stop's cut and refusal",
    );
    const during = second.status("p");
    assert.equal(during.refusedBeforeStart, 3, "both lanes now: two fences plus the unfenced claim behind the stop");
    assert.deepEqual(
      { interrupted: during.interrupted, refused: during.refused, neverServed: during.neverServed, drained: during.drained },
      { interrupted: 1, refused: 1, neverServed: 0, drained: 0 },
    );
    assert.equal(h.fencedRows().length, 2, "the withdrawing lane fenced nothing");
    await second.close();
    // A successful withdrawal on a fresh binding: the lane's claim is marked
    // withdrawn_before_turn (neverServed takes it over), the timeout lane's
    // fences are never re-marked. The settlement accounts every turn no
    // withdrawal had settled — both timed-out turns and both cuts.
    const third = await h.start({ turnTimeoutMs: null });
    const result = await third.withdraw("p");
    assert.deepEqual(result, { abandoned: 4, neverServed: 1 });
    const after = third.status("p");
    assert.equal(after.refusedBeforeStart, 2, "the marked claim left the count; the two fences stay");
    assert.deepEqual(
      { interrupted: after.interrupted, refused: after.refused, neverServed: after.neverServed, drained: after.drained },
      { interrupted: 0, refused: 0, neverServed: 1, drained: 0 },
    );
    assert.deepEqual(h.fencedRows(), [
      { message_id: "om_b2", reason: "session_conflict" },
      { message_id: "om_b5", reason: "session_conflict" },
      { message_id: "om_w2", reason: "withdrawn_before_turn" },
    ]);
  } finally {
    await h.closeAll();
  }
});
