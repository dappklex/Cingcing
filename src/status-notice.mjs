// Feishu status notices for ordinary routing: fixed user-facing copy and the
// shared constants for the runtime's notice lifecycle. Pure functions, no I/O.
// The tag literals are frozen here; the coordinator line pins cross-module
// consistency after merge.

export const STATUS_NOTICE_KIND = "status-notice";

export const STATUS_NOTICE_TAGS = {
  executing: "【执行中】",
  blocked: "【阻塞】",
};

export const STATUS_NOTICE_LIMITS = {
  // A start observation must settle before it may be reported and expires.
  startStableMs: 20_000,
  startMaxAgeMs: 10 * 60_000,
  // At most one start notice per (project, target, chat) per merge window.
  startMergeMs: 120_000,
  startTtlMs: 10 * 60_000,
  // Accepted but no start evidence after this long → unknown-start.
  unknownStartMs: 2 * 60_000,
  // At least this long between successive rows of one delivery and kind, so
  // a flapping connection cannot churn cancel/re-create cycles without
  // bound. This interval only constrains the cancel → re-create loop; a row
  // that is not cancelled (e.g. already sent) blocks re-creation forever via
  // the non-cancelled check. For the start kind the age window is the real
  // cap, so this value must stay below startMaxAgeMs − startStableMs or the
  // re-create would become unreachable (pinned in the suite). The longer
  // unknown-start / unknown-stale TTLs keep their re-creates reachable after
  // arbitrarily long quiet periods — there is deliberately no hard cap.
  rowMinIntervalMs: 300_000,
  // Start evidence but no cursor movement for this long → unknown-stale.
  staleMs: 30 * 60_000,
  unknownTtlMs: 2 * 3_600_000,
  // A receipt-only start observation counts on its own for at most this long;
  // afterwards only a read confirmation keeps it reportable.
  receiptGraceMs: 50_000,
  maxTextLength: 600,
};

// "MM/DD HH:MM" in the project's timezone, rendered with a fixed locale;
// statusNoticeText appends the timezone label after the stamp.
export const stamp = (now, timezone) =>
  new Intl.DateTimeFormat("zh-CN", {
    timeZone: timezone || "UTC",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);

export function statusNoticeText(kind, { observedAt, timezone, minutes }) {
  const at = `${stamp(observedAt, timezone)} ${timezone || "UTC"}`;
  if (kind === "start")
    return `已开始处理这条消息，有结果会在这里回复。观测于 ${at}。\n\n${STATUS_NOTICE_TAGS.executing}`;
  if (kind === "unknown-start")
    return `这条消息已接收，但截至 ${at} 没有观察到开始执行的记录；无法确认是在排队、已停止还是仍在执行。请在 Orca 检查原会话；不会自动重发原问题。\n\n${STATUS_NOTICE_TAGS.blocked}`;
  return `这条消息已开始执行，但已 ${minutes} 分钟没有新的活动记录；无法确认仍在执行还是已停止。请在 Orca 检查原会话；若原会话稍后产生结果，会在这里回复。观测于 ${at}。\n\n${STATUS_NOTICE_TAGS.blocked}`;
}
