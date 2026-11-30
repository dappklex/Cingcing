import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { inspectPredecessor } from "../../src/owner-pilot-successor-ledger.mjs";
import {
  ownerApprovals, independentApproval, independentLoginRenewal, reconcileIndependentHistory,
  reconcileRetiredR8,
  retiredR8Route,
  matchesOwnerHistory,
  ownerOperations,
  ownerPilotApprovalId,
} from "../../src/managed-owner-pilot-contract.mjs";
import { need } from "./owner-pilot-site.mjs";
import { managedExecutorRelease, pilotEnrollmentRelease } from "./pilot-settlement.mjs";

export function assertAtomicPilotStopped(site, state) {
  const db = new DatabaseSync(join(site.stateDir, "conversations.sqlite"), {
    readOnly: true,
  });
  try {
    db.exec("BEGIN");
    const routes = state.managedRuntimeRoutes?.activations ?? [];
    const release = site.recoveredR8 ? "r8" : site.atomicPredecessor?.release;
    if (["r9","r10","r11-selection"].includes(release)) {
      const renewing = release !== "r9";
      if (release === "r11-selection") {
        need(!state.ownerIndependentLoginRenewal && state.ownerIndependentTrial?.operationId === site.independentR10Operation &&
          !state.ownerIndependentReplyClaims?.length &&
          !db.prepare("SELECT 1 FROM managed_enrollments WHERE approval=? LIMIT 1").get(independentLoginRenewal) &&
          !db.prepare("SELECT 1 FROM conversations WHERE channel=? LIMIT 1").get("owner-pilot:"+independentLoginRenewal),
          "R11 selection already admitted or unconfirmed");
      }
      const next = renewing ? independentLoginRenewal : independentApproval;
      const operation = renewing ? site.independentR10Operation : site.independentR9Operation;
      const prior = inspectPredecessor(db,site.projectId,next);
      need(routes.length === prior.history.length,"Unexpected independent trial routes");
      reconcileIndependentHistory(structuredClone(state),operation,prior.history,next);
    } else if (["r7", "r8"].includes(release)) {
      const depth = release === "r8" ? 3 : 2;
      const prior = inspectPredecessor(
        db,
        site.projectId,
        ownerApprovals[depth],
      );
      if (retiredR8Route(state, site.recoveredR8?.operationId)) {
        const copy = structuredClone(state);
        reconcileRetiredR8(copy, site.recoveredR8.operationId, prior.history);
        need(routes.length === depth, "Unexpected R8 route history");
      } else {
        const operations = ownerOperations(state);
        need(
          routes.length === depth &&
            operations.length === depth - 1 &&
            matchesOwnerHistory(routes, operations, prior.history),
          "STOP BLOCKED: closure does not match original ingress",
        );
      }
    } else if (state.ownerPilotLedger) {
      // The same determination the Claude handover switch makes.
      const refusal = pilotEnrollmentRelease(db, state, site.projectId);
      need(refusal.settled !== false, refusal.message);
    } else
      need(!enrolledPilot(db) && routes.length === 0, "Unmatched R5 enrollment");
    const cleanup = managedExecutorRelease(db);
    need(!cleanup, cleanup?.message);
  } finally {
    db.close();
  }
}
// Exactly the enrollment rows the original determination joined for.
const enrolledPilot = (db) =>
  db
    .prepare(
      "SELECT 1 FROM managed_enrollments e JOIN conversations c ON c.id=e.conversation WHERE e.approval=? LIMIT 1",
    )
    .get(ownerPilotApprovalId);
