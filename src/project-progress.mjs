// 项目进度 v1：自有追踪的可逆收尾标记 + owner 按需只读诊断。
// 只通过受支持的宿主接口取数（orchestration worker-show/inbox/task-list 与
// worktree ps），全部只读；绝不 provision、terminal send 或 orchestration 写。
// 本模块不产生任何主动消息；例行结算不上报，升级走既有故障通知链。
import { inspectWorkerIncident } from "./agent-disconnect.mjs";

const capacity = 256;
const selector = /^ctx_[a-zA-Z0-9_-]{1,100}$/;
const messageId = /^msg_[a-zA-Z0-9_-]{1,120}$/;
const noticeKind = "worker-fault-notice";
const psLimit = 200;
const liveCheckLimit = 4;
const descriptionLimit = 60;

const projectRow = (state, project) =>
  (state.progressHistory ?? []).filter((row) => row.projectId === project.id);

export function validateProgressHistory(history, before = []) {
  if (history === undefined && before.length === 0) return;
  if (!Array.isArray(history) || history.length > capacity)
    throw TypeError("Invalid progress history");
  const prior = new Map(before.map((row) => [row.dispatchId, row]));
  const seen = new Set();
  for (const row of history) {
    if (
      !row ||
      Object.keys(row).length !== (row.foldedAt === undefined ? 4 : 5) ||
      (Object.hasOwn(row, "foldedAt") && !Number.isSafeInteger(row.foldedAt)) ||
      typeof row.projectId !== "string" ||
      !row.projectId ||
      typeof row.dispatchId !== "string" ||
      !selector.test(row.dispatchId) ||
      !Number.isSafeInteger(row.endedAt) ||
      (row.completionMessageId !== null &&
        (typeof row.completionMessageId !== "string" ||
          !messageId.test(row.completionMessageId))) ||
      seen.has(row.dispatchId)
    )
      throw TypeError("Invalid progress history");
    const original = prior.get(row.dispatchId);
    if (original) {
      // 结算凭据一次定格；foldedAt 可加可去（折叠/恢复都可逆）。
      if (
        original.projectId !== row.projectId ||
        original.endedAt !== row.endedAt ||
        !Object.is(original.completionMessageId, row.completionMessageId)
      )
        throw TypeError("Original progress history evidence changed");
      prior.delete(row.dispatchId);
    }
    seen.add(row.dispatchId);
  }
  if (prior.size) throw TypeError("Original progress history evidence missing");
}

// 自动收尾：已核实终态且无待交付（无 queued/sending 故障通知）→ 记自有历史行。
// 纯函数、幂等：已有行不重写，时间与凭据一次定格；不产生消息。
export function settleProgressHistory(draft, now) {
  const watches = draft.workerWatches ?? [];
  const rows = (draft.progressHistory ??= []);
  const settled = new Set(
    watches
      .filter((watch) =>
        ["original_task_completed", "original_task_failed"].includes(
          watch.status,
        ),
      )
      .map((watch) => watch.dispatchId),
  );
  if (!settled.size) return false;
  const pending = new Set(
    draft.messages
      .filter(
        (row) =>
          row.kind === noticeKind &&
          ["queued", "sending"].includes(row.status) &&
          settled.has(row.workerDispatchId),
      )
      .map((row) => row.workerDispatchId),
  );
  let changed = false;
  for (const dispatchId of settled) {
    if (pending.has(dispatchId)) continue;
    if (rows.some((row) => row.dispatchId === dispatchId)) continue;
    const watch = watches.find((row) => row.dispatchId === dispatchId);
    rows.push({
      projectId: watch.projectId,
      dispatchId,
      endedAt: now,
      completionMessageId: watch.completionMessageId,
    });
    changed = true;
  }
  return changed;
}

// 可逆折叠/恢复：只动 foldedAt，行本身与凭据永不删除。
// tick 兜底扫描的判据：存在「已核实终态、尚无历史行、且无待交付」的原任务。
export function progressSweepNeeded(state) {
  const watches = state.workerWatches ?? [];
  const rows = state.progressHistory ?? [];
  return watches.some((watch) => {
    if (
      !["original_task_completed", "original_task_failed"].includes(
        watch.status,
      )
    )
      return false;
    if (rows.some((row) => row.dispatchId === watch.dispatchId)) return false;
    return !state.messages.some(
      (row) =>
        row.kind === noticeKind &&
        row.workerDispatchId === watch.dispatchId &&
        ["queued", "sending"].includes(row.status),
    );
  });
}

export function foldProgressHistory(draft, { projectId, dispatchId, now }) {
  const rows = draft.progressHistory ?? [];
  const row = rows.find(
    (entry) =>
      entry.projectId === projectId &&
      entry.dispatchId === dispatchId &&
      entry.foldedAt === undefined,
  );
  if (!row) return "unknown";
  row.foldedAt = now;
  return "folded";
}

export function restoreProgressHistory(draft, { projectId, dispatchId }) {
  const rows = draft.progressHistory ?? [];
  const row = rows.find(
    (entry) =>
      entry.projectId === projectId &&
      entry.dispatchId === dispatchId &&
      entry.foldedAt !== undefined,
  );
  if (!row) return "unknown";
  delete row.foldedAt;
  return "restored";
}

const statusText = {
  original_task_completed: "已结算",
  original_task_failed: "已结算（失败，原任务已另核）",
  provider_response_failed: "提供方失败（升级链处理中）",
  settlement_unverified: "结算未核实",
  worker_exited: "worker 已退出（结算未核实）",
  liveness_unverified: "存活未核实",
  previous_failure_unresolved: "前次失败未解决",
  no_failure_observed: "观察中（未发现故障）",
  identity_unverified: "身份未核实",
  observation_unavailable: "观测不可用",
};

const progressText = {
  completed: "已完成",
  waiting_for_human: "等待人工",
  working: "执行中",
  waiting: "等待中",
  idle: "空闲",
  unverified: "未核实",
};

const livenessText = {
  live: "存活",
  exited: "已退出",
  unverifiable: "退出不可验证",
  unknown: "存活未知",
};

const clipped = (value) => {
  const text = String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  return text.length > descriptionLimit
    ? text.slice(0, descriptionLimit - 1) + "…"
    : text;
};

const time = (clock) => new Date(clock()).toISOString().replace(/\.\d+Z$/, "Z");

// 收集器：有界只读。登记过的原任务逐项重核（≤liveCheckLimit 项），其余按上次
// 核对结果展示并注明；另取一页 worktree ps 做宿主侧观测。任何失败都降级为
// 「观测不可用/覆盖不足」，绝不把缺失当零、把不可核实当退出。
export async function collectProgressEvidence({
  adapter,
  project,
  watches,
  history = [],
  receipts = [],
  signal,
  clock = Date.now,
}) {
  const tracked = (watches ?? []).filter(
    (watch) => watch.projectId === project.id,
  );
  const folded = new Set(
    projectRow({ progressHistory: history }, project)
      .filter((row) => row.foldedAt !== undefined)
      .map((row) => row.dispatchId),
  );
  const retired = new Map(
    projectRow({ progressHistory: history }, project).map((row) => [
      row.dispatchId,
      row,
    ]),
  );
  const evidence = {
    observedAt: time(clock),
    items: [],
    host: { available: false, notes: [], commands: [], agents: [] },
    notes: [],
  };
  const checks = tracked.slice(0, liveCheckLimit);
  for (const watch of checks) {
    try {
      const result = await inspectWorkerIncident(adapter, watch.dispatchId, {
        signal,
        verifyCurrent: true,
      });
      evidence.items.push({
        dispatchId: watch.dispatchId,
        notifyOwner: watch.notifyOwner === true,
        status: result.status,
        statusLabel: statusText[result.status] ?? result.status,
        progress: result.progress,
        progressLabel: progressText[result.progress] ?? result.progress,
        liveness: result.liveness,
        livenessLabel: livenessText[result.liveness] ?? result.liveness,
        windowFull: result.windowFull === true,
        completionMessageId: result.completionMessageId,
        sameTree: result.workspaceId === project.worktreeId,
        retired: retired.has(watch.dispatchId),
        folded: folded.has(watch.dispatchId),
        fresh: true,
      });
    } catch {
      const prior = retired.get(watch.dispatchId);
      evidence.items.push({
        dispatchId: watch.dispatchId,
        notifyOwner: watch.notifyOwner === true,
        fresh: false,
        retired: retired.has(watch.dispatchId),
        folded: folded.has(watch.dispatchId),
        completionMessageId: prior?.completionMessageId ?? null,
        windowFull: false,
      });
      evidence.notes.push(
        `ctx ${watch.dispatchId.slice(4, 12)} 宿主此刻不可达，以上为登记结果`,
      );
    }
  }
  for (const watch of tracked.slice(liveCheckLimit))
    evidence.notes.push(
      `ctx ${watch.dispatchId.slice(4, 12)} 本轮未重核（限额 ${liveCheckLimit} 项），以上次核对为准`,
    );
  // 宿主侧观测：一页 worktree ps，字段白名单投影；缺失/截断只注明覆盖，不断言。
  try {
    const page = await adapter.call(
      ["worktree", "ps", "--environment", "local", "--limit", String(psLimit)],
      project.workspacePath,
      signal,
    );
    const rows = Array.isArray(page?.worktrees) ? page.worktrees : [];
    const root = rows.find((row) => row?.worktreeId === project.worktreeId);
    if (!root) {
      evidence.host.notes.push(
        page?.truncated === true
          ? "工作区行不在本页（页面截断），未断言其状态"
          : "工作区行不在本页，未断言其状态",
      );
    } else {
      evidence.host.available = true;
      evidence.host.verdict = clipped(root.terminalVerdict ?? "未知");
      const childIds = new Set(root.childWorktreeIds ?? []);
      const subtree = rows.filter(
        (row) =>
          row?.parentWorktreeId === project.worktreeId &&
          typeof row?.worktreeId === "string" &&
          childIds.has(row.worktreeId),
      );
      evidence.host.childCount = subtree.length;
      const cancelled = new Set(
        receipts
          .filter(
            (receipt) =>
              receipt?.projectId === project.id &&
              typeof receipt?.providerId === "string",
          )
          .map((receipt) => receipt.providerId),
      );
      for (const row of [root, ...subtree])
        for (const agent of Array.isArray(row.agents) ? row.agents : []) {
          if (!agent || typeof agent !== "object") continue;
          evidence.host.agents.push({
            worktree: row === root ? "本树" : "子树",
            state: clipped(agent.state ?? "未知"),
            mainAgentState: clipped(agent.mainAgent?.state ?? ""),
            subagentObservation: clipped(agent.subagentObservation ?? ""),
            activity: clipped(agent.activity?.status ?? ""),
          });
          for (const child of Array.isArray(agent.children) ? agent.children : [])
            if (child?.kind === "command" && typeof child.providerId === "string")
              evidence.host.commands.push({
                providerId: child.providerId,
                description: clipped(child.description),
                state: clipped(child.state ?? "未知"),
                observedAt:
                  Number.isSafeInteger(child.observedAt) &&
                  child.observedAt > 0
                    ? new Date(child.observedAt)
                        .toISOString()
                        .replace(/\.\d+Z$/, "Z")
                    : null,
                cancelReceipt: cancelled.has(child.providerId),
              });
        }
      if (page?.truncated === true)
        evidence.host.notes.push("宿主页面截断，仅覆盖本页行");
    }
  } catch {
    evidence.host.notes.push("宿主工作区观测不可用，未断言其状态");
  }
  return evidence;
}

// 纯渲染：每个结论都绑定证据；不可核实的一律「不计入执行中」。
export function progressSummaryText({ project, evidence, now }) {
  const lines = [`【项目进度】${project.name}`, `观测 ${evidence.observedAt}`];
  const running = [];
  const finished = [];
  for (const item of evidence.items) {
    const where = item.sameTree
      ? "同树 worker"
      : item.sameTree === false
        ? "独立子树（登记时已核父关系）"
        : "已登记原任务";
    const basis = item.fresh
      ? [
          item.statusLabel,
          item.progressLabel,
          item.livenessLabel,
          item.windowFull ? "邮箱窗口已满" : null,
          item.completionMessageId ? `凭据 ${item.completionMessageId}` : null,
        ].filter(Boolean)
      : ["登记结果（本轮未重核）"];
    const marker = item.folded ? "已折叠" : item.retired ? "已自动收尾" : null;
    (item.retired ? finished : running).push(
      [
        `· ${item.dispatchId} · ${where}`,
        `  ${basis.join(" · ")}${marker ? ` · ${marker}` : ""}`,
        "  派工理由未记录",
      ].join("\n"),
    );
  }
  lines.push(
    running.length
      ? `进行中（${running.length}）\n${running.join("\n")}`
      : "进行中：无已登记原任务在追踪",
  );
  if (finished.length)
    lines.push(
      `已收尾·追踪已结束（${finished.length}）\n${finished.join("\n")}\n恢复显示：进度恢复 <dispatch ID>`,
    );
  if (evidence.host.commands.length) {
    lines.push(
      `后台命令（宿主观测，${evidence.host.commands.length}）\n` +
        evidence.host.commands
          .map((command) => {
            const receipt = command.cancelReceipt
              ? "已收取消凭据，进程退出未验证（不计入执行中）"
              : "退出不可验证（不计入执行中）";
            return `· ${command.description || command.providerId} · ${receipt}${
              command.observedAt ? ` · 宿主观测 ${command.observedAt}` : ""
            }`;
          })
          .join("\n"),
    );
  }
  if (evidence.host.available)
    lines.push(
      `宿主资源：工作区 ${evidence.host.verdict} · 直接子树 ${evidence.host.childCount} 个 · agent 行 ${evidence.host.agents.length} 条`,
    );
  const notes = [...evidence.notes, ...evidence.host.notes];
  if (evidence.items.some((item) => item.windowFull))
    notes.push("运行邮箱窗口已满：不据此断言未结算");
  if (notes.length) lines.push(`覆盖说明\n${notes.map((note) => `· ${note}`).join("\n")}`);
  lines.push(`生成于 ${time(() => now)}`);
  return lines.join("\n");
}
