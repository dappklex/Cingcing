// Read by the original Context handle. A settled predecessor is accounting
// evidence only. Authority for a different enrollment comes from new ingress.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { managedSendTargetMetadata } from "./managed-outbound-store.mjs";
import {
  ownerPilotApprovalId,
  ownerChannel,
  ownerApprovals,
} from "./managed-owner-pilot-contract.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const refusal = () =>
  Object.assign(Error("Successor predecessor or scope is unconfirmed"), {
    code: "activation_unconfirmed",
  });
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
  const depth = ownerApprovals.indexOf(nextApproval);
  if (depth < 1) throw refusal();
  const history = [];
  let previous;
  for (const approval of ownerApprovals.slice(0, depth)) {
    const row = inspectZeroSubmission(db, projectId, approval, observing);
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
    index < 2 ? dispatch.code === "store_unavailable" : verifiedOpen;
  if (
    !eligibleFailure ||
    [
      dispatch.launch,
      dispatch.session,
      dispatch.generation,
      dispatch.epoch,
    ].some((x) => x !== null) ||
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
  const used = db
    .prepare(
      `SELECT 1 FROM managed_workspace_reservations WHERE (workspace=$w AND $checkWorkspace) OR launch=$launch
    UNION ALL SELECT 1 FROM owned_sessions WHERE conversation=$c
    UNION ALL SELECT 1 FROM managed_turns WHERE conversation=$c OR task=$target OR message=$m
    UNION ALL SELECT 1 FROM managed_outbox WHERE conversation=$c
    UNION ALL SELECT 1 FROM managed_deliveries WHERE dispatch=$dispatch LIMIT 1`,
    )
    .get({
      checkWorkspace: Number(!observing),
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
    canonical.status !== "queued" ||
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
