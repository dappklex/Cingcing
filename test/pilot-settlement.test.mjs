import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConversationStore } from "../src/conversation-store.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import { handoverDigest } from "../src/managed-owner-pilot-handover.mjs";
import { sha } from "../scripts/release/owner-pilot-site.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../scripts/release/pilot-settlement.mjs";
import { assertAtomicPilotStopped } from "../scripts/release/owner-pilot-predecessor.mjs";

// A real v6 ledger (ConversationStore's own migration) holding one pilot
// enrollment that was launched, stopped with a registry receipt and whose
// process exited with a receipt: the physical shape of a settled pilot.
function settledSite(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-pilot-settlement-")));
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
    scope: { projectId: "p" },
  };
  const state = (route = activation) => ({
    ownerPilotLedger: structuredClone(anchor),
    managedRuntimeRoutes: { version: 1, activations: [structuredClone(route)] },
  });
  const settle = (overrides = {}, route = activation) =>
    pilotSettlement({
      ledgerFile,
      state: state(route),
      projectId: "p",
      ...overrides,
    });
  return { dir, ledgerFile, db, anchor, activation, state, settle };
}

test("pilot settlement refuses the same project while it is truly active", t => {
  const site = settledSite(t);
  const { db, settle } = site;
  // Still enrolled and launched: no lifecycle end, launch running, process alive.
  db.exec(`DELETE FROM managed_enrollment_lifecycle;
    UPDATE managed_launches SET state='active', stop_receipt=NULL;
    UPDATE managed_processes SET exit_receipt=NULL;
    INSERT INTO managed_workspace_reservations VALUES('/tmp/ws','l');`);
  const active = settle();
  assert.equal(active.settled, false);
  assert.equal(active.code, "PILOT_ENROLLMENT_ACTIVE");
  assert.match(active.message, /not durably ended/);
  // The enrollment ended but the launch and its reservation are still live.
  db.exec("INSERT INTO managed_enrollment_lifecycle VALUES('e','disabled','shutdown')");
  assert.equal(settle().code, "PILOT_RESERVATION_LEFT");
  db.exec("DELETE FROM managed_workspace_reservations");
  assert.equal(settle().code, "PILOT_LAUNCH_ACTIVE");
  // Stopped launch, but its process never exited.
  db.exec("UPDATE managed_launches SET state='stopped'");
  assert.equal(settle().code, "PILOT_STOP_RECEIPT_MISSING");
  db.exec("UPDATE managed_launches SET stop_receipt='receipt:stopped'");
  assert.equal(settle().code, "PILOT_EXIT_RECEIPT_MISSING");
  // Everything released, but Core still routes the pilot activation.
  db.exec("UPDATE managed_processes SET exit_receipt='receipt:exited'");
  const routed = settle({}, { ...site.activation, state: "enabled" });
  assert.equal(routed.settled, false);
  assert.equal(routed.code, "PILOT_ROUTE_OPEN");
  // Core's closed route with an activation that is not the ledger enrollment.
  assert.equal(settle({}, { ...site.activation, enrollmentId: "other" }).code, "PILOT_ROUTE_OPEN");
  assert.equal(settle().settled, true);
});

test("pilot settlement refuses a release error and recovers only when the receipt is real", t => {
  const site = settledSite(t);
  const { db, settle } = site;
  assert.equal(settle().settled, true);
  db.exec("UPDATE managed_launches SET stop_receipt=NULL");
  assert.equal(settle().code, "PILOT_STOP_RECEIPT_MISSING");
  db.exec("UPDATE managed_launches SET stop_receipt='receipt:stopped'");
  assert.equal(settle().settled, true);
  db.exec("UPDATE managed_processes SET exit_receipt=NULL");
  assert.equal(settle().code, "PILOT_EXIT_RECEIPT_MISSING");
  db.exec("UPDATE managed_processes SET exit_receipt='receipt:exited'");
  assert.equal(settle().settled, true);
  db.exec("INSERT INTO managed_workspace_reservations VALUES('/tmp/ws','l')");
  assert.equal(settle().code, "PILOT_RESERVATION_LEFT");
  db.exec("DELETE FROM managed_workspace_reservations");
  assert.equal(settle().settled, true);
});

test("pilot settlement refuses a lost or substituted old ledger", t => {
  const site = settledSite(t);
  const { dir, ledgerFile, settle } = site;
  // No ledger at all.
  const missing = settle({ ledgerFile: join(dir, "conversations.sqlite") + ".lost" });
  assert.equal(missing.code, "PILOT_LEDGER_MISSING");
  // A byte-identical copy at another path is still not the retained file.
  const other = join(dir, "other.sqlite");
  copyFileSync(ledgerFile, other);
  assert.equal(settle({ ledgerFile: other }).code, "PILOT_LEDGER_IDENTITY");
  // The retained file, but the anchor retained another file's identity.
  const foreign = site.state();
  foreign.ownerPilotLedger.ledgerFileId = pilotLedgerFileId(other);
  assert.equal(
    pilotSettlement({ ledgerFile, state: foreign, projectId: "p" }).code,
    "PILOT_LEDGER_IDENTITY",
  );
  // The anchor names another project.
  const elsewhere = site.state();
  elsewhere.ownerPilotLedger.projectId = "q";
  assert.equal(
    pilotSettlement({ ledgerFile, state: elsewhere, projectId: "p" }).code,
    "PILOT_ANCHOR_MISMATCH",
  );
  assert.equal(
    pilotSettlement({ ledgerFile, state: site.state(), projectId: "q" }).code,
    "PILOT_ANCHOR_MISMATCH",
  );
  // An older schema, and a ledger still being written.
  const older = join(dir, "older.sqlite");
  copyFileSync(ledgerFile, older);
  const old = new DatabaseSync(older);
  old.exec("PRAGMA user_version=5");
  old.close();
  assert.equal(settle({ ledgerFile: older }).code, "PILOT_LEDGER_SCHEMA");
  writeFileSync(ledgerFile + "-journal", "");
  t.after(() => rmSync(ledgerFile + "-journal", { force: true }));
  assert.equal(settle().code, "PILOT_LEDGER_UNSETTLED");
  rmSync(ledgerFile + "-journal");
  assert.equal(settle().settled, true);
});

test("pilot settlement accepts only the truly settled pilot, read-only, as the release seal does", t => {
  const site = settledSite(t);
  const { dir, ledgerFile, anchor, activation, state, settle } = site;
  const before = sha(readFileSync(ledgerFile));
  const result = settle();
  assert.equal(result.settled, true);
  assert.deepEqual(result.facts, {
    schema: 6,
    ledgerFileId: anchor.ledgerFileId,
    enrollmentId: "e",
    lifecycle: "disabled",
    anchorDigest: handoverDigest(anchor),
    activationsDigest: handoverDigest([activation]),
  });
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.facts));
  assert.equal(sha(readFileSync(ledgerFile)), before);
  // The existing release determination agrees on the same ledger and state.
  assertAtomicPilotStopped({ stateDir: dir, projectId: "p" }, state());
  site.db.exec("UPDATE managed_processes SET exit_receipt=NULL");
  assert.throws(() => assertAtomicPilotStopped({ stateDir: dir, projectId: "p" }, state()), /cleanup unconfirmed/);
  assert.equal(settle().code, "PILOT_EXIT_RECEIPT_MISSING");
});
