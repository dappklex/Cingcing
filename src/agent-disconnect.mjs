// Operator diagnostic. The only host calls inspect one worker and its run mailbox.
import { createHash } from "node:crypto";
const limit = 500;
const digest = (...parts) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const text = (s) => typeof s === "string" && s.length > 0 && s.length <= 4096;
const validSeq = (n) => Number.isSafeInteger(n) && n > 0;
async function read(adapter, args) {
  try {
    return await adapter.call(["orchestration", ...args]);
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
  { requestMessageId, after } = {},
) {
  if (
    !/^ctx_[a-zA-Z0-9_-]{1,100}$/.test(id) ||
    (requestMessageId !== undefined &&
      !/^msg_[a-zA-Z0-9_-]{1,120}$/.test(requestMessageId))
  )
    throw Error("invalid incident selector");
  const { d, p, session, key } = identity(
    await read(adapter, ["worker-show", "--dispatch", id, "--full"]),
    id,
  );
  const seen = previous(after, key);
  const inbox = await read(adapter, [
    "inbox",
    "--terminal",
    "run:" + d.runId,
    "--limit",
    String(limit),
    "--full",
  ]);
  if (!Array.isArray(inbox?.messages) || inbox.messages.length > limit)
    throw Error("worker observation unavailable");
  const failures = new Map(),
    notices = [];
  let completedSeq = 0,
    failureSeq = 0,
    lastFailureMessageId = null,
    completionMessageId = null,
    request = requestMessageId ? "unverified" : "not_inspected",
    noticeLimit = false;
  if (requestMessageId) {
    const target = "dispatch:" + id;
    const mailbox = await read(adapter, [
      "inbox",
      "--terminal",
      target,
      "--limit",
      "64",
      "--full",
    ]);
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
      a.outcome === "succeeded" &&
      m.sequence > completedSeq
    ) {
      completedSeq = m.sequence;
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
  const settled =
    completedSeq > failureSeq &&
    p.stage?.detail === "settled" &&
    p.outcome === "succeeded" &&
    d.status === "completed";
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
  const status = settled
    ? "original_task_completed"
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
    status,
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
