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
import { ConversationStore } from "../src/conversation-store.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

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
        return JSON.parse(o.data.content).text === text;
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
      order.indexOf("stored WORD-ord1") < order.indexOf("stored WORD-ord2"),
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
