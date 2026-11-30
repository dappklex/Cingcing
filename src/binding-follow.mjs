// Binding-follow handover: the pure decision core for finding a successor
// owner session after the project owner's terminal dies or changes agent.
// Zero I/O apart from optional path normalization: the Runtime wires these
// facts into its serial lane, the orca client stays injectable, and every
// text the feature sends is built from the literals further down this file.
import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";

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

export const BINDING_FOLLOW_OWNERSHIP_UNAVAILABLE = "binding_follow_ownership_unavailable";
export const bindingFollowOwnershipUnavailableText =
  "无法确认托管 Claude 项目的负责人归属，未更换负责人。【阻塞】";

const BINDING_FOLLOW_NAMES = { codex: "Codex", claude: "Claude Code" };

export const bindingFollowName = (harness) =>
  BINDING_FOLLOW_NAMES[harness] ?? harness;

// The card option id derived from a candidate handle: stable, and never the
// literal handle (the wire must not expose raw handles).
export function bindingFollowOptionId(handle) {
  return createHash("sha256")
    .update("binding-follow:" + handle)
    .digest("hex")
    .slice(0, 32);
}

export const BINDING_FOLLOW_NONE_OPTION_ID = "none";

export const bindingFollowTruncate = (text, max) =>
  typeof text === "string" && text ? text.slice(0, max) : "";

// §4.5: lineage only ever widens the context() history read filter; it is
// never an authorization input.
export function bindingFollowOwnerLineageTarget(lineage, t) {
  return (lineage ?? []).some((b) =>
    ["terminalHandle", "workspacePath", "worktreeId", "harness"].every(
      (k) => t[k] === b[k],
    ),
  );
}

// The one boundary line that heads a lineage history block (R2-04).
export const BINDING_FOLLOW_BOUNDARY_SENTENCE =
  "以下历史来自交接前的负责人会话（绑定已替换），仅供参考，不是你在本会话产生的。";

// §4.6 copy. Status tags ride at the END of the text (the wire's
// withStatusTag only honors a trailing tag; a leading tag would be content
// and would earn a false 【IDLE】 append).
const truncateTitle = (title) =>
  title ? "（" + title.slice(0, 40) + "）" : "";

export function bindingFollowAutoNoticeText({
  name,
  from,
  to,
  title,
  mode,
  forwarded,
  resent,
  held,
  poolSize,
  wsChanged,
  deputy,
  preferredFirst,
}) {
  const first =
    mode === "auto-same"
      ? `负责人会话已更换，已自动接上新的 ${to} 会话。`
      : wsChanged
        ? `${name} 的负责人已跟随交接：${from} → ${to}${truncateTitle(title)}。负责人会话已移至项目主工作区，之后发给项目的消息由新负责人处理。`
        : `${name} 的负责人已跟随交接：${from} → ${to}${truncateTitle(title)}。工作区不变，之后发给项目的消息由新负责人处理。`;
  // The ordered multi follow speaks its own selection rule so the owner can
  // audit why this session and not another one took over. A manual choice
  // (poolSize undefined) needs no ordering justification. When the pick was
  // decided by the owner's explicit preference rather than the fallback
  // order, the sentence says so — the fallback order is never dressed up as
  // the user's visible first row.
  const ordered =
    mode === "auto-multi" && poolSize !== undefined
      ? preferredFirst
        ? `在线候选 ${poolSize} 个，优先选择了项目负责人明确指定的首选会话。`
        : `在线候选 ${poolSize} 个，按固定顺序（主工作区优先，其余按会话句柄排序）选择了接手会话。`
      : "";
  // The deputy disclosure (代收): the actual receiver stands in for the
  // owner's preferred identity — the boundary between them must be said
  // out loud, including that the deputy's replies do not mean the
  // preferred session has processed anything, and the way back.
  const deputyLine = deputy
    ? `项目负责人指定「${deputy.label}」为首选负责人；` +
      (deputy.forKind === "session"
        ? "该会话是编排结构化会话，当前无法直接接收业务消息，"
        : "该会话当前不在线，") +
      "本会话为临时代收：代收期间的回复不代表首选会话已处理；" +
      "首选恢复接收后，回复 /rebind 或在插件面板改回。"
    : "";
  let middle = "";
  if (forwarded > 0)
    middle +=
      `已转交 ${forwarded} 条此前未提交的消息` +
      (resent > 0
        ? `；其中 ${resent} 条此前收到过『未提交』的提示，现已转交，无需重发`
        : "") +
      "。";
  else if (!(held.submitted || held.revoked || held.reset || held.other))
    middle += "没有积压的消息。";
  if (held.submitted)
    middle += `另有 ${held.submitted} 条已提交或结果不明，未转交，如需处理请重发。`;
  if (held.revoked)
    middle += `另有 ${held.revoked} 条已取消或授权已撤销，不再投递。`;
  if (held.reset)
    middle += `另有 ${held.reset} 条的上下文已被 /clear 重置，不再投递。`;
  if (held.other)
    middle += `另有 ${held.other} 条因其它原因未提交（未转交）。`;
  return (
    `${first}${ordered}${deputyLine}${middle}已请新负责人汇报现状（已排队）。` +
    "如非你本意：回复 /rebind 或在插件面板改回。\n\n【执行中】"
  );
}

export function bindingFollowGroupNoticeText({ name, from, to, forwarded }) {
  return (
    `【执行中】${name} 负责人已跟随交接：${from} → ${to}。` +
    `已转交 ${forwarded} 条未提交的消息。`
  );
}

// §5.1 /rebind replies. The typed lane result decides the sentence and the
// trailing tag; followed / card / none ride the lane's own wire rows (the
// §4.6 notice, the decision card, the no-candidate notice), so there is no
// second reply here — returning null means "the wire already answered".
export function bindingFollowRebindReply(result, { who, blocked } = {}) {
  switch (result?.status) {
    case "unreachable":
      return "无法确认终端状态，未做任何更改。【阻塞】";
    case "superseded":
      if (result.reason === "healthy")
        return `负责人会话正常（${who}），无需重新绑定。【IDLE】`;
      if (result.reason === "owner-live")
        return "原负责人会话已恢复，未切换。【IDLE】";
      if (result.reason === "revised")
        return "绑定刚刚被其它操作修改，未做任何更改。【等待决策】";
      return "会话状态已变化，未做任何更改。【等待决策】";
    case "session-unverified":
      return (
        "已清除旧的会话锚，恢复向当前会话发送；此前的会话历史无法核对。" +
        `仍有 ${blocked ?? 0} 条被拦的消息钉在旧会话锚上，只能重发。【等待决策】`
      );
    case "refused":
      switch (result.code) {
        case BINDING_FOLLOW_OWNERSHIP_UNAVAILABLE:
          return bindingFollowOwnershipUnavailableText;
        case "interval":
          return "刚刚才切换过负责人，请在 60 秒后再试。【等待决策】";
        case "managed":
          return "该项目已由托管 Claude 路由接管，不能在这里重新绑定。【等待决策】";
        case "legacy":
          return "该项目在托管保护围栏下，不能在这里重新绑定。【等待决策】";
        case "handoff":
          return "负责人交接已登记。【等待决策】";
        case "handle-owned":
          return "该终端已被其它项目绑定。【等待决策】";
        default:
          return "当前状态不允许重新绑定。【等待决策】";
      }
    default:
      return null;
  }
}

export function bindingFollowNoneNoticeText({
  name,
  from,
  identityGone,
  workspacePath,
  orchestrationOnly,
  autoAllowed,
}) {
  const gone = identityGone
    ? "终端还在，但已不是 Agent 会话"
    : `原 ${from} 会话不在了`;
  const orchestration =
    autoAllowed && orchestrationOnly > 0
      ? "工作区里现有的 Agent 终端都属于编排任务，不作为负责人候选。"
      : "";
  return (
    `${name} 的负责人会话已失效（${gone}），工作区里没有其它可用的 Agent。` +
    "任选其一：① 在这个工作区启动一个 Agent，启动后它会自动接上（同类）或给你一张确认卡片（跨类）" +
    `——命令：\`orca agent launch --agent claude --worktree path:${workspacePath} --surface terminal\`；` +
    "② 在 Orca 的 Cingcing 插件面板里重新绑定。" +
    "在此期间发给项目的消息会保留，不会提交给别的会话。" +
    orchestration +
    "\n\n【等待决策】"
  );
}

export function bindingFollowQuotaNoticeText() {
  return (
    "负责人会话 24 小时内已自动跟随 3 次，已停止自动跟随。" +
    "请回复 /rebind 或在插件面板选择接手的会话；" +
    "在此之前发给项目的消息会保留，不会提交给别的会话。\n\n【等待决策】"
  );
}

export function bindingFollowUnreachableNoticeText() {
  return (
    "无法确认负责人终端状态（Orca 命令失败）。" +
    "发给项目的消息已保留，恢复后自动继续，无需重发。\n\n【阻塞】"
  );
}

// The blockedNotice terminal_binding_missing copy (T26, §4.6): the plain
// "looking for a successor" sentence, or the quota variant when the project
// already burned its automatic-follow quota within the notice window.
export function bindingFollowBlockedNoticeText({ quota = false } = {}) {
  return quota
    ? "消息尚未提交：负责人会话已失效，自动跟随已暂停（24 小时内已多次跟随）。" +
        "请回复 /rebind 或在插件面板重新绑定；无需重发，转交前这条消息会保留。\n\n【阻塞】"
    : "消息尚未提交：负责人会话已失效，正在查找接手的会话；找到后转交，" +
        "找不到会另行通知，无需重发。\n\n【阻塞】";
}

export function bindingFollowBootstrapFailedText({ name, to, reason }) {
  return (
    `${name} 已跟随交接到 ${to}，但上任汇报未能提交（${reason}）。` +
    "发给项目的消息会保留；请在插件面板检查该会话，或回复 /rebind 重新选择。\n\n【阻塞】"
  );
}

export const bindingFollowRecoveredText = () => "已恢复确认终端状态。【IDLE】";

export const BINDING_FOLLOW_CARD_TITLE = "选择新的负责人";

export function bindingFollowCardContext({ name, from, count }) {
  return (
    `${name} 原负责人会话（${from}）已失效。` +
    `工作区里有 ${count} 个在线 Agent，请选择接手的那一个；` +
    "选择前不会切换，发给项目的消息会保留。"
  );
}

// The first line of every forwarded delivery, verbatim (spec §4.6).
export const FORWARD_PREFIX =
  "（交接转交：这条消息在负责人交接前收到，当时未提交给任何会话，现转交给你处理。下面的上下文头描述的是交接前的绑定，已被你刚收到的上任提示取代，以它为准。）";

const IDENTITIES = ["codex", "claude"];

// The automatic modes that may hand the project to a session the user never
// picked by hand share the long restart-protection window: a crashed owner
// usually returns within it, and a returning owner resolves the round as a
// recovery instead of a finished follow. master-owner-follow adds the
// cross-harness single (auto-cross) and the ordered multi (auto-multi) to
// that class.
export function bindingFollowStableMs(mode) {
  return ["auto-same", "auto-cross", "auto-multi"].includes(mode)
    ? BINDING_FOLLOW_LIMITS.autoSameStableMs
    : BINDING_FOLLOW_LIMITS.debounceMs;
}

// The recorded deterministic order over an automatic multi-candidate follow:
// the project-authorized main workspace (the trusted Master seat) first,
// then the owner's own workspace, each group ascending by terminal handle.
// Orca exposes no host-side ordering, so this fixed order is the stable
// first-candidate rule, and the follow event records it. It is a labeled,
// reproducible fallback — never presented as the user's visible first row.
export const BINDING_FOLLOW_ORDER = "master-first,handle-asc";

// An explicit owner preference outranks the generic order: when the owner
// named a preferred identity and that very terminal is a live candidate,
// it leads the pool ahead of the Master seat and the recorded order speaks
// of the preference, not of the fallback.
export const BINDING_FOLLOW_PREFERRED_ORDER = "preferred-first";

// ---- Preferred owner identity vs the actual receiver (deputy, 代收) ----
// The project row records WHO the owner explicitly chose
// (bindingFollowPreferred: kind "terminal" with a handle, or kind "session"
// with an orcaSessionId for a structured orchestration chat) separately
// from the terminal that currently receives (the ordinary binding fields).
// Only explicit owner operations write the preference — a card click, a
// command rebind, a panel rebind; the latest explicit choice wins. An
// automatic follow never touches it, and nothing here infers a session's
// death from a done/failure observation or re-creates an agent from
// inventory visibility. When a committed binding move leaves the actual
// receiver away from a standing preference — the preferred terminal is
// offline, or the preferred kind is "session" (a structured chat has no
// business receipt channel at all) — the receiver is recorded as the
// standing deputy; when a commit restores the preferred terminal the
// deputy state clears.
export function bindingFollowApplyPreferred(
  p,
  { automatic, changed, handle, harness, title, source, at },
) {
  if (!changed) return null;
  if (!automatic) {
    p.bindingFollowPreferred = {
      kind: "terminal",
      handle,
      harness,
      title: (title ?? "").slice(0, 80),
      source,
      at,
    };
    delete p.bindingFollowDeputy;
    return null;
  }
  const preferred = p.bindingFollowPreferred;
  if (!preferred) return null;
  if (preferred.kind === "terminal" && preferred.handle === handle) {
    delete p.bindingFollowDeputy;
    return null;
  }
  const deputy = {
    forKind: preferred.kind,
    forHandle: preferred.kind === "terminal" ? preferred.handle : null,
    ...(preferred.kind === "session"
      ? { orcaSessionId: preferred.orcaSessionId }
      : {}),
    since: at,
  };
  p.bindingFollowDeputy = deputy;
  return deputy;
}

export function bindingFollowPreferredLabel(pref) {
  if (!pref) return "";
  return (
    pref.title ||
    (pref.kind === "session" ? "首选会话" : bindingFollowName(pref.harness))
  );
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

// The single forward predicate (spec §4.4): the owner lane only, plain
// conversational kinds, no submission evidence, and still queued or blocked
// with a pre-send proof. `startedAt` is deliberately not consulted — the
// terminal_binding_missing blocked row is claimed before it blocks.
//
// Trusted-source rule (legacy followup release fix): the conversational
// kinds "message" and "decision" are the only ones that ever carry user
// content, so only they transfer. "followup" is scheduler-owned by
// construction — the tick loop is its only producer across the store's
// whole history, and the era before reportDueAt already wrote a structured
// JSON tail with reportDue:true, so a blocked one (kept with its verbatim
// pre-send refusal) must stay with the dead binding instead of handing a
// stale report duty to the successor; the project's own cadence keeps
// waking against the new binding. The allowlist also closes the old
// denylist's unknown-kind bypass. Text is never inspected: a user message
// quoting the scheduler template verbatim still forwards.
export function forwardable(d, oldBinding) {
  return (
    ownerLane(d, oldBinding) &&
    ["message", "decision"].includes(d.kind) &&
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
// automatic modes are allowed at all this round. `master` carries the
// project-authorized main workspace (the trusted Master seat, master-owner-
// follow): its identity plus the raw rows fetched from it, or a falsy value
// when the host exposes no verifiable main workspace this round. `excluded`
// holds handles already bound by other active projects — only the Master
// pool filters them (the local pool keeps its committed-refusal backstop).
export function observeBinding(
  p,
  rows,
  workerTerminals,
  { autoAllowed = true, realpath, binding, master, excluded } = {},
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
  const sameMaster = (t) =>
    !!master &&
    t.worktreeId === master.worktreeId &&
    bindingFollowSamePath(t.worktreePath, master.workspacePath, realpath);
  const alive = (t) =>
    IDENTITIES.includes(t.agentIdentity) &&
    t.connected === true &&
    t.writable === true &&
    t.orphaned !== true &&
    t.executionHostId === "local";
  const base = (t) =>
    sameWorkspace(t) &&
    alive(t) &&
    (t.handle !== p.terminalHandle || t.agentIdentity !== p.harness);
  const baseQualified = (t) => sameWorkspace(t) && alive(t);
  const isCandidate = (t) => base(t) && !workerTerminals.has(t.handle);
  // Terminals the workspace offers but only the orchestration list excludes.
  const orchestrationOnly = rows.filter(
    (t) => base(t) && workerTerminals.has(t.handle),
  ).length;
  // The Master pool: qualified business agents in the project-authorized
  // main workspace, with the orchestration and cross-project exclusions
  // applied. The main workspace that equals the bound workspace needs no
  // second pool (the local rows already cover it).
  const masterRows =
    master && !sameWorkspaceIdentities(p, master)
      ? (master.rows ?? []).filter(
          (t) =>
            sameMaster(t) &&
            alive(t) &&
            t.handle !== p.terminalHandle &&
            !workerTerminals.has(t.handle) &&
            !(excluded ?? new Set()).has(t.handle),
        )
      : [];

  let mode;
  let candidateRows;
  if (kind === "S2") {
    if (baseQualified(handleRow) && !workerTerminals.has(handleRow.handle)) {
      mode = "auto-inplace";
      candidateRows = [handleRow];
    } else {
      // S2 stays conservative: the bound handle still exists (often a
      // restarting owner mid-flip), so the successor pool only ever feeds a
      // card listing, never an automatic move (T2b).
      candidateRows = [...masterRows, ...rows.filter(isCandidate)];
      mode = candidateRows.length ? "card" : "none";
    }
  } else {
    // S1: the owner terminal is gone entirely. The pool is the trusted
    // Master seat first, then the owner's own workspace. One qualified
    // session follows automatically (cross-harness allowed); several follow
    // the recorded stable order; none stays a notice.
    candidateRows = [...masterRows, ...rows.filter(isCandidate)];
    if (candidateRows.length === 0) {
      mode = "none";
    } else if (candidateRows.length === 1) {
      mode =
        candidateRows[0].agentIdentity === p.harness
          ? "auto-same"
          : "auto-cross";
    } else {
      mode = "auto-multi";
    }
  }
  // The worker list was unavailable or out of scope: no automatic move.
  if (
    autoAllowed === false &&
    ["auto-inplace", "auto-same", "auto-cross", "auto-multi"].includes(mode)
  ) {
    mode = "card";
    candidateRows = [...masterRows, ...rows.filter(isCandidate)];
  }

  // The stable first candidate: an explicitly preferred terminal ahead of
  // everything, then the Master seat, then the owner's own workspace, each
  // group ascending by handle. With no standing preference this is exactly
  // BINDING_FOLLOW_ORDER; a preference the pool cannot see (a structured
  // session, or an offline terminal) changes no ordering by itself.
  const preferred = p.bindingFollowPreferred;
  const rank = (t) =>
    preferred?.kind === "terminal" && t.handle === preferred.handle
      ? 0
      : masterRows.some((m) => m.handle === t.handle)
        ? 1
        : 2;
  const candidates = candidateRows
    .slice()
    .sort((a, b) =>
      rank(a) !== rank(b)
        ? rank(a) - rank(b)
        : a.handle < b.handle
          ? -1
          : a.handle > b.handle
            ? 1
            : 0,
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
    // The raw Master rows ride with the view: the lane needs them for the
    // routing rebuild and the card-liveness checks (the local rows do not
    // cover another workspace).
    masterRows,
    binding: binding ?? bindingFollowNativeBinding(p),
    fingerprint,
    orchestrationOnly,
    // Whether the automatic modes were allowed this round at all (worker
    // pages proven). The none notice speaks about the workspace only when
    // this round actually saw the whole range.
    autoAllowed: autoAllowed !== false,
  };
}

// The main workspace that IS the bound workspace needs no Master pool. The
// identity comparison stays structural: same worktree id, realpath-normalized
// path — never a display name.
function sameWorkspaceIdentities(p, master) {
  return (
    master.worktreeId === p.worktreeId &&
    bindingFollowSamePath(master.workspacePath, p.workspacePath)
  );
}
