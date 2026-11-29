// The narrowest owner-pilot handoff, on a temporary ledger: the pilot anchor
// project enters the Claude private-chat route only while the persistent
// handover record Core validated is in effect and the sealed proposal carries
// the matching proof, only while its pilot route is formally closed, and only
// for the anchor's own private chat. While in effect, a source executes only
// if the authenticated event's own creation time is at or after the recorded
// notBefore; pilot commands, sources sealed before the handover, late sources
// and sources without a valid time are kept out of this route for good and are
// never handed back to the ordinary path. The real route, ledger, executor and
// Claude Code CLI run against the loopback model; the Core snapshot is a
// stand-in shaped like the read-only production baseline (six retained
// activations, five closed, the last enabled) and the record is appended by
// the same trusted helper the normal Main uses. Nothing here reaches the live
// gateway, Feishu or production.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import {
  decideOwnerPilotHandover,
  ownerPilotHandoverProof,
  withdrawOwnerPilotHandover,
} from "../src/managed-owner-pilot-handover.mjs";
import { CLAUDE_START_NOTICE_MAX_MS, startManagedClaudeRouting } from "../src/managed-claude-routing.mjs";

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
  dispatchId: state === "admitted" ? "dsp_" + i : undefined,
  inputDigest: "d".repeat(64),
});
const activation = (i, workspace, [state, code], key, sourceState) => ({
  activationId: "op_" + i,
  approvalId: ownerPilotApprovalId + (i > 1 ? "-successor-" + i : ""),
  actorId: "ou_owner",
  targetId: "owner",
  profileId: "prof",
  contractVersion: "cv",
  costApprovalId: "cost",
  approvalRevision: 1,
  profileRevision: 1,
  bindingRevision: 0,
  workspaceRealpath: workspace,
  scope: { projectId: "p", channelId: "owner-pilot:" + i, agentId: "owner" },
  sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
  endpoint: { endpointId: "cli_fixture", appId: "cli_fixture", brand: "feishu", ownerId: "ou_owner" },
  state,
  code,
  enrollmentId: "enr_" + i,
  sources: [pilotSource(key, i, sourceState)],
});
// Read-only production baseline shape: six retained activations, five
// blocked/closed, the last enabled/enabled. SQLite may show every launch
// stopped; Core still says the route is open.
const baseline = (workspace, lastSourceState) =>
  [1, 2, 3, 4, 5]
    .map((i) => activation(i, workspace, ["blocked", "closed"], "om_decision_" + i))
    .concat([
      activation(6, workspace, ["enabled", "enabled"], "om_decision_6", lastSourceState),
    ]);
// The formal closed disposition, as reconcileIndependentHistory and
// reconcileRetiredR8 record it ({...route, state: "blocked", code: "closed"}).
const formallyClosedVariant = (workspace, lastSourceState) =>
  baseline(workspace, lastSourceState).map((a, i, all) =>
    i === all.length - 1 ? { ...a, state: "blocked", code: "closed" } : a,
  );
const snapshotOf = (workspace, activations) => ({
  projects: [
    {
      id: "p",
      status: "active",
      ownerId: "ou_owner",
      appId: "cli_fixture",
      brand: "feishu",
      workspacePath: workspace,
    },
    // A second project without the anchor, for the negative record case.
    {
      id: "q",
      status: "active",
      ownerId: "ou_owner",
      appId: "cli_fixture",
      brand: "feishu",
      workspacePath: join(workspace, "..", "other"),
    },
  ],
  ownerPilotLedger: anchor,
  managedRuntimeRoutes: { version: 1, activations },
  // Sources Core recorded for the owner's private chat before the handoff:
  // ordinary message rows (no managed sourceKey) and ingress events.
  messages: [
    {
      id: "m_old",
      projectId: "p",
      direction: "inbound",
      kind: "message",
      source: {
        eventId: "evt_om_old1",
        messageId: "om_old1",
        chatId: "oc_dm",
        chatType: "p2p",
        actorId: "ou_owner",
        text: "before the handoff",
      },
    },
  ],
  events: [
    {
      id: "p:message:om_old2",
      projectId: "p",
      source: {
        eventId: "evt_om_old2",
        messageId: "om_old2",
        chatId: "oc_dm",
        chatType: "p2p",
        actorId: "ou_owner",
      },
    },
  ],
});
// The route only asks the Core for snapshots and committed updates. The
// ledger's identity is recorded in Core (the creation intent, the temporary
// ledger's identity and the fix), so the stand-in commits a transaction's
// draft the way the real store does — the draft replaces the snapshot and the
// committed listeners run — without the real store's validation.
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
    async transact(change) {
      const draft = structuredClone(current);
      const result = await change(draft);
      this.commit(draft);
      return structuredClone(result);
    },
  };
}

async function harness(t, build, { executable = claudeExecutable } = {}) {
  assert.ok(claudeExecutable, "Claude Code 2.1.81 is required");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-claude-handoff-")));
  const workspace = join(dir, "private");
  await mkdir(workspace);
  await mkdir(join(dir, "other"));
  // A held model: while `hold.on`, every reply waits for `hold.open()`, so the
  // turn that asked for it stays in flight.
  const held = [];
  const hold = {
    on: false,
    get requests() {
      return model.requests.length;
    },
    open() {
      hold.on = false;
      for (const release of held.splice(0)) release();
    },
  };
  const model = await localModel(async (body) => {
    if (hold.on) await new Promise((resolve) => held.push(resolve));
    const wire = JSON.stringify(body.messages);
    return { type: "text", text: "stored " + (/WORD-[0-9a-z]+/i.exec(wire)?.[0] ?? "none") };
  });
  const core = standInCore(snapshotOf(workspace, build(workspace)));
  const file = join(dir, "managed-claude.sqlite"),
    outbound = [];
  const profile = {
    id: "claude-loopback",
    provider: "claude",
    mode: "fixture",
    executable,
    model: "claude-sonnet-4-6",
    contractVersion: "claude-dm-v1",
    contract: "You answer the project owner's current Feishu message using only this conversation.",
    endpoint: model.endpoint,
  };
  // The harness owns shutdown: every started route is closed (and its
  // sessions confirmed stopped) while the ledger and the loopback model still
  // exist, before the temporary directory is removed.
  const services = [];
  const start = async (
    handoff,
    { projectId = "p", ownerId = "ou_owner", appId = "cli_fixture", chatId } = {},
  ) => {
    const service = await startManagedClaudeRouting({
      file,
      core,
      projects: [
        {
          projectId,
          ownerId,
          appId,
          ...(chatId !== undefined ? { chatId } : {}),
          ...(handoff ? { handoff } : {}),
        },
      ],
      profile,
      // The start notice is exercised by the routing-entry tests; these
      // handover timelines run past the 15 s default, so the harness keeps
      // the notice non-triggering.
      startNoticeMs: CLAUDE_START_NOTICE_MAX_MS,
    });
    services.push(service);
    return service;
  };
  // A hung transport send: while `send.hang`, sendText waits for `send.open()`,
  // so the reply's delivery stays in flight.
  const sending = [];
  const send = {
    hang: false,
    get inFlight() {
      return sending.length;
    },
    open() {
      send.hang = false;
      for (const release of sending.splice(0)) release();
    },
  };
  const transport = {
    appId: "cli_fixture",
    check() {},
    sendText: async (input) => {
      if (send.hang) await new Promise((resolve) => sending.push(resolve));
      outbound.push(input);
      return { messageId: "om_out" + outbound.length };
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
    // Read-only rows of the temporary ledger, for a pin's own observations.
    rows,
    outbound,
    profile,
    start,
    event,
    commit,
    hold,
    send,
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
    // The project's turns by the status the ledger gives them, and what a
    // withdrawal settled as never answered.
    ledgerTurns: () =>
      rows(
        "SELECT d.source_key, t.status, t.uncertain_reason FROM managed_turns t LEFT JOIN managed_dispatches d ON d.task = t.task AND d.message = t.message ORDER BY t.id",
      ),
    deliveries: () => rows("SELECT state FROM managed_deliveries ORDER BY outbox_id"),
    settled: () =>
      rows("SELECT kind, source_key FROM claude_withdrawn_turns ORDER BY settled_at, turn_id"),
    fenced: () =>
      rows("SELECT message_id, reason FROM claude_fenced_sources ORDER BY message_id"),
  };
}

test("counterexample 1: the last pilot activation is still enabled → no proof can be derived and a proof sealed against the closed variant does not fit the live shape; no ledger opens", async (t) => {
  const h = await harness(t, (workspace) => baseline(workspace));
  // Staging (proof derivation) refuses the live shape.
  assert.throws(() => h.record(), /not formally closed/);
  // A proof sealed against the closed variant does not fit the live shape:
  // the activation digest differs.
  const sealed = ownerPilotHandoverProof(
    snapshotOf(h.workspace, formallyClosedVariant(h.workspace)),
    "p",
  );
  await assert.rejects(h.start(sealed), /not formally closed as recorded/);
  // A closed disposition whose last source is not admitted is not settled
  // either: no proof can be derived from it.
  assert.throws(
    () =>
      ownerPilotHandoverProof(
        snapshotOf(h.workspace, formallyClosedVariant(h.workspace, "unknown")),
        "p",
      ),
    /not formally closed/,
  );
  assert.equal(existsSync(h.file), false);
});

test("the anchor project is refused without a proof, with a malformed or foreign proof, without the trusted decision in effect, or once the decision was withdrawn → no ledger", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  await assert.rejects(h.start(undefined), /explicit Claude handoff record/);
  await assert.rejects(
    h.start({ ...h.record(), anchorDigest: "0".repeat(64) }),
    /anchor changed/,
  );
  await assert.rejects(
    h.start({ ...h.record(), version: "1" }),
    /explicit Claude handoff record/,
  );
  await assert.rejects(h.start(h.record(), { projectId: "q" }), /without the owner pilot anchor/);
  await assert.rejects(
    h.start({ ...h.record(), extra: 1 }),
    /explicit Claude handoff record/,
  );
  // A valid proof alone is not a handover: the trusted decision must be in
  // effect in the same snapshot.
  await assert.rejects(h.start(h.record()), /not in effect/);
  assert.equal(existsSync(h.file), false);
  h.decide();
  h.withdrawRecord();
  await assert.rejects(h.start(h.record()), /not in effect/);
  assert.equal(existsSync(h.file), false);
});

test("a persistent decision that no longer matches the live history, or a proof that differs from it, is refused at composition", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  h.decide();
  // The activation history grew after the decision (another closed pilot
  // activation): the proof fits the live shape, the decision does not.
  const grown = h.core.snapshot().managedRuntimeRoutes.activations.concat([
    {
      ...activation(7, h.workspace, ["blocked", "closed"], "om_decision_7"),
      approvalId: ownerPilotApprovalId + "-successor-7",
    },
  ]);
  h.core.commit({
    ...h.core.snapshot(),
    managedRuntimeRoutes: { version: 1, activations: grown },
  });
  await assert.rejects(h.start(h.record()), /differs from the persistent handover/);
  assert.equal(existsSync(h.file), false);
});

test("counterexample 2: formally closed and decided → only a timely, unsealed source of the anchor chat executes; sealed, late and timeless sources are fenced and never reach the ordinary path", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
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
  // A source created before the handover but never seen anywhere (it arrived
  // after a disconnect) and a source without a valid time are this route's
  // to fence as well.
  assert.equal(h.claims(service, "om_late", "old input"), true);
  assert.equal(h.claims(service, "om_notime", "no time"), true);
  assert.equal(h.claims(service, "om_new1", "hello"), true);
  for (const [id, text, options, reason] of [
    // A pilot command is never this route's: not claimed, not fenced.
    ["om_cmd", "/cingcing-pilot start", undefined, null],
    ["om_decision_6", "start trial", undefined, "sealed_source"],
    ["om_old1", "before the handoff", undefined, "sealed_source"],
    ["om_old2", "before the handoff", undefined, "sealed_source"],
    ["om_late", "old input", { createTime: String(T0 - 1000) }, "before_handover"],
    ["om_notime", "no time", { createTime: null }, "missing_time"],
    // Epoch seconds is not an explicit epoch-milliseconds time.
    ["om_seconds", "seconds", { createTime: "1764000060" }, "missing_time"],
  ]) {
    assert.deepEqual(await h.receive(service, id, text, options), { status: "ignored" });
    if (reason)
      assert.deepEqual(h.fenced().find((r) => r.message_id === id), { message_id: id, reason });
  }
  assert.equal(h.fenced().length, 6);
  assert.equal(service.status("p").fenced, 6);
  assert.deepEqual(h.outbound, []);
  assert.deepEqual(h.ledgerClaims(), []);
  // Only a source created at or after notBefore is claimed, and the claim is
  // written once, by this route, before the turn.
  const result = await h.receive(
    service,
    "om_new1",
    "Remember WORD-handoff1. Reply OK.",
  );
  assert.deepEqual(result, { status: "received" });
  assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
  // The receipt route() wrote settles the callback; the turn it authorized is
  // background work whose reply arrives afterwards.
  await eventually(
    () => h.outbound.length === 1 && /stored WORD-handoff1/.test(h.outbound[0].text),
    "the background turn's reply",
  );
  assert.equal(h.outbound.length, 1);
  assert.match(h.outbound[0].text, /stored WORD-handoff1/);
  assert.equal(h.outbound[0].receiveId, "oc_dm");
  // A redelivery of the claimed source is a duplicate, never a second turn.
  assert.deepEqual(
    await h.receive(service, "om_new1", "Remember WORD-handoff1. Reply OK."),
    { status: "duplicate" },
  );
  assert.equal(h.outbound.length, 1);
  // The digests are canonical: the same anchor with another key order is
  // still the same anchor.
  h.commit((state) => {
    state.ownerPilotLedger = Object.fromEntries(Object.entries(anchor).reverse());
  });
  assert.equal(service.status("p").status, "active");
});

test("a source the boundary released onto a terminated transport is recorded as unserved (transport_terminated), never claimed: a later copy on a healthy transport is served exactly once; a source the binding would have sealed keeps its seal reason; a claimed source is a duplicate; what the route cannot vouch for records nothing", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  h.decide();
  const service = await h.start(h.record());
  assert.equal(service.status("p").unserved, 0);
  // Not this route's to vouch for: nothing is recorded.
  for (const [projectId, source] of [
    ["p", { ...h.event("om_x1", "hello"), actorId: "ou_other" }],
    ["p", h.event("om_x2", "hello", { chatId: "oc_other" })],
    ["q", h.event("om_x3", "hello")],
    ["p", { chatType: "p2p", messageId: "om_x4", text: "hello" }],
    ["p", h.event("om_x5", "/cingcing-pilot start")],
  ])
    assert.equal(service.unserved(projectId, source, "transport_terminated"), null);
  assert.deepEqual(h.fenced(), []);
  assert.equal(service.status("p").unserved, 0);
  // A source the binding would have sealed is recorded as that seal.
  for (const [id, text, options, reason] of [
    ["om_decision_6", "start trial", undefined, "sealed_source"],
    ["om_late", "old input", { createTime: String(T0 - 1000) }, "before_handover"],
    ["om_notime", "no time", { createTime: null }, "missing_time"],
  ])
    assert.deepEqual(
      service.unserved("p", h.event(id, text, options), "transport_terminated"),
      { status: "ignored" },
    );
  assert.deepEqual(
    h.fenced().map((r) => [r.message_id, r.reason]),
    [
      ["om_decision_6", "sealed_source"],
      ["om_late", "before_handover"],
      ["om_notime", "missing_time"],
    ],
  );
  assert.equal(service.status("p").unserved, 0);
  // A timely source: the record is not a claim and does not deduplicate.
  const held = h.event("om_unserved1", "Remember WORD-unserved1. Reply OK.");
  assert.deepEqual(service.unserved("p", held, "transport_terminated"), { status: "ignored" });
  assert.deepEqual(h.fenced().at(-1), { message_id: "om_unserved1", reason: "transport_terminated" });
  assert.deepEqual(h.ledgerClaims(), []);
  assert.equal(service.status("p").unserved, 1);
  assert.equal(service.status("p").fenced, 4);
  assert.equal(h.claims(service, "om_unserved1", "Remember WORD-unserved1. Reply OK."), true);
  // The copy on a healthy transport is the one service; what is owed is gone,
  // the record stays as the trace.
  assert.deepEqual(
    await h.receive(service, "om_unserved1", "Remember WORD-unserved1. Reply OK."),
    { status: "received" },
  );
  await eventually(
    () => h.outbound.length === 1 && /stored WORD-unserved1/.test(h.outbound[0].text),
    "the served copy's reply",
  );
  assert.equal(h.outbound.length, 1);
  assert.match(h.outbound[0].text, /stored WORD-unserved1/);
  assert.deepEqual(h.ledgerClaims(), ["om_unserved1"]);
  assert.equal(service.status("p").unserved, 0);
  assert.equal(service.status("p").fenced, 4);
  // A further copy — recorded or received — is a duplicate, never a turn.
  assert.deepEqual(
    service.unserved("p", held, "transport_terminated"),
    { status: "duplicate" },
  );
  assert.deepEqual(
    await h.receive(service, "om_unserved1", "Remember WORD-unserved1. Reply OK."),
    { status: "duplicate" },
  );
  assert.equal(h.outbound.length, 1);
  await service.close();
  assert.equal(service.unserved("p", h.event("om_x9", "hello"), "transport_terminated"), null);
});

test("after a restart with the same ledger and the decision still in effect: old commands stay with the ordinary path, old sources stay fenced or duplicated, and only genuinely new input turns", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  h.decide();
  const first = await h.start(h.record());
  assert.deepEqual(
    await h.receive(first, "om_new1", "Remember WORD-handoff2. Reply OK."),
    { status: "received" },
  );
  // The callback settled on the durable receipt; the reply is the background
  // turn's own observation, and close stops the launch — so it must be seen
  // before the service closes.
  await eventually(() => h.outbound.length >= 1, "the first service's reply");
  await h.receive(first, "om_late", "old input", { createTime: String(T0 - 1) });
  await first.close();
  // Restart: a new route over the same ledger, the same decision, a later
  // arrival time. Nothing is judged by arrival time.
  const service = await h.start(h.record());
  assert.equal(service.status("p").status, "active");
  assert.equal(h.claims(service, "om_cmd2", "/cingcing-pilot stop"), false);
  assert.equal(h.claims(service, "om_decision_6", "start"), true);
  assert.equal(h.claims(service, "om_late", "old input", "oc_dm"), true);
  assert.equal(h.claims(service, "om_new1", "hello"), true);
  assert.deepEqual(await h.receive(service, "om_cmd2", "/cingcing-pilot stop"), { status: "ignored" });
  assert.deepEqual(await h.receive(service, "om_decision_6", "start"), { status: "ignored" });
  // The source created before the handover stays fenced even though it was
  // already fenced before the restart; the record is written once.
  assert.deepEqual(
    await h.receive(service, "om_late", "old input", { createTime: String(T0 - 1) }),
    { status: "ignored" },
  );
  assert.deepEqual(
    await h.receive(service, "om_new1", "Remember WORD-handoff2. Reply OK."),
    { status: "duplicate" },
  );
  assert.deepEqual(h.fenced(), [
    { message_id: "om_decision_6", reason: "sealed_source" },
    { message_id: "om_late", reason: "before_handover" },
  ]);
  assert.equal(h.outbound.length, 1);
  // A source created after the handover, arriving after the restart, turns.
  assert.deepEqual(
    await h.receive(service, "om_new2", "Remember WORD-handoff3. Reply OK."),
    { status: "received" },
  );
  assert.deepEqual(h.ledgerClaims(), ["om_new1", "om_new2"]);
  await eventually(
    () => h.outbound.length === 2 && /stored WORD-handoff3/.test(h.outbound[1].text),
    "the restart's reply",
  );
  assert.equal(h.outbound.length, 2);
  assert.match(h.outbound[1].text, /stored WORD-handoff3/);
});

test("the audience is the anchor's own private chat: the chat is derived from the trusted anchor, a proposal may only agree with it, and no other private chat is ever claimed", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  h.decide();
  // A proposal naming another chat is refused as a whole, with a diagnostic,
  // before any ledger opens: nothing of the anchor chat is swallowed.
  await assert.rejects(
    h.start(h.record(), { chatId: "oc_other" }),
    /chat differs from the owner pilot anchor/,
  );
  assert.equal(existsSync(h.file), false);
  // Owner and application come from the anchor as well: a project re-bound
  // to another application no longer matches the sealed anchor.
  h.commit((state) => {
    state.projects[0].appId = "cli_other";
  });
  await assert.rejects(
    h.start(h.record(), { appId: "cli_other" }),
    /differs from the owner pilot anchor/,
  );
  assert.equal(existsSync(h.file), false);
  h.commit((state) => {
    state.projects[0].appId = "cli_fixture";
  });
  // Omitted chat: derived from the anchor and pinned from the start.
  const service = await h.start(h.record());
  assert.equal(service.status("p").channelId, "dm:oc_dm");
  // Another private chat of the same owner and application: not claimed, so
  // it stays with the ordinary path; nothing is executed or sent for it.
  assert.equal(h.claims(service, "om_other", "hello", "oc_other"), false);
  assert.deepEqual(
    await h.receive(service, "om_other", "hello", { chatId: "oc_other" }),
    { status: "ignored" },
  );
  assert.deepEqual(h.outbound, []);
  assert.deepEqual(h.ledgerClaims(), []);
  assert.deepEqual(h.fenced(), []);
  // The anchor chat turns exactly once.
  assert.deepEqual(
    await h.receive(service, "om_new1", "Remember WORD-handoff4. Reply OK."),
    { status: "received" },
  );
  await eventually(() => h.outbound.length === 1, "the anchor chat's reply");
  assert.equal(h.outbound.length, 1);
  assert.equal(h.outbound[0].receiveId, "oc_dm");
});

test("a later non-closed pilot activation withdraws eligibility: the binding retires, new sources return to the ordinary path, the Claude claim stays durable", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  h.decide();
  const service = await h.start(h.record());
  await h.receive(service, "om_new1", "Remember WORD-handoff5. Reply OK.");
  assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
  // The pilot route is enabled again (the last activation reopened) while the
  // decision itself still stands: the reviewed history no longer matches.
  h.commit((state) => {
    state.managedRuntimeRoutes.activations = baseline(h.workspace);
  });
  await eventually(() => service.status("p").status === "retired", "retirement");
  assert.equal(h.claims(service, "om_new2", "hello"), false);
  assert.equal(h.claims(service, "om_new1", "hello"), true);
  assert.deepEqual(await h.receive(service, "om_new2", "hello"), { status: "ignored" });
  assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
});

test("trusted withdrawal: the route drains the project first; the record is withdrawn afterwards and a new composition is refused until a new decision", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  await assert.rejects(h.start(h.record()), /not in effect/);
  h.decide();
  const service = await h.start(h.record());
  await h.receive(service, "om_new1", "Remember WORD-handoff6. Reply OK.");
  // The served turn's reply was sent: nothing is settled as never answered.
  assert.deepEqual(await service.withdraw("p"), { abandoned: 0, neverServed: 0 });
  assert.equal(service.status("p").status, "retired");
  assert.equal(service.status("p").abandoned, 0);
  assert.equal(service.status("p").unconfirmed, 0);
  assert.equal(h.claims(service, "om_new2", "hello"), false);
  assert.equal(h.claims(service, "om_new1", "hello"), true);
  h.withdrawRecord();
  await assert.rejects(h.start(h.record()), /not in effect/);
  assert.deepEqual(h.ledgerClaims(), ["om_new1"]);
});

// A turn the model still holds when the withdrawal comes gets its bound (30 s)
// to finish on its own. Past it, with nothing unknown at stake, the sessions
// stop and the cut turn is settled as never answered — kept in the ledger as
// uncertain with the stop's own reason, no reply ever sent — and the withdrawal
// resolves within that one bound.
test("a turn the model still holds at the withdrawal gets its bound, is then stopped and settled as never answered: the withdrawal resolves within one bound past it, the cut turn kept uncertain with the stop's reason and no reply ever sent", { timeout: 120000 }, async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  h.decide();
  const service = await h.start(h.record());
  h.hold.on = true;
  const first = h.receive(service, "om_new1", "Remember WORD-bound1. Reply OK.");
  await eventually(() => h.hold.requests === 1, "the held model request");
  const startedAt = Date.now();
  assert.deepEqual(await service.withdraw("p"), { abandoned: 1, neverServed: 0 });
  const elapsed = Date.now() - startedAt;
  t.diagnostic("a withdrawal over a turn the model held resolved in " + elapsed + " ms");
  assert.ok(elapsed >= 29_000 && elapsed < 59_000, "one bound given, not two: " + elapsed);
  assert.deepEqual(await first, { status: "received" });
  assert.deepEqual(h.ledgerTurns(), [
    { source_key: "om_new1", status: "uncertain", uncertain_reason: "physical_stop_unreconciled" },
  ]);
  assert.deepEqual(h.settled(), [{ kind: "interrupted", source_key: "om_new1" }]);
  // No reply was ever sent; the only wire traffic is the cut turn's failure
  // notice (the held model request died with the stopped sessions — the
  // settled fact is uncertain/provider_unavailable).
  assert.deepEqual(h.outbound.map(({ text }) => text), [
    "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。",
  ]);
  assert.equal(h.hold.requests, 1);
  assert.equal(service.status("p").status, "retired");
  assert.equal(service.status("p").abandoned, 1);
  assert.equal(service.status("p").unconfirmed, 0);
  h.hold.open();
});

// The bound's own refusal. A reply whose transport send is still in flight when
// both bounds expired (the send keeps its own timeout in production) leaves the
// withdrawal refusing with the typed in-flight refusal after the sessions
// stopped: the record untouched, nothing settled, the send neither resent nor
// marked, the route serving on. Once the send ended well, the withdrawal
// resolves, the turn judged by its receipt.
test("a reply whose transport send is still in flight past both bounds: the withdrawal stops the sessions and refuses with claude_handover_turn_in_flight (the record untouched, nothing settled, the send neither resent nor marked, the route serving on), then resolves once the send ended well, the turn judged by its receipt", { timeout: 180000 }, async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  h.decide();
  const service = await h.start(h.record());
  h.send.hang = true;
  const first = h.receive(service, "om_new1", "Remember WORD-bound2. Reply OK.");
  await eventually(() => h.send.inFlight === 1, "the send in flight");
  const startedAt = Date.now();
  await assert.rejects(service.withdraw("p"), { code: "claude_handover_turn_in_flight" });
  const elapsed = Date.now() - startedAt;
  t.diagnostic("a withdrawal refused by a send in flight past both bounds resolved in " + elapsed + " ms");
  assert.ok(elapsed >= 59_000 && elapsed < 95_000, "both bounds were given: " + elapsed);
  assert.equal(h.outbound.length, 0);
  assert.deepEqual(h.settled(), []);
  assert.deepEqual(h.ledgerTurns(), [
    { source_key: "om_new1", status: "completed", uncertain_reason: null },
  ]);
  assert.deepEqual(h.deliveries(), [{ state: "sending" }]);
  const during = service.status("p");
  assert.equal(during.status, "active");
  assert.equal(during.pending, 1);
  assert.equal(during.abandoned, 0);
  assert.equal(during.unconfirmed, 1);
  // The send ends well: its receipt is recorded, nothing is resent.
  h.send.open();
  assert.deepEqual(await first, { status: "received" });
  // The callback settled at the receipt; the send's own end and its recorded
  // receipt are observations that land now.
  await eventually(
    () => h.outbound.length === 1 && h.deliveries()[0]?.state === "sent",
    "the send's end and receipt",
  );
  assert.equal(h.outbound.length, 1);
  assert.equal(h.outbound[0].text, "stored WORD-bound2\n\n【IDLE】");
  assert.deepEqual(h.deliveries(), [{ state: "sent" }]);
  assert.deepEqual(await service.withdraw("p"), { abandoned: 0, neverServed: 0 });
  assert.equal(service.status("p").status, "retired");
  assert.equal(service.status("p").abandoned, 0);
  assert.equal(service.status("p").unconfirmed, 0);
  assert.deepEqual(h.settled(), []);
  assert.equal(h.outbound.length, 1);
});

test("a source that reached the route behind a turn the withdrawal cuts off — claimed only when its own turn began after the cut — and provably never started: marked never served in the ledger (visible, with the dispatch's refusal), the withdrawal resolving with it counted — its claim stands (a redelivery stays out, never a replay, never the ordinary path; no model request, no reply), across a restart of the route, the receipt never saying it ran, and another project's sources untouched", { timeout: 180000 }, async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace));
  h.decide();
  const service = await h.start(h.record());
  h.hold.on = true;
  const first = h.receive(service, "om_new1", "Remember WORD-q1. Reply OK.");
  await eventually(() => h.hold.requests === 1, "the held model request");
  // A second source reaches the route while the first turn is in flight: the
  // real ingress chains it behind the turn (one callback per source).
  const second = h.receive(service, "om_new2", "Remember WORD-q2. Reply OK.");
  assert.deepEqual(await service.withdraw("p"), { abandoned: 1, neverServed: 1 });
  // The cut turn is settled as never answered; the queued source never asked
  // the model, and its dispatch was refused before any launch.
  assert.deepEqual(await first, { status: "received" });
  assert.deepEqual(await second, { status: "received" });
  assert.equal(h.hold.requests, 1);
  // No model request and no reply: the only wire traffic is the cut turn's
  // failure notice and the queued source's session-conflict notice.
  assert.deepEqual(h.outbound.map(({ text }) => text), [
    "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。",
    "【阻塞】这条消息没有执行：上一轮对话尚未结束。请稍后重新发送。",
  ]);
  assert.deepEqual(h.ledgerTurns(), [
    { source_key: "om_new1", status: "uncertain", uncertain_reason: "physical_stop_unreconciled" },
  ]);
  const queued = h.rows("SELECT code, launch, session FROM managed_dispatches WHERE source_key='om_new2'");
  assert.equal(queued.length, 1);
  assert.equal(queued[0].launch, null);
  assert.equal(queued[0].session, null);
  assert.ok(queued[0].code, "refused before any launch");
  // Marked never served: durable, with the refusal it was refused with.
  assert.deepEqual(h.fenced(), [
    { message_id: "om_new2", reason: "withdrawn_before_turn" },
  ]);
  assert.deepEqual(h.settled(), [{ kind: "interrupted", source_key: "om_new1" }]);
  assert.equal(service.status("p").status, "retired");
  assert.equal(service.status("p").abandoned, 1);
  assert.equal(service.status("p").neverServed, 1);
  assert.equal(service.status("p").unconfirmed, 0);
  // The claim stands: a redelivery of the queued source is kept out of the
  // retired route (ignored — never a replay, never the ordinary path, and
  // never a receipt saying it ran) and the ledger records no turn for it.
  assert.deepEqual(await h.receive(service, "om_new2", "Remember WORD-q2. Reply OK."), { status: "ignored" });
  assert.equal(service.claims("p", "oc_dm", "om_new2", "x"), true);
  assert.equal(h.hold.requests, 1);
  assert.deepEqual(h.ledgerClaims(), ["om_new1", "om_new2"]);
  assert.deepEqual(h.ledgerTurns(), [
    { source_key: "om_new1", status: "uncertain", uncertain_reason: "physical_stop_unreconciled" },
  ]);
  // Across a restart of the route on the same ledger (the record withdrawn,
  // a new decision in effect): the mark, the claim and the settlement read
  // the same, the claim still denies the ordinary path, and a redelivery of
  // the never-served source stays out (ignored: it predates the new decision
  // — never a replay); the mark keeps its reason.
  await h.withdrawRecord();
  await service.close();
  h.decide(T0 + 120000);
  const again = await h.start(h.record());
  assert.deepEqual(again.status("p"), { status: "active", channelId: "dm:oc_dm", pending: 0, fenced: 1, unserved: 0, abandoned: 1, neverServed: 1, unconfirmed: 0, resumable: 0, stranded: 0, interrupted: 0, refused: 0, refusedBeforeStart: 0, drained: 0 });
  assert.equal(again.claims("p", "oc_dm", "om_new2", "x"), true);
  assert.deepEqual(await h.receive(again, "om_new2", "Remember WORD-q2. Reply OK."), { status: "ignored" });
  assert.equal(h.hold.requests, 1);
  assert.deepEqual(h.fenced(), [
    { message_id: "om_new2", reason: "withdrawn_before_turn" },
  ]);
  // Another project's sources are not this route's to mark.
  assert.deepEqual(h.rows("SELECT project FROM claude_fenced_sources"), [{ project: "p" }]);
  assert.deepEqual(h.rows("SELECT DISTINCT project FROM claude_dm_sources"), [{ project: "p" }]);
  h.hold.open();
});

test("a profile whose executable cannot be opened is refused at composition, before any ledger opens", async (t) => {
  const h = await harness(t, (workspace) => formallyClosedVariant(workspace), {
    executable: "/nonexistent/claude",
  });
  h.decide();
  await assert.rejects(h.start(h.record()), /executable unavailable/);
  assert.equal(existsSync(h.file), false);
});
