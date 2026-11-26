import { createHash } from "node:crypto";
export const reviewedTrial = Object.freeze({
  id: "e9b86a3d-495f-4114-9b3e-8cc4eb794881",
  version: 1,
  choice: "current_subscription_readonly",
  optionIds: Object.freeze([
    "current_subscription_readonly",
    "specify_account_model",
    "defer_real_trial",
  ]),
});
export const reviewedLogin = Object.freeze({
  id: "38c2f6b4-6d13-4289-836a-d664870e89be",
  version: 1,
  choice: "allow_same_account_ephemeral_login",
  optionIds: Object.freeze([
    "allow_same_account_ephemeral_login",
    "keep_existing_login_only",
  ]),
});
// The reviewed decisions own exactly one enrollment. Run IDs, selected chat,
// profile changes, reconnects and proposal versions never change this key.
export const ownerPilotApprovalId = `owner-pilot-${reviewedTrial.id}-${reviewedLogin.id}`;

// The physical Feishu DM remains on the owner. Only the reviewed approval
// has an independent Context channel, with the same project and owner agent.
export const ownerPilotChannelId = "owner-pilot:" + ownerPilotApprovalId;
export const ownerSuccessorApprovalId = ownerPilotApprovalId + "-successor-1";
export const ownerSuccessorChannelId =
  "owner-pilot:" + ownerSuccessorApprovalId;
export const ownerRenewalApprovalId = ownerPilotApprovalId + "-login-renewal-1";
export const ownerRenewalChannelId = "owner-pilot:" + ownerRenewalApprovalId;
export const ownerFollowup = (id) =>
  id === ownerSuccessorApprovalId || id === ownerRenewalApprovalId;
export const ownerChannel = (approval) => "owner-pilot:" + approval;
export const ownerSuccessorCommand = "/cingcing-pilot 恢复这次零提交试验";
export const ownerApproval = (id) =>
  id === ownerPilotApprovalId || ownerFollowup(id);
export function closedOwnerPredecessor(row, successor) {
  return (
    ownerFollowup(successor.approvalId) &&
    (row.approvalId === ownerPilotApprovalId ||
      (successor.approvalId === ownerRenewalApprovalId &&
        row.approvalId === ownerSuccessorApprovalId)) &&
    row.state === "blocked" &&
    row.code === "closed" &&
    row.sources?.length === 1 &&
    row.sources[0].state === "admitted" &&
    row.sources[0].dispatchId &&
    row.scope.projectId === successor.scope.projectId &&
    row.scope.agentId === "owner" &&
    row.scope.channelId === ownerChannel(row.approvalId) &&
    successor.scope.channelId === ownerChannel(successor.approvalId) &&
    row.actorId === successor.actorId &&
    row.sourceAudience.chatType === "p2p" &&
    row.sourceAudience.externalChatId ===
      successor.sourceAudience.externalChatId &&
    row.endpoint.appId === successor.endpoint.appId &&
    row.endpoint.ownerId === successor.endpoint.ownerId &&
    row.targetId === successor.targetId &&
    row.bindingRevision === successor.bindingRevision &&
    row.workspaceRealpath === successor.workspaceRealpath &&
    row.profileId === successor.profileId &&
    row.profileRevision === successor.profileRevision &&
    row.contractVersion === successor.contractVersion &&
    successor.costApprovalId === row.costApprovalId
  );
}
export function matchesPilotChannel(approvalId, scope, chatType, chatId) {
  if (ownerApproval(approvalId))
    return (
      chatType === "p2p" &&
      scope.agentId === "owner" &&
      scope.channelId === ownerChannel(approvalId)
    );
  return (
    scope.channelId === (chatType === "p2p" ? "private:" : "group:") + chatId
  );
}
export function ownerPilotCommand(text) {
  return typeof text === "string" && /^\/cingcing-pilot(?:\s|$)/u.test(text);
}
export function ownerPilotInput(text, marker) {
  if (typeof marker !== "string" || typeof text !== "string") return null;
  const prefix = "/cingcing-pilot " + marker + "\n";
  if (!text.startsWith(prefix)) return null;
  const body = text.slice(prefix.length);
  return body.trim() ? body : null;
}
export function ownerPilotClaimsSource(route, source) {
  return (
    ownerPilotCommand(source?.text) ||
    !!route.sources?.some(
      (s) =>
        s.sourceKey === source?.messageId ||
        (s.eventId && s.eventId === source?.eventId),
    )
  );
}

export const successorOperationId = (
  predecessor,
  sourceKey,
  body,
  expiresAt,
  approval = ownerSuccessorApprovalId,
) =>
  "successor." +
  expiresAt +
  "." +
  successorDigest(
    JSON.stringify([
      approval,
      predecessor,
      sourceKey,
      successorDigest(body),
      expiresAt,
    ]),
  );

function successorDigest(value) {
  return createHash("sha256").update(value).digest("hex");
}
