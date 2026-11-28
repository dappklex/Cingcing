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
// Runtime permits at most 64 routes. Keep the original persisted identifiers for
// the first two grants and issue one distinct enrollment per later owner DM.
export const ownerApprovals = Object.freeze(
  Array.from({ length: 64 }, (_, index) =>
    index === 0
      ? ownerPilotApprovalId
      : index === 1
        ? ownerSuccessorApprovalId
        : ownerPilotApprovalId + "-login-renewal-" + (index - 1),
  ),
);
export const independentDecision = Object.freeze({
  id: "20b76786-523f-4b73-80a4-6a328ad97182", version: 1,
  choice: "approve_independent_two_turns",
  optionIds: Object.freeze(["approve_independent_two_turns", "offline_only"]),
});
export const independentApproval = "owner-pilot-" + independentDecision.id;
// One additional original-owner login within the independent trial's existing cost scope.
export const independentLoginRenewal = independentApproval + "-login-renewal-1";
export const independentApprovals = Object.freeze([independentApproval, independentLoginRenewal]);
export const independentLoginCommand = "/cingcing-pilot 授权额外登录一次 确认本次所选账户和远端工作区 gpt-6.1-sol 订阅只读 沿用两轮总额";
export const ownerSettlementAuthorizationText = "同意结清旧试点";
export const isIndependentApproval = id => independentApprovals.includes(id);
export const ownerPilotStartupNoticeKind = "owner-pilot-startup-notice";
export const ownerPilotStartupFailureText =
  "独立试运行的登录启动请求失败，没有可用的设备码。本轮输入已记录，尚未提交给模型，无需重发。";

// Core's first source binds an independent failure to the original private DM.
export function independentStartupSource(state, projectId) {
  const trial = state.ownerIndependentLoginRenewal ?? state.ownerIndependentTrial;
  if (
    !trial ||
    trial.projectId !== projectId ||
    !isIndependentApproval(trial.approvalId)
  )
    return;
  const project = state.projects.find((p) => p.id === projectId);
  const route = state.managedRuntimeRoutes?.activations.find(
    (r) =>
      r.activationId === trial.operationId &&
      r.approvalId === trial.approvalId,
  );
  const source = route?.sources[0];
  if (
    project?.status !== "active" ||
    project.ownerId !== trial.ownerId ||
    project.appId !== trial.appId ||
    (project.brand ?? "feishu") !== "feishu" ||
    (project.bindingRevision ?? 0) !== trial.bindingRevision ||
    (project.ownerChatId !== undefined &&
      project.ownerChatId !== trial.chatId) ||
    project.allowedChatIds.includes(trial.chatId) ||
    !route?.enrollmentId ||
    route.scope.projectId !== projectId ||
    route.scope.channelId !== ownerChannel(trial.approvalId) ||
    route.scope.agentId !== "owner" ||
    route.actorId !== trial.ownerId ||
    route.targetId !== "owner" ||
    route.endpoint.appId !== trial.appId ||
    route.endpoint.endpointId !== trial.appId ||
    route.bindingRevision !== trial.bindingRevision ||
    route.sourceAudience.chatType !== "p2p" ||
    route.sourceAudience.externalChatId !== trial.chatId ||
    source?.route !== "managed" ||
    source.state !== "admitted" ||
    !source.dispatchId ||
    source.sourceKey !== trial.sourceKey ||
    source.eventId !== trial.eventId ||
    source.inputDigest !== trial.inputDigest
  )
    return;
  return { trial, route, source };
}

export const ownerPilotStartupNoticeId = (dispatchId) =>
  "owner-startup-" + successorDigest(dispatchId).slice(0, 32);

export function ownerPilotStartupNoticeCurrent(state, message) {
  const context = independentStartupSource(state, message.projectId);
  return (
    !!context &&
    message.kind === ownerPilotStartupNoticeKind &&
    message.direction === "outbound" &&
    message.purpose === "reply" &&
    message.urgency === "normal" &&
    message.text === ownerPilotStartupFailureText &&
    message.ownerChat === true &&
    message.chatId === context.trial.chatId &&
    message.ownerId === context.trial.ownerId &&
    message.ownerPilotDispatchId === context.source.dispatchId &&
    message.id === ownerPilotStartupNoticeId(context.source.dispatchId)
  );
}

export const ownerDepth = id => isIndependentApproval(id) ? 4 + independentApprovals.indexOf(id) : ownerApprovals.indexOf(id);
export const ownerFollowup = id => ownerDepth(id) > 0;
export function ownerPredecessorApprovals(next) {
  if (next === independentLoginRenewal) return [...ownerApprovals.slice(0,4), independentApproval];
  return ownerApprovals.slice(0, ownerDepth(next));
}
export const ownerChannel = (approval) => "owner-pilot:" + approval;
export const ownerApproval = (id) => ownerDepth(id) >= 0;
export const isOwnerChannel = (channel) =>
  typeof channel === "string" &&
  channel.startsWith("owner-pilot:") &&
  ownerApproval(channel.slice("owner-pilot:".length));
export const independentCommand = "/cingcing-pilot 独立两轮试验 同账户同工作区";
export const ownerSuccessorCommand = "/cingcing-pilot 恢复这次零提交试验";
export function ownerOperations(state) {
  return [
    state.ownerPilotSuccessor,
    state.ownerPilotRenewal,
    ...(state.ownerPilotRenewals ?? []),
    state.ownerIndependentTrial,
    state.ownerIndependentLoginRenewal,
  ].filter(Boolean);
}
export function appendOwnerOperation(state, record) {
  if (record.approvalId === independentLoginRenewal) {
    if (!state.ownerIndependentTrial || state.ownerIndependentLoginRenewal || ownerOperations(state).length !== 4 ||
        !scopedRenewalId(record.operationId) || renewalScopeFromOperation(record.operationId).digest !== record.confirmedAccountScope)
      throw Error("Unexpected independent login renewal history");
    state.ownerIndependentLoginRenewal = record;
    return;
  }
  if (record.approvalId === independentApproval) {
    if (state.ownerIndependentTrial || ownerOperations(state).length !== 3)
      throw Error("Unexpected independent trial history");
    state.ownerIndependentTrial = record;
    return;
  }
  if (state.ownerIndependentTrial || record.approvalId !== ownerApprovals[ownerOperations(state).length + 1])
    throw Error("Unexpected owner trial sequence");
  if (record.approvalId === ownerSuccessorApprovalId)
    state.ownerPilotSuccessor = record;
  else if (record.approvalId === ownerRenewalApprovalId)
    state.ownerPilotRenewal = record;
  else (state.ownerPilotRenewals ??= []).push(record);
}
// The retired R8 process left Core enabled and SQLite revoked. Only the
// publisher-attested operation may advance to the normal closed disposition.
export function retiredR8Route(state, operationId) {
  if (
    !operationId ||
    state.ownerPilotRenewal?.operationId !== operationId ||
    ownerOperations(state).length !== 2
  )
    return;
  return state.managedRuntimeRoutes?.activations.find(
    (r) =>
      r.approvalId === ownerRenewalApprovalId &&
      r.activationId === operationId &&
      r.state === "enabled" &&
      r.code === "enabled",
  );
}
export function reconcileRetiredR8(state, operationId, history) {
  const route = retiredR8Route(state, operationId);
  if (!route || history.length !== 3)
    throw Error("Retired R8 association unavailable");
  const closed = { ...route, state: "blocked", code: "closed" };
  const routes = state.managedRuntimeRoutes.activations.map((r) =>
    r === route ? closed : r,
  );
  if (!matchesOwnerHistory(routes, ownerOperations(state), history))
    throw Error("Retired R8 receipts do not match");
  Object.assign(route, { state: "blocked", code: "closed" });
}
// The retired tail is the enabled login-renewal route of a complete six-route
// chain whose five predecessors are closed and whose renewal operation is the
// last owner operation. It exists only before settlement.
export function retiredOwnerTailRoute(state, operationId) {
  const operations = ownerOperations(state);
  const routes = state.managedRuntimeRoutes?.activations;
  const route = routes?.at(-1);
  if (
    !operationId ||
    state.ownerIndependentLoginRenewal?.operationId !== operationId ||
    operations.length !== 5 ||
    routes?.length !== operations.length + 1 ||
    route?.approvalId !== independentLoginRenewal ||
    route.activationId !== operationId ||
    route.state !== "enabled" ||
    route.code !== "enabled"
  )
    return;
  return route;
}
// The owner's authorization is the one pinned message id, verified whole:
// the exact settlement text, inbound and received through the live Feishu
// intake (a recovered backlog copy is not the fact), p2p, from the anchor
// ledger's own owner on its own chat. The caller pins the id verified on
// site; other messages that repeat the same words neither invalidate the
// pinned fact nor can be substituted for it — the settlement record binds
// this exact id, and text alone never authorizes anything.
export function ownerSettlementAuthorization(state, projectId, messageId) {
  const ledger = state.ownerPilotLedger;
  if (!ledger || ledger.projectId !== projectId || typeof messageId !== "string")
    return;
  const m = state.messages.find((m) => m.id === messageId);
  return m &&
    m.text === ownerSettlementAuthorizationText &&
    m.projectId === projectId &&
    m.direction === "inbound" &&
    m.status === "received" &&
    m.source?.source === "feishu" &&
    m.source.chatType === "p2p" &&
    m.source.chatId === ledger.chatId &&
    m.source.actorId === ledger.ownerId &&
    m.source.senderType === "user"
    ? m
    : undefined;
}
// Trusted in-place close of the retired tail. The caller supplies the joined,
// immutable history from the original Context ledger and the owner's
// authorization message id; every refusal leaves state untouched.
export function reconcileRetiredOwnerTail(
  state,
  history,
  { authorizationMessageId, ledgerFileId },
) {
  const settlement = state.ownerPilotSettlement;
  if (settlement) {
    const closed = state.managedRuntimeRoutes?.activations.find(
      (r) =>
        r.approvalId === independentLoginRenewal &&
        r.activationId === settlement.activationId,
    );
    if (!closed || closed.state !== "blocked" || closed.code !== "closed")
      throw Error("Retired owner settlement mismatch");
    return settlement;
  }
  const ledger = state.ownerPilotLedger;
  const route = retiredOwnerTailRoute(
    state,
    state.ownerIndependentLoginRenewal?.operationId,
  );
  if (
    !route ||
    !Array.isArray(history) ||
    history.length !== 6 ||
    !ledger ||
    ledgerFileId !== ledger.ledgerFileId ||
    !ownerSettlementAuthorization(state, ledger.projectId, authorizationMessageId)
  )
    throw Error("Retired owner tail unavailable");
  const closed = { ...route, state: "blocked", code: "closed" };
  const routes = state.managedRuntimeRoutes.activations.map((r) =>
    r === route ? closed : r,
  );
  if (!matchesOwnerHistory(routes, ownerOperations(state), history))
    throw Error("Retired owner tail receipts disagree");
  const record = {
    activationId: route.activationId,
    approvalId: independentLoginRenewal,
    authorizationMessageId,
    ledgerFileId,
    settledAt: Date.now(),
    evidenceDigest: successorDigest(
      JSON.stringify([
        "retired-owner-tail-v1",
        history.map((row) => [
          row.approvalId,
          row.enrollmentId,
          row.dispatchId,
          row.sourceKey,
          row.launchId,
          row.stopReceipt,
          row.operationId ?? null,
          row.evidence ?? null,
        ]),
      ]),
    ),
  };
  state.ownerPilotSettlement = record;
  Object.assign(route, { state: "blocked", code: "closed" });
  return record;
}
// Join SQLite facts to the original Core route and Feishu admission.
export function matchesOwnerHistory(routes, operations, history) {
  return (
    Array.isArray(history) &&
    history.length > 0 &&
    history.every((row, i) => {
      const route = routes.find((r) => r.approvalId === row.approvalId);
      const source = route?.sources?.[0];
      const op = operations[i - 1];
      return (
        (i === 5
          ? independentLoginRenewal
          : i === 4 && operations[3]?.approvalId === independentApproval
            ? independentApproval
            : ownerApprovals[i]) === row.approvalId &&
        route?.enrollmentId === row.enrollmentId &&
        route.state === "blocked" &&
        route.code === "closed" &&
        route.sources.length === 1 &&
        source.state === "admitted" &&
        source.route === "managed" &&
        source.code === "managed_admitted" &&
        source.dispatchId === row.dispatchId &&
        source.sourceKey === row.sourceKey &&
        (i === 0 ||
          (op?.operationId === row.operationId &&
            route.activationId === op.operationId &&
            op.predecessor === row.evidence &&
            op.sourceKey === source.sourceKey &&
            op.eventId === source.eventId &&
            op.inputDigest === source.inputDigest &&
            op.predecessorDispatchId === history[i - 1].dispatchId &&
            op.predecessorEnrollmentId === history[i - 1].enrollmentId))
      );
    })
  );
}
export function closedOwnerPredecessor(row, successor) {
  return (
    ownerFollowup(successor.approvalId) &&
    (ownerApprovals.includes(row.approvalId) ||
      (row.approvalId === independentApproval && successor.approvalId === independentLoginRenewal)) &&
    ownerDepth(row.approvalId) < ownerDepth(successor.approvalId) &&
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
    (isIndependentApproval(successor.approvalId)
      ? successor.costApprovalId === independentApproval &&
        row.costApprovalId === (row.approvalId === independentApproval ? independentApproval : ownerPilotApprovalId)
      : successor.costApprovalId === row.costApprovalId)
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

const renewalScopeId = /^successor\.[0-9]{13}\.[a-f0-9]{64}\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([a-f0-9]{64})$/;
export const legacySuccessorId = id => typeof id === "string" && /^successor\.[0-9]{13}\.[a-f0-9]{64}$/.test(id);
export const scopedRenewalId = id => typeof id === "string" && renewalScopeId.test(id);
export function renewalScopeFromOperation(id) {
  const match = typeof id === "string" && renewalScopeId.exec(id);
  if (!match) throw Error("Missing confirmed account selection");
  return {nonce:match[1], digest:match[2]};
}
export function renewalScopeDigest(nonce, projectId, predecessor, witness) {
  return successorDigest(JSON.stringify(["independent-login-selection-v1", nonce, projectId, predecessor,
    independentApproval, witness.userIdSha256, witness.workspaceId, witness.backendOrigin, witness.planType]));
}
export function successorOperationId(predecessor, sourceKey, body, expiresAt, approval = ownerSuccessorApprovalId, scope) {
  const fields = [approval, predecessor, sourceKey, successorDigest(body), expiresAt];
  if (approval === independentLoginRenewal) {
    if (!scope) throw Error("Missing confirmed account selection");
    fields.push(scope.nonce,scope.digest);
    return "successor."+expiresAt+"."+successorDigest(JSON.stringify(fields))+"."+scope.nonce+"."+scope.digest;
  }
  return "successor."+expiresAt+"."+successorDigest(JSON.stringify(fields));
}

function successorDigest(value) {
  return createHash("sha256").update(value).digest("hex");
}


// Only the paired R9 handoff may close a stale enabled route. The caller
// supplies the joined, immutable history from the original Context ledger.
export function reconcileIndependentHistory(state, operationId, history, nextApproval = independentApproval) {
  const renewal = nextApproval === independentLoginRenewal;
  const depth = renewal ? 5 : 4;
  const operations = ownerOperations(state);
  const route = state.managedRuntimeRoutes?.activations.at(-1);
  if (!isIndependentApproval(nextApproval) || (renewal && state.ownerIndependentReplyClaims?.length) || operations.length !== depth-1 || history.length !== depth || !operationId ||
      route?.approvalId !== (renewal ? independentApproval : ownerApprovals[3]) || route.activationId !== operationId ||
      operations.at(-1).operationId !== operationId)
    throw Error("Independent predecessor unavailable");
  const closed = {...route, state:"blocked", code:"closed"};
  if (!(route.state === "enabled" && route.code === "enabled" ||
        route.state === "blocked" && route.code === "closed") ||
      !matchesOwnerHistory([...state.managedRuntimeRoutes.activations.slice(0,-1),closed],operations,history))
    throw Error("Independent predecessor receipts disagree");
  Object.assign(route,closed);
}

// Main serializes this observation with Core publications. A claim only
// reserves an observed reply ID for its outbox; SQLite owns the sent fact.
export function claimIndependentReplyId(state, {appId, outboxId, externalId}) {
  const trial = state.ownerIndependentTrial;
  if (!trial || trial.appId !== appId || typeof externalId !== "string" ||
      !externalId || externalId.trim()!==externalId || !externalId.isWellFormed() || /[\x00-\x1f\x7f-\x9f]/u.test(externalId) ||
      Buffer.byteLength(externalId)>512) return false;
  const claims = state.ownerIndependentReplyClaims ?? [];
  const prior = claims.find(c=>c.outboxId===outboxId);
  if (prior) return prior.externalId===externalId;
  const projects = new Set(state.projects.filter(p=>p.appId===appId).map(p=>p.id));
  const routes = (state.managedRuntimeRoutes?.activations ?? []).filter(r=>r.endpoint.appId===appId);
  if (claims.length >= 2 || claims.some(c=>c.externalId===externalId) ||
      trial.decisionMessageId===externalId ||
      state.decisions.some(d=>projects.has(d.projectId) && d.messageId===externalId) ||
      state.messages.some(m=>projects.has(m.projectId) &&
        (m.externalId===externalId || m.source?.messageId===externalId)) ||
      state.deliveries.some(d=>projects.has(d.projectId) && d.source?.messageId===externalId) ||
      routes.some(r=>r.sources.some(s=>s.sourceKey===externalId)) ||
      state.managedInputLimitNotices?.some(n=>n.externalMessageId===externalId &&
        routes.some(r=>r.activationId===n.activationId))) return false;
  (state.ownerIndependentReplyClaims ??= []).push({outboxId,externalId});
  return true;
}
