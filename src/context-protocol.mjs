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
]);
export function publicControlError(e) {
  return {
    code: codes.has(e?.code) ? e.code : "context_control_failed",
    outcome:
      e?.outcome === "outcome_unknown" ? "outcome_unknown" : "not_submitted",
  };
}
