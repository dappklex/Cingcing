// Independent review of 1d90e4c's switch step: the pure re-verification
// (claudeHandoverSwitchRefusal, claudeHandoverSwitchReceiptRefusal,
// pilotStartCurrent), the receipt's role, and the formal entry's one-activation
// constraint that the described sequence (activate → switch → restart the
// candidate) runs into. Temporary ledger and Core file only; no host, model,
// Feishu or site.
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { ConversationStore } from "../src/conversation-store.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import { decideOwnerPilotHandover } from "../src/managed-owner-pilot-handover.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../scripts/release/pilot-settlement.mjs";
import {
  claudeHandoverProposal,
  claudeHandoverSwitchReceiptRefusal,
  claudeHandoverSwitchRefusal,
  pilotStartCurrent,
} from "../scripts/release/claude-handover-proposal.mjs";

const T = 1764000000000;
const scripts = fileURLToPath(new URL("../scripts/", import.meta.url));

// The switch step's inputs as the stage finds them: the settled v6 ledger, the
// Core file with the anchor, the formally closed route and the owner's private
// decision callback, and the operator's proposal file.
function site(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-switch-review-")));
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
  const state = {
    projects: [{ id: "p", status: "active", ownerId: "owner", appId: "app", workspacePath: dir, bindingRevision: 1 }],
    messages: [
      { id: "m1", projectId: "p", direction: "inbound", kind: "decision", status: "received", createdAt: 1,
        source: { eventId: "evt_1", messageId: "om_1", chatId: "oc_dm", actorId: "owner", value: { projectId: "p", decisionId: "d", version: 1, choice: "start" } } },
    ],
    ownerPilotLedger: {
      approvalId: ownerPilotApprovalId,
      projectId: "p",
      ownerId: "owner",
      appId: "app",
      chatId: "oc_dm",
      bindingRevision: 1,
      ledgerFileId: pilotLedgerFileId(ledgerFile),
    },
    managedRuntimeRoutes: {
      version: 1,
      activations: [{
        activationId: "op_1", approvalId: ownerPilotApprovalId, enrollmentId: "e", state: "blocked", code: "closed",
        scope: { projectId: "p" },
        sources: [{ sourceKey: "om_1", eventId: "evt_1", inputDigest: "d".repeat(64), route: "managed", state: "admitted", code: "managed_admitted", dispatchId: "dsp_1" }],
      }],
    },
  };
  const proposalFile = join(dir, "claude-proposal.json");
  writeFileSync(proposalFile, JSON.stringify({
    version: 1,
    projectId: "p",
    profile: { id: "claude-fixture", provider: "claude", mode: "fixture", executable: process.execPath, model: "m", contractVersion: "claude-dm-v1", contract: "c", endpoint: "http://127.0.0.1:9" },
  }));
  const settlement = () => pilotSettlement({ ledgerFile, state, projectId: "p" });
  const derive = () => claudeHandoverProposal({ file: proposalFile, state, projectId: "p", settlement: settlement() });
  // The writer's own panel as the trusted handlers leave it.
  const panel = (entry) => ({
    ownerPilotInspection: true,
    ownerPilotStartAvailable: !entry,
    ...(entry ? { ownerPilotClaudeHandover: { projectId: "p", decidedAt: entry.decidedAt, notBefore: entry.notBefore } } : {}),
  });
  const decide = () => decideOwnerPilotHandover(state, { projectId: "p", decidedAt: T, notBefore: T });
  const check = (handover, snapshot, switched = null, current = settlement()) =>
    claudeHandoverSwitchRefusal({ handover, state, settlement: current, snapshot, switched });
  return { dir, ledgerFile, db, state, settlement, derive, panel, decide, check };
}

test("REVIEW-FACT S1 lost receipt: once the trusted writer has appended, a stage without its switch receipt can neither switch again (owner_pilot_handover_in_effect) nor record the candidate (PILOT_START_UNAVAILABLE); only a new prepare — whose candidate carries inEffect — or a trusted withdrawal recovers", t => {
  const s = site(t);
  const { handover } = s.derive();
  assert.equal(handover.inEffect, undefined, "derived before any decision");
  const ready = s.panel();
  assert.equal(s.check(handover, ready), null, "the unchanged site may switch");
  // The writer appended; the stage died before writing the receipt.
  const entry = s.decide();
  const after = s.panel(entry);
  assert.equal(claudeHandoverSwitchReceiptRefusal({ handover, entry, state: s.state, snapshot: after }), null, "the write itself is verifiable");
  assert.equal(s.check(handover, after).code, "owner_pilot_handover_in_effect", "a re-switch is refused, not resumed");
  assert.equal(pilotStartCurrent(after, { handover, switched: null }).code, "PILOT_START_UNAVAILABLE", "record-candidate refuses");
  assert.equal(pilotStartCurrent(after, { handover }).code, "PILOT_START_UNAVAILABLE", "assertLiveAtomic refuses the same way (it never reads the receipt)");
  // A trusted withdrawal followed by a new decision would need a fresh proof
  // and candidate; the narrowest in-place recovery is a new prepare.
  const rederived = s.derive();
  assert.deepEqual(rederived.handover.inEffect, { decidedAt: T, notBefore: T });
  assert.equal(s.check(rederived.handover, after), null, "the re-derived candidate is verified, not decided");
  assert.equal(pilotStartCurrent(after, { handover: rederived.handover }), null);
});

test("REVIEW-FACT S2 verify-only branch: a candidate derived while the handover is in effect is checked against Core and the writer's view only — a ledger that is no longer settled, or no longer the retained file, is not looked at; the deciding branch refuses the same ledger", t => {
  const s = site(t);
  const entry = s.decide();
  const after = s.panel(entry);
  const { handover } = s.derive();
  assert.ok(handover.inEffect);
  assert.equal(s.check(handover, after), null);
  s.db.exec("INSERT INTO managed_workspace_reservations VALUES('/tmp/ws','l')");
  assert.equal(s.settlement().code, "PILOT_RESERVATION_LEFT");
  assert.equal(s.check(handover, after), null, "the verify-only branch does not re-verify the settlement");
  s.db.exec("DELETE FROM managed_workspace_reservations");
  // Contrast: the deciding branch on an identical, undecided site.
  const other = site(t);
  const undecided = other.derive().handover;
  other.db.exec("INSERT INTO managed_workspace_reservations VALUES('/tmp/ws','l')");
  assert.equal(other.check(undecided, other.panel()).code, "CLAUDE_HANDOVER_UNSETTLED");
});

test("REVIEW S2 desired: the verify-only branch re-verifies the settlement before it vouches for the stage", { todo: "1d90e4c: claudeHandoverSwitchRefusal returns from the inEffect branch before the settlement checks" }, t => {
  const s = site(t);
  const entry = s.decide();
  const { handover } = s.derive();
  s.db.exec("INSERT INTO managed_workspace_reservations VALUES('/tmp/ws','l')");
  assert.equal(s.check(handover, s.panel(entry))?.code, "CLAUDE_HANDOVER_UNSETTLED");
});

test("REVIEW-FACT S3 receipts: the switch receipt only ever refuses a second switch — any truthy value, a foreign stage's receipt included (the stage script checks switched.stage); an unavailable pilot start is current only when the receipt's entry, or the candidate's inEffect, is the handover the writer itself reports", t => {
  const s = site(t);
  const { handover } = s.derive();
  const entry = s.decide();
  const after = s.panel(entry);
  const receipt = { stage: "stage", entry: { projectId: "p", ...entry } };
  assert.equal(s.check(handover, after, receipt).code, "CLAUDE_HANDOVER_ALREADY_SWITCHED");
  assert.equal(s.check(handover, after, {}).code, "CLAUDE_HANDOVER_ALREADY_SWITCHED");
  assert.equal(s.check(handover, after, { stage: "other", entry: receipt.entry }).code, "CLAUDE_HANDOVER_ALREADY_SWITCHED");
  const stage = readFileSync(join(scripts, "stage-owner-pilot.mjs"), "utf8");
  assert.match(stage, /need\(!switched \|\| switched\.stage === stage, "Foreign switch receipt"\)/);
  assert.equal(pilotStartCurrent(after, { handover, switched: receipt }), null);
  assert.equal(pilotStartCurrent(after, { handover, switched: { entry: { ...receipt.entry, decidedAt: T + 1 } } }).code, "PILOT_START_UNAVAILABLE");
  assert.equal(pilotStartCurrent(after, { handover, switched: { entry: { ...receipt.entry, projectId: "q" } } }).code, "PILOT_START_UNAVAILABLE");
  assert.equal(pilotStartCurrent(after, { handover: { ...handover, inEffect: { decidedAt: T, notBefore: T } } }), null);
  assert.equal(pilotStartCurrent(after, { handover: { ...handover, inEffect: { decidedAt: T + 1, notBefore: T } } }).code, "PILOT_START_UNAVAILABLE");
  assert.equal(pilotStartCurrent({ ...after, ownerPilotClaudeHandover: { projectId: "p", decidedAt: T + 1, notBefore: T } }, { handover, switched: receipt }).code, "PILOT_START_UNAVAILABLE");
  assert.equal(pilotStartCurrent({ ...after, ownerPilotInspection: false }, { handover, switched: receipt }).code, "PILOT_START_UNAVAILABLE");
  assert.equal(pilotStartCurrent({ ...after, ownerPilotStartAvailable: true, ownerPilotClaudeHandover: undefined }, {}), null, "an available start needs no proof");
  assert.equal(pilotStartCurrent({}, { handover, switched: receipt }).code, "PILOT_START_UNAVAILABLE");
  assert.equal(pilotStartCurrent(after, { switched: receipt }).code, "PILOT_START_UNAVAILABLE", "no candidate, no acceptance");
});

test("REVIEW-FACT S4 the formal entry activates a stage's candidate once: candidate-attempt.json is created with wx before createAtomicPlugin and no release script removes it; the Claude proposal reaches the plugin only through site.managedClaudeRouting; the switch step needs the running candidate's own handler — so the route composes in the next stage's candidate, never by restarting the switch stage's", () => {
  const entry = readFileSync(join(scripts, "release", "owner-pilot-entry.mjs"), "utf8");
  assert.match(entry, /writeFileSync\(\s*join\(site\.stage, "candidate-attempt\.json"\),[\s\S]*?\{ flag: "wx", mode: 0o600 \},?\s*\);/);
  assert.ok(entry.indexOf('"candidate-attempt.json"') < entry.indexOf("createAtomicPlugin(publishedHost"), "the attempt is recorded before the plugin is created");
  assert.match(entry, /Do not turn a lost loader ACK or reload into another live startup/);
  const release = readdirSync(join(scripts, "release")).filter((f) => f.endsWith(".mjs"));
  const removals = [...release.map((f) => [f, readFileSync(join(scripts, "release", f), "utf8")]), ["stage-owner-pilot.mjs", readFileSync(join(scripts, "stage-owner-pilot.mjs"), "utf8")]]
    .flatMap(([f, text]) => text.split("\n").filter((l) => /rmSync\(|unlinkSync\(/.test(l) && /candidate-attempt/.test(l)).map((l) => f + ": " + l.trim()));
  assert.deepEqual(removals, [], "nothing removes the attempt file");
  assert.match(entry, /\.\.\.\(site\.managedClaudeRouting \? \{ managedClaudeRouting: site\.managedClaudeRouting \} : \{\}\),/);
  const stage = readFileSync(join(scripts, "stage-owner-pilot.mjs"), "utf8");
  const action = stage.slice(stage.indexOf('if (action === "switch-claude-handover")'));
  assert.match(action, /"decide-owner-pilot-claude-handover"/);
  assert.ok(action.indexOf('"decide-owner-pilot-claude-handover"') < action.indexOf("switchedFile"), "the receipt is written only after the writer answered");
  assert.match(action, /children\.length === 1 && identity\(ledgerFile\) === spec\.sqliteId/);
});
