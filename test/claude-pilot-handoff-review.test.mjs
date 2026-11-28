// Independent re-verification of the owner-pilot handoff at the route level
// (implementer commits 326ffb9 → 912b94f → 19eef41): the anchor project enters
// the Claude private-chat route only through the persistent handover record Core
// validates, only while every pilot activation of the project is formally
// closed, with the audience derived from the anchor, and never for pilot
// commands, sources sealed before the handover or sources without a timely
// creation time. Real route, ledger, executor and Claude Code CLI against the
// loopback model; the Core snapshot is a stand-in shaped like Core's read-only
// record, and the decision is appended by the same trusted helper the normal
// Main uses. Nothing reaches the live gateway, Feishu or production.
//
// A/B contract: a FACT pins the behaviour of the reviewed revision; a desired
// test (todo) states the expectation and must pass once the todo flag is
// removed.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import {
  ownerPilotApprovalId,
  ownerRenewalApprovalId,
  ownerSuccessorApprovalId,
  retiredR8Route,
} from "../src/managed-owner-pilot-contract.mjs";
import {
  decideOwnerPilotHandover,
  ownerPilotHandoverProof,
  withdrawOwnerPilotHandover,
} from "../src/managed-owner-pilot-handover.mjs";
import { startManagedClaudeRouting } from "../src/managed-claude-routing.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";

// The tree under test: d2ecae2 certifies the ledger's identity inside the
// ledger and takes the createLedger option; the Claude lineage (… 86f615a,
// 6f68d71) has neither.
const CERT = typeof ConversationStore.prototype.certifyClaudeLedgerIdentity === "function";
// aa9b110: the trusted withdrawal waits (bounded) for an in-flight turn, stops
// the sessions keeping the enrollment, settles from the ledger what never
// completed or was provably never sent, and refuses before anything changes
// when a reply's send ended unknown. H3's answer and H5 branch on this.
const SETTLE = /export function settleWithdrawnClaudeTurns/.test(
  readFileSync(new URL("../src/managed-claude-routing.mjs", import.meta.url), "utf8"),
);
// 33bbd2e (③c): at a withdrawal, every source the route claimed that the
// ledger proves never started (no dispatch row, or a dispatch refused before
// any launch or session, and no turn) is marked never served — its own durable
// record (claude_fenced_sources, reason withdrawn_before_turn) and its own
// count; the claim stands, so the source stays deduped and off the ordinary
// path. The withdrawal's result carries both counts from then on.
const NEVER = /withdrawn_before_turn/.test(
  readFileSync(new URL("../src/managed-claude-routing.mjs", import.meta.url), "utf8"),
);
const WITHDRAWN = (abandoned) => (NEVER ? { abandoned, neverServed: 0 } : { abandoned });
const claudeExecutable = await (async () => {
  for (const candidate of [
    process.env.CLAUDE_CODE_EXECUTABLE,
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter(Boolean)) {
    try {
      const binary = await realpath(candidate);
      const { stdout } = await promisify(execFile)(binary, ["--version"], {
        env: { PATH: process.env.PATH },
        timeout: 20000,
      });
      if (stdout.trim().startsWith("2.1.81 ")) return binary;
    } catch {}
  }
  return null;
})();

const eventually = async (probe, what, timeout = 30000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for " + what);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const requiresCli = (t) => {
  if (!claudeExecutable) {
    t.skip("Claude Code 2.1.81 is required");
    return false;
  }
  return true;
};

// The trusted decision's epoch milliseconds; every authenticated event time
// is expressed against it.
const T0 = 1764000000000;
// The immutable pilot anchor exactly as Core retains it.
const anchor = Object.freeze({
  approvalId: ownerPilotApprovalId,
  projectId: "p",
  chatId: "oc_dm",
  appId: "cli_fixture",
  ownerId: "ou_owner",
  bindingRevision: 0,
  ledgerFileId: "a".repeat(64),
});
const pilotSource = (key, i, state = "admitted") => ({
  sourceKey: key,
  eventId: "evt_" + key,
  route: "managed",
  state,
  code: state === "admitted" ? "managed_admitted" : "activation_unconfirmed",
  ...(state === "admitted" ? { dispatchId: "dsp_" + i } : {}),
  inputDigest: "d".repeat(64),
});
const closedActivation = (i, workspace) => ({
  activationId: "op_" + i,
  approvalId: i === 1 ? ownerPilotApprovalId : i === 2 ? ownerSuccessorApprovalId : ownerPilotApprovalId + "-login-renewal-" + (i - 1),
  actorId: "ou_owner",
  scope: { projectId: "p", channelId: "owner-pilot:" + i, agentId: "owner" },
  sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
  endpoint: { endpointId: "cli_fixture", appId: "cli_fixture", brand: "feishu", ownerId: "ou_owner" },
  state: "blocked",
  code: "closed",
  enrollmentId: "enr_" + i,
  sources: [pilotSource("om_decision_" + i, i)],
});
const r8OperationId =
  "successor.1700000000000." + "b".repeat(64) + ".123e4567-e89b-42d3-a456-426614174000." + "c".repeat(64);
// The live read-only shape: five closed, the last Core entry still enabled.
const r8Enabled = (workspace) => [
  ...[1, 2, 3, 4, 5].map((i) => closedActivation(i, workspace)),
  {
    ...closedActivation(6, workspace),
    approvalId: ownerRenewalApprovalId,
    activationId: r8OperationId,
    state: "enabled",
    code: "enabled",
    sources: [{ sourceKey: "om_decision_6", eventId: "evt_om_decision_6", state: "pending" }],
  },
];
const partlyClosed = (workspace) => [
  closedActivation(1, workspace),
  { ...closedActivation(2, workspace), state: "enabled", code: "enabled" },
];
const formallyClosed = (workspace) => [1, 2, 3, 4, 5, 6].map((i) => closedActivation(i, workspace));

const snapshotOf = (workspace, activations, extra = {}) => ({
  projects: [
    { id: "p", status: "active", ownerId: "ou_owner", appId: "cli_fixture", brand: "feishu", workspacePath: workspace },
    { id: "q", status: "active", ownerId: "ou_owner", appId: "cli_fixture", brand: "feishu", workspacePath: join(workspace, "..", "other") },
  ],
  ownerPilotLedger: anchor,
  managedRuntimeRoutes: { version: 1, activations },
  // Sources Core recorded for the owner's private chat before the handoff.
  messages: [
    {
      id: "m_old",
      projectId: "p",
      direction: "inbound",
      kind: "message",
      source: { eventId: "evt_om_old1", messageId: "om_old1", chatId: "oc_dm", chatType: "p2p", actorId: "ou_owner", text: "before the handoff" },
    },
  ],
  events: [
    {
      id: "p:message:om_old2",
      projectId: "p",
      source: { eventId: "evt_om_old2", messageId: "om_old2", chatId: "oc_dm", chatType: "p2p", actorId: "ou_owner" },
    },
  ],
  ...extra,
});
// Core history for the R8 shape: two operations, the last being the renewal
// whose route Core still shows as enabled.
const r8History = {
  ownerPilotSuccessor: { operationId: "op_2" },
  ownerPilotRenewal: { operationId: r8OperationId },
};

// The route only asks the Core for snapshots and committed updates.
function standInCore(initial) {
  let current = initial;
  const listeners = new Set();
  return {
    snapshot: () => current,
    subscribeCommitted(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    commit(next) {
      current = next;
      for (const fn of listeners) fn();
    },
    // 9df8aed: the ledger's identity is recorded through a Core transaction
    // (the real Store clones a draft, runs the change on it, validates and
    // commits it, and answers the change's own result — undefined meaning a
    // transaction the shutdown fenced, which is no record at all).
    async transact(change) {
      const draft = structuredClone(current);
      const result = await change(draft);
      current = draft;
      for (const fn of listeners) fn();
      return structuredClone(result);
    },
  };
}

const textOf = (body) => {
  // The session keeps the conversation, so a later turn's wire carries the
  // earlier messages too: the current message is the last WORD in the wire.
  const wire = JSON.stringify(body.messages);
  const word = wire.match(/WORD-[0-9a-z]+/gi)?.at(-1) ?? "none";
  return { type: "text", text: "stored " + word };
};

// `send`, when given, shapes the transport's reply to one send (its index
// counted from 1); a rejected promise is a send that ends unknown.
async function harness(t, build, extra = {}, { reply = textOf, send } = {}) {
  assert.ok(claudeExecutable, "Claude Code 2.1.81 is required");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-review-handoff-")));
  const workspace = join(dir, "private");
  await mkdir(workspace);
  await mkdir(join(dir, "other"));
  const model = await localModel(reply);
  const core = standInCore(snapshotOf(workspace, build(workspace), extra));
  const file = join(dir, "managed-claude.sqlite");
  const outbound = [];
  const profile = {
    id: "claude-loopback",
    provider: "claude",
    mode: "fixture",
    executable: claudeExecutable,
    model: "claude-sonnet-4-6",
    contractVersion: "claude-dm-v1",
    contract: "You answer the project owner's current Feishu message using only this conversation.",
    endpoint: model.endpoint,
  };
  const services = [];
  const start = async (handoff, binding = {}) => {
    const service = await startManagedClaudeRouting({
      file,
      core,
      projects: [{ projectId: "p", ownerId: "ou_owner", appId: "cli_fixture", ...binding, ...(handoff ? { handoff } : {}) }],
      profile,
      // d2ecae2: a handover ledger may only be created by the first decision.
      // The Claude lineage (… 6f68d71) refuses the option itself.
      ...(CERT ? { createLedger: !existsSync(file) } : {}),
    });
    services.push(service);
    return service;
  };
  const transport = {
    appId: "cli_fixture",
    check() {},
    sendText: async (input) => {
      outbound.push(input);
      return send ? send(input, outbound.length) : { messageId: "om_out" + outbound.length };
    },
  };
  // An authenticated Feishu event carrying its own creation time (epoch
  // milliseconds as Feishu sends it); createTime null omits the field.
  const event = (messageId, text, { chatId = "oc_dm", createTime = String(T0 + 60000) } = {}) =>
    parseFeishuInbound(
      {
        event_id: "evt_" + messageId,
        app_id: "cli_fixture",
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
        message: {
          message_id: messageId,
          chat_id: chatId,
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text }),
          ...(createTime === null ? {} : { create_time: createTime }),
        },
      },
      "FAKE-BOT",
    );
  const rows = (sql) => {
    if (!existsSync(file)) return [];
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(sql).all().map((r) => ({ ...r }));
    } finally {
      db.close();
    }
  };
  const commit = (change) => {
    const next = structuredClone(core.snapshot());
    change(next);
    core.commit(next);
  };
  t.after(async () => {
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
  });
  return {
    dir,
    workspace,
    file,
    core,
    model,
    outbound,
    start,
    event,
    commit,
    // The proof a sealed proposal carries, derived from the live shape.
    record: () => ownerPilotHandoverProof(core.snapshot(), "p"),
    // The trusted entry's decision and withdrawal, committed like Core does.
    decide: (at = T0) =>
      commit((state) =>
        decideOwnerPilotHandover(state, { projectId: "p", decidedAt: at, notBefore: at }),
      ),
    withdrawRecord: (at = T0 + 5000) =>
      commit((state) => withdrawOwnerPilotHandover(state, "p", at)),
    receive: (service, messageId, text, options) =>
      service.receive("p", event(messageId, text, options), transport),
    claims: (service, messageId, text, chatId = "oc_dm") =>
      service.claims("p", chatId, messageId, text),
    ledgerClaims: () =>
      rows("SELECT message_id FROM claude_dm_sources ORDER BY message_id").map((r) => r.message_id),
    fenced: () =>
      rows("SELECT message_id, reason FROM claude_fenced_sources ORDER BY message_id").map((r) => ({
        messageId: r.message_id,
        reason: r.reason,
      })),
    turns: () => rows("SELECT status FROM managed_turns ORDER BY input_seq").map((r) => r.status),
    dispatches: () =>
      rows("SELECT source_key AS sourceKey, code, launch, session FROM managed_dispatches ORDER BY id").map((r) => ({
        sourceKey: r.sourceKey,
        code: r.code,
        launch: r.launch,
        session: r.session,
      })),
    // The fenced-source records as they sit in the ledger (the never-served
    // marks among them), with the moment each was written.
    marks: () =>
      rows("SELECT message_id, reason, fenced_at FROM claude_fenced_sources ORDER BY message_id").map((r) => ({
        messageId: r.message_id,
        reason: r.reason,
        fencedAt: r.fenced_at,
      })),
    turnIds: () => rows("SELECT id FROM managed_turns ORDER BY input_seq").map((r) => r.id),
    // aa9b110: what a withdrawal settled as never answered (null on a tree
    // without the table), and the reply deliveries' durable states.
    withdrawn: () =>
      rows("SELECT 1 FROM sqlite_schema WHERE name='claude_withdrawn_turns'").length
        ? rows(
            "SELECT turn_id AS turnId, kind, source_key AS sourceKey FROM claude_withdrawn_turns ORDER BY turn_id",
          )
        : null,
    deliveries: () =>
      rows("SELECT state, attempt_id AS attemptId FROM managed_deliveries ORDER BY rowid").map((r) => ({
        state: r.state,
        attemptId: r.attemptId ?? null,
      })),
  };
}

test(
  "REVIEW-FACT H1 isolation: last Core entry enabled, only partly closed, or no record → refused at composition before any ledger opens; a proof sealed against the closed shape does not fit another shape; a decision bound to another history, a withdrawn decision, or a project without the anchor is refused as well",
  async (t) => {
    if (!requiresCli(t)) return;
    const shapes = {
      "last Core entry still enabled": [r8Enabled, r8History],
      "only partly closed": [partlyClosed, {}],
    };
    for (const [label, [build, extra]] of Object.entries(shapes)) {
      const h = await harness(t, build, extra);
      if (label === "last Core entry still enabled")
        assert.ok(retiredR8Route(h.core.snapshot(), r8OperationId), "the host's successor predicate would offer a new pilot turn here");
      assert.throws(
        () => h.record(),
        (error) => error.code === "OWNER_PILOT_ROUTE_NOT_CLOSED" && /not formally closed/.test(error.message),
        label,
      );
      // No proof: the anchor project needs one.
      await assert.rejects(h.start(undefined), /explicit Claude handoff record/, label);
      // A proof sealed against the closed shape does not fit this shape.
      const sealed = ownerPilotHandoverProof(snapshotOf(h.workspace, formallyClosed(h.workspace)), "p");
      await assert.rejects(h.start(sealed), /not formally closed as recorded/, label);
      assert.equal(existsSync(h.file), false, label);
    }
    // Fully closed without a decision: still refused, proof or not.
    const closed = await harness(t, formallyClosed);
    await assert.rejects(closed.start(undefined), /explicit Claude handoff record/);
    await assert.rejects(closed.start(closed.record()), /not in effect/);
    assert.equal(existsSync(closed.file), false);
    // A record for a project without the anchor is refused.
    await assert.rejects(
      closed.start(closed.record(), { projectId: "q" }),
      /without the owner pilot anchor/,
    );
    assert.equal(existsSync(closed.file), false);
    // The decision is bound to the history it reviewed: a further closed
    // activation appended afterwards makes the live shape differ from the
    // record, and the proof of that live shape differ from the record.
    closed.decide();
    closed.commit((state) =>
      state.managedRuntimeRoutes.activations.push(closedActivation(7, closed.workspace)),
    );
    await assert.rejects(closed.start(closed.record()), /differs from the persistent handover/);
    assert.equal(existsSync(closed.file), false);
    closed.commit((state) => state.managedRuntimeRoutes.activations.pop());
    const restored = await closed.start(closed.record());
    assert.equal(restored.status("p").status, "active");
    await restored.close();
    // A withdrawn decision is no decision.
    closed.withdrawRecord();
    await assert.rejects(closed.start(closed.record()), /not in effect/);
  },
);

test(
  "REVIEW-FACT H2 positive: formally closed + decided → only an unsealed source created at or after notBefore turns, exactly once; commands stay with the ordinary path; sealed, pre-decision and timeless sources are fenced by this route and never handed back; a later open activation retires the route",
  { timeout: 180000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await harness(t, formallyClosed);
    h.decide();
    const service = await h.start(h.record());
    assert.equal(service.status("p").status, "active");
    assert.equal(service.status("p").channelId, "dm:oc_dm");
    // The ordinary path's audience test: commands answer false, so that path
    // handles them exactly as before the handover; every sealed source answers
    // true: this route fences it, it never goes back to the ordinary path.
    assert.equal(h.claims(service, "om_cmd", "/cingcing-pilot start"), false);
    assert.equal(h.claims(service, "om_decision_6", "start trial"), true);
    assert.equal(h.claims(service, "om_old1", "before the handoff"), true);
    assert.equal(h.claims(service, "om_old2", "before the handoff"), true);
    assert.equal(h.claims(service, "om_late", "old input"), true);
    assert.equal(h.claims(service, "om_notime", "no time"), true);
    assert.equal(h.claims(service, "om_new1", "hello"), true);
    for (const [id, text, options, reason] of [
      ["om_cmd", "/cingcing-pilot start", undefined, null],
      ["om_decision_6", "start trial", undefined, "sealed_source"],
      ["om_old1", "before the handoff", undefined, "sealed_source"],
      ["om_old2", "before the handoff", undefined, "sealed_source"],
      ["om_late", "old input", { createTime: String(T0 - 1000) }, "before_handover"],
      ["om_notime", "no time", { createTime: null }, "missing_time"],
      ["om_seconds", "seconds", { createTime: "1764000060" }, "missing_time"],
    ]) {
      assert.deepEqual(await h.receive(service, id, text, options), { status: "ignored" }, id);
      if (reason) assert.deepEqual(h.fenced().find((r) => r.messageId === id), { messageId: id, reason }, id);
    }
    assert.equal(h.fenced().length, 6);
    assert.equal(service.status("p").fenced, 6);
    assert.deepEqual(h.outbound, []);
    assert.deepEqual(h.ledgerClaims(), []);
    // The boundary: a source created exactly at notBefore is timely.
    assert.deepEqual(
      await h.receive(service, "om_edge", "Remember WORD-edge. Reply OK.", { createTime: String(T0) }),
      { status: "received" },
    );
    assert.deepEqual(await h.receive(service, "om_new1", "Remember WORD-review1. Reply OK."), { status: "received" });
    await eventually(() => h.outbound.length === 2, "both turns");
    assert.deepEqual(h.ledgerClaims(), ["om_edge", "om_new1"]);
    assert.deepEqual(h.turns(), ["completed", "completed"]);
    for (const [index, word] of [[0, "edge"], [1, "review1"]]) {
      assert.match(h.outbound[index].text, new RegExp("stored WORD-" + word));
      assert.equal(h.outbound[index].receiveId, "oc_dm");
    }
    // Redelivery: duplicate, never a second turn.
    assert.deepEqual(await h.receive(service, "om_new1", "Remember WORD-review1. Reply OK."), { status: "duplicate" });
    assert.equal(h.outbound.length, 2);
    // The pilot route opens again (new activation): eligibility is withdrawn.
    h.commit((state) => {
      state.managedRuntimeRoutes.activations = r8Enabled(h.workspace);
    });
    await eventually(() => service.status("p").status === "retired", "retirement");
    assert.equal(h.claims(service, "om_new2", "hello"), false);
    assert.equal(h.claims(service, "om_new1", "hello"), true);
    assert.deepEqual(await h.receive(service, "om_new2", "hello"), { status: "ignored" });
    assert.deepEqual(h.ledgerClaims(), ["om_edge", "om_new1"]);
    assert.equal(h.outbound.length, 2);
  },
);

test(
  "REVIEW-FACT H2 audience (fixed since 912b94f): a proposal naming another chat is refused at composition before any ledger opens; an omitted chat is the anchor's chat; no other private chat of the same owner is ever claimed; a re-bound application is refused",
  { timeout: 180000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await harness(t, formallyClosed);
    h.decide();
    await assert.rejects(h.start(h.record(), { chatId: "oc_other" }), /chat differs from the owner pilot anchor/);
    assert.equal(existsSync(h.file), false);
    h.commit((state) => {
      state.projects[0].appId = "cli_other";
    });
    await assert.rejects(h.start(h.record(), { appId: "cli_other" }), /differs from the owner pilot anchor/);
    assert.equal(existsSync(h.file), false);
    h.commit((state) => {
      state.projects[0].appId = "cli_fixture";
    });
    const service = await h.start(h.record());
    assert.equal(service.status("p").channelId, "dm:oc_dm");
    assert.equal(h.claims(service, "om_other", "hello", "oc_other"), false);
    assert.deepEqual(
      await h.receive(service, "om_other", "Remember WORD-review2. Reply OK.", { chatId: "oc_other" }),
      { status: "ignored" },
    );
    assert.deepEqual(h.outbound, []);
    assert.deepEqual(h.fenced(), []);
    assert.deepEqual(await h.receive(service, "om_new1", "Remember WORD-review3. Reply OK."), { status: "received" });
    assert.equal(h.outbound.length, 1);
    assert.equal(h.outbound[0].receiveId, "oc_dm");
  },
);

test(
  "REVIEW-FACT H3 trusted withdrawal (route level): withdraw() drains the project first and confirms; new sources then stay with the ordinary path while the durable claim stays denied; a new composition is refused once the record is withdrawn",
  { timeout: 180000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await harness(t, formallyClosed);
    h.decide();
    const service = await h.start(h.record());
    assert.deepEqual(await h.receive(service, "om_new1", "Remember WORD-review4. Reply OK."), { status: "received" });
    // aa9b110 answers with what it settled as never answered: nothing here.
    assert.deepEqual(await service.withdraw("p"), SETTLE ? WITHDRAWN(0) : true);
    assert.equal(service.status("p").status, "retired");
    assert.equal(service.status("p").abandoned, SETTLE ? 0 : undefined);
    assert.equal(h.claims(service, "om_new2", "hello"), false);
    assert.equal(h.claims(service, "om_new1", "hello"), true);
    assert.deepEqual(await h.receive(service, "om_new2", "hello"), { status: "ignored" });
    assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
    assert.equal(h.outbound.length, 1);
    // The record still in effect (the entry has not withdrawn it yet): a new
    // composition over the same ledger is admitted — the exclusion lives in
    // the record, not in this route object.
    await service.close();
    const again = await h.start(h.record());
    assert.equal(again.status("p").status, "active");
    await again.close();
    h.withdrawRecord();
    await assert.rejects(h.start(h.record()), /not in effect/);
    assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
  },
);

test(
  "REVIEW-FACT H4 persistent record governs the live route: a withdrawal committed to Core while the route is active retires it without a reload; new sources stay with the ordinary path, the claim stays durable, no second turn",
  { timeout: 180000 },
  async (t) => {
    if (!requiresCli(t)) return;
    const h = await harness(t, formallyClosed);
    h.decide();
    const service = await h.start(h.record());
    assert.deepEqual(await h.receive(service, "om_new1", "Remember WORD-review5. Reply OK."), { status: "received" });
    // The record withdrawn underneath the live route (as a trusted withdrawal
    // by another instance would commit it).
    h.withdrawRecord();
    await eventually(() => service.status("p").status === "retired", "retirement");
    assert.equal(h.claims(service, "om_new2", "hello"), false);
    assert.equal(h.claims(service, "om_new1", "hello"), true);
    assert.deepEqual(await h.receive(service, "om_new2", "Remember WORD-review6. Reply OK."), { status: "ignored" });
    assert.equal(h.outbound.length, 1);
    assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
  },
);

test(
  `REVIEW-FACT H5 withdrawal with a turn in flight (${SETTLE ? "aa9b110: the withdrawal waits for the in-flight turn, bounded; the owner's reply lands and is delivered before the withdrawal resolves with nothing settled as never answered — and again across a recomposition" : CERT ? "d2ecae2" : "3a4777a..6f68d71"}${SETTLE ? "" : ": the trusted withdrawal does not wait for the owner's reply — it seals the in-flight session (the model call is abandoned, the turn is recorded 'uncertain'), the ingress had already answered 'received', no reply and no notice reach the owner, the source is never returned to the ordinary path, and withdraw() " + (CERT ? "refuses on the uncertain turn" : "reports true on the uncertain turn") + " — across a recomposition"}`,
  { timeout: 180000 },
  async (t) => {
    if (!requiresCli(t)) return;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const h = await harness(t, formallyClosed, {}, {
      reply: async (body) => {
        await gate;
        return textOf(body);
      },
    });
    h.decide();
    const service = await h.start(h.record());
    const turn = h.receive(service, "om_new1", "Remember WORD-inflight. Reply OK.");
    await eventually(() => h.model.requests.length === 1, "the model call");
    let settled = false;
    const withdrawal = service.withdraw("p").then(
      (value) => {
        settled = true;
        return value;
      },
      (error) => {
        settled = true;
        return error.message;
      },
    );
    if (SETTLE) {
      // aa9b110: the model has not answered and the withdrawal keeps waiting
      // for the turn instead of settling.
      await sleep(1500);
      assert.equal(settled, false, "the withdrawal waits for the in-flight turn");
      assert.equal(service.status("p").status, "active", "nothing retired yet");
      release();
      assert.deepEqual(await withdrawal, WITHDRAWN(0), "nothing settled as never answered");
      assert.deepEqual(await turn, { status: "received" });
      assert.equal(service.status("p").status, "retired");
      assert.equal(service.status("p").abandoned, 0);
      assert.equal(service.status("p").unconfirmed, 0);
      await eventually(() => h.outbound.length === 1, "the owner's reply");
      assert.match(h.outbound[0].text, /stored WORD-inflight/);
      assert.deepEqual(h.turns(), ["completed"]);
      assert.equal(h.deliveries().length, 1);
      assert.equal(h.deliveries()[0].state, "sent");
      assert.equal(typeof h.deliveries()[0].attemptId, "string");
      assert.deepEqual(h.withdrawn(), []);
      assert.equal(h.claims(service, "om_new2", "hello"), false);
      assert.equal(h.claims(service, "om_new1", "hello"), true);
      assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
      // Across a recomposition the completed turn is neither counted nor refused.
      const again = await h.start(h.record());
      assert.deepEqual(await again.withdraw("p"), WITHDRAWN(0));
      assert.equal(again.status("p").abandoned, 0);
      assert.deepEqual(h.turns(), ["completed"]);
      assert.equal(h.outbound.length, 1, "no resend");
      return;
    }
    // The model has not answered: the withdrawal settles anyway.
    await sleep(1500);
    assert.equal(settled, true, "the withdrawal settled before the model replied");
    release();
    assert.deepEqual(await turn, { status: "received" });
    // d2ecae2: the stop sealed the session and recorded the turn 'uncertain';
    // that row counts as unsettled, so the drain audit refuses the withdrawal
    // (19eef41 reported true here). The Claude lineage has no turn audit: the
    // withdrawal reports true on the same uncertain turn.
    assert.equal(await withdrawal, CERT ? "Claude handover drain unconfirmed" : true);
    assert.equal(service.status("p").status, "retired");
    await sleep(300);
    assert.deepEqual(h.outbound, [], "no reply, no notice");
    assert.deepEqual(h.turns(), ["uncertain"]);
    assert.equal(h.claims(service, "om_new2", "hello"), false);
    assert.equal(h.claims(service, "om_new1", "hello"), true);
    assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
    if (CERT) {
      // The uncertain turn is durable: a recomposition on the same certified
      // file is refused the same way — nothing in the product settles it.
      await assert.rejects(service.withdraw("p"), { code: "claude_handover_drain_unconfirmed" });
      const again = await h.start(h.record());
      await assert.rejects(again.withdraw("p"), { code: "claude_handover_drain_unconfirmed" });
    } else {
      // The uncertain turn is durable and nothing settles it, but no audit
      // counts it: the withdrawal reports true again, across a recomposition.
      assert.equal(await service.withdraw("p"), true);
      const again = await h.start(h.record());
      assert.equal(await again.withdraw("p"), true);
    }
    assert.deepEqual(h.turns(), ["uncertain"]);
  },
);
test(
  "REVIEW H5 desired: a withdrawal with a turn in flight lets the owner's reply land (the withdrawal waits for the in-flight turn, bounded by the turn timeout) or tells the owner — a claimed source is never dropped silently",
  {
    timeout: 180000,
    todo: SETTLE
      ? undefined
      : `19eef41: withdraw() retires the binding and the executor's stop seals the in-flight session (turn 'uncertain'); the model call is abandoned and nothing reaches the owner — on d2ecae2 the drain audit then refuses the withdrawal, on the Claude lineage through 6f68d71 it reports true`,
  },
  async (t) => {
    if (!requiresCli(t)) return;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const h = await harness(t, formallyClosed, {}, {
      reply: async (body) => {
        await gate;
        return textOf(body);
      },
    });
    h.decide();
    const service = await h.start(h.record());
    const turn = h.receive(service, "om_new1", "Remember WORD-inflight. Reply OK.");
    await eventually(() => h.model.requests.length === 1, "the model call");
    const withdrawal = service.withdraw("p");
    await sleep(1500);
    release();
    await turn;
    await withdrawal;
    await eventually(() => h.outbound.length === 1, "the owner's reply");
    assert.match(h.outbound[0].text, /stored WORD-inflight/);
  },
);

test(
  "REVIEW-FACT H5b (aa9b110) a turn in flight that never finishes: the withdrawal waits for its bound (30 s), then stops the session and settles the turn as never answered in the ledger (the turn row left uncertain, the settlement row interrupted), resolves with the count and retires; no reply and no notice reach the owner, the source stays claimed and is never returned, and a recomposition's withdrawal does not count it again",
  { timeout: 240000, skip: SETTLE ? false : "aa9b110: withdrawal settlement" },
  async (t) => {
    if (!requiresCli(t)) return;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const h = await harness(t, formallyClosed, {}, {
      reply: async (body) => {
        await gate;
        return textOf(body);
      },
    });
    h.decide();
    const service = await h.start(h.record());
    const turn = h.receive(service, "om_new1", "Remember WORD-never. Reply OK.").then(
      (value) => value,
      (error) => ({ status: "rejected", message: error.message }),
    );
    await eventually(() => h.model.requests.length === 1, "the model call");
    const startedAt = Date.now();
    let withdrawn;
    try {
      withdrawn = await service.withdraw("p");
    } finally {
      release();
    }
    const elapsed = Date.now() - startedAt;
    t.diagnostic("the withdrawal of a turn that never finished resolved in " + elapsed + " ms");
    assert.ok(elapsed >= 29_000, "the withdrawal waited for its bound: " + elapsed);
    assert.deepEqual(withdrawn, WITHDRAWN(1));
    assert.equal(service.status("p").status, "retired");
    assert.equal(service.status("p").abandoned, 1);
    assert.equal(service.status("p").unconfirmed, 0);
    // What the ingress answered for the stopped turn.
    t.diagnostic("the ingress answered " + JSON.stringify(await turn));
    assert.equal((await turn).status, "received");
    await sleep(300);
    assert.deepEqual(h.outbound, [], "no reply, no notice");
    // The turn's own row and the settlement row. Two vocabularies for one
    // event: the physical stop releases the writer and leaves an accepted turn
    // `uncertain` (reason physical_stop_unreconciled; only a turn never
    // submitted becomes `interrupted`), while the settlement row's kind — what
    // the withdrawal counts — is `interrupted`: the turn never completed, so
    // no reply of it was ever created (the outbox row is written together with
    // the `completed` status).
    t.diagnostic("turns " + JSON.stringify(h.turns()) + " settled " + JSON.stringify(h.withdrawn()));
    assert.deepEqual(h.turns(), ["uncertain"]);
    assert.equal(h.withdrawn().length, 1);
    assert.equal(h.withdrawn()[0].kind, "interrupted");
    assert.equal(h.withdrawn()[0].sourceKey, "om_new1");
    assert.equal(
      h.withdrawn()[0].turnId,
      h.turnIds()[0],
    );
    assert.equal(h.claims(service, "om_new2", "hello"), false);
    assert.equal(h.claims(service, "om_new1", "hello"), true);
    assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
    // A redelivery of the settled source: no second turn, no send.
    const redelivered = await h.receive(service, "om_new1", "Remember WORD-never. Reply OK.");
    t.diagnostic("the redelivery answered " + JSON.stringify(redelivered));
    assert.notEqual(redelivered.status, "received");
    assert.equal(h.model.requests.length, 1);
    assert.deepEqual(h.outbound, []);
    // Across a recomposition the settled turn is neither counted again nor refused.
    const again = await h.start(h.record());
    assert.deepEqual(await again.withdraw("p"), WITHDRAWN(0));
    assert.equal(again.status("p").abandoned, 1);
    assert.equal(h.withdrawn().length, 1);
    assert.deepEqual(h.turns(), ["uncertain"]);
  },
);

test(
  "REVIEW-FACT H6 (33bbd2e) a source queued behind a turn the withdrawal cuts off, claimed as its turn comes up after the stop and refused before any launch: marked never served at the withdrawal — its own durable record (reason withdrawn_before_turn) and its own count (neverServed; not unserved, not abandoned), the withdrawal resolving with both counts; no model request, no reply, no turn for it; its claim stands (a redelivery is ignored on the retired route and the ordinary path is denied); across a restart on the same ledger the mark, the claim and the counts read the same and a timely redelivery is a duplicate by the claim itself; a second withdrawal neither counts nor rewrites the mark",
  { timeout: 240000, skip: NEVER ? false : "33bbd2e: never-served marks" },
  async (t) => {
    if (!requiresCli(t)) return;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const h = await harness(t, formallyClosed, {}, {
      reply: async (body) => {
        await gate;
        return textOf(body);
      },
    });
    h.decide();
    const service = await h.start(h.record());
    const first = h.receive(service, "om_new1", "Remember WORD-cut. Reply OK.");
    await eventually(() => h.model.requests.length === 1, "the held model request");
    // A second source reaches the route while the first turn is in flight: it
    // is queued behind the turn, not yet claimed (the claim is written when
    // its own turn comes up), and a redelivery of it is a duplicate.
    const second = h.receive(service, "om_new2", "Remember WORD-queued. Reply OK.");
    await eventually(() => service.status("p").pending === 2, "the queued source");
    assert.deepEqual(h.ledgerClaims(), ["om_new1"], "queued, not yet claimed");
    assert.deepEqual(await h.receive(service, "om_new2", "Remember WORD-queued. Reply OK."), { status: "duplicate" });
    const startedAt = Date.now();
    let withdrawn;
    try {
      withdrawn = await service.withdraw("p");
    } finally {
      release();
    }
    const elapsed = Date.now() - startedAt;
    t.diagnostic("the withdrawal resolved in " + elapsed + " ms with " + JSON.stringify(withdrawn));
    assert.ok(elapsed >= 29_000, "one bound given: " + elapsed);
    assert.deepEqual(withdrawn, { abandoned: 1, neverServed: 1 });
    // The ingress had answered both sources; the settled turns are no receipt
    // of service — the ledger is: the cut turn and the queued source's mark.
    assert.deepEqual(await first, { status: "received" });
    assert.deepEqual(await second, { status: "received" });
    assert.equal(h.model.requests.length, 1, "the queued source never asked the model");
    await sleep(300);
    assert.deepEqual(h.outbound, [], "no reply, no notice");
    assert.deepEqual(h.ledgerClaims(), ["om_new1", "om_new2"]);
    assert.deepEqual(h.turns(), ["uncertain"]);
    const queued = h.dispatches().filter((d) => d.sourceKey === "om_new2");
    assert.equal(queued.length, 1);
    assert.equal(queued[0].launch, null);
    assert.equal(queued[0].session, null);
    assert.equal(typeof queued[0].code, "string", "refused before any launch");
    assert.equal(h.dispatches().filter((d) => d.sourceKey === "om_new1")[0].launch !== null, true);
    // Its own record, with its own reason; the cut turn keeps its own.
    const marks = h.marks();
    assert.deepEqual(
      marks.map((m) => [m.messageId, m.reason]),
      [["om_new2", "withdrawn_before_turn"]],
    );
    assert.deepEqual(
      h.withdrawn().map((w) => [w.kind, w.sourceKey]),
      [["interrupted", "om_new1"]],
    );
    assert.equal(h.claims(service, "om_new2", "hello"), true, "the mark is not on the ordinary path");
    const status = service.status("p");
    assert.equal(status.status, "retired");
    assert.equal(status.fenced, 1);
    assert.equal(status.unserved, 0);
    assert.equal(status.neverServed, 1);
    assert.equal(status.abandoned, 1);
    assert.equal(status.unconfirmed, 0);
    // The claim stands on the retired route: a redelivery stays out (never a
    // replay, never the ordinary path), nothing is asked or sent.
    assert.deepEqual(await h.receive(service, "om_new2", "Remember WORD-queued. Reply OK."), { status: "ignored" });
    assert.equal(h.model.requests.length, 1);
    assert.deepEqual(h.outbound, []);
    // Across a restart on the same ledger (the record unchanged): the mark,
    // the claim and the counts read the same; a timely redelivery is denied
    // by the claim itself (a duplicate), not by the time fence.
    await service.close();
    const again = await h.start(h.record());
    const restarted = again.status("p");
    assert.equal(restarted.status, "active");
    assert.equal(restarted.fenced, 1);
    assert.equal(restarted.unserved, 0);
    assert.equal(restarted.neverServed, 1);
    assert.equal(restarted.abandoned, 1);
    assert.equal(h.claims(again, "om_new2", "hello"), true);
    assert.deepEqual(await h.receive(again, "om_new2", "Remember WORD-queued. Reply OK."), { status: "duplicate" });
    assert.equal(h.model.requests.length, 1);
    assert.deepEqual(h.marks(), marks, "the mark is not rewritten");
    // A second withdrawal: neither count includes the mark again.
    assert.deepEqual(await again.withdraw("p"), { abandoned: 0, neverServed: 0 });
    assert.equal(again.status("p").neverServed, 1);
    assert.equal(again.status("p").abandoned, 1);
    assert.deepEqual(h.marks(), marks);
    assert.equal(h.claims(again, "om_new2", "hello"), true);
  },
);

test(
  "REVIEW-FACT H6b (33bbd2e) a withdrawal refused by the first pre-check — a reply whose send already ended unknown — stops nothing and marks nothing: refused at once (no bound given), the route active, the queued sources unmarked; once the held turn is released the queued source turns and is answered as usual",
  { timeout: 240000, skip: NEVER ? false : "33bbd2e: never-served marks" },
  async (t) => {
    if (!requiresCli(t)) return;
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const h = await harness(t, formallyClosed, {}, {
      reply: async (body) => {
        if (++calls === 2) await gate;
        return textOf(body);
      },
      send: async (input, index) => {
        if (index === 1) throw new Error("socket hang up");
        return { messageId: "om_out" + index };
      },
    });
    h.decide();
    const service = await h.start(h.record());
    // The first reply's send ends unknown.
    assert.deepEqual(await h.receive(service, "om_new1", "Remember WORD-unknown. Reply OK."), { status: "received" });
    assert.deepEqual(h.deliveries().map((d) => d.state), ["uncertain"]);
    const held = h.receive(service, "om_new2", "Remember WORD-held. Reply OK.");
    await eventually(() => h.model.requests.length === 2, "the held model request");
    const queued = h.receive(service, "om_new3", "Remember WORD-after. Reply OK.");
    const startedAt = Date.now();
    await assert.rejects(service.withdraw("p"), { code: "claude_handover_send_unconfirmed" });
    const elapsed = Date.now() - startedAt;
    t.diagnostic("the refused withdrawal resolved in " + elapsed + " ms");
    assert.ok(elapsed < 29_000, "refused at once, no bound given: " + elapsed);
    assert.equal(service.status("p").status, "active", "nothing stopped, nothing retired");
    assert.equal(service.status("p").unconfirmed, 1);
    assert.equal(service.status("p").neverServed, 0);
    assert.equal(service.status("p").abandoned, 0);
    assert.deepEqual(h.marks(), [], "a refusal without a stop marks nothing");
    // The held turn's row is already written (submitting: its model call is
    // pending); the queued source has none.
    assert.deepEqual(h.turns(), ["completed", "submitting"]);
    // The turn in flight runs on; the queued source turns after it.
    release();
    assert.deepEqual(await held, { status: "received" });
    assert.deepEqual(await queued, { status: "received" });
    await eventually(() => h.outbound.length === 3, "every reply asked for");
    assert.equal(h.model.requests.length, 3);
    assert.deepEqual(h.turns(), ["completed", "completed", "completed"]);
    assert.deepEqual(h.deliveries().map((d) => d.state), ["uncertain", "sent", "sent"]);
    assert.deepEqual(h.marks(), []);
    assert.deepEqual(h.ledgerClaims(), ["om_new1", "om_new2", "om_new3"]);
    assert.equal(service.status("p").status, "active");
    assert.equal(service.status("p").neverServed, 0);
    for (const [index, word] of [[1, "held"], [2, "after"]]) assert.match(h.outbound[index].text, new RegExp("stored WORD-" + word));
  },
);
