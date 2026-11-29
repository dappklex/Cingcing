// coordinator-notify：协调线（Orca 编排 Run 的协调者）发往项目 owner 私聊的
// 唯一固定种类出站行。它是托管服务项目唯一保留的普通出口；其余普通出口的
// managedLegacyBlocked 屏蔽一字不放。
//
// 信任模型：调用方只持有本机项目连接文件（0600，含项目 token；server.mjs 仅
// 校验 projectId+token），这只能证明「持有连接文件」，不能证明调用方是协调者。
// 因此 kind / purpose / urgency / 目标（owner 私聊）与状态标签全部由运行时
// 固定生成，绝不接受调用方提供的这些字段；调用方只能给机器枚举 status 与
// 正文。ownerPrompt 的动作清单不宣传 notify，项目 Agent 不会被告知该动作。
//
// 本模块自带状态标签映射；P0 合并后以 status-tag.mjs 的 STATUS_TAGS 为准。
//
// 使用契约（协调线必读）：
// - notify 动作的回执 {status, externalId, …} 是本次调用的结局；同键同内容
//   重试回 duplicate.status ∈ {queued, sent, cancelled, uncertain}，它是原行
//   的结局。cancelled（cancelReason "expired" / "fenced"）与 uncertain 都
//   不补发——需要重发请换一个新 notificationId，同键不会复活。
// - status 的紧急度：executing / idle 是 normal，免打扰与静默期只排队，
//   30 分钟后落 cancelled(expired)；必须送达的状态用 waiting_decision /
//   blocked（urgent，静默/免打扰也送达，12 小时后过期）。
// - uncertain（errorCode 外科边界内的传输错误）表示发送结果不可知，系统
//   不会自动重发；它与 cancelled 一样视为未送达。
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { managedProjectBlocked } from "./authority-tracker.mjs";

export const COORDINATOR_NOTIFY_KIND = "coordinator-notify";

export const COORDINATOR_STATUS = Object.freeze({
  executing: "【执行中】",
  idle: "【IDLE】",
  waiting_decision: "【等待决策】",
  blocked: "【阻塞】",
});

// 紧迫度由运行时按状态映射：waiting_decision/blocked → urgent（静默期、
// 免打扰期也送达；用户显式 snooze 期间仍压住，policy 的 snooze 判定先于
// urgent）；executing/idle → normal（尊重 snooze / 免打扰 / 静默期）。
export const COORDINATOR_NOTIFY_URGENCY = Object.freeze({
  executing: "normal",
  idle: "normal",
  waiting_decision: "urgent",
  blocked: "urgent",
});

export const COORDINATOR_NOTIFY_LIMITS = Object.freeze({
  perHour: 20,
  minIntervalMs: 60_000,
  normalTtlMs: 30 * 60_000,
  urgentTtlMs: 12 * 3_600_000,
  retainIdsMs: 24 * 3_600_000,
  maxTextLength: 1500,
  maxNotificationIdLength: 128,
});

const textControlChars = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
const idControlChars = /[\u0000-\u001F\u007F]/;

const digestOf = (status, text) =>
  createHash("sha256")
    .update(JSON.stringify([status, text]))
    .digest("hex")
    .slice(0, 32);

export function coordinatorNotifyId(projectId, notificationId) {
  return (
    "coordinator-notify-" +
    createHash("sha256")
      .update(JSON.stringify([projectId, notificationId]))
      .digest("hex")
      .slice(0, 32)
  );
}

// 严格键白名单。action/projectId 由 CLI/bridge 合入；任何目标字段或伪装的
// 运行时字段都拒绝，不剥除、不归一。
export function coordinatorNotifyInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("协调通知需要 JSON 对象输入。");
  for (const key of Object.keys(input))
    if (
      !["action", "projectId", "notificationId", "status", "text"].includes(key)
    )
      throw new Error(`协调通知不接受字段：${key}。`);
  const { notificationId, status } = input;
  if (
    typeof notificationId !== "string" ||
    !notificationId.trim() ||
    notificationId.length > COORDINATOR_NOTIFY_LIMITS.maxNotificationIdLength ||
    idControlChars.test(notificationId)
  )
    throw new Error(
      `notificationId 需为 1–${COORDINATOR_NOTIFY_LIMITS.maxNotificationIdLength} 字符且不含控制字符的文本。`,
    );
  // 只认自身可枚举键：原型键（constructor/toString/__proto__/…）与非字符串
  // 一律非法状态，不得经原型链取到继承值。
  const urgency =
    typeof status === "string" &&
    Object.hasOwn(COORDINATOR_NOTIFY_URGENCY, status)
      ? COORDINATOR_NOTIFY_URGENCY[status]
      : undefined;
  if (!urgency) throw new Error("无效的状态。");
  if (typeof input.text !== "string") throw new Error("正文必须是文本。");
  // 控制字符在 trim 之前检查：VT(0x0B)/FF(0x0C) 属于空白，trim 会静默剥除。
  if (textControlChars.test(input.text)) throw new Error("正文含无效字符。");
  const text = input.text.trim();
  if (!text || text.length > COORDINATOR_NOTIFY_LIMITS.maxTextLength)
    throw new Error(
      `正文 trim 后长度需为 1–${COORDINATOR_NOTIFY_LIMITS.maxTextLength} 字符。`,
    );
  for (const tag of Object.values(COORDINATOR_STATUS))
    if (text.includes(tag))
      throw new Error("正文不能包含状态标签；标签由运行时按 status 追加。");
  return {
    notificationId,
    status,
    text,
    tag: COORDINATOR_STATUS[status],
    urgency,
    wireText: `${text}\n\n${COORDINATOR_STATUS[status]}`,
    digest: digestOf(status, text),
  };
}

// 存储行的结构真相。行由运行时入队（形状固定）；出口前用本函数复核未被
// 篡改——任何形状不符或字段漂移的行永不发送。
export function coordinatorNotifyAuthorized(state, message) {
  const row = message ?? {};
  const notify = row.coordinatorNotify;
  if (
    row.kind !== COORDINATOR_NOTIFY_KIND ||
    row.direction !== "outbound" ||
    row.purpose !== "progress" ||
    !notify ||
    typeof notify !== "object"
  )
    return false;
  const { notificationId, status, text } = notify;
  if (typeof notificationId !== "string" || typeof text !== "string")
    return false;
  const urgency =
    typeof status === "string" &&
    Object.hasOwn(COORDINATOR_NOTIFY_URGENCY, status)
      ? COORDINATOR_NOTIFY_URGENCY[status]
      : undefined;
  if (!urgency || row.urgency !== urgency) return false;
  if (!isDeepStrictEqual(notify, { notificationId, status, text }))
    return false;
  if (row.id !== coordinatorNotifyId(row.projectId, notificationId))
    return false;
  if (row.text !== `${text}\n\n${COORDINATOR_STATUS[status]}`) return false;
  if (
    row.chatId !== undefined ||
    row.replyTo !== undefined ||
    row.decisionId !== undefined ||
    row.inboundMediaId !== undefined ||
    row.reportFaultWakeId !== undefined ||
    row.onboardingInvitation !== undefined
  )
    return false;
  return state.projects?.some((p) => p?.id === row.projectId) === true;
}

// 入队即计数的限速判定。草稿键：state.coordinatorNotify[projectId]。
export function coordinatorNotifyRate(
  state,
  projectId,
  now,
  limits = COORDINATOR_NOTIFY_LIMITS,
) {
  const timestamps =
    state?.coordinatorNotify?.[projectId]?.timestamps ?? [];
  const hourCutoff = now - 3_600_000;
  const withinHour = timestamps.filter((t) => t > hourCutoff);
  if (withinHour.length >= limits.perHour)
    return { allowed: false, reason: "hourly", retryAt: withinHour[0] + 3_600_000 };
  const last = timestamps[timestamps.length - 1];
  if (last !== undefined && now - last < limits.minIntervalMs)
    return { allowed: false, reason: "interval", retryAt: last + limits.minIntervalMs };
  return { allowed: true, reason: null, retryAt: null };
}

export function recordCoordinatorNotify(
  state,
  projectId,
  notificationId,
  digest,
  messageId,
  now,
  limits = COORDINATOR_NOTIFY_LIMITS,
) {
  const drafts = (state.coordinatorNotify ??= {});
  // projectId 为原型键时不得取到继承值：只认自身键。
  const draft = Object.hasOwn(drafts, projectId)
    ? drafts[projectId]
    : (drafts[projectId] = { timestamps: [], ids: {} });
  draft.timestamps = draft.timestamps.filter((t) => t > now - 3_600_000);
  draft.timestamps.push(now);
  if (draft.timestamps.length > 24)
    draft.timestamps = draft.timestamps.slice(-24);
  const cutoff = now - limits.retainIdsMs;
  const entries = Object.entries(draft.ids).filter(([, v]) => v?.at > cutoff);
  entries.push([notificationId, { messageId, digest, at: now }]);
  const kept = entries.slice(-480);
  draft.ids = {};
  for (const [key, value] of kept)
    // defineProperty 让 "__proto__" 等原型形键名也成为自身属性。
    Object.defineProperty(draft.ids, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
}

// 过期不补发：normal 30 分钟、urgent 12 小时。排队 ≠ 已送达。
export function coordinatorNotifyExpired(
  message,
  now,
  limits = COORDINATOR_NOTIFY_LIMITS,
) {
  const status = message?.coordinatorNotify?.status;
  // 非法状态（含原型键）按过期处理，永不放行。
  const urgency =
    typeof status === "string" &&
    Object.hasOwn(COORDINATOR_NOTIFY_URGENCY, status)
      ? COORDINATOR_NOTIFY_URGENCY[status]
      : undefined;
  if (!urgency) return true;
  const ttl = urgency === "urgent" ? limits.urgentTtlMs : limits.normalTtlMs;
  return now - message.createdAt >= ttl;
}

export function coordinatorNotifyLookup(state, projectId, notificationId) {
  const ids = state?.coordinatorNotify?.[projectId]?.ids;
  if (!ids || typeof ids !== "object" || !Object.hasOwn(ids, notificationId))
    return null;
  const entry = ids[notificationId];
  return entry && typeof entry === "object"
    ? { messageId: entry.messageId, digest: entry.digest, at: entry.at }
    : null;
}

// 出口守卫的封锁判定（纯函数）：本地 fence 命中或 authority 墓碑命中即封锁；
// 不看托管路由 activations——发送守卫按种类分流，本函数只服务
// coordinator-notify 行。deny-only：托管 audience 的 fence binding（含
// owner-pilot 审批形，它对无 source 的行永不放行）一律按 scope.projectId
// 判定，绝不让协调通知进入任何托管 audience。
export function coordinatorNotifyEgressBlocked(snapshot, localFences, projectId) {
  if (managedProjectBlocked(snapshot, projectId)) return true;
  return (
    Array.isArray(localFences) &&
    localFences.some((binding) => binding?.scope?.projectId === projectId)
  );
}
