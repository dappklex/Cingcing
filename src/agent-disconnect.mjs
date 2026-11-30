// Read-only evidence for one worker and its original run mailbox.
import { createHash } from "node:crypto";
const limit = 500;
const digest = (...parts) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const text = (s) => typeof s === "string" && s.length > 0 && s.length <= 4096;
const validSeq = (n) => Number.isSafeInteger(n) && n > 0;
async function read(adapter, args, signal) {
  try {
    signal?.throwIfAborted();
    const result = await adapter.call(
      ["orchestration", ...args],
      undefined,
      signal,
    );
    signal?.throwIfAborted();
    return result;
  } catch {
    throw Error("worker observation unavailable");
  }
}
function identity(view, id) {
  const d = view?.dispatch,
    p = view?.projection,
    w = view?.worker;
  if (
    p?.host?.kind !== "local" ||
    p.host.id !== "local" ||
    d?.id !== id ||
    w?.dispatchId !== id ||
    p?.dispatchId !== id ||
    !/^run_[a-zA-Z0-9_-]{1,100}$/.test(d.runId) ||
    !text(d.taskId) ||
    d.runId !== p.runId ||
    d.taskId !== p.taskId ||
    !text(w.worktreeId) ||
    w.worktreeId !== p.workspace?.id ||
    !text(d.assigneeHandle) ||
    !text(d.assigneePaneKey) ||
    !/^structured:[a-zA-Z0-9-]{1,128}$/.test(d.processIncarnation)
  )
    throw Error("worker identity unavailable");
  const session = d.processIncarnation.slice("structured:".length);
  if (
    !d.assigneePaneKey.startsWith("structured-agent-session-" + session + ":")
  )
    throw Error("worker identity unavailable");
  return {
    d,
    p,
    workspaceId: w.worktreeId,
    session,
    key: digest(
      id,
      d.runId,
      d.taskId,
      w.worktreeId,
      d.assigneeHandle,
      d.assigneePaneKey,
      d.processIncarnation,
    ),
  };
}
function previous(after, key) {
  if (after === undefined) return new Set();
  if (typeof after !== "string" || after.length > 5800)
    throw Error("invalid incident cursor");
  try {
    const [scope, ...ids] = after.split(".");
    if (
      scope === key &&
      ids.length <= 64 &&
      ids.every((id) => /^[0-9a-f]{64}$/.test(id))
    )
      return new Set(ids);
  } catch {}
  throw Error("invalid incident cursor");
}
export async function inspectWorkerIncident(
  adapter,
  id,
  {
    requestMessageId,
    after,
    failureSequence,
    verifyCurrent = false,
    checkWorkspace,
    signal,
  } = {},
) {
  if (
    typeof id !== "string" ||
    !/^ctx_[a-zA-Z0-9_-]{1,100}$/.test(id) ||
    (failureSequence !== undefined &&
      (!after || (failureSequence !== 0 && !validSeq(failureSequence)))) ||
    (requestMessageId !== undefined &&
      !/^msg_[a-zA-Z0-9_-]{1,120}$/.test(requestMessageId))
  )
    throw Error("invalid incident selector");
  const show = () =>
    read(adapter, ["worker-show", "--dispatch", id, "--full"], signal);
  const view = await show();
  const { d, session, key, workspaceId } = identity(view, id);
  const seen = previous(after, key);
  if (checkWorkspace) await checkWorkspace(workspaceId, signal);
  const inbox = await read(
    adapter,
    [
      "inbox",
      "--terminal",
      "run:" + d.runId,
      "--limit",
      String(limit),
      "--full",
    ],
    signal,
  );
  if (!Array.isArray(inbox?.messages) || inbox.messages.length > limit)
    throw Error("worker observation unavailable");
  const failures = new Map(),
    notices = [];
  let completedSeq = 0,
    completedOutcome,
    failureSeq = 0,
    lastFailureMessageId = null,
    completionMessageId = null,
    request = requestMessageId ? "unverified" : "not_inspected",
    noticeLimit = false;
  if (requestMessageId) {
    const target = "dispatch:" + id;
    const mailbox = await read(
      adapter,
      ["inbox", "--terminal", target, "--limit", "64", "--full"],
      signal,
    );
    if (!Array.isArray(mailbox?.messages) || mailbox.messages.length > 64)
      throw Error("worker observation unavailable");
    if (
      mailbox.messages.some(
        (m) =>
          m?.id === requestMessageId &&
          m.run_id === d.runId &&
          m.to_handle === target &&
          m.type === "status" &&
          validSeq(m.sequence),
      )
    )
      request = "mail_recorded";
  }
  for (const m of inbox.messages) {
    if (
      !m ||
      m.run_id !== d.runId ||
      !validSeq(m.sequence) ||
      !/^msg_[a-zA-Z0-9_-]{1,120}$/.test(m.id)
    )
      continue;
    if (
      m.from_handle !== d.assigneeHandle ||
      m.to_handle !== "run:" + d.runId ||
      !text(m.payload)
    )
      continue;
    let a;
    try {
      a = JSON.parse(m.payload);
    } catch {
      continue;
    }
    if (a?.dispatchId !== id || a.taskId !== d.taskId) continue;
    if (
      m.type === "worker_done" &&
      m.sender_pane_key === d.assigneePaneKey &&
      ["succeeded", "failed"].includes(a.outcome) &&
      m.sequence > completedSeq
    ) {
      completedSeq = m.sequence;
      completedOutcome = a.outcome;
      completionMessageId = m.id;
    }
    if (
      m.type !== "escalation" ||
      !m.id.startsWith("msg_chaterr_") ||
      m.sender_pane_key !== null ||
      a.handle !== d.assigneeHandle ||
      a.sessionId !== session ||
      a.turnOutcome !== "failure" ||
      a.failureKind !== "providerResponseFailed" ||
      !text(a.requestId)
    )
      continue;
    const occurrence = digest(key, a.requestId);
    if (m.sequence > failureSeq) {
      failureSeq = m.sequence;
      lastFailureMessageId = m.id;
    }
    if (
      !failures.has(occurrence) ||
      failures.get(occurrence).sequence > m.sequence
    )
      failures.set(occurrence, m);
  }
  const current = verifyCurrent ? await show() : view;
  const verified = identity(current, id);
  if (verified.key !== key) throw Error("worker identity unavailable");
  const { p } = verified;
  let latestFailureSequence = failureSequence ?? 0;
  // Duplicated reports describe the same failed request. A later envelope
  // cannot move an already observed failure past its task's completion.
  for (const [occurrence, message] of failures) {
    if (failureSequence !== undefined && seen.has(occurrence)) continue;
    latestFailureSequence = Math.max(latestFailureSequence, message.sequence);
  }
  let settled = false;
  if (completedSeq > latestFailureSequence) {
    const expected = completedOutcome === "succeeded" ? "completed" : "failed";
    // Both snapshots must already have the same settlement before the mailbox
    // receipt can stop the watch. A newly settled view gets another check.
    settled = [view, current].every(
      (snapshot) =>
        snapshot.dispatch.status === expected &&
        snapshot.projection.stage?.detail === "settled" &&
        snapshot.projection.outcome === completedOutcome,
    );
    if (settled && expected === "failed") {
      // A failed attempt can leave its task ready for another dispatch.
      const tasks = await read(
        adapter,
        [
          "task-list",
          "--run",
          d.runId,
          "--status",
          "failed",
          "--brief",
          "--full",
        ],
        signal,
      );
      settled =
        tasks?.runId === d.runId &&
        Array.isArray(tasks.tasks) &&
        tasks.tasks.filter(
          (row) =>
            row?.id === d.taskId &&
            row.run_id === d.runId &&
            row.status === "failed",
        ).length === 1;
    }
  }
  if (!settled)
    for (const [occurrence, m] of failures) {
      if (seen.has(occurrence)) continue;
      if (seen.size === 64) {
        noticeLimit = true;
        continue;
      }
      seen.add(occurrence);
      notices.push({
        code: "providerResponseFailed",
        messageId: m.id,
        action: "inspect_original_chat",
        noticeId: occurrence,
      });
    }
  const liveness = p.liveness?.verdict;
  const activity = p.stage?.activity;
  const wait = current.observation?.agentWait;
  const attention = p.attention?.categories;
  const waitingForHuman =
    (current.observation?.exactWorker === true &&
      wait &&
      typeof wait === "object") ||
    (Array.isArray(attention) &&
      attention.some((item) => ["input", "approval"].includes(item)));
  const progress = settled
    ? "completed"
    : liveness !== "live"
      ? "unverified"
      : waitingForHuman
        ? "waiting_for_human"
        : ["working", "waiting", "idle"].includes(activity)
          ? activity
          : "unverified";
  const status = settled
    ? completedOutcome === "succeeded"
      ? "original_task_completed"
      : "original_task_failed"
    : failureSeq
      ? "provider_response_failed"
      : p.stage?.detail === "settled"
        ? "settlement_unverified"
        : liveness === "exited"
          ? "worker_exited"
          : liveness !== "live"
            ? "liveness_unverified"
            : seen.size
              ? "previous_failure_unresolved"
              : "no_failure_observed";
  return {
    dispatchId: id,
    // The workspace instance this dispatch was verified against (identity()).
    // Read-only consumers use it to place the worker relative to a project tree.
    workspaceId,
    status,
    settlementPending:
      !settled &&
      [view, current].some(
        (snapshot) =>
          snapshot.projection.stage?.detail === "settled" ||
          ["completed", "failed", "circuit_broken"].includes(
            snapshot.dispatch.status,
          ),
      ),
    progress,
    failureSequence: latestFailureSequence,
    providerFailureCount: failures.size,
    lastFailureMessageId,
    completionMessageId: settled ? completionMessageId : null,
    liveness: ["live", "exited", "unverifiable"].includes(liveness)
      ? liveness
      : "unknown",
    request,
    notices,
    noticeLimit,
    windowFull: inbox.messages.length === limit,
    cursor: [key, ...seen].join("."),
  };
}
