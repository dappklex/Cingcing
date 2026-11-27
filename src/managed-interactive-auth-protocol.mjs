// Original-fork-only nonpublic channel. No generic control/MCP/HTTP action.
import {
  pilotShape,
  copyPilotData,
  createManagedPilotProfiles,
  createManagedCodexRestricted170PilotProfiles,
} from "./managed-pilot-profile.mjs";
import {
  validControlId,
  validateAuthorityFrame,
  controlError,
} from "./context-protocol.mjs";
import {
  snapshotManagedInteractiveAccountPredicate,
  snapshotManagedInteractiveStartupInputs,
} from "./managed-interactive-auth-source.mjs";
import { ownerApproval } from "./managed-owner-pilot-contract.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as restrictedLaunch } from "./codex-restricted-app-server-profile.mjs";
export const INTERACTIVE_AUTH_CHANNEL = "managed-interactive-auth-v1";
const selectionStages = Object.freeze(["beforeLogin","beforeThread","beforeFirstTurn","beforeSecondTurn"]);
export function nextSelectionStage(previous) {
  if (previous === undefined) return selectionStages[0];
  const index = selectionStages.indexOf(previous);
  return index < 0 ? undefined : selectionStages[index + 1];
}
const head = [
  "channel",
  "version",
  "bootId",
  "attachmentId",
  "sourceId",
  "nonce",
  "action",
];
const uuid = (v) =>
  typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    v,
  );
function decodeAuthFrame(input) {
  let v;
  try {
    v = copyPilotData(input, "policy_unavailable");
  } catch {
    throw controlError("policy_unavailable");
  }
  const actions = Object.assign(Object.create(null), {
    declare: ["declaration"],
    declared: ["ok"],
    scopeCheck: ["stage","runId","grantDeadline"],
    scopeChecked: ["stage","runId"],
    challenge: [
      "runId",
      "grantDeadline",
      "loginId",
      "verificationUrl",
      "userCode",
    ],
    challengeReceipt: ["runId", "loginId", "outcome"],
    revoke: [],
  });
  const extra = typeof v?.action === "string" ? actions[v.action] : undefined;
  if (
    !extra ||
    !pilotShape(v, [...head, ...extra]) ||
    v.channel !== INTERACTIVE_AUTH_CHANNEL ||
    v.version !== 1 ||
    !["bootId", "attachmentId", "sourceId", "nonce"].every((k) =>
      validControlId(v[k]),
    ) ||
    Buffer.byteLength(JSON.stringify(v)) > 65536
  )
    throw controlError("policy_unavailable");
  if (v.action === "scopeCheck" || v.action === "scopeChecked") {
    if (!selectionStages.includes(v.stage) || !validControlId(v.runId) ||
        (v.action === "scopeCheck" && !Number.isFinite(v.grantDeadline))) throw controlError("policy_unavailable");
  }
  if (v.action === "declare") {
    const d = v.declaration;
    if (
      !pilotShape(d, [
        "version",
        "sourceId",
        "bootId",
        "attachmentId",
        "binding",
        "profile",
        "startupInputs",
        "accountPredicate",
        ...(Object.hasOwn(d ?? {}, "excludedThreadHash") ? ["excludedThreadHash"] : []),
      ]) ||
      d.version !== 1 ||
      ["sourceId", "bootId", "attachmentId"].some((k) => d[k] !== v[k])
    )
      throw controlError("policy_unavailable");
    validateAuthorityFrame({
      channel: "managed-authority-v1",
      bootId: v.bootId,
      nonce: v.nonce,
      action: "attach",
      attachmentId: v.attachmentId,
      binding: d.binding,
      reason: "attach",
    });
    const restricted = d.profile.authMethodId === restrictedLaunch.authMethodId;
    if (Object.hasOwn(d, "excludedThreadHash") && (!restricted || !ownerApproval(d.binding.approvalId) ||
        typeof d.excludedThreadHash !== "string" || !/^[a-f0-9]{64}$/.test(d.excludedThreadHash)))
      throw controlError("policy_unavailable");
    const profiles = restricted
      ? createManagedCodexRestricted170PilotProfiles
      : createManagedPilotProfiles;
    const p = profiles({ records: [d.profile] }).get(d.profile.profileId),
      b = d.binding;
    if (
      p.profileId !== b.profileId ||
      p.revision !== b.profileRevision ||
      p.contractVersion !== b.contractVersion ||
      p.costApprovalId !== b.costApprovalId ||
      (!restricted && p.authMethodId !== "codex-device-code-ephemeral-v1")
    )
      throw controlError("policy_unavailable");
    const launch = restricted ? restrictedLaunch : undefined;
    snapshotManagedInteractiveStartupInputs(d.startupInputs, launch);
    snapshotManagedInteractiveAccountPredicate(d.accountPredicate, launch);
    return Object.freeze({
      ...v,
      declaration: Object.freeze({ ...d, profile: p }),
    });
  }
  if (v.action === "declared" && typeof v.ok !== "boolean")
    throw controlError("policy_unavailable");
  if (
    ["challenge", "challengeReceipt"].includes(v.action) &&
    (!validControlId(v.runId) || !uuid(v.loginId))
  )
    throw controlError("policy_unavailable");
  if (
    v.action === "challenge" &&
    (!Number.isFinite(v.grantDeadline) ||
      v.verificationUrl !== "https://auth.openai.com/codex/device" ||
      typeof v.userCode !== "string" ||
      !v.userCode.trim() ||
      v.userCode !== v.userCode.trim() ||
      /[\x00-\x1f\x7f]/.test(v.userCode) ||
      Buffer.byteLength(v.userCode) > 256)
  )
    throw controlError("policy_unavailable");
  if (
    v.action === "challengeReceipt" &&
    !["completed", "refused"].includes(v.outcome)
  )
    throw controlError("policy_unavailable");
  return v;
}
export function interactiveAuthFrame(input) {
  try {
    return decodeAuthFrame(input);
  } catch {
    throw controlError("policy_unavailable");
  }
}
// Validated detached wire value has no inherited toJSON/getters. Build before
// the final authority/liveness check; captured native send follows that check.
export function interactiveAuthWire(input) {
  const v = interactiveAuthFrame(input);
  const copy = (x) => {
    if (!x || typeof x !== "object") return x;
    const out = Object.create(null);
    for (const k of Object.keys(x))
      Object.defineProperty(out, k, { value: copy(x[k]), enumerable: true });
    return Object.freeze(out);
  };
  return copy(v);
}
