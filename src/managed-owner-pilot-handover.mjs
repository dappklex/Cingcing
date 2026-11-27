// Persistent owner-pilot → Claude handover. Core keeps the pilot anchor and
// every activation forever, so the anchor project can only enter the Claude
// private-chat route through this record: validated by Core on every commit,
// append-only, written only by the trusted entry, and withdrawn only after the
// Claude route drained the project. A sealed proposal may carry the derived
// proof (anchor and activation digests); it never replaces this record.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const ownerPilotClaudeHandover = "ownerPilotClaudeHandover";
const entryKeys = [
  "decidedAt",
  "notBefore",
  "anchorDigest",
  "activationsDigest",
  "withdrawnAt",
];
const requiredKeys = entryKeys.slice(0, 4);
const digestHex = /^[a-f0-9]{64}$/;
const plain = (v) =>
  v && typeof v === "object" && !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype;
const handoverId = (v) =>
  typeof v === "string" && v.trim() && v.isWellFormed() && !v.includes("\0") &&
  Buffer.byteLength(v) <= 512 && !/[\x00-\x1f\x7f-\x9f]/u.test(v) &&
  v.trim() === v;
// Explicit unit: Feishu epoch milliseconds, as a safe integer.
const epochMs = (v) => Number.isSafeInteger(v) && v >= 1;

// Canonical digest: key order never matters, arrays keep their order.
export const handoverDigest = (value) => {
  const stable = (v) =>
    Array.isArray(v)
      ? v.map(stable)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]))
        : v;
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
};
export const projectActivations = (state, projectId) =>
  (state.managedRuntimeRoutes?.activations ?? []).filter(
    (a) => a.scope?.projectId === projectId,
  );
// Formal closure as Core records it: every activation closed, every source it
// recorded admitted with its dispatch. A pilot that is merely stopped, or whose
// last source is pending or unknown, is not settled.
export const formallyClosed = (activations) =>
  activations.length > 0 &&
  activations.every(
    (a) =>
      a.state === "blocked" &&
      a.code === "closed" &&
      a.sources?.length > 0 &&
      a.sources.every((s) => s.state === "admitted" && Boolean(s.dispatchId)),
  );
// The proof a sealed proposal carries for the anchor project. Refuses unless
// the pilot route is formally closed in that very state.
export function ownerPilotHandoverProof(state, projectId) {
  const anchor = state.ownerPilotLedger;
  const activations = projectActivations(state, projectId);
  if (anchor?.projectId !== projectId || !formallyClosed(activations))
    throw Object.assign(new Error("Owner pilot route is not formally closed"), {
      code: "OWNER_PILOT_ROUTE_NOT_CLOSED",
    });
  return Object.freeze({
    version: 1,
    anchorDigest: handoverDigest(anchor),
    activationsDigest: handoverDigest(activations),
  });
}
// The entry currently in effect for the project, or null.
export function ownerPilotHandoverInEffect(state, projectId) {
  const record = state?.ownerPilotClaudeHandover;
  if (!record || record.projectId !== projectId) return null;
  const last = record.handovers.at(-1);
  return last && last.withdrawnAt === undefined ? last : null;
}
export function ownerPilotHandoverRefusal(state, projectId) {
  const entry = ownerPilotHandoverInEffect(state, projectId);
  return entry
    ? Object.assign(
        new Error("Owner pilot handed over to the Claude private-chat route"),
        { code: "owner_pilot_handed_over", projectId, decidedAt: entry.decidedAt },
      )
    : null;
}

const invalid = () =>
  Object.assign(new TypeError("Invalid owner pilot Claude handover"), {
    code: "OWNER_PILOT_HANDOVER_INVALID",
  });
/**
 * Core validation, additive to the existing rules. The record names the anchor
 * project; every entry carries the anchor digest (re-derived, since the anchor
 * is immutable), the reviewed activation digest, explicit epoch milliseconds
 * and an optional withdrawal. Entries are append-only: an earlier entry never
 * changes except that the entry that was last may receive its withdrawal. A
 * newly appended decision must match the live anchor and a formally closed
 * activation history, and nothing may already be in effect.
 */
export function validateOwnerPilotHandover(state, before) {
  const record = state[ownerPilotClaudeHandover];
  if (record === undefined) {
    if (before?.[ownerPilotClaudeHandover] !== undefined) throw invalid();
    return;
  }
  const anchor = state.ownerPilotLedger;
  if (
    !plain(record) ||
    Reflect.ownKeys(record).length !== 3 ||
    !["version", "projectId", "handovers"].every((k) => Object.hasOwn(record, k)) ||
    record.version !== 1 ||
    !handoverId(record.projectId) ||
    !anchor ||
    anchor.projectId !== record.projectId ||
    !Array.isArray(record.handovers) ||
    !record.handovers.length ||
    record.handovers.length > 16
  )
    throw invalid();
  const previous = before?.[ownerPilotClaudeHandover];
  if (
    previous &&
    (previous.projectId !== record.projectId ||
      previous.handovers.length > record.handovers.length)
  )
    throw invalid();
  for (const [i, entry] of record.handovers.entries()) {
    if (
      !plain(entry) ||
      Reflect.ownKeys(entry).some((k) => !entryKeys.includes(k)) ||
      !requiredKeys.every((k) => Object.hasOwn(entry, k)) ||
      !epochMs(entry.decidedAt) ||
      !epochMs(entry.notBefore) ||
      entry.notBefore > entry.decidedAt ||
      !digestHex.test(entry.anchorDigest) ||
      !digestHex.test(entry.activationsDigest) ||
      (Object.hasOwn(entry, "withdrawnAt") &&
        (!epochMs(entry.withdrawnAt) || entry.withdrawnAt < entry.decidedAt)) ||
      entry.anchorDigest !== handoverDigest(anchor)
    )
      throw invalid();
    // Only the last entry may be in effect.
    if (i < record.handovers.length - 1 && !Object.hasOwn(entry, "withdrawnAt"))
      throw invalid();
    const old = previous?.handovers[i];
    if (old) {
      const { withdrawnAt, ...fixed } = entry;
      const { withdrawnAt: oldWithdrawnAt, ...oldFixed } = old;
      const appended =
        i === previous.handovers.length - 1 &&
        oldWithdrawnAt === undefined &&
        withdrawnAt !== undefined;
      if (!isDeepStrictEqual(fixed, oldFixed)) throw invalid();
      if (!appended && !isDeepStrictEqual(entry, old)) throw invalid();
    } else {
      // A newly appended decision: the pilot route must be formally closed
      // exactly as the entry records, and nothing may already be in effect.
      const activations = projectActivations(state, record.projectId);
      if (
        ownerPilotHandoverInEffect(before ?? {}, record.projectId) ||
        entry.activationsDigest !== handoverDigest(activations) ||
        !formallyClosed(activations)
      )
        throw invalid();
    }
    const prior = record.handovers[i - 1];
    if (prior && entry.decidedAt < (prior.withdrawnAt ?? prior.decidedAt))
      throw invalid();
  }
}
// Every refusal of a decision, decided on the current state before any
// write: a refused write would be an unconfirmed cleanup for the whole
// plugin, so the trusted entry asks this first and the transaction only
// appends. Pure; decides exactly what decideOwnerPilotHandover refuses.
export function ownerPilotHandoverDecisionRefusal(state, projectId) {
  if (!handoverId(projectId)) return invalidDecision();
  const record = state[ownerPilotClaudeHandover];
  // Only the anchor project can be handed over, whether or not a record exists.
  if (
    state.ownerPilotLedger?.projectId !== projectId ||
    record?.projectId !== undefined && record.projectId !== projectId
  )
    return Object.assign(
      new Error("Owner pilot Claude handover names another project"),
      { code: "owner_pilot_handover_project_mismatch" },
    );
  if (record && ownerPilotHandoverInEffect(state, projectId))
    return Object.assign(new Error("Owner pilot Claude handover already in effect"), {
      code: "owner_pilot_handover_in_effect",
    });
  try {
    ownerPilotHandoverProof(state, projectId);
  } catch (error) {
    return error;
  }
  return null;
}
const invalidDecision = () =>
  Object.assign(new TypeError("Invalid owner pilot Claude handover decision"), {
    code: "OWNER_PILOT_HANDOVER_INVALID",
  });
// The same for a withdrawal: nothing in effect, nothing to withdraw.
export function ownerPilotHandoverWithdrawalRefusal(state, projectId) {
  return ownerPilotHandoverInEffect(state, projectId)
    ? null
    : Object.assign(new Error("Owner pilot Claude handover is not in effect"), {
        code: "owner_pilot_handover_not_in_effect",
      });
}
// Trusted entry, inside a Core transaction on a draft: append the decision.
export function decideOwnerPilotHandover(state, { projectId, decidedAt, notBefore }) {
  if (!epochMs(decidedAt) || !epochMs(notBefore) || notBefore > decidedAt)
    throw invalidDecision();
  const refused = ownerPilotHandoverDecisionRefusal(state, projectId);
  if (refused) throw refused;
  const proof = ownerPilotHandoverProof(state, projectId);
  const entry = {
    decidedAt,
    notBefore,
    anchorDigest: proof.anchorDigest,
    activationsDigest: proof.activationsDigest,
  };
  const record = state[ownerPilotClaudeHandover];
  if (record) record.handovers.push(entry);
  else state[ownerPilotClaudeHandover] = { version: 1, projectId, handovers: [entry] };
  return entry;
}
// Trusted entry, after the Claude route drained the project: record the
// withdrawal. The decision itself is never rewritten.
export function withdrawOwnerPilotHandover(state, projectId, withdrawnAt) {
  const refused = ownerPilotHandoverWithdrawalRefusal(state, projectId);
  if (refused) throw refused;
  const entry = ownerPilotHandoverInEffect(state, projectId);
  if (!epochMs(withdrawnAt) || withdrawnAt < entry.decidedAt) throw invalidDecision();
  entry.withdrawnAt = withdrawnAt;
  return entry;
}
