import { independentDecision, ownerOperations, matchesOwnerHistory, ownerApproval, reviewedTrial, reviewedLogin, ownerPilotApprovalId, ownerPilotChannelId } from "./managed-owner-pilot-contract.mjs";
// Read-only inspection of the original atomic Main's committed Core.
// A match is evidence about records. It carries no live capability or quota.
import { isManagedRuntimeCoreFresh } from "./managed-runtime-route.mjs";
import { managedProjectBlocked } from "./authority-tracker.mjs";
import { claimAtomicManagedComposition } from "./main.mjs";
import { copyPilotData, pilotId, pilotPath, pilotRevision, pilotShape } from "./managed-pilot-profile.mjs";

const ownerFields = ["workspacePath", "worktreeId", "terminalHandle", "harness"];
const unverified = Object.freeze([
  "account_identity", "workspace_identity", "real_round_budget",
]);
const refused = (reason) => Object.freeze({ status: "refused", reason });
const sameOwner = (target, owner) =>
  !!target && ownerFields.every((key) => target[key] === owner[key]);
const validLabel = (label) => typeof label === "string" &&
  label.length > 0 && label.length <= 200 && label.trim() === label;

function matchesOptions(options, expectedIds) {
  return Array.isArray(options) && options.length === expectedIds.length &&
    options.every((option) => pilotShape(option, ["id", "label"]) && validLabel(option.label)) &&
    expectedIds.every((id) => options.some((option) => option.id === id));
}
function validRequest(request) {
  return pilotShape(request, [
    "projectId", "appId", "ownerId", "bindingRevision", "owner",
    "audience",
  ]) && ["projectId", "appId", "ownerId"].every((key) => pilotId(request[key])) &&
    Number.isSafeInteger(request.bindingRevision) && request.bindingRevision >= 0 &&
    pilotShape(request.owner, ownerFields) && pilotPath(request.owner.workspacePath) &&
    ["worktreeId", "terminalHandle", "harness"].every((key) => pilotId(request.owner[key])) &&
    pilotShape(request.audience, ["chatId", "chatType"]) &&
    pilotId(request.audience.chatId);
}

function inspectDecision(state, project, expected, chatId, now) {
  const candidates = state.decisions.filter((row) => row?.id === expected.id);
  if (!candidates.length) return refused("decision_missing");
  if (candidates.some((row) => row.projectId !== project.id))
    return refused("decision_project_mismatch");
  const matching = candidates.filter((row) => row.version === expected.version);
  if (matching.length !== 1 ||
      candidates.some((row) => !pilotRevision(row.version) || row.version > expected.version))
    return refused("decision_version_mismatch");

  const [decision] = matching;
  if (decision.status !== "resolved" || decision.kind === "target-picker" ||
      decision.native || decision.resolvedBy !== project.ownerId ||
      decision.choice !== expected.choice ||
      !matchesOptions(decision.options, expected.optionIds) ||
      ![decision.createdAt, decision.resolvedAt, decision.expiresAt].every(Number.isFinite) ||
      decision.createdAt > decision.resolvedAt || decision.resolvedAt > now ||
      decision.resolvedAt >= decision.expiresAt)
    return refused("decision_contract_mismatch");
  if (decision.target?.id !== "owner" || !sameOwner(decision.target, project))
    return refused("owner_binding_mismatch");

  // An implicit owner card has no outbound chat ID. Only the original
  // callback for that sent message can join it to the selected private chat.
  if ((decision.chatType !== undefined && decision.chatType !== "p2p") ||
      (decision.chatId !== undefined &&
        (decision.chatId !== chatId || decision.chatType !== "p2p")))
    return refused("private_audience_required");
  if (!pilotId(decision.messageId)) return refused("card_receipt_mismatch");
  const sent = state.messages.filter((row) =>
    row?.direction === "outbound" && row.externalId === decision.messageId);
  const inbound = state.messages.filter((row) =>
    row?.direction === "inbound" && row.kind === "decision" &&
    row.source?.value?.decisionId === decision.id &&
    row.source.value.version === decision.version);
  if (sent.length !== 1 || inbound.length !== 1)
    return refused("card_receipt_mismatch");

  const [publication] = sent, [receipt] = inbound;
  const source = receipt.source;
  if (publication.projectId !== project.id || publication.kind !== "decision" ||
      publication.decisionId !== decision.id || publication.status !== "sent" ||
      publication.chatId !== decision.chatId ||
      (publication.ownerId !== undefined && publication.ownerId !== project.ownerId) ||
      publication.target?.id !== "owner" || !sameOwner(publication.target, project) ||
      !Number.isFinite(publication.sentAt) || publication.sentAt < decision.createdAt ||
      publication.sentAt > decision.resolvedAt ||
      receipt.projectId !== project.id || receipt.status !== "received" ||
      receipt.target?.id !== "owner" || !sameOwner(receipt.target, project) ||
      !Number.isFinite(receipt.createdAt) || receipt.createdAt < decision.resolvedAt ||
      source.actorId !== project.ownerId || source.messageId !== decision.messageId ||
      source.chatId !== chatId || (source.chatType !== undefined && source.chatType !== "p2p") ||
      source.value?.projectId !== project.id || source.value.choice !== decision.choice ||
      !pilotId(source.eventId))
    return refused("card_receipt_mismatch");
  const key = project.id + ":card:" + source.eventId;
  const events = state.events.filter((event) => event?.id === key);
  if (events.length !== 1 || events[0].projectId !== project.id ||
      events[0].createdAt !== decision.resolvedAt)
    return refused("card_receipt_mismatch");
  return { status: "matched", messageId: decision.messageId, eventId: source.eventId };
}

export function inspectOwnerPilotPreflight(input) {
  if (!pilotShape(input, ["runtime", "store", "service", "request"]))
    return refused("invalid_request");
  let request;
  try {
    request = copyPilotData(input.request, "invalid_request");
  } catch {
    return refused("invalid_request");
  }
  if (!validRequest(request)) return refused("invalid_request");
  if (request.audience.chatType !== "p2p") return refused("private_audience_required");

  let state;
  try {
    const { runtime, store, service } = input;
    state = claimAtomicManagedComposition({ runtime, store, service }).snapshot();
  } catch {
    return refused("main_unavailable");
  }
  return inspectCandidate(state, request);
}

// The operator selects only the project. Resolve the candidate from the same
// original snapshot used to check both complete receipts. A chat locator is
// not proof that the project or either decision belongs to that chat.
export async function inspectOwnerPilotProject(input) {
  if (!pilotShape(input, ["runtime", "store", "service", "selection"])) return refused("invalid_request");
  const original = { ...input };
  const candidate = resolveOwnerPilotApproval(original);
  if (candidate.status !== "matched") return candidate;
  let ledger = { status: candidate.anchor ? "unknown" : "unbound" };
  if (candidate.anchor) {
    try {
      const { ledgerFileId } = candidate.anchor;
      const scope = { projectId: candidate.projectId, channelId: candidate.channelId, agentId: "owner" };
      let observation = await original.service.control("inspectOwnerPilotLedger", { ledgerFileId, scope });
      // Older verified runs used the original private channel. Its unique approval
      // on the same pinned ledger is still inspectable, never a fresh enrollment.
      if (observation?.status === "unknown" && !candidate.activation)
        observation = await original.service.control("inspectOwnerPilotLedger", {
          ledgerFileId, scope: { ...scope, channelId: "private:" + candidate.chatId },
        });
      if (pilotShape(observation, ["status", "loginIntents", "submissions", "acceptedReceipts", "terminalReceipts", "inputs"]) &&
          Array.isArray(observation.inputs) && observation.inputs.length === observation.submissions &&
          observation.inputs.every((row) => pilotShape(row, ["sourceKey", "dispatchId", "receiptId", "externalMessageId"]) &&
            pilotId(row.sourceKey) && pilotId(row.dispatchId) &&
            ((row.receiptId === null && row.externalMessageId === null) ||
             (pilotId(row.receiptId) && pilotId(row.externalMessageId)))) &&
          observation.status === "observed" && [0, 1].includes(observation.loginIntents) &&
          [0, 1, 2].includes(observation.submissions) &&
          [observation.terminalReceipts, observation.acceptedReceipts].every((n) =>
            Number.isInteger(n) && n >= 0 && n <= observation.submissions)) ledger = observation;
    } catch { ledger = { status: "unknown" }; }
    const current = resolveOwnerPilotApproval(original);
    if (current.status !== "matched") return current;
    if (ledger.status === "observed" && current.activation &&
        ledger.inputs.some((row) => !current.activation.sources.some((source) =>
          source.sourceKey === row.sourceKey && source.dispatchId === row.dispatchId)))
      ledger = { status: "unknown" };
    if (current.anchor?.ledgerFileId !== candidate.anchor.ledgerFileId ||
        current.bindingRevision !== candidate.bindingRevision) return refused("owner_binding_mismatch");
  }
  let successor;
  if (candidate.successor) {
    successor = { status: "unknown" };
    const operation = candidate.operations.at(-1);
    try {
      const view = await original.service.control("inspectOwnerSuccessorLedger", {
        projectId: candidate.projectId,
        ledgerFileId: candidate.anchor.ledgerFileId,
        operationId: operation.operationId,
      });
      const now = resolveOwnerPilotApproval(original);
      const currentOperation = now.operations?.at(-1);
      const parent = now.routes?.find(r=>r.enrollmentId===currentOperation?.predecessorEnrollmentId);
      const route = now.routes?.find(r=>r.activationId===currentOperation?.operationId);
      if (
        now.status === "matched" &&
        currentOperation?.operationId === operation.operationId &&
        view.history?.length === now.operations.length &&
        matchesOwnerHistory(now.routes,now.operations,view.history) &&
        view.status === "observed" &&
        view.operationId === currentOperation.operationId &&
        view.predecessorEvidence === currentOperation.predecessor &&
        view.predecessorDispatchId === currentOperation.predecessorDispatchId &&
        view.firstSourceKey === currentOperation.sourceKey &&
        view.predecessorSourceKey === parent?.sources[0]?.sourceKey &&
        route?.sources.some(
          (s) =>
            s.dispatchId === view.firstDispatchId &&
            s.sourceKey === view.firstSourceKey,
        ) &&
        view.inputs.every((i) =>
          route?.sources.some(
            (s) => s.sourceKey === i.sourceKey && s.dispatchId === i.dispatchId,
          ),
        )
      )
        successor = view;
    } catch {}
    ledger =
      successor.status === "observed"
        ? {
            status: "observed",
            loginIntents: successor.loginIntents,
            submissions: successor.submissions,
            acceptedReceipts: successor.acceptedReceipts,
            terminalReceipts: successor.terminalReceipts,
            inputs: successor.inputs,
          }
        : { status: "unknown" };
  }
  return Object.freeze({ status: candidate.status, ...(successor && {successor}), liveEligibility: "unqualified",
    unverified, coreFresh: candidate.coreFresh, ledger });
}

// Private accounting identity only. This cannot qualify the account or start a run.
export function resolveOwnerPilotApproval(input) {
  if (!pilotShape(input, ["runtime", "store", "service", "selection"])) return refused("invalid_request");
  const { runtime, store, service, selection } = input;
  if (!pilotShape(selection, ["projectId"]) || !pilotId(selection.projectId))
    return refused("invalid_request");
  const { projectId } = selection;
  let state;
  try {
    state = claimAtomicManagedComposition({ runtime, store, service }).snapshot();
  } catch {
    return refused("main_unavailable");
  }
  const projects = state.projects.filter((row) => row.id === projectId);
  if (projects.length !== 1) return refused("project_unavailable");
  const [project] = projects;
  if (!state.decisions.some((row) => row.id === reviewedTrial.id && row.projectId === projectId))
    return refused("decision_missing");
  const receipts = state.messages.filter((row) => row.projectId === projectId &&
    row.direction === "inbound" && row.kind === "decision" &&
    row.source?.value?.decisionId === reviewedTrial.id &&
    row.source.value.version === reviewedTrial.version);
  if (receipts.length !== 1 || !pilotId(receipts[0].source.chatId))
    return refused("card_receipt_mismatch");
  const request = {
    projectId, appId: project.appId, ownerId: project.ownerId,
    bindingRevision: project.bindingRevision ?? 0,
    owner: Object.fromEntries(ownerFields.map((key) => [key, project[key]])),
    audience: { chatType: "p2p", chatId: receipts[0].source.chatId },
  };
  if (!validRequest(request)) return refused("owner_binding_mismatch");
  const result = inspectCandidate(state, request);
  if (result.status !== "matched") return result;
  const independent = inspectDecision(state, project, independentDecision, request.audience.chatId, Date.now());
  const independentCard = state.decisions.find(row=>row.id===independentDecision.id);
  const anchor = state.ownerPilotLedger;
  if (anchor && (anchor.projectId !== projectId || anchor.ownerId !== project.ownerId ||
      anchor.appId !== project.appId || anchor.bindingRevision !== result.bindingRevision ||
      anchor.chatId !== request.audience.chatId))
    return refused("owner_binding_mismatch");
  return Object.freeze({
    status: result.status, projectId, approvalId: ownerPilotApprovalId, anchor,
    activation: state.managedRuntimeRoutes?.activations.find((r) => r.approvalId === ownerPilotApprovalId),
    ...(independent.status === "matched" && independentCard.expiresAt > Date.now() &&
      {independentCard: {messageId:independent.messageId,eventId:independent.eventId}}),
    operations: ownerOperations(state),
    routes: (state.managedRuntimeRoutes?.activations ?? []).filter(r=>ownerApproval(r.approvalId) && r.scope.projectId===projectId),
    successor: state.ownerPilotSuccessor,
    approvalRevision: 1, channelId: ownerPilotChannelId, chatId: request.audience.chatId,
    ownerId: project.ownerId, appId: project.appId, bindingRevision: result.bindingRevision,
    coreFresh: isManagedRuntimeCoreFresh(state, projectId, request.audience.chatId),
  });
}

function inspectCandidate(state, request) {
  const projects = state.projects.filter((project) => project.id === request.projectId);
  if (projects.length !== 1 || projects[0].status !== "active" ||
      managedProjectBlocked(state, request.projectId))
    return refused("project_unavailable");

  const [project] = projects;
  const { chatId } = request.audience;
  if (project.appId !== request.appId || project.ownerId !== request.ownerId ||
      (project.brand ?? "feishu") !== "feishu" ||
      (project.bindingRevision ?? 0) !== request.bindingRevision ||
      !sameOwner(project, request.owner))
    return refused("owner_binding_mismatch");
  if (project.allowedChatIds.includes(chatId) ||
      (project.ownerChatId !== undefined && project.ownerChatId !== chatId))
    return refused("private_audience_required");
  const selected = project.chatTargets?.[chatId] ?? project.defaultTarget ?? "owner";
  if (selected !== "owner" && !sameOwner(
    project.targets?.find((target) => target.id === selected), project,
  )) return refused("owner_binding_mismatch");

  const now = Date.now();
  const trial = inspectDecision(state, project, reviewedTrial, chatId, now);
  if (trial.status === "refused") return trial;
  const login = inspectDecision(state, project, reviewedLogin, chatId, now);
  if (login.status === "refused") return login;
  if (trial.messageId === login.messageId || trial.eventId === login.eventId)
    return refused("card_receipt_mismatch");

  return Object.freeze({
    status: "matched", liveEligibility: "unqualified",
    projectId: project.id, bindingRevision: request.bindingRevision,
    channelId: "private:" + chatId, targetId: "owner", unverified,
  });
}
