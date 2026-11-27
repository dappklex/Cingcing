// Physical settlement of the owner pilot, decided read-only from the pilot
// SQLite ledger and the Core state. One determination for the release seal,
// staging and the Claude handover switch: a pilot that is still enrolled or
// routed, whose release left a receipt or a workspace reservation behind, or
// whose ledger is missing or not the one the anchor retained, is not settled.
// Every refusal names its reason; nothing here writes.
import { DatabaseSync } from "node:sqlite";
import { absent, identity, sha } from "./owner-pilot-site.mjs";
import { ownerPilotApprovalId } from "../../src/managed-owner-pilot-contract.mjs";
import { handoverDigest } from "../../src/managed-owner-pilot-handover.mjs";

export const pilotLedgerSchema = 6;
const refuse = (code, message) => Object.freeze({ settled: false, code, message });
// Executor release exactly as the seal records it: stop receipts come from the
// actual registry, every process exited with a receipt, no reservation left.
// An unresolved model submission may remain charged; no launch may own it.
export function managedExecutorRelease(db) {
  if (db.prepare("SELECT 1 FROM managed_workspace_reservations LIMIT 1").get())
    return refuse("PILOT_RESERVATION_LEFT", "STOP BLOCKED: managed executor cleanup unconfirmed");
  if (db.prepare("SELECT 1 FROM managed_launches WHERE state!='stopped' LIMIT 1").get())
    return refuse("PILOT_LAUNCH_ACTIVE", "STOP BLOCKED: managed executor cleanup unconfirmed");
  if (db.prepare("SELECT 1 FROM managed_launches WHERE stop_receipt IS NULL LIMIT 1").get())
    return refuse("PILOT_STOP_RECEIPT_MISSING", "STOP BLOCKED: managed executor cleanup unconfirmed");
  if (db.prepare("SELECT 1 FROM managed_processes WHERE exit_receipt IS NULL LIMIT 1").get())
    return refuse("PILOT_EXIT_RECEIPT_MISSING", "STOP BLOCKED: managed executor cleanup unconfirmed");
  return null;
}
// The pilot's own enrollment and route: exactly one enrollment for the pilot
// approval on the anchor project, durably ended, and exactly its one blocked
// Core route. Resolves to the enrollment row when settled.
export function pilotEnrollmentRelease(db, state, projectId) {
  const rows = db
    .prepare(
      `SELECT e.id, c.project, l.state FROM managed_enrollments e
      JOIN conversations c ON c.id=e.conversation
      LEFT JOIN managed_enrollment_lifecycle l ON l.enrollment=e.id WHERE e.approval=?`,
    )
    .all(ownerPilotApprovalId);
  const routes = state.managedRuntimeRoutes?.activations ?? [];
  if (
    !(
      rows.length === 1 &&
      rows[0].project === projectId &&
      ["disabled", "revoked"].includes(rows[0].state)
    )
  )
    return refuse("PILOT_ENROLLMENT_ACTIVE", "STOP BLOCKED: R5 pilot has not durably ended");
  if (
    !(
      routes.length === 1 &&
      routes[0].enrollmentId === rows[0].id &&
      routes[0].approvalId === ownerPilotApprovalId &&
      routes[0].state === "blocked"
    )
  )
    return refuse("PILOT_ROUTE_OPEN", "STOP BLOCKED: R5 pilot has not durably ended");
  return { enrollmentId: rows[0].id, lifecycle: rows[0].state };
}
/**
 * The whole determination, from the ledger file and the Core state. The
 * ledger identity (sha of the file identity) must be the one the anchor
 * retained: a missing, substituted or recreated ledger is a lost ledger, not
 * a settled pilot.
 */
export function pilotSettlement({
  ledgerFile,
  state,
  projectId,
  schema = pilotLedgerSchema,
}) {
  if (absent(ledgerFile)) return refuse("PILOT_LEDGER_MISSING", "Pilot ledger is missing");
  if (["-wal", "-shm", "-journal"].some((s) => !absent(ledgerFile + s)))
    return refuse("PILOT_LEDGER_UNSETTLED", "Pilot ledger still has write sidecars");
  let fileId;
  try {
    fileId = pilotLedgerFileId(ledgerFile);
  } catch (error) {
    return refuse("PILOT_LEDGER_IDENTITY", error.message);
  }
  let db;
  try {
    db = new DatabaseSync(ledgerFile, { readOnly: true });
  } catch (error) {
    return refuse("PILOT_LEDGER_UNREADABLE", "Pilot ledger cannot be opened read-only: " + error.message);
  }
  try {
    if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok")
      return refuse("PILOT_LEDGER_CORRUPT", "Ledger integrity unavailable");
    if (db.prepare("PRAGMA foreign_key_check").get())
      return refuse("PILOT_LEDGER_FOREIGN_KEY", "Ledger has foreign key violations");
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (version !== schema)
      return refuse("PILOT_LEDGER_SCHEMA", `Pilot ledger schema ${version} is not the retained schema ${schema}`);
    const anchor = state?.ownerPilotLedger;
    if (!anchor || anchor.projectId !== projectId || anchor.approvalId !== ownerPilotApprovalId)
      return refuse("PILOT_ANCHOR_MISMATCH", "Core owner anchor does not name the pilot project");
    if (anchor.ledgerFileId !== fileId)
      return refuse("PILOT_LEDGER_IDENTITY", "Retained owner approval or physical ledger changed");
    db.exec("BEGIN");
    const enrollment = pilotEnrollmentRelease(db, state, projectId);
    if (enrollment.settled === false) return enrollment;
    const release = managedExecutorRelease(db);
    if (release) return release;
    const activations = state.managedRuntimeRoutes.activations;
    return Object.freeze({
      settled: true,
      facts: Object.freeze({
        schema: version,
        ledgerFileId: anchor.ledgerFileId,
        enrollmentId: enrollment.enrollmentId,
        lifecycle: enrollment.lifecycle,
        anchorDigest: handoverDigest(anchor),
        activationsDigest: handoverDigest(activations),
      }),
    });
  } finally {
    db.close();
  }
}
// The ledger identity the anchor retains, for callers that have the file.
export const pilotLedgerFileId = (ledgerFile) => sha(identity(ledgerFile));
