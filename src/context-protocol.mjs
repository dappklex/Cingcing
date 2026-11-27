import { matchesPilotChannel } from "./managed-owner-pilot-contract.mjs";
import { types } from "node:util";
import { isAbsolute, normalize } from "node:path";
// Private IPC data validation only; no provider or store imports.
const fields = {
  registerAgent: ["projectId", "agentId"],
  registerChannel: ["projectId", "channelId", "kind", "mainAgentId", "agentId"],
  append: ["scope", "input"],
  grant: ["scope", "options"],
  revoke: ["token"],
  revokeChannel: ["projectId", "channelId"],
  close: [],
  managedEnroll: [
    "scope",
    "approvalId",
    "authorizationVersion",
    "workspacePath",
    "providerProfileId",
    "origin",
    "accessMode",
    "audience",
  ],
  managedDispatch: [
    "enrollmentId",
    "authorizationVersion",
    "sourceKey",
    "actorId",
    "body",
    "references",
    "target",
  ],
  ownerPilotStopReceipt: ["enrollmentId"],
  inspectOwnerSuccessorLedger: ["ledgerFileId","projectId","operationId"],
  inspectIndependentPredecessor: ["ledgerFileId","projectId"],
  inspectOwnerSuccessorPredecessor: ["ledgerFileId", "projectId"],
  inspectOwnerPilotLedger: ["ledgerFileId", "scope"],
  inspectOwnerInputProgress: ["ledgerFileId", "projectId", "approvalId", "enrollmentId", "dispatchId", "sourceKey"],
  managedStatus: ["dispatchId"],
  managedReconcile: ["dispatchId"],
  managedStop: ["enrollmentId", "reason"],
};
export const CONTROL_ACTIONS = Object.freeze(Object.keys(fields));
export const controlError = (
  code = "context_control_failed",
  outcome = "not_submitted",
) =>
  Object.assign(new Error("Context service control failed"), { code, outcome });
export function validateControl(action, args) {
  if (
    typeof action !== "string" ||
    !Object.hasOwn(fields, action) ||
    !args ||
    Object.getPrototypeOf(args) !== Object.prototype ||
    Reflect.ownKeys(args).some(
      (k) =>
        !fields[action].includes(k) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(args, k), "value"),
    )
  )
    throw controlError();
  // IPC and trusted constructor share the same finite data envelope. Never run getters.
  const visit = (v, depth = 0) => {
    if (depth > 32) throw controlError();
    if (
      v === null ||
      typeof v === "boolean" ||
      typeof v === "string" ||
      (typeof v === "number" && Number.isFinite(v))
    )
      return;
    if (typeof v !== "object") throw controlError();
    if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype)
      throw controlError();
    for (const k of Reflect.ownKeys(v)) {
      if (Array.isArray(v) && k === "length") continue;
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (typeof k !== "string" || !Object.hasOwn(d, "value"))
        throw controlError();
      visit(d.value, depth + 1);
    }
  };
  visit(args);
  if (Buffer.byteLength(JSON.stringify(args)) > 16 * 1024 * 1024)
    throw controlError();
}

export function validControlId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}
const codes = new Set([
  "input_budget",
  "invalid_input",
  "invalid_arguments",
  "invalid_options",
  "capability_unavailable",
  "waiting_credentials",
  "model_unconfigured",
  "profile_unknown",
  "workspace_denied",
  "policy_unavailable",
  "authorization_revoked",
  "authorization_changed",
  "target_denied",
  "existing_journal_task",
  "existing_conversation",
  "workspace_busy",
  "session_conflict",
  "store_unavailable",
  "controller_callback_failed",
  "close_unconfirmed",
  "enrollment_disabled",
  "enrollment_unknown",
  "owner_conflict",
  "admission_conflict",
  "enrollment_conflict",
  "provider_unavailable",
  "empty_result",
  "context_control_failed",
  "activation_claimed",
  "activation_unconfirmed",
  "activation_nonfresh",
  "dispatch_budget",
]);
export function publicControlError(e) {
  return {
    code: codes.has(e?.code) ? e.code : "context_control_failed",
    outcome:
      e?.outcome === "outcome_unknown" ? "outcome_unknown" : "not_submitted",
  };
}

// INTERNAL fixed fork-only channel. Never included in CONTROL_ACTIONS, HTTP or
// MCP. These records are nonsecret local association, NOT live eligibility.
export const AUTHORITY_CHANNEL = "managed-authority-v1";
export function validateAuthorityFrame(input) {
  const own = (v, keys) =>
    v &&
    !types.isProxy(v) &&
    Object.getPrototypeOf(v) === Object.prototype &&
    Reflect.ownKeys(v).length === keys.length &&
    keys.every((k) => {
      const d = Object.getOwnPropertyDescriptor(v, k);
      return d && Object.hasOwn(d, "value") && d.enumerable;
    });
  if (
    !own(input, [
      "channel",
      "bootId",
      "nonce",
      "action",
      "attachmentId",
      "binding",
      "reason",
    ]) ||
    input.channel !== AUTHORITY_CHANNEL ||
    (input.action === "attach") !== (input.reason === "attach") ||
    !validControlId(input.bootId) ||
    !validControlId(input.nonce) ||
    !validControlId(input.attachmentId) ||
    !["attach", "retire"].includes(input.action) ||
    ![
      "attach",
      "operator_stop",
      "authority_changed",
      "profile_changed",
      "account_changed",
      "cost_changed",
      "closed",
    ].includes(input.reason)
  )
    throw controlError();
  const b = input.binding;
  if (
    !own(b, [
      "approvalId",
      "approvalRevision",
      "authorizationVersion",
      "scope",
      "actorId",
      "endpoint",
      "sourceAudience",
      "targetId",
      "bindingRevision",
      "workspaceRealpath",
      "profileId",
      "profileRevision",
      "contractVersion",
      "costApprovalId",
    ]) ||
    !own(b.scope, ["projectId", "channelId", "agentId"]) ||
    !own(b.endpoint, ["endpointId", "appId", "brand", "ownerId"]) ||
    !own(b.sourceAudience, ["externalChatId", "chatType"])
  )
    throw controlError();
  const id = (v) =>
    typeof v === "string" &&
    v.length > 0 &&
    v.trim() === v &&
    v.isWellFormed() &&
    !/[\x00-\x1f\x7f]/.test(v) &&
    Buffer.byteLength(v) <= 512;
  if (
    !Object.values(b.scope).every(id) ||
    ![
      "approvalId",
      "actorId",
      "targetId",
      "profileId",
      "contractVersion",
      "costApprovalId",
    ].every((k) => id(b[k])) ||
    !["endpointId", "appId", "ownerId"].every((k) => id(b.endpoint[k])) ||
    b.endpoint.brand !== "feishu" ||
    b.actorId !== b.endpoint.ownerId ||
    !id(b.sourceAudience.externalChatId) ||
    !["p2p", "group"].includes(b.sourceAudience.chatType) ||
    !matchesPilotChannel(b.approvalId, b.scope, b.sourceAudience.chatType, b.sourceAudience.externalChatId) ||
    !Number.isSafeInteger(b.approvalRevision) ||
    b.approvalRevision < 1 ||
    !Number.isSafeInteger(b.authorizationVersion) ||
    b.authorizationVersion < 1 ||
    !Number.isSafeInteger(b.profileRevision) ||
    b.profileRevision < 1 ||
    !Number.isSafeInteger(b.bindingRevision) ||
    b.bindingRevision < 0 ||
    typeof b.workspaceRealpath !== "string" ||
    Buffer.byteLength(b.workspaceRealpath) > 4096 ||
    !b.workspaceRealpath.isWellFormed() ||
    /[\x00-\x1f\x7f]/.test(b.workspaceRealpath) ||
    !isAbsolute(b.workspaceRealpath) ||
    normalize(b.workspaceRealpath) !== b.workspaceRealpath
  )
    throw controlError();
  if (Buffer.byteLength(JSON.stringify(input)) > 32768) throw controlError();
  return input;
}

// INTERNAL original owned-fork data only; never in CONTROL_ACTIONS or model/HTTP.
// Node decodes private IPC before this check: this is not a pre-allocation cap.
export const MANAGED_ROUTE_CHANNEL = "managed-route-v1";
export const MANAGED_OUTBOUND_READY_CHANNEL = "managed-outbound-ready-v1";
const routeHeaders = [
  "channel",
  "version",
  "bootId",
  "nonce",
  "action",
  "activationId",
  "attachmentId",
];
function routeOwn(v, keys) {
  return (
    v &&
    !types.isProxy(v) &&
    Object.getPrototypeOf(v) === Object.prototype &&
    Reflect.ownKeys(v).length === keys.length &&
    keys.every((k) => {
      const d = Object.getOwnPropertyDescriptor(v, k);
      return d && Object.hasOwn(d, "value") && d.enumerable;
    })
  );
}
function routeId(v) {
  return (
    typeof v === "string" &&
    !!v.trim() &&
    v.isWellFormed() &&
    !/[\x00-\x1f\x7f-\x9f]/u.test(v) &&
    Buffer.byteLength(v) <= 512
  );
}
// Source lineage uses the same exact bytes accepted by the managed route.
export { routeId as validManagedRouteSourceKey };
export function validateManagedOutboundReady(v) {
  if (
    !routeOwn(v, [
      "channel", "version", "bootId", "attachmentId", "activationId",
      "sourceKey", "dispatchId",
    ]) ||
    v.channel !== MANAGED_OUTBOUND_READY_CHANNEL ||
    v.version !== 1 ||
    !validControlId(v.bootId) ||
    !validControlId(v.attachmentId) ||
    !routeId(v.activationId) ||
    !routeId(v.sourceKey) ||
    !routeId(v.dispatchId)
  )
    throw controlError();
}
const routeInteger = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
function routeBase(v, extra) {
  if (
    !routeOwn(v, [...routeHeaders, ...extra]) ||
    v.channel !== MANAGED_ROUTE_CHANNEL ||
    v.version !== 1 ||
    !validControlId(v.bootId) ||
    !validControlId(v.nonce) ||
    !validControlId(v.attachmentId) ||
    !routeId(v.activationId) ||
    !["inspect", "enroll", "dispatch", "lookup"].includes(v.action)
  )
    throw controlError();
}
function routeScope(s) {
  return (
    routeOwn(s, ["projectId", "channelId", "agentId"]) &&
    Object.values(s).every(routeId)
  );
}
function routePath(v) {
  return (
    typeof v === "string" &&
    v.isWellFormed() &&
    !/[\x00-\x1f\x7f]/u.test(v) &&
    Buffer.byteLength(v) <= 4096 &&
    isAbsolute(v) &&
    normalize(v) === v
  );
}
function routeReferences(v) {
  if (
    !Array.isArray(v) ||
    types.isProxy(v) ||
    Object.getPrototypeOf(v) !== Array.prototype ||
    v.length > 32 ||
    Reflect.ownKeys(v).length !== v.length + 1
  )
    throw controlError();
  const seen = new Set();
  for (let i = 0; i < v.length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, String(i)),
      r = d?.value;
    if (
      !d ||
      !Object.hasOwn(d, "value") ||
      !d.enumerable ||
      !routeOwn(r, [
        "messageId",
        "version",
        "authorizationId",
        "authorizationVersion",
      ]) ||
      !routeId(r.messageId) ||
      seen.has(r.messageId) ||
      r.version !== 1 ||
      !routeId(r.authorizationId) ||
      !routeInteger(r.authorizationVersion, 1)
    )
      throw controlError();
    seen.add(r.messageId);
  }
}
export function validateManagedRouteFrame(v) {
  routeBase(v, ["binding", "input"]);
  validateAuthorityFrame({
    channel: AUTHORITY_CHANNEL,
    bootId: v.bootId,
    nonce: v.nonce,
    action: "attach",
    attachmentId: v.attachmentId,
    binding: v.binding,
    reason: "attach",
  });
  if (v.action === "lookup") {
    if (!routeOwn(v.input, ["sourceKey"]) || !routeId(v.input.sourceKey))
      throw controlError();
  } else if (v.action !== "dispatch") {
    if (v.input !== null) throw controlError();
  } else {
    const i = v.input;
    if (
      !routeOwn(i, ["sourceKey", "body", "references"]) ||
      !routeId(i.sourceKey) ||
      typeof i.body !== "string" ||
      !i.body.trim() ||
      !i.body.isWellFormed() ||
      i.body.includes("\0") ||
      Buffer.byteLength(i.body) > 200000
    )
      throw controlError();
    routeReferences(i.references);
  }
  if (Buffer.byteLength(JSON.stringify(v)) > 2 * 1024 * 1024)
    throw controlError();
}
function routeSnapshot(s) {
  if (
    !routeOwn(s, [
      "version",
      "scope",
      "workspacePath",
      "counts",
      "channel",
      "dataVersion",
      "totalChanges",
      "sourceMaxSeq",
    ]) ||
    s.version !== 1 ||
    !routeScope(s.scope) ||
    !routePath(s.workspacePath) ||
    !routeOwn(s.counts, [
      "messages",
      "tasks",
      "dispatches",
      "enrollments",
      "sessions",
      "launches",
      "reservations",
      "processes",
    ]) ||
    !Object.values(s.counts).every((v) => routeInteger(v)) ||
    !["dataVersion", "totalChanges", "sourceMaxSeq"].every((k) =>
      routeInteger(s[k]),
    )
  )
    throw controlError();
  if (
    s.channel !== null &&
    (!routeOwn(s.channel, ["kind", "main_agent"]) ||
      !["private", "group"].includes(s.channel.kind) ||
      !routeId(s.channel.main_agent))
  )
    throw controlError();
}
export function validateManagedRouteReply(v) {
  const failed = v && !types.isProxy(v) && Object.hasOwn(v, "error");
  routeBase(v, [failed ? "error" : "result"]);
  if (failed) {
    if (
      !routeOwn(v.error, ["code", "outcome"]) ||
      !codes.has(v.error.code) ||
      !["not_submitted", "outcome_unknown"].includes(v.error.outcome)
    )
      throw controlError();
  } else if (v.action === "inspect") {
    if (!routeOwn(v.result, ["snapshot"])) throw controlError();
    routeSnapshot(v.result.snapshot);
  } else if (v.action === "enroll") {
    if (
      !routeOwn(v.result, ["enrollmentId", "conversationId", "state"]) ||
      !routeId(v.result.enrollmentId) ||
      !routeId(v.result.conversationId) ||
      v.result.state !== "enabled"
    )
      throw controlError();
  } else if (v.action === "lookup") {
    if (
      v.result !== null &&
      (!routeOwn(v.result, ["dispatchId", "messageId", "taskId"]) ||
        !["dispatchId", "messageId", "taskId"].every((k) =>
          routeId(v.result[k]),
        ))
    )
      throw controlError();
  } else if (
    !routeOwn(v.result, ["dispatchId", "messageId", "taskId", "state"]) ||
    !["dispatchId", "messageId", "taskId"].every((k) => routeId(v.result[k])) ||
    !["admitted", "duplicate"].includes(v.result.state)
  )
    throw controlError();
  if (Buffer.byteLength(JSON.stringify(v)) > 32768) throw controlError();
}
