// Session mail: the business channel to a structured orchestration session.
//
// When the owner's explicit preference (bindingFollowPreferred kind
// "session") names a structured chat, owner p2p text is no longer delivered
// to a terminal. It is persisted as a session-mail row FIRST (project, app,
// owner, chat, source message id, the actual preferred session and the
// request intent), then handed to Orca as an orchestration mail from the
// project's dedicated seat terminal. The structured session must answer per
// the mail protocol (`orchestration reply --id <来信消息id>`); only such a
// reply carries the host-persisted thread_id anchor that lets this side
// attribute the answer to the exact source. Chat output of the session is
// never harvested, no recent-reply/focus inference is used, and there is no
// automatic deputy: while a mail is pending (or uncertain) nothing goes to
// any other session, and a definitive send refusal or a protocol timeout is
// told to the owner once, verbatim, without a blind resend.

// No host timeout primitive exists for orchestration mail (the anchor is
// written only when the target actually calls reply --id), so the wait bound
// is ours alone. Trivial probe rounds answered in seconds; business turns are
// minutes — 10 minutes is the honest compromise before the owner is told.
export const SESSION_MAIL_TIMEOUT_MS = 10 * 60_000;

// An expired mail is not a closed mailbox: a reply that still anchors to it
// within this grace window is delivered once, tagged 迟到. Beyond the window
// the row is history and an even later reply matches nothing.
export const SESSION_MAIL_LATE_GRACE_MS = 24 * 3_600_000;

// The seat terminal is created without an agent: it is a mailbox, not a
// worker. Production plugin workers run bare (no ORCA_* identity env), and
// only a bare caller may send with --from <seat> — a caller that already has
// a session identity is refused ("would act as a different caller").
export const SESSION_MAIL_SEAT_TITLE = "Cingcing 邮件席位";

const SESSION_PREFIX = /^\/(\S+)/;

// Pure routing decision for #recordIncomingText: does THIS owner p2p text go
// to the preferred structured session instead of the bound terminal?
// Owner commands and group chats have their own routing.
export function sessionMailRouteApplies(p, event) {
  const preferred = p?.bindingFollowPreferred;
  if (
    preferred?.kind !== "session" ||
    typeof preferred.orcaSessionId !== "string" ||
    !preferred.orcaSessionId
  )
    return false;
  if (event?.chatType === "group") return false;
  const text = typeof event?.text === "string" ? event.text.trim() : "";
  if (!text || SESSION_PREFIX.test(text)) return false;
  return true;
}

export function sessionMailSubject(row) {
  return `飞书来信 ${row.sourceMessageId}`;
}

// The wake body carries the reply protocol itself — the anchor exists ONLY
// when the target session calls `orchestration reply --id`; nothing on the
// host enforces an answer.
export function sessionMailWakeText({ subject, text, chatId }) {
  return [
    "【飞书来信·需按协议回执】项目负责人通过飞书私聊发来一条消息。",
    "处理规则：",
    "1. 本消息经 Orca 编排邮件送达；你的聊天区普通输出不会传回负责人。",
    `2. 经用户在当前 Orca 聊天中授权后，使用本会话的宿主回执：orca orchestration reply --id <本条来信的消息id> --body "<完整回答>"`,
    `   （来信可用 orca orchestration inbox 查看，主题为「${subject}」。）`,
    "   正文是业务内容。若仍需用户直接确认或宿主审批，请在当前 Orca 聊天等待。",
    "3. 只有按协议产生的回执会被转回负责人飞书；超时未回执只会向负责人显示一次超时提示，不会自动重发，也不会转给其他会话。",
    "来信内容（JSON）：",
    JSON.stringify({ text, chatId, subject }),
  ].join("\n");
}

// Reply verification against the PERSISTED row evidence: the exact thread
// anchor AND the exact sender session. A reply whose thread_id is not this
// row's sentMessageId, or whose sender is not the row's recorded session,
// belongs to someone else and is never attributed here. An expired row still
// accepts its anchored reply within the late grace window (delivered once,
// tagged 迟到); answered/stale/failed rows match nothing.
export function sessionMailReplyMatches(row, message, now = Infinity) {
  if (!row || !message) return false;
  if (typeof message.id !== "string" || !message.id) return false;
  if (!["sent", "uncertain", "expired"].includes(row.status)) return false;
  if (
    row.status === "expired" &&
    !(Number.isFinite(now) && now <= (row.createdAt ?? 0) + SESSION_MAIL_LATE_GRACE_MS)
  )
    return false;
  if (typeof row.sentMessageId !== "string" || !row.sentMessageId) return false;
  if (typeof row.sessionOrcaId !== "string" || !row.sessionOrcaId)
    return false;
  if (message.threadId !== row.sentMessageId) return false;
  if (message.toHandle && message.toHandle !== row.seatHandle) return false;
  return message.fromHandle === `orca_session_id:${row.sessionOrcaId}`;
}

// request-show reconciliation (read-only): a completed request replays its
// recorded receipt, which recovers the sent message id after a crash in the
// send window. Anything else (pending, unknown state, absent) proves nothing
// — the row stays uncertain.
export function sessionMailReceiptFromRequest(result, expected) {
  const message = result?.receipt?.message ?? result?.message;
  const messageId = message?.id;
  const requestId = result?.requestId ?? result?.receipt?.mutation?.requestId ?? null;
  if (result?.state !== "completed" || typeof messageId !== "string" || !messageId)
    return null;
  if (expected && (
    requestId !== expected.requestId ||
    result.method !== "orchestration.send" ||
    message.from_handle !== expected.seatHandle ||
    message.to_handle !== `orca_session_id:${expected.sessionOrcaId}` ||
    message.subject !== sessionMailSubject(expected)
  )) return null;
  return { messageId, requestId };
}

// The timeout callback must not claim more than it proved: a row whose send
// was never confirmed (uncertain) has NOT necessarily reached the session.
export function sessionMailTimeoutNotice(title, delivered = true) {
  const minutes = Math.round(SESSION_MAIL_TIMEOUT_MS / 60_000);
  const rollback = "或回复 /rebind terminal 回退到负责人终端接收。";
  return (
    delivered
      ? `已把你的消息转交首选会话「${title}」，但超过 ${minutes} 分钟未收到按协议的回执。`
      : `未能确认消息是否送达首选会话「${title}」，已超过 ${minutes} 分钟。`
  ) +
    "本条消息不会自动重发，也没有转给其他会话代答；如仍需处理，请重新发送消息，" +
    rollback;
}

// Right after an unconfirmable send attempt (no host request id to
// reconcile): one honest notice now, the row stays for the timeout bound,
// nothing is resent and nothing is delegated.
export function sessionMailUncertainNotice(title) {
  const minutes = Math.round(SESSION_MAIL_TIMEOUT_MS / 60_000);
  return (
    `发送结果不明：未能确认消息是否已转交首选会话「${title}」。` +
    "本条消息不会自动重发，也没有转给其他会话代答。" +
    `超过 ${minutes} 分钟仍无结果将按超时处理；如需立即处理，请重新发送消息，或回复 /rebind terminal 回退到负责人终端接收。`
  );
}

export function sessionMailFailedNotice(title, code) {
  return (
    `首选会话「${title}」当前无法接收邮件（${code}），本条消息未送达，也没有转给其他会话代答。` +
    "可稍后重新发送，或回复 /rebind terminal 回退到负责人终端接收。"
  );
}

export function sessionMailLateTag() {
  const minutes = Math.round(SESSION_MAIL_TIMEOUT_MS / 60_000);
  return `\n\n【迟到回执：超过 ${minutes} 分钟】`;
}

export function sessionMailPreferredSetNotice(title, alreadySelected = false) {
  const selected = alreadySelected
    ? `「${title}」已是首选会话，继续沿用本次绑定。`
    : `已将「${title}」设为首选会话。后续私聊业务消息转交该会话。`;
  return (
    selected +
    "如尚未授权，请本人在该 Orca 聊天中明确授权它向本项目邮件席位回复原信，并按宿主提示处理审批。" +
    "收到经 Orca 核对的原信回执后，飞书才显示该条业务回复。回复 /rebind terminal 可回退到负责人终端接收。"
  );
}

export function sessionMailTerminalRollbackNotice() {
  return (
    "已回退到负责人终端接收：此后你的私聊消息重新送入负责人会话终端，不再走邮件通道。" +
    "尚未转交的排队邮件会停止发送，如仍需处理请重新发送。" +
    "回复 /mail-sessions 查看候选和对应的改选命令。"
  );
}

// The listing entry: structured sessions (kind "chat") of the authorized
// main workspace — the same supported visibility the acceptance case used.
export function sessionMailSelectableSessions(sessions, scopeWorktreeId) {
  const ids = new Map();
  for (const session of sessions ?? [])
    ids.set(session?.orcaSessionId, (ids.get(session?.orcaSessionId) ?? 0) + 1);
  return (sessions ?? [])
    .filter(
      (item) =>
        item?.kind === "chat" &&
        typeof item.orcaSessionId === "string" &&
        item.orcaSessionId &&
        ids.get(item.orcaSessionId) === 1 &&
        (!item.hostId || item.hostId === "local") &&
        item.worktreeId === scopeWorktreeId,
    )
    .sort(
      (a, b) =>
        String(a.title ?? "").localeCompare(String(b.title ?? "")) ||
        (a.orcaSessionId < b.orcaSessionId ? -1 : 1),
    );
}

export function sessionMailListText(sessions) {
  if (!sessions.length)
    return "授权主工作区当前没有可验证的结构化会话。";
  const lines = sessions.map(
    (item, i) =>
      `${i + 1}. 「${item.title || "未命名会话"}」（${item.agent ?? "agent"}）\n` +
      `/rebind session orca_session_id:${item.orcaSessionId}`,
  );
  return (
    "可选的结构化会话（授权主工作区）：\n" +
    lines.join("\n") +
    "\n复制该会话下方的命令，明确选中这一个会话。"
  );
}
