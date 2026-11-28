// Read by the original Context handle. A settled predecessor is accounting
// evidence only. Authority for a different enrollment comes from new ingress.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isLoginStartDiagnostic } from "./codex-login-start-diagnostics.mjs";
import { managedSendTargetMetadata } from "./managed-outbound-store.mjs";
import {
  ownerPilotApprovalId, independentApproval, independentLoginRenewal, ownerPredecessorApprovals, isIndependentApproval, ownerDepth,
  ownerChannel,
  ownerApprovals,
} from "./managed-owner-pilot-contract.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const refusal = () =>
  Object.assign(Error("Successor predecessor or scope is unconfirmed"), {
    code: "activation_unconfirmed",
  });

// Called inside the original successor inspection's SQLite read transaction.
// A dispatch diagnostic alone can precede physical cleanup.
export function inspectIndependentStartupFailure(db, dispatchId, approval = independentApproval) {
  if (!isIndependentApproval(approval)) return;
  const row = db
    .prepare(
      `
    SELECT d.id AS dispatchId, d.source_key AS sourceKey, d.code, e.id AS enrollmentId, e.conversation,
      l.id AS launchId, l.stop_receipt, t.target_json, t.target_digest
    FROM managed_dispatches d
    JOIN managed_enrollments e ON e.id=d.enrollment
    JOIN managed_restricted_logins b ON b.enrollment=e.id
    JOIN managed_launches l ON l.id=b.launch AND l.enrollment=e.id
    JOIN managed_send_targets t ON t.dispatch=d.id
    WHERE d.id=? AND e.approval=?
      AND d.launch IS NULL AND d.session IS NULL AND d.generation IS NULL AND d.epoch IS NULL
      AND l.owner=e.owner AND l.workspace=e.workspace AND l.state='stopped'
      AND l.code IS NULL AND length(trim(l.stop_receipt))>0
      AND NOT EXISTS (SELECT 1 FROM managed_workspace_reservations WHERE launch=l.id)
      AND NOT EXISTS (SELECT 1 FROM owned_sessions WHERE conversation=e.conversation)
      AND NOT EXISTS (SELECT 1 FROM managed_turns WHERE conversation=e.conversation OR task=d.task OR message=d.message)
      AND NOT EXISTS (SELECT 1 FROM managed_outbox WHERE conversation=e.conversation)
      AND NOT EXISTS (SELECT 1 FROM managed_deliveries WHERE dispatch=d.id)
      AND NOT EXISTS (SELECT 1 FROM managed_dispatches WHERE enrollment=e.id AND id<>d.id)
  `,
    )
    .get(dispatchId, approval);
  const selectionMismatch = approval === independentLoginRenewal &&
    ["auth_workspace_witness_mismatch","auth_account_witness_mismatch"].includes(row?.code);
  if (
    !row ||
    (!isLoginStartDiagnostic(row.code) && !selectionMismatch) ||
    digest(row.target_json) !== row.target_digest
  )
    return;
  const target = JSON.parse(row.target_json);
  if (target?.conversationId !== row.conversation) return;
  const exits = db
    .prepare(
      "SELECT role, exit_receipt FROM managed_processes WHERE launch=? ORDER BY role",
    )
    .all(row.launchId);
  if (
    exits.length !== 2 ||
    exits[0].role !== "app-server" ||
    exits[1].role !== "probe" ||
    exits.some(
      ({ exit_receipt }) =>
        !exit_receipt?.trim() || exit_receipt === row.stop_receipt,
    ) ||
    exits[0].exit_receipt === exits[1].exit_receipt
  )
    return;
  return {
    phase: selectionMismatch ? "account_selection" : "login_start",
    code: row.code,
    dispatchId: row.dispatchId,
    sourceKey: row.sourceKey,
    enrollmentId: row.enrollmentId,
    target,
  };
}

function one(rows) {
  if (rows.length !== 1) throw refusal();
  return rows[0];
}
export function inspectPredecessor(
  db,
  projectId,
  nextApproval,
  { observing = false } = {},
) {
  const depth = ownerDepth(nextApproval);
  if (depth < 1) throw refusal();
  const history = [];
  let previous;
  for (const approval of ownerPredecessorApprovals(nextApproval)) {
    const row = inspectSettled(db, projectId, approval, observing, isIndependentApproval(nextApproval) && approval === ownerApprovals[3]);
    let link;
    if (previous) {
      link = one(
        db
          .prepare(
            "SELECT * FROM managed_owner_successor_operations WHERE successor=?",
          )
          .all(row.dispatchId),
      );
      if (
        link.original_approval !== ownerPilotApprovalId ||
        link.predecessor !== previous.dispatchId ||
        link.evidence !== previous.predecessor ||
        link.owner_source !== row.sourceKey ||
        [
          "workspace",
          "profile",
          "ownerId",
          "appId",
          "chatId",
          "bindingRevision",
        ].some((k) => row[k] !== previous[k])
      )
        throw refusal();
      row.predecessor = digest(
        JSON.stringify([previous.predecessor, link.operation, row.predecessor]),
      );
    }
    history.push({
      approvalId: approval,
      enrollmentId: row.enrollmentId,
      dispatchId: row.dispatchId,
      sourceKey: row.sourceKey,
      launchId: row.launchId,
      stopReceipt: row.stopReceipt,
      loginLaunchId: row.loginLaunchId,
      processExits: row.processExits,
      ...(link && { operationId: link.operation, evidence: link.evidence }),
    });
    previous = row;
  }
  return {
    ...previous,
    history,
    previousOperation: history.at(-1).operationId,
    originalDispatchId: history[0].dispatchId,
    originalSourceKey: history[0].sourceKey,
  };
}
export function inspectZeroSubmission(
  db,
  projectId,
  approval = ownerPilotApprovalId,
  observing = false,
) {
  return inspectSettled(db,projectId,approval,observing,false);
}
function inspectSettled(db,projectId,approval,observing,acceptedUnknown) {
  if (db.prepare("PRAGMA foreign_key_check").get()) throw refusal();
  const enrollment = one(
    db
      .prepare(
        `SELECT enrollment.*, c.project, c.agent, c.channel, launch.state AS lifecycle, launch.reason AS lifecycle_reason FROM managed_enrollments enrollment
    JOIN conversations c ON c.id=enrollment.conversation LEFT JOIN managed_enrollment_lifecycle launch ON launch.enrollment=enrollment.id
    WHERE enrollment.approval=?`,
      )
      .all(approval),
  );
  if (
    enrollment.project !== projectId ||
    enrollment.agent !== "owner" ||
    enrollment.channel !== ownerChannel(approval) ||
    enrollment.lifecycle !== "revoked" ||
    enrollment.lifecycle_reason !== "revoked" ||
    enrollment.authorization_version !== 1
  )
    throw refusal();
  const dispatch = one(
    db
      .prepare("SELECT * FROM managed_dispatches WHERE enrollment=?")
      .all(enrollment.id),
  );
  const launch = one(
    db
      .prepare("SELECT * FROM managed_launches WHERE enrollment=?")
      .all(enrollment.id),
  );
  const processes = db
    .prepare(
      "SELECT process_key,role,pid,exit_receipt FROM managed_processes WHERE launch=? ORDER BY role",
    )
    .all(launch.id);
  const index = ownerApprovals.indexOf(approval);
  const verifiedOpen =
    dispatch.code === "auth_postverification_open_failed" ||
    (index > 2 &&
      ["auth_thread_start_rpc", "auth_thread_start_contract"].includes(
        dispatch.code,
      ));
  const eligibleFailure =
    approval === independentApproval ? !!inspectIndependentStartupFailure(db, dispatch.id) :
    approval === independentLoginRenewal ? dispatch.code === "auth_grant_deadline" :
    index < 2 ? dispatch.code === "store_unavailable" : verifiedOpen;
  if (
    (acceptedUnknown ? dispatch.code !== "provider_unavailable" : !eligibleFailure) ||
    (!acceptedUnknown && [
      dispatch.launch,
      dispatch.session,
      dispatch.generation,
      dispatch.epoch,
    ].some((x) => x !== null)) ||
    launch.state !== "stopped" ||
    launch.code !== null ||
    typeof launch.stop_receipt !== "string" ||
    !launch.stop_receipt.trim() ||
    launch.owner !== enrollment.owner ||
    launch.workspace !== enrollment.workspace ||
    processes.length !== 2 ||
    processes[0].role !== "app-server" ||
    processes[1].role !== "probe" ||
    processes.some(
      (p) =>
        typeof p.exit_receipt !== "string" ||
        !p.exit_receipt.trim() ||
        p.exit_receipt === launch.stop_receipt ||
        !p.process_key ||
        !Number.isSafeInteger(p.pid) ||
        p.pid <= 0,
    ) ||
    processes[0].exit_receipt === processes[1].exit_receipt
  )
    throw refusal();
  const logins = db
    .prepare("SELECT launch FROM managed_restricted_logins WHERE enrollment=?")
    .all(enrollment.id);
  const charged = approval !== ownerPilotApprovalId;
  if (
    logins.length !== Number(charged) ||
    (charged && logins[0].launch !== launch.id)
  )
    throw refusal();
  let settledTurn;
  if (acceptedUnknown) {
    settledTurn = one(db.prepare(`
      SELECT t.id,t.submission_id,t.provider_turn,t.accept_receipt,s.provider_session,
             a.payload_hash AS accepted_hash,stop.payload_hash AS stopped_hash FROM owned_sessions s
      JOIN managed_turns t ON t.session=s.id AND t.conversation=s.conversation
      JOIN managed_receipts a ON a.session=s.id AND a.receipt=t.accept_receipt AND a.kind='accepted' AND a.turn_id=t.id
      JOIN managed_receipts stop ON stop.session=s.id AND stop.receipt=s.stop_receipt AND stop.kind='physical-stop' AND stop.turn_id=s.id
      WHERE s.conversation=? AND s.id=? AND s.state='released' AND s.stop_receipt=?
        AND s.runtime_owner=? AND s.provider='codex' AND s.contract_version='owner-readonly-v1'
        AND s.capability_version='codex-0.170.0-context-v1' AND s.access_mode='read-only' AND s.channel_kind='private'
        AND s.generation=? AND s.ownership_epoch=?+1 AND t.generation=s.generation AND t.ownership_epoch=?
        AND t.task=? AND t.message=? AND t.status='uncertain' AND t.uncertain_reason='physical_stop_unreconciled'
        AND t.writer_held=0 AND t.terminal_receipt IS NULL AND t.provider_turn IS NOT NULL AND t.submission_id IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM managed_results WHERE turn_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM managed_receipts WHERE turn_id=t.id AND kind IN ('completed','failed'))
        AND (SELECT count(*) FROM managed_turns WHERE conversation=s.conversation)=1
        AND (SELECT count(*) FROM owned_sessions WHERE conversation=s.conversation)=1`)
      .all(enrollment.conversation,dispatch.session,launch.stop_receipt,enrollment.owner,dispatch.generation,dispatch.epoch,dispatch.epoch,dispatch.task,dispatch.message));
    if (dispatch.launch !== launch.id ||
        settledTurn.accepted_hash !== digest(JSON.stringify({
          submissionId:settledTurn.submission_id, providerTurnId:settledTurn.provider_turn,
        })) ||
        settledTurn.stopped_hash !== digest(JSON.stringify({
          providerSessionId:settledTurn.provider_session, ownershipEpoch:dispatch.epoch,
        }))) throw refusal();
  }
  const used = db
    .prepare(
      `SELECT 1 FROM managed_workspace_reservations WHERE (workspace=$w AND $checkWorkspace) OR launch=$launch
    UNION ALL SELECT 1 FROM owned_sessions WHERE conversation=$c AND NOT $settled
    UNION ALL SELECT 1 FROM managed_turns WHERE (conversation=$c OR task=$target OR message=$m) AND NOT $settled
    UNION ALL SELECT 1 FROM managed_outbox WHERE conversation=$c
    UNION ALL SELECT 1 FROM managed_deliveries WHERE dispatch=$dispatch LIMIT 1`,
    )
    .get({
      settled: Number(acceptedUnknown), checkWorkspace: Number(!observing),
      w: enrollment.workspace,
      launch: launch.id,
      c: enrollment.conversation,
      target: dispatch.task,
      m: dispatch.message,
      dispatch: dispatch.id,
    });
  if (used) throw refusal();
  const canonical = one(
    db
      .prepare(
        `SELECT m.*,target.id AS task,target.status FROM messages m JOIN tasks target ON target.message=m.id WHERE m.conversation=?`,
      )
      .all(enrollment.conversation),
  );
  const delivery = one(
    db
      .prepare(
        "SELECT target_json,target_digest FROM managed_send_targets WHERE dispatch=?",
      )
      .all(dispatch.id),
  );
  const router = one(
    db
      .prepare(
        "SELECT target_json FROM managed_dispatch_targets WHERE dispatch=?",
      )
      .all(dispatch.id),
  );
  const target = JSON.parse(delivery.target_json),
    input = JSON.parse(dispatch.input_json);
  const expectedTarget = {
    version: 1,
    projectId,
    channelId: enrollment.channel,
    agentId: enrollment.agent,
    conversationId: enrollment.conversation,
    ownerId: canonical.actor,
    endpointId: input.target?.endpointId,
    actorId: canonical.actor,
    sourceKey: dispatch.source_key,
    authorizationVersion: enrollment.authorization_version,
    ...managedSendTargetMetadata(input.sendTarget),
  };
  if (
    canonical.task !== dispatch.task ||
    canonical.id !== dispatch.message ||
    canonical.source_key !== dispatch.source_key ||
    canonical.project !== enrollment.project ||
    canonical.channel !== enrollment.channel ||
    canonical.agent !== enrollment.agent ||
    canonical.status !== (acceptedUnknown ? "uncertain" : "queued") ||
    !canonical.body ||
    canonical.body !== input.body ||
    canonical.actor !== input.actorId ||
    input.sourceKey !== dispatch.source_key ||
    input.authorizationVersion !== 1 ||
    input.references?.length !== 0 ||
    !isDeepStrictEqual(input.target, JSON.parse(router.target_json)) ||
    digest(delivery.target_json) !== delivery.target_digest ||
    target.approvalId !== approval ||
    target.approvalRevision !== 1 ||
    target.actorId !== canonical.actor ||
    target.actorId !== target.ownerId ||
    target.projectId !== projectId ||
    target.channelId !== enrollment.channel ||
    target.agentId !== "owner" ||
    target.targetId !== "owner" ||
    target.sourceKey !== dispatch.source_key ||
    target.conversationId !== enrollment.conversation ||
    target.appId !== target.endpointId ||
    input.target.ownerId !== target.ownerId ||
    input.target.endpointId !== target.endpointId ||
    target.brand !== "feishu" ||
    target.chatType !== "p2p" ||
    !target.externalChatId ||
    !isDeepStrictEqual(target, expectedTarget)
  )
    throw refusal();
  return {
    enrollmentId: enrollment.id,
    dispatchId: dispatch.id,
    sourceKey: dispatch.source_key,
    launchId: launch.id,
    stopReceipt: launch.stop_receipt,
    loginLaunchId: logins[0]?.launch ?? null,
    processExits: processes.map((p) => ({
      role: p.role,
      receipt: p.exit_receipt,
    })),
    workspace: enrollment.workspace,
    profile: enrollment.profile,
    ownerId: target.ownerId,
    appId: target.appId,
    chatId: target.externalChatId,
    bindingRevision: target.bindingRevision,
    predecessor: digest(
      JSON.stringify([
        approval,
        enrollment.id,
        enrollment.conversation,
        dispatch.id,
        dispatch.task,
        dispatch.message,
        dispatch.source_key,
        digest(dispatch.input_json),
        delivery.target_digest,
        launch.id,
        launch.stop_receipt,
        ...(settledTurn ? [settledTurn.id,settledTurn.submission_id,settledTurn.provider_turn,settledTurn.accept_receipt] : []),
        processes.map((p) => [p.process_key, p.role, p.exit_receipt]),
      ]),
    ),
  };
}

export function installSuccessorLinkSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS managed_owner_successor_operations(
    operation TEXT PRIMARY KEY, predecessor TEXT UNIQUE NOT NULL REFERENCES managed_dispatches(id),
    successor TEXT UNIQUE NOT NULL REFERENCES managed_dispatches(id), evidence TEXT NOT NULL,
    original_approval TEXT NOT NULL, owner_source TEXT UNIQUE NOT NULL);
    CREATE TRIGGER IF NOT EXISTS managed_successor_no_update BEFORE UPDATE ON managed_owner_successor_operations
    BEGIN SELECT RAISE(ABORT,'immutable successor operation'); END;
    CREATE TRIGGER IF NOT EXISTS managed_successor_no_delete BEFORE DELETE ON managed_owner_successor_operations
    BEGIN SELECT RAISE(ABORT,'immutable successor operation'); END;`);
}

// The retired tail close reads the whole six-row chain: the five settled
// predecessors through the normal walk, then the login-renewal tail whose
// only eligible ending is a zero-submission auth_grant_deadline behind a
// revoked enrollment, stopped launch and distinct process exits. The tail
// link must chain the depth-4 digest, and the returned history is the
// immutable evidence the Core reconciliation replays.
export function inspectRetiredTail(db, projectId) {
  const previous = inspectPredecessor(db, projectId, independentLoginRenewal);
  const tail = inspectSettled(db, projectId, independentLoginRenewal, false, false);
  const link = one(
    db
      .prepare(
        "SELECT * FROM managed_owner_successor_operations WHERE successor=?",
      )
      .all(tail.dispatchId),
  );
  if (
    link.original_approval !== ownerPilotApprovalId ||
    link.predecessor !== previous.dispatchId ||
    link.evidence !== previous.predecessor ||
    link.owner_source !== tail.sourceKey ||
    ["workspace", "profile", "ownerId", "appId", "chatId", "bindingRevision"].some(
      (k) => tail[k] !== previous[k],
    )
  )
    throw refusal();
  const code = db
    .prepare("SELECT code FROM managed_dispatches WHERE id=?")
    .get(tail.dispatchId)?.code;
  if (code !== "auth_grant_deadline") throw refusal();
  const history = [
    ...previous.history,
    {
      approvalId: independentLoginRenewal,
      enrollmentId: tail.enrollmentId,
      dispatchId: tail.dispatchId,
      sourceKey: tail.sourceKey,
      launchId: tail.launchId,
      stopReceipt: tail.stopReceipt,
      loginLaunchId: tail.loginLaunchId,
      processExits: tail.processExits,
      operationId: link.operation,
      evidence: link.evidence,
    },
  ];
  return { ...tail, code, history, nextApproval: independentLoginRenewal };
}
