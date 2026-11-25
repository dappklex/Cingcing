// Read by the original Context handle. A settled predecessor is accounting
// evidence only. Authority for a different enrollment comes from new ingress.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ownerPilotApprovalId, ownerPilotChannelId, ownerSuccessorApprovalId } from "./managed-owner-pilot-contract.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const refusal = () => Object.assign(Error("Successor predecessor or scope is unconfirmed"), {code:"activation_unconfirmed"});
function one(rows) {
  if (rows.length !== 1) throw refusal();
  return rows[0];
}
export const successorOperationId = (predecessor, sourceKey, body, expiresAt) =>
  "successor." + expiresAt + "." + digest(JSON.stringify([ownerSuccessorApprovalId,predecessor,sourceKey,digest(body),expiresAt]));
export function inspectZeroSubmission(db, projectId) {
  const e = one(db.prepare(`SELECT e.*, c.project, c.agent, c.channel, l.state AS lifecycle FROM managed_enrollments e
    JOIN conversations c ON c.id=e.conversation LEFT JOIN managed_enrollment_lifecycle l ON l.enrollment=e.id
    WHERE e.approval=?`).all(ownerPilotApprovalId));
  if (e.project!==projectId || e.agent!=="owner" || e.channel!==ownerPilotChannelId || e.lifecycle!=="revoked" ||
      e.authorization_version!==1) throw refusal();
  const d=one(db.prepare("SELECT * FROM managed_dispatches WHERE enrollment=?").all(e.id));
  const l=one(db.prepare("SELECT * FROM managed_launches WHERE enrollment=?").all(e.id));
  const ps=db.prepare("SELECT process_key,role,pid,exit_receipt FROM managed_processes WHERE launch=? ORDER BY role").all(l.id);
  if (d.code!=="store_unavailable" || [d.launch,d.session,d.generation,d.epoch].some(x=>x!==null) ||
      l.state!=="stopped" || !l.stop_receipt || l.owner!==e.owner || l.workspace!==e.workspace ||
      ps.length!==2 || ps[0].role!=="app-server" || ps[1].role!=="probe" ||
      ps.some(p=>!p.exit_receipt || !p.process_key || !Number.isSafeInteger(p.pid) || p.pid<=0) ||
      ps[0].exit_receipt===ps[1].exit_receipt) throw refusal();
  const used = db.prepare(`SELECT 1 FROM managed_restricted_logins WHERE enrollment=$e
    UNION ALL SELECT 1 FROM managed_workspace_reservations WHERE workspace=$w OR launch=$l
    UNION ALL SELECT 1 FROM owned_sessions WHERE conversation=$c
    UNION ALL SELECT 1 FROM managed_turns WHERE conversation=$c OR task=$t OR message=$m
    UNION ALL SELECT 1 FROM managed_outbox WHERE conversation=$c
    UNION ALL SELECT 1 FROM managed_deliveries WHERE dispatch=$d LIMIT 1`)
    .get({e:e.id,w:e.workspace,l:l.id,c:e.conversation,t:d.task,m:d.message,d:d.id});
  if (used) throw refusal();
  const canonical=one(db.prepare(`SELECT m.*,t.id AS task,t.status FROM messages m JOIN tasks t ON t.message=m.id WHERE m.conversation=?`).all(e.conversation));
  const dest=one(db.prepare("SELECT target_json,target_digest FROM managed_send_targets WHERE dispatch=?").all(d.id));
  const router=one(db.prepare("SELECT target_json FROM managed_dispatch_targets WHERE dispatch=?").all(d.id));
  const t=JSON.parse(dest.target_json), i=JSON.parse(d.input_json);
  if (canonical.task!==d.task || canonical.id!==d.message || canonical.source_key!==d.source_key ||
      canonical.project!==e.project || canonical.channel!==e.channel || canonical.agent!==e.agent || canonical.status!=="queued" ||
      !canonical.body || canonical.body!==i.body || canonical.actor!==i.actorId || i.sourceKey!==d.source_key ||
      i.authorizationVersion!==1 || i.references?.length!==0 || !isDeepStrictEqual(i.target,JSON.parse(router.target_json)) ||
      digest(dest.target_json)!==dest.target_digest || t.approvalId!==ownerPilotApprovalId || t.approvalRevision!==1 ||
      t.actorId!==canonical.actor || t.actorId!==t.ownerId || t.projectId!==projectId || t.channelId!==e.channel ||
      t.agentId!=="owner" || t.targetId!=="owner" || t.sourceKey!==d.source_key || t.conversationId!==e.conversation ||
      t.appId!==t.endpointId || i.target.ownerId!==t.ownerId || i.target.endpointId!==t.endpointId ||
      t.brand!=="feishu" || t.chatType!=="p2p" || !t.externalChatId ||
      !Object.keys(i.sendTarget ?? {}).length || Object.entries(i.sendTarget).some(([key,v])=>t[key]!==v)) throw refusal();
  return { enrollmentId:e.id,dispatchId:d.id,sourceKey:d.source_key,workspace:e.workspace,profile:e.profile,
    ownerId:t.ownerId,appId:t.appId,chatId:t.externalChatId,bindingRevision:t.bindingRevision,
    predecessor:digest(JSON.stringify([ownerPilotApprovalId,e.id,e.conversation,d.id,d.task,d.message,d.source_key,
      digest(d.input_json),dest.target_digest,l.id,l.stop_receipt,ps.map(p=>[p.process_key,p.role,p.exit_receipt])])) };
}
