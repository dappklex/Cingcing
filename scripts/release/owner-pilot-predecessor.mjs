import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { inspectPredecessor } from "../../src/owner-pilot-successor-ledger.mjs";
import { ownerRenewalApprovalId, ownerSuccessorApprovalId, ownerPilotApprovalId } from "../../src/managed-owner-pilot-contract.mjs";
import { need } from "./owner-pilot-site.mjs";

export function assertAtomicPilotStopped(site, state) {
  const db = new DatabaseSync(join(site.stateDir, "conversations.sqlite"), { readOnly: true });
  try {
    db.exec("BEGIN");
    const rows = db.prepare(`SELECT e.id, c.project, l.state FROM managed_enrollments e
      JOIN conversations c ON c.id=e.conversation
      LEFT JOIN managed_enrollment_lifecycle l ON l.enrollment=e.id WHERE e.approval=?`).all(ownerPilotApprovalId);
    const routes = state.managedRuntimeRoutes?.activations ?? [];
    if (site.atomicPredecessor?.release === "r7") {
      const prior = inspectPredecessor(db, site.projectId, ownerRenewalApprovalId);
      const [root, successor] = routes;
      const link = state.ownerPilotSuccessor;
      need(rows.length === 1 && routes.length === 2 && !state.ownerPilotRenewal &&
        root.approvalId === ownerPilotApprovalId && root.state === "blocked" && root.code === "closed" &&
        root.enrollmentId === rows[0].id && root.sources.length === 1 &&
        root.sources[0].dispatchId === prior.originalDispatchId && root.sources[0].sourceKey === prior.originalSourceKey &&
        root.sources[0].dispatchId === link?.predecessorDispatchId && root.sources[0].state === "admitted" &&
        successor.approvalId === ownerSuccessorApprovalId && successor.state === "blocked" && successor.code === "closed" &&
        successor.enrollmentId === prior.enrollmentId && successor.activationId === prior.previousOperation &&
        link?.operationId === prior.previousOperation && successor.sources.length === 1 &&
        successor.sources[0].dispatchId === prior.dispatchId && successor.sources[0].state === "admitted" &&
        successor.sources[0].sourceKey === prior.sourceKey && successor.sources[0].eventId === link.eventId &&
        successor.sources[0].inputDigest === link.inputDigest, "STOP BLOCKED: R7 closure does not match original ingress");
    } else if (state.ownerPilotLedger) {
      need(rows.length === 1 && rows[0].project === site.projectId &&
        ["disabled", "revoked"].includes(rows[0].state) && routes.length === 1 &&
        routes[0].enrollmentId === rows[0].id && routes[0].approvalId === ownerPilotApprovalId &&
        routes[0].state === "blocked", "STOP BLOCKED: R5 pilot has not durably ended");
    } else need(rows.length === 0 && routes.length === 0, "Unmatched R5 enrollment");
    need(!db.prepare("SELECT 1 FROM managed_workspace_reservations LIMIT 1").get() &&
      !db.prepare("SELECT 1 FROM managed_launches WHERE state!='stopped' OR stop_receipt IS NULL LIMIT 1").get() &&
      !db.prepare("SELECT 1 FROM managed_processes WHERE exit_receipt IS NULL LIMIT 1").get(),
      "STOP BLOCKED: managed executor cleanup unconfirmed");
  } finally { db.close(); }
}
