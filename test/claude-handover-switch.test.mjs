// The explicit switch step on a temporary site, through the real atomic
// plugin's handler: the candidate is derived read-only, then each change —
// the ledger identity, the writer's release, the private-chat binding —
// refuses the switch before the trusted writer is asked and leaves the old
// path untouched; only the unchanged, settled site reaches the handler, which
// appends exactly the candidate. The record/assertLive acceptance of an
// unavailable pilot start is checked both ways. No host, model or Feishu.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAtomicPlugin } from "../src/main.mjs";
import { Store } from "../src/core.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import {
  ownerPilotApprovalId,
  ownerPilotChannelId,
} from "../src/managed-owner-pilot-contract.mjs";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../scripts/release/pilot-settlement.mjs";
import {
  claudeHandoverProposal,
  claudeHandoverSwitchReceiptRefusal,
  claudeHandoverSwitchRefusal,
  pilotStartCurrent,
} from "../scripts/release/claude-handover-proposal.mjs";
import { sha } from "../scripts/release/owner-pilot-site.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

const oldEntries = [
  "start-owner-pilot",
  "prepare-owner-pilot-successor",
  "prepare-independent-owner-pilot",
];
const profile = {
  id: "claude-fixture",
  provider: "claude",
  mode: "fixture",
  executable: process.execPath,
  model: "m",
  contractVersion: "claude-dm-v1",
  contract: "c",
  endpoint: "http://127.0.0.1:9",
};
// The Claude private-chat ledger the atomic entry keeps beside its Core file
// (the pilot ledger above is another file), and the launch states it records,
// in id order (read-only, a fresh connection each time: the route holds its own).
const claudeLedgerPath = (s) => join(s.root, "managed-claude.sqlite");
const claudeLaunches = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT state FROM managed_launches ORDER BY id").all().map((r) => r.state);
  } finally {
    db.close();
  }
};

// A temporary site as the switch step finds it: the settled v6 ledger beside a
// Core file with the anchor, the formally closed route and the owner's private
// decision callback, and the atomic plugin holding the writer.
async function site(t) {
  const f = await fixture(t);
  await f.seed();
  const root = f.domain.actualRoot;
  const workspace = join(f.base, "workspace");
  const ledgerFile = join(root, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  t.after(() => db.close());
  db.exec(`INSERT INTO agents VALUES('p','FAKE-OWNER');
    INSERT INTO channels VALUES('p','${ownerPilotChannelId}','private','FAKE-OWNER');
    INSERT INTO conversations VALUES('c','p','${ownerPilotChannelId}','FAKE-OWNER');`);
  db.prepare("INSERT INTO managed_enrollments VALUES('e','c',?,'FAKE-OWNER',1,?,'prof',0)").run(ownerPilotApprovalId, workspace);
  db.prepare("INSERT INTO managed_launches VALUES('l','e','FAKE-OWNER',?,'stopped','closed','receipt:stopped')").run(workspace);
  db.exec(`INSERT INTO managed_enrollment_lifecycle VALUES('e','disabled','shutdown');
    INSERT INTO managed_processes VALUES('l','app-server','app-server',4242,'receipt:exited');`);
  const anchor = {
    approvalId: ownerPilotApprovalId,
    projectId: "p",
    chatId: "oc_dm",
    appId: "FAKE-APP",
    ownerId: "FAKE-OWNER",
    bindingRevision: 0,
    ledgerFileId: pilotLedgerFileId(ledgerFile),
  };
  const history = {
    activationId: "op_1",
    approvalId: ownerPilotApprovalId,
    approvalRevision: 1,
    scope: { projectId: "p", channelId: ownerPilotChannelId, agentId: "owner" },
    sourceAudience: { externalChatId: "oc_dm", chatType: "p2p" },
    actorId: "FAKE-OWNER",
    endpoint: { endpointId: "FAKE-APP", appId: "FAKE-APP", brand: "feishu", ownerId: "FAKE-OWNER" },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: workspace,
    profileId: "prof",
    profileRevision: 1,
    contractVersion: "cv",
    costApprovalId: "cost",
    state: "blocked",
    code: "closed",
    enrollmentId: "e",
    sources: [
      {
        sourceKey: "om_decision_1",
        eventId: "evt_1",
        inputDigest: "d".repeat(64),
        route: "managed",
        state: "admitted",
        code: "managed_admitted",
        dispatchId: "dsp_1",
      },
    ],
  };
  const file = join(root, "state.json");
  const store = new Store(file);
  await store.load();
  await store.transact((s) => {
    s.messages.push({
      id: randomUUID(),
      projectId: "p",
      direction: "inbound",
      kind: "decision",
      target: { id: "owner", terminalHandle: "t", worktreeId: "w", workspacePath: workspace, harness: "codex" },
      status: "received",
      createdAt: 1,
      source: {
        eventId: "evt_decision",
        messageId: "om_decision",
        chatId: "oc_dm",
        actorId: "FAKE-OWNER",
        value: { projectId: "p", decisionId: "dec_1", version: 1, choice: "start" },
      },
    });
  });
  // The retained history and the anchor as a previous composition left them on
  // disk; Core validates them when the plugin loads the file.
  writeFileSync(
    file,
    JSON.stringify({
      ...JSON.parse(readFileSync(file, "utf8")),
      ownerPilotLedger: anchor,
      managedRuntimeRoutes: { version: 1, activations: [history] },
    }),
    { mode: 0o600 },
  );
  const proposalFile = join(root, "claude-proposal.json");
  writeFileSync(proposalFile, JSON.stringify({ version: 1, projectId: "p", profile }));
  const disk = async () => JSON.parse(await readFileSync(file, "utf8"));
  // Staging's read-only view: the state on disk, the ledger, the candidate.
  const derive = async () =>
    claudeHandoverProposal({
      file: proposalFile,
      state: await disk(),
      projectId: "p",
      settlement: pilotSettlement({ ledgerFile, state: await disk(), projectId: "p" }),
    });
  // The candidate as the publisher would compose it: the atomic plugin with
  // the site's inputs and, like the formal candidate, the proposal it carries
  // (`claude`: { projects, profile }; none = a candidate without a proposal).
  const activate = async (claude) => {
    const current = { ok: true };
    const plugin = createAtomicPlugin(
      f.host,
      {
        ...f.config,
        assertOwnerPilotSiteCurrent() {
          if (!current.ok)
            throw Object.assign(new Error("Owner pilot site is not current"), { code: "OWNER_PILOT_SITE_STALE" });
        },
        ownerPilotStartupInputs: {
          sourceCommit: launch.buildSourceCommit,
          stableAdministratorInputs: true,
          independentConfigServer: "absent",
        },
        ...(claude ? { managedClaudeRouting: claude } : {}),
      },
      { native: null, orca: { async workspaces() { return []; }, async send() { return { status: "input_accepted" }; } } },
    );
    f.handle = plugin;
    const instance = await plugin.ready;
    await instance.recovery;
    const call = (name, input = { projectId: "p" }) => f.handlers.get(name)(input);
    return {
      snapshot: () => call("snapshot"),
      decide: () => call("decide-owner-pilot-claude-handover"),
      withdraw: () => call("withdraw-owner-pilot-claude-handover"),
      oldEntries: () => oldEntries.map((name) => [name, () => call(name)]),
      async close() {
        await plugin.close();
        f.handle = null;
      },
    };
  };
  // The switch step as staging performs it, up to (not including) the decide.
  const check = async (a, handover) => {
    const state = await disk();
    const snapshot = await a.snapshot();
    const settlement = pilotSettlement({ ledgerFile, state, projectId: "p" });
    return claudeHandoverSwitchRefusal({ handover, state, settlement, snapshot, switched: null });
  };
  return { f, root, file, ledgerFile, db, anchor, history, proposalFile, disk, derive, activate, check };
}

test("the switch refuses a replaced ledger, an unreleased writer and a changed private chat without touching the old path, then the trusted handler appends the unchanged candidate and composes the route in the same instance", { timeout: 180000 }, async (t) => {
  const s = await site(t);
  const derived = await s.derive();
  const a = await s.activate({ projects: derived.proposal.projects, profile });
  try {
    const { handover } = derived;
    assert.deepEqual(derived.proposal.projects[0], {
      projectId: "p",
      ownerId: "FAKE-OWNER",
      appId: "FAKE-APP",
      chatId: "oc_dm",
      handoff: {
        version: 1,
        anchorDigest: handoverDigest(s.anchor),
        activationsDigest: handoverDigest([s.history]),
      },
    });
    const before = sha(await readFileSync(s.file, "utf8"));
    assert.equal(await s.check(a, handover), null);
    const oldPath = async () => {
      for (const [name, run] of a.oldEntries())
        await assert.rejects(run, { code: "atomic_managed_unavailable" }, name);
    };
    await oldPath();
    // (1) The ledger identity: a byte-identical file replacing the retained one.
    const kept = s.ledgerFile + ".kept";
    renameSync(s.ledgerFile, kept);
    copyFileSync(kept, s.ledgerFile);
    let refused = await s.check(a, handover);
    assert.equal(refused.code, "CLAUDE_HANDOVER_UNSETTLED");
    assert.match(refused.message, /Retained owner approval or physical ledger changed/);
    assert.equal(sha(await readFileSync(s.file, "utf8")), before);
    await oldPath();
    renameSync(s.ledgerFile, s.ledgerFile + ".copy");
    renameSync(kept, s.ledgerFile);
    assert.equal(await s.check(a, handover), null);
    // (2) The writer's release: a reservation left, a process without a receipt.
    s.db.prepare("INSERT INTO managed_workspace_reservations VALUES(?,'l')").run(join(s.f.base, "workspace"));
    refused = await s.check(a, handover);
    assert.equal(refused.code, "CLAUDE_HANDOVER_UNSETTLED");
    assert.match(refused.message, /cleanup unconfirmed/);
    assert.equal(sha(await readFileSync(s.file, "utf8")), before);
    await oldPath();
    s.db.exec("DELETE FROM managed_workspace_reservations; UPDATE managed_processes SET exit_receipt=NULL");
    refused = await s.check(a, handover);
    assert.equal(refused.code, "CLAUDE_HANDOVER_UNSETTLED");
    assert.equal(sha(await readFileSync(s.file, "utf8")), before);
    s.db.exec("UPDATE managed_processes SET exit_receipt='receipt:exited'");
    assert.equal(await s.check(a, handover), null);
    // (3) The private-chat binding on disk: the owner's callback came from
    // another chat; the anchor pins another chat; the project re-bound.
    const original = await readFileSync(s.file, "utf8");
    const state = JSON.parse(original);
    state.messages.at(-1).source.chatId = "oc_other";
    writeFileSync(s.file, JSON.stringify(state));
    refused = await s.check(a, handover);
    assert.equal(refused.code, "CLAUDE_HANDOVER_BINDING");
    assert.match(refused.message, /private chat binding changed/);
    const reanchored = JSON.parse(original);
    reanchored.ownerPilotLedger.chatId = "oc_other";
    writeFileSync(s.file, JSON.stringify(reanchored));
    refused = await s.check(a, handover);
    assert.equal(refused.code, "CLAUDE_HANDOVER_BINDING");
    assert.match(refused.message, /anchor changed/);
    const rebound = JSON.parse(original);
    rebound.projects[0].bindingRevision = 1;
    writeFileSync(s.file, JSON.stringify(rebound));
    refused = await s.check(a, handover);
    assert.equal(refused.code, "CLAUDE_HANDOVER_BINDING");
    writeFileSync(s.file, original);
    assert.equal(sha(await readFileSync(s.file, "utf8")), before);
    await oldPath();
    // Only the unchanged, settled site reaches the real trusted handler.
    assert.equal(await s.check(a, handover), null);
    // Before the decision the carried handoff is not in effect: nothing is
    // composed for the target and nothing is fenced (the route is suspended
    // as a whole, with its code visible).
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, {
      projectId: "p",
      status: "suspended",
      code: "managed_claude_unavailable",
      fenced: false,
    });
    const entry = await a.decide();
    assert.equal(entry.anchorDigest, handover.anchorDigest);
    assert.equal(entry.activationsDigest, handover.activationsDigest);
    // The same instance composed the route for the persisted decision: the
    // receipt says so and the target-level state is visible.
    assert.deepEqual(entry.routing, { status: "composed" });
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    const after = await s.disk();
    assert.equal(
      claudeHandoverSwitchReceiptRefusal({ handover, entry, state: after, snapshot: await a.snapshot() }),
      null,
    );
    // The record holds the decision alone; the routing state is the receipt's.
    const { routing, ...persisted } = entry;
    assert.deepEqual(after.ownerPilotClaudeHandover, { version: 1, projectId: "p", handovers: [persisted] });
    for (const [name, run] of a.oldEntries())
      await assert.rejects(run, { code: "owner_pilot_handed_over" }, name);
    // The same decision asked again is composed nothing again: the same entry,
    // no second record.
    const againEntry = await a.decide();
    assert.deepEqual(againEntry, entry);
    assert.deepEqual((await s.disk()).ownerPilotClaudeHandover, { version: 1, projectId: "p", handovers: [persisted] });
    // Run again without a receipt and without proof of the candidate start:
    // Core's record may be this candidate's decision, but a runtimeId or equal
    // digests do not tell two starts apart — the step refuses and leaves the
    // record to controlled recovery (test/claude-handover-switch-receipt has
    // the proven re-issue); it never decides again.
    const again = await s.check(a, handover);
    assert.equal(again.code, "CLAUDE_HANDOVER_GENERATION");
    assert.equal(
      claudeHandoverSwitchRefusal({
        handover,
        state: after,
        settlement: pilotSettlement({ ledgerFile: s.ledgerFile, state: after, projectId: "p" }),
        snapshot: await a.snapshot(),
        switched: { stage: "x", entry: { projectId: "p", ...entry } },
      }).code,
      "CLAUDE_HANDOVER_ALREADY_SWITCHED",
    );
    // record/assertLive: an unavailable start is current only for this stage's
    // switched handover; unknown or mismatched reports are not.
    const snapshot = await a.snapshot();
    assert.equal(snapshot.ownerPilotStartAvailable, false);
    assert.equal(pilotStartCurrent(snapshot, { handover, switched: { entry: { projectId: "p", ...entry } } }), null);
    assert.equal(
      pilotStartCurrent(snapshot, { handover: { ...handover, inEffect: { decidedAt: entry.decidedAt, notBefore: entry.notBefore } } }),
      null,
    );
    assert.equal(pilotStartCurrent(snapshot).code, "PILOT_START_UNAVAILABLE");
    assert.equal(pilotStartCurrent(snapshot, { handover }).code, "PILOT_START_UNAVAILABLE");
    assert.equal(pilotStartCurrent(snapshot, { switched: { entry: { projectId: "p", ...entry } } }).code, "PILOT_START_UNAVAILABLE");
    assert.equal(pilotStartCurrent(snapshot, { handover, switched: { entry: { projectId: "p", ...entry, decidedAt: entry.decidedAt + 1 } } }).code, "PILOT_START_UNAVAILABLE");
    assert.equal(pilotStartCurrent({ ...snapshot, ownerPilotClaudeHandover: { ...snapshot.ownerPilotClaudeHandover, projectId: "q" } }, { handover, switched: { entry: { projectId: "p", ...entry } } }).code, "PILOT_START_UNAVAILABLE");
    assert.equal(pilotStartCurrent({ ...snapshot, ownerPilotStartAvailable: true, ownerPilotClaudeHandover: undefined }), null);
    // The candidate derived while the handover is in effect is verified, not decided.
    const live = { ...handover, inEffect: { decidedAt: entry.decidedAt, notBefore: entry.notBefore } };
    assert.equal(await s.check(a, live), null);
    assert.equal((await s.check(a, { ...live, inEffect: { decidedAt: entry.decidedAt + 1, notBefore: entry.notBefore } })).code, "CLAUDE_HANDOVER_BINDING");
    assert.ok(existsSync(s.proposalFile));
  } finally {
    await a.close();
  }
});

test("a candidate that carries no handoff refuses the decision before any write; the old path is unchanged", { timeout: 180000 }, async (t) => {
  const s = await site(t);
  const a = await s.activate();
  try {
    const { handover } = await s.derive();
    assert.equal(await s.check(a, handover), null);
    const before = sha(await readFileSync(s.file, "utf8"));
    await assert.rejects(a.decide(), { code: "OWNER_PILOT_HANDOVER_NOT_CARRIED" });
    assert.equal(sha(await readFileSync(s.file, "utf8")), before);
    assert.equal((await s.disk()).ownerPilotClaudeHandover, undefined);
    for (const [name, run] of a.oldEntries())
      await assert.rejects(run, { code: "atomic_managed_unavailable" }, name);
  } finally {
    await a.close();
  }
});

test("a composition that fails after the decision keeps the decision, fences the target visibly, resumes without a second decision, refuses its withdrawal (no ledger to confirm a drain from: an absent path is no evidence) and is released by the trusted withdrawal once the cause is repaired and the site composes again", { timeout: 180000 }, async (t) => {
  const s = await site(t);
  const derived = await s.derive();
  let entry;
  // The executable the staging verified is gone by the time the decision
  // composes (the read-only pre-check only narrows the window).
  let a = await s.activate({
    projects: derived.proposal.projects,
    profile: { ...profile, executable: join(s.f.base, "absent-claude") },
  });
  try {
    const { handover } = derived;
    assert.equal(await s.check(a, handover), null);
    entry = await a.decide();
    assert.equal(entry.anchorDigest, handover.anchorDigest);
    assert.deepEqual(entry.routing, { status: "suspended", code: "managed_claude_unavailable" });
    const suspended = { projectId: "p", status: "suspended", code: "managed_claude_unavailable", fenced: true };
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, suspended);
    const { routing, ...persisted } = entry;
    assert.deepEqual((await s.disk()).ownerPilotClaudeHandover, { version: 1, projectId: "p", handovers: [persisted] });
    // The decision alone is the exclusion: the old pilot entries refuse.
    for (const [name, run] of a.oldEntries())
      await assert.rejects(run, { code: "owner_pilot_handed_over" }, name);
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
    // Resumed: the same decision composed again, failing again — no second
    // record, the target stays fenced with the same code.
    const resumed = await a.decide();
    assert.deepEqual(resumed, entry);
    assert.deepEqual((await s.disk()).ownerPilotClaudeHandover, { version: 1, projectId: "p", handovers: [persisted] });
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, suspended);
    // The composition failed before any ledger opened: there is nothing a
    // withdrawal could confirm a drain from — not even an absent path, which
    // looks exactly like a run, a shutdown and a deleted ledger. The trusted
    // withdrawal refuses before the record: the decision and its fence stay,
    // the old entries still refuse by the handover, and the boundary is
    // released (a crossing resumption is admitted).
    assert.equal(existsSync(claudeLedgerPath(s)), false);
    await assert.rejects(a.withdraw(), { code: "claude_handover_drain_unconfirmed" });
    assert.deepEqual((await s.disk()).ownerPilotClaudeHandover, { version: 1, projectId: "p", handovers: [persisted] });
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, suspended);
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, false);
    for (const [name, run] of a.oldEntries())
      await assert.rejects(run, { code: "owner_pilot_handed_over" }, name);
    assert.deepEqual(await a.decide(), entry);
    assert.deepEqual((await s.disk()).ownerPilotClaudeHandover, { version: 1, projectId: "p", handovers: [persisted] });
  } finally {
    await a.close();
  }
  // The cause repaired (the candidate re-staged with the executable back):
  // the activation composes the route for the record in effect — no second
  // decision, nothing launched without a source — and the trusted withdrawal
  // drains through it and releases the fence: the old path is back exactly
  // as before the decision (no rollback needed).
  a = await s.activate({ projects: derived.proposal.projects, profile });
  try {
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal(existsSync(claudeLedgerPath(s)), true);
    assert.deepEqual(claudeLaunches(claudeLedgerPath(s)), []);
    const withdrawn = await a.withdraw();
    assert.equal(withdrawn.decidedAt, entry.decidedAt);
    assert.ok(withdrawn.withdrawnAt >= entry.decidedAt);
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.equal((await a.snapshot()).ownerPilotStartAvailable, true);
    for (const [name, run] of a.oldEntries())
      await assert.rejects(run, { code: "atomic_managed_unavailable" }, name);
    const after = await s.disk();
    assert.equal(after.ownerPilotClaudeHandover.handovers.length, 1);
    assert.equal(after.ownerPilotClaudeHandover.handovers[0].withdrawnAt, withdrawn.withdrawnAt);
    // A new decision after the withdrawal is a new entry (the proof is checked
    // again); the route is composed now.
    const fresh = await a.decide();
    assert.equal(fresh.decidedAt >= withdrawn.withdrawnAt, true);
    assert.deepEqual(fresh.routing, { status: "composed" });
    assert.equal((await s.disk()).ownerPilotClaudeHandover.handovers.length, 2);
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    assert.deepEqual(claudeLaunches(claudeLedgerPath(s)), []);
  } finally {
    await a.close();
  }
});

test("two concurrent decisions on the same project compose once: the second is refused as busy and leaves the record to the first", { timeout: 180000 }, async (t) => {
  const s = await site(t);
  const derived = await s.derive();
  const a = await s.activate({ projects: derived.proposal.projects, profile });
  try {
    assert.equal(await s.check(a, derived.handover), null);
    const [first, second] = await Promise.allSettled([a.decide(), a.decide()]);
    assert.equal(first.status, "fulfilled");
    assert.equal(second.status, "rejected");
    assert.equal(second.reason.code, "claude_handover_busy");
    assert.deepEqual(first.value.routing, { status: "composed" });
    const { routing, ...persisted } = first.value;
    const record = (await s.disk()).ownerPilotClaudeHandover;
    assert.deepEqual(record, { version: 1, projectId: "p", handovers: [persisted] });
    assert.equal(record.handovers.length, 1);
    assert.deepEqual((await a.snapshot()).ownerPilotClaudeRouting, { projectId: "p", status: "composed" });
    // A later retry of the same decision is the idempotent resumption.
    assert.deepEqual(await a.decide(), first.value);
    assert.equal((await s.disk()).ownerPilotClaudeHandover.handovers.length, 1);
  } finally {
    await a.close();
  }
});
