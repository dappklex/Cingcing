// Binding-follow handover: the pure decision core for finding a successor
// owner session after the project owner's terminal dies or changes agent.
// Zero I/O apart from optional path normalization: the Runtime wires these
// facts into its serial lane, the orca client stays injectable, and every
// text the feature sends is built from the literals further down this file.
import { realpathSync } from "node:fs";

// Every rate / window parameter in one place, each already its own ceiling.
export const BINDING_FOLLOW_LIMITS = Object.freeze({
  minObservations: 2,
  debounceMs: 10_000,
  autoSameStableMs: 120_000,
  minIntervalMs: 60_000,
  maxAutoPerDay: 3,
  noticeIntervalMs: 24 * 60 * 60 * 1000,
  cardExpiresHours: 24,
  unreachableAfterMs: 30 * 60 * 1000,
  lineageMax: 5,
});

// The first line of every forwarded delivery, verbatim (spec §4.6).
export const FORWARD_PREFIX =
  "（交接转交：这条消息在负责人交接前收到，当时未提交给任何会话，现转交给你处理。下面的上下文头描述的是交接前的绑定，已被你刚收到的上任提示取代，以它为准。）";

const IDENTITIES = ["codex", "claude"];

export function bindingFollowStableMs(mode) {
  return mode === "auto-same"
    ? BINDING_FOLLOW_LIMITS.autoSameStableMs
    : BINDING_FOLLOW_LIMITS.debounceMs;
}

// The candidate identity that must survive unchanged from observation to
// transaction: the same terminal process, not merely the same handle.
export function bindingFollowToken(t) {
  return {
    handle: t.handle,
    agentIdentity: t.agentIdentity,
    ptyId: t.ptyId,
    incarnationId: t.incarnationId,
  };
}

// Byte-identical with Runtime.nativeBinding: the CAS in the follow
// transaction compares this string against the committed project row.
export function bindingFollowNativeBinding(p) {
  return JSON.stringify([
    p.id,
    p.workspacePath,
    p.worktreeId,
    p.terminalHandle,
    p.harness,
    p.bindingRevision ?? 0,
    p.resetTargets?.[p.targetId ?? "owner"] ?? null,
    p.nativeResetFences?.[p.targetId ?? "owner"] ?? null,
  ]);
}

// samePath: realpath-normalized comparison; when normalization is not
// available for a side, fall back to the literal string comparison.
export function bindingFollowSamePath(a, b, realpath = realpathSync) {
  if (a === b) return true;
  let na;
  let nb;
  try {
    na = realpath(a);
    nb = realpath(b);
  } catch {
    return false;
  }
  return na === nb;
}

const sameQuadruple = (a, b) =>
  ["terminalHandle", "workspacePath", "worktreeId", "harness"].every(
    (k) => a[k] === b[k],
  );

// The old owner lane for a delivery: no target means owner by default; an
// explicit owner target counts only when it still names the old binding.
export function ownerLane(d, oldBinding) {
  return !d.target || (d.target.id === "owner" && sameQuadruple(d.target, oldBinding));
}

// Every clause is structural proof that `terminal send` was never reached:
// either the pre-send refusals of runtime/orca, or their verbatim sentences.
export function preSendBlock(d) {
  return (
    d.errorCode === "terminal_binding_missing" ||
    d.errorCode === "provider_session_changed" ||
    (d.errorCode === undefined &&
      d.error === "原始负责人会话已变化；未改发新会话。") ||
    (d.errorCode === undefined && d.error === "无法确认负责人会话，未发送。")
  );
}

const bindingScheduledReport = (d) =>
  d.kind === "followup" && Number.isFinite(d.reportDueAt);

// The single forward predicate (spec §4.4): the owner lane only, plain
// conversational kinds, no submission evidence, and still queued or blocked
// with a pre-send proof. `startedAt` is deliberately not consulted — the
// terminal_binding_missing blocked row is claimed before it blocks.
export function forwardable(d, oldBinding) {
  return (
    ownerLane(d, oldBinding) &&
    !["native-answer", "command", "bootstrap"].includes(d.kind) &&
    !bindingScheduledReport(d) &&
    !d.contextReset &&
    !d.reportFault &&
    d.requestId === undefined &&
    (d.status === "queued" || (d.status === "blocked" && preSendBlock(d)))
  );
}

// In-memory debounce entry for one project (spec §3.3). A fingerprint change
// (or healthy recovery, handled by the caller) resets the count.
export function debounceRecord(entry, fingerprint, mode, now) {
  if (entry && entry.fingerprint === fingerprint)
    return { fingerprint, mode, firstAt: entry.firstAt, count: entry.count + 1 };
  return { fingerprint, mode, firstAt: now, count: 1 };
}

export function debounceReady(entry, now) {
  return (
    !!entry &&
    entry.count >= BINDING_FOLLOW_LIMITS.minObservations &&
    now - entry.firstAt >= bindingFollowStableMs(entry.mode)
  );
}

// Observe one owner binding against a terminal list (spec §3.2). Pure: the
// caller supplies the rows, the orchestration-terminal set and whether the
// automatic modes are allowed at all this round.
export function observeBinding(
  p,
  rows,
  workerTerminals,
  { autoAllowed = true, realpath, binding } = {},
) {
  const live = rows.find(
    (t) =>
      t.handle === p.terminalHandle &&
      t.worktreeId === p.worktreeId &&
      t.agentIdentity === p.harness,
  );
  if (live) return { state: "healthy" };
  const handleRow = rows.find((t) => t.handle === p.terminalHandle);
  const kind = handleRow
    ? handleRow.agentIdentity !== p.harness
      ? "S2"
      : null
    : "S1";
  if (kind === null) return { state: "session-unverified" };

  const sameWorkspace = (t) =>
    t.worktreeId === p.worktreeId &&
    bindingFollowSamePath(t.worktreePath, p.workspacePath, realpath);
  const base = (t) =>
    sameWorkspace(t) &&
    IDENTITIES.includes(t.agentIdentity) &&
    t.connected === true &&
    t.writable === true &&
    t.orphaned !== true &&
    t.executionHostId === "local" &&
    (t.handle !== p.terminalHandle || t.agentIdentity !== p.harness);
  const baseQualified = (t) =>
    sameWorkspace(t) &&
    IDENTITIES.includes(t.agentIdentity) &&
    t.connected === true &&
    t.writable === true &&
    t.orphaned !== true &&
    t.executionHostId === "local";
  const isCandidate = (t) => base(t) && !workerTerminals.has(t.handle);
  // Terminals the workspace offers but only the orchestration list excludes.
  const orchestrationOnly = rows.filter(
    (t) => base(t) && workerTerminals.has(t.handle),
  ).length;

  let mode;
  let candidateRows;
  if (kind === "S2") {
    if (baseQualified(handleRow) && !workerTerminals.has(handleRow.handle)) {
      mode = "auto-inplace";
      candidateRows = [handleRow];
    } else {
      candidateRows = rows.filter(isCandidate);
      mode = candidateRows.length ? "card" : "none";
    }
  } else {
    candidateRows = rows.filter(isCandidate);
    const sameKind = candidateRows.filter(
      (t) => t.agentIdentity === p.harness,
    );
    const crossKind = candidateRows.filter(
      (t) => t.agentIdentity !== p.harness,
    );
    if (sameKind.length === 1 && crossKind.length === 0) {
      mode = "auto-same";
      candidateRows = sameKind;
    } else if (candidateRows.length) {
      mode = "card";
    } else {
      mode = "none";
    }
  }
  // The worker list was unavailable or out of scope: no automatic move.
  if (
    autoAllowed === false &&
    (mode === "auto-inplace" || mode === "auto-same")
  ) {
    mode = "card";
    candidateRows = rows.filter(isCandidate);
  }

  const candidates = candidateRows
    .slice()
    .sort((a, b) =>
      a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0,
    )
    .map(bindingFollowToken);
  candidateRows = candidates.map((token) =>
    candidateRows.find((t) => t.handle === token.handle),
  );
  const fingerprint = JSON.stringify([
    [p.workspacePath, p.worktreeId, p.terminalHandle, p.harness],
    p.bindingRevision ?? 0,
    kind,
    mode,
    candidates,
  ]);
  return {
    state: "stale",
    kind,
    mode,
    candidates,
    candidateRows,
    binding: binding ?? bindingFollowNativeBinding(p),
    fingerprint,
    orchestrationOnly,
  };
}
