import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConversationStore } from "../src/conversation-store.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import { decideOwnerPilotHandover, handoverDigest, ownerPilotHandoverInEffect, withdrawOwnerPilotHandover } from "../src/managed-owner-pilot-handover.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../scripts/release/pilot-settlement.mjs";
import { claudeHandoverProposal } from "../scripts/release/claude-handover-proposal.mjs";
import { sha } from "../scripts/release/owner-pilot-site.mjs";

// A formally closed pilot route in Core beside its settled v6 ledger.
function site(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-claude-proposal-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  t.after(() => db.close());
  db.exec(`INSERT INTO agents VALUES('p','owner'); INSERT INTO channels VALUES('p','dm:owner','private','owner');
    INSERT INTO conversations VALUES('c','p','dm:owner','owner');`);
  db.prepare("INSERT INTO managed_enrollments VALUES('e','c',?,'owner',1,'/tmp/ws','profile',0)").run(ownerPilotApprovalId);
  db.exec(`INSERT INTO managed_enrollment_lifecycle VALUES('e','disabled','shutdown');
    INSERT INTO managed_launches VALUES('l','e','owner','/tmp/ws','stopped','closed','receipt:stopped');
    INSERT INTO managed_processes VALUES('l','app-server','app-server',4242,'receipt:exited');`);
  const anchor = {
    approvalId: ownerPilotApprovalId,
    projectId: "p",
    ownerId: "owner",
    appId: "app",
    chatId: "oc_dm",
    bindingRevision: 1,
    ledgerFileId: pilotLedgerFileId(ledgerFile),
  };
  const activation = {
    activationId: "op_1",
    approvalId: ownerPilotApprovalId,
    enrollmentId: "e",
    state: "blocked",
    code: "closed",
    scope: { projectId: "p", channelId: "dm:owner", agentId: "owner" },
    sourceAudience: "oc_dm",
    actorId: "owner",
    endpoint: "app",
    sources: [
      { sourceKey: "om_1", eventId: "evt_1", inputDigest: "d".repeat(64), route: "managed", state: "admitted", code: "managed_admitted", dispatchId: "dsp_1" },
    ],
  };
  const stateFile = join(dir, "state.json");
  const write = (state) => writeFileSync(stateFile, JSON.stringify(state));
  write({
    projects: [{ id: "p", status: "active", ownerId: "owner", appId: "app", workspacePath: dir, bindingRevision: 1 }],
    ownerPilotLedger: anchor,
    managedRuntimeRoutes: { version: 1, activations: [activation] },
  });
  const profile = { id: "claude-fixture", provider: "claude", mode: "fixture", executable: process.execPath, model: "m", contractVersion: "claude-dm-v1", contract: "c", endpoint: "http://127.0.0.1:9" };
  const proposalFile = (input) => {
    const file = join(dir, "claude-proposal.json");
    writeFileSync(file, JSON.stringify(input));
    return file;
  };
  const derive = (input = { version: 1, projectId: "p", profile }, patch = () => {}) => {
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    patch(state);
    return claudeHandoverProposal({
      file: proposalFile(input),
      state,
      projectId: "p",
      settlement: pilotSettlement({ ledgerFile, state, projectId: "p" }),
    });
  };
  return { dir, ledgerFile, db, stateFile, anchor, activation, profile, proposalFile, derive };
}

test("a read-only Claude proposal pins the anchor project and records what the switch step decides", t => {
  const s = site(t);
  const before = sha(readFileSync(s.stateFile));
  const { proposal, handover } = s.derive();
  assert.deepEqual(proposal.projects, [{
    projectId: "p",
    ownerId: "owner",
    appId: "app",
    chatId: "oc_dm",
    handoff: { version: 1, anchorDigest: handoverDigest(s.anchor), activationsDigest: handoverDigest([s.activation]) },
  }]);
  assert.deepEqual(proposal.profile, s.profile);
  assert.equal(handover.projectId, "p");
  assert.equal(handover.anchorDigest, proposal.projects[0].handoff.anchorDigest);
  assert.equal(handover.activationsDigest, proposal.projects[0].handoff.activationsDigest);
  assert.equal(handover.settlement.enrollmentId, "e");
  assert.equal(handover.settlement.schema, 6);
  assert.equal(sha(readFileSync(s.stateFile)), before);
  // Nothing in Core names a handover yet: the decision is the trusted writer's.
  const state = JSON.parse(readFileSync(s.stateFile, "utf8"));
  assert.equal(ownerPilotHandoverInEffect(state, "p"), null);
  // Acceptance on a temporary copy: the trusted decision appends exactly the
  // digests the candidate carries, and the proposal then matches Core.
  const copy = structuredClone(state);
  const entry = decideOwnerPilotHandover(copy, { projectId: "p", decidedAt: 10, notBefore: 10 });
  assert.equal(entry.anchorDigest, handover.anchorDigest);
  assert.equal(entry.activationsDigest, handover.activationsDigest);
  const live = ownerPilotHandoverInEffect(copy, "p");
  assert.equal(live.anchorDigest, proposal.projects[0].handoff.anchorDigest);
  assert.equal(live.activationsDigest, proposal.projects[0].handoff.activationsDigest);
  assert.equal(live.notBefore, 10);
});

test("a Claude proposal refuses whatever the switch step would refuse, without writing", t => {
  const s = site(t);
  const codes = (input, patch) => {
    try {
      s.derive(input, patch);
      return null;
    } catch (error) {
      return error.code;
    }
  };
  assert.equal(codes({ version: 1, projectId: "p" }), "CLAUDE_PROPOSAL_INVALID");
  assert.equal(codes({ version: 1, projectId: "p", profile: s.profile, extra: 1 }), "CLAUDE_PROPOSAL_INVALID");
  assert.equal(codes({ version: 2, projectId: "p", profile: s.profile }), "CLAUDE_PROPOSAL_INVALID");
  assert.equal(codes({ version: 1, projectId: "q", profile: s.profile }), "CLAUDE_PROPOSAL_PROJECT");
  // Core: the pilot route is not formally closed, or a handover is in effect.
  assert.equal(codes(undefined, (state) => { state.managedRuntimeRoutes.activations[0].state = "enabled"; }), "OWNER_PILOT_ROUTE_NOT_CLOSED");
  assert.equal(codes(undefined, (state) => { state.managedRuntimeRoutes.activations[0].sources = []; }), "OWNER_PILOT_ROUTE_NOT_CLOSED");
  // Core: a handover already in effect is derived again only as a verified
  // candidate (the switch step then verifies, never decides again), and only
  // when the record in effect carries exactly the derived digests; a withdrawn
  // record leaves the route decidable again.
  const live = s.derive(undefined, (state) => { decideOwnerPilotHandover(state, { projectId: "p", decidedAt: 5, notBefore: 5 }); });
  assert.deepEqual(live.handover.inEffect, { decidedAt: 5, notBefore: 5 });
  assert.equal(live.handover.anchorDigest, handoverDigest(s.anchor));
  assert.deepEqual(live.proposal.projects[0].handoff, { version: 1, anchorDigest: live.handover.anchorDigest, activationsDigest: live.handover.activationsDigest });
  assert.equal(codes(undefined, (state) => {
    decideOwnerPilotHandover(state, { projectId: "p", decidedAt: 5, notBefore: 5 });
    state.ownerPilotClaudeHandover.handovers[0].activationsDigest = "0".repeat(64);
  }), "CLAUDE_HANDOVER_BINDING");
  const withdrawn = s.derive(undefined, (state) => {
    decideOwnerPilotHandover(state, { projectId: "p", decidedAt: 5, notBefore: 5 });
    withdrawOwnerPilotHandover(state, "p", 6);
  });
  assert.equal(Object.hasOwn(withdrawn.handover, "inEffect"), false);
  // Binding: the project record no longer matches the anchor.
  assert.equal(codes(undefined, (state) => { state.projects[0].ownerId = "someone"; }), "CLAUDE_PROPOSAL_BINDING");
  assert.equal(codes(undefined, (state) => { state.projects[0].appId = "other-app"; }), "CLAUDE_PROPOSAL_BINDING");
  assert.equal(codes(undefined, (state) => { state.ownerPilotLedger.chatId = ""; }), "CLAUDE_PROPOSAL_BINDING");
  // Profile.
  assert.equal(codes({ version: 1, projectId: "p", profile: { ...s.profile, provider: "glm" } }), "CLAUDE_PROPOSAL_PROFILE");
  assert.equal(codes({ version: 1, projectId: "p", profile: { ...s.profile, executable: "/nonexistent/claude" } }), "CLAUDE_PROPOSAL_PROFILE");
  assert.equal(codes({ version: 1, projectId: "p", profile: { ...s.profile, unknown: 1 } }), "CLAUDE_PROPOSAL_PROFILE");
  // Physical: the pilot is not settled in its ledger.
  s.db.exec("UPDATE managed_processes SET exit_receipt=NULL");
  try {
    const refused = s.derive();
    assert.fail(refused);
  } catch (error) {
    assert.equal(error.code, "CLAUDE_HANDOVER_UNSETTLED");
    assert.match(error.message, /cleanup unconfirmed/);
  }
  s.db.exec("UPDATE managed_processes SET exit_receipt='receipt:exited'");
  assert.equal(s.derive().handover.projectId, "p");
  // A settlement derived from another Core state is not accepted.
  const current = JSON.parse(readFileSync(s.stateFile, "utf8"));
  const other = structuredClone(current);
  other.managedRuntimeRoutes.activations[0].activationId = "op_2";
  const file = s.proposalFile({ version: 1, projectId: "p", profile: s.profile });
  assert.throws(
    () => claudeHandoverProposal({
      file,
      state: current,
      projectId: "p",
      settlement: pilotSettlement({ ledgerFile: s.ledgerFile, state: other, projectId: "p" }),
    }),
    { code: "CLAUDE_HANDOVER_SETTLEMENT_STALE" },
  );
  // A tampered settlement whose facts carry a foreign anchor digest (only the
  // digest differs — ledger file identity and the rest still match) is stale
  // too (D2/M05): the record builder compares the settlement facts' digests
  // against the CURRENT anchor, not just the ledger file id.
  const tampered = structuredClone(
    pilotSettlement({ ledgerFile: s.ledgerFile, state: current, projectId: "p" }),
  );
  tampered.facts.anchorDigest = "d".repeat(64);
  assert.throws(
    () => claudeHandoverProposal({
      file,
      state: current,
      projectId: "p",
      settlement: tampered,
    }),
    { code: "CLAUDE_HANDOVER_SETTLEMENT_STALE" },
  );
});

// The bc15c26 record shape, pinned before the R1 extraction of the record
// builder: the pre-switch handover carries NO inEffect (the production P2
// shape), the key order is exactly the committed one, and the post-switch
// form appends inEffect {decidedAt, notBefore} and nothing else. The R1
// refactor of claudeHandoverProposal must keep this byte-identical.
test("the handover record keeps the committed pre-switch shape and key order", (t) => {
  const s = site(t);
  const { handover } = s.derive();
  const anchorDigest = handoverDigest(s.anchor);
  const activationsDigest = handoverDigest([s.activation]);
  assert.deepEqual(Object.keys(handover), [
    "version", "projectId", "anchorDigest", "activationsDigest", "settlement",
  ]);
  assert.deepEqual(Object.keys(handover.settlement), [
    "schema", "ledgerFileId", "enrollmentId", "lifecycle", "anchorDigest", "activationsDigest",
  ]);
  assert.equal(Object.hasOwn(handover, "inEffect"), false);
  assert.deepEqual(handover, {
    version: 1,
    projectId: "p",
    anchorDigest,
    activationsDigest,
    settlement: {
      schema: 6,
      ledgerFileId: s.anchor.ledgerFileId,
      enrollmentId: "e",
      lifecycle: "disabled",
      anchorDigest,
      activationsDigest,
    },
  });
  // The decided form: inEffect is exactly {decidedAt, notBefore}, appended last.
  const decided = s.derive({ version: 1, projectId: "p", profile: s.profile }, (state) => {
    state.ownerPilotClaudeHandover = {
      version: 1,
      projectId: "p",
      handovers: [{ decidedAt: 10, notBefore: 20, anchorDigest, activationsDigest }],
    };
  }).handover;
  assert.deepEqual(Object.keys(decided), [
    "version", "projectId", "anchorDigest", "activationsDigest", "settlement", "inEffect",
  ]);
  assert.deepEqual(decided.inEffect, { decidedAt: 10, notBefore: 20 });
  assert.deepEqual(
    { ...decided, inEffect: undefined },
    { ...handover, inEffect: undefined },
  );
});
