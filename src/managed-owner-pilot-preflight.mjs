// Unmounted, read-only inspection of the original atomic Main's committed Core.
// A match is evidence about records. It carries no live capability or quota.
import { isDeepStrictEqual } from "node:util";
import { managedProjectBlocked } from "./authority-tracker.mjs";
import { claimAtomicManagedComposition } from "./main.mjs";
import { copyPilotData, pilotId, pilotPath, pilotRevision, pilotShape } from "./managed-pilot-profile.mjs";

const ownerFields = ["workspacePath", "worktreeId", "terminalHandle", "harness"];
const unverified = Object.freeze([
  "account_identity", "workspace_identity", "real_round_budget",
]);
const refused = (reason) => Object.freeze({ status: "refused", reason });
const uuid = (id) => typeof id === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
const sameOwner = (target, owner) =>
  !!target && ownerFields.every((key) => target[key] === owner[key]);
const validLabel = (label) => typeof label === "string" &&
  label.length > 0 && label.length <= 200 && label.trim() === label;

function validContract(value) {
  return pilotShape(value, ["id", "version", "choice", "options"]) &&
    uuid(value.id) && pilotRevision(value.version) && pilotId(value.choice, 64) &&
    Array.isArray(value.options) && value.options.length > 0 && value.options.length <= 8 &&
    value.options.every((option) =>
      pilotShape(option, ["id", "label"]) && pilotId(option.id, 64) &&
      validLabel(option.label)) &&
    new Set(value.options.map((option) => option.id)).size === value.options.length &&
    value.options.some((option) => option.id === value.choice);
}
function validRequest(request) {
  return pilotShape(request, [
    "projectId", "appId", "ownerId", "bindingRevision", "owner",
    "audience", "trial", "isolatedLogin",
  ]) && ["projectId", "appId", "ownerId"].every((key) => pilotId(request[key])) &&
    Number.isSafeInteger(request.bindingRevision) && request.bindingRevision >= 0 &&
    pilotShape(request.owner, ownerFields) && pilotPath(request.owner.workspacePath) &&
    ["worktreeId", "terminalHandle", "harness"].every((key) => pilotId(request.owner[key])) &&
    pilotShape(request.audience, ["chatId", "chatType"]) &&
    pilotId(request.audience.chatId) &&
    validContract(request.trial) && validContract(request.isolatedLogin) &&
    request.trial.id !== request.isolatedLogin.id &&
    request.trial.choice === "current_subscription_readonly" &&
    request.isolatedLogin.choice !== request.trial.choice;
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
      !isDeepStrictEqual(decision.options, expected.options) ||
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
  const trial = inspectDecision(state, project, request.trial, chatId, now);
  if (trial.status === "refused") return trial;
  const login = inspectDecision(state, project, request.isolatedLogin, chatId, now);
  if (login.status === "refused") return login;
  if (trial.messageId === login.messageId || trial.eventId === login.eventId)
    return refused("card_receipt_mismatch");

  return Object.freeze({
    status: "matched", liveEligibility: "unqualified",
    projectId: project.id, bindingRevision: request.bindingRevision,
    channelId: "private:" + chatId, targetId: "owner", unverified,
  });
}
