import { ownerPreparationError } from "./owner-preparation-error.mjs";
const $ = (s) => document.querySelector(s);
let state = {
    projects: [],
    messages: [],
    decisions: [],
    deliveries: [],
    onboardings: [],
    settings: {},
  },
  workspaces = [];
const profiles = {
  focus: "重点项目",
  standard: "普通项目",
  routine: "例行任务",
};
const harnesses = { codex: "Codex", claude: "Claude Code" };
const statuses = {
  active: "推进中",
  paused: "已暂停",
  archived: "已归档",
  connected: "已连接",
  reconnecting: "重连中",
  offline: "离线",
  error: "需检查",
  queued: "待投递",
  sending: "投递中",
  sent: "已发送",
  received: "已收到",
  uncertain: "需核对",
  blocked: "受阻",
  unsupported: "媒体未投递",
  input_accepted: "输入已接收",
  turn_started: "已开始执行",
  pending: "待决定",
  resolved: "已决定",
  expired: "已过期",
  cancelled: "已取消",
  superseded: "已替代",
  acknowledged: "已核对",
  authorizing: "等待授权",
  creating: "创建中",
  complete: "资源创建完成",
  verifying: "验证中",
  connection_failed: "连接失败",
  initialization_failed: "初始化受阻或失败",
  needs_review: "初始化需核对",
  failed: "未完成",
  interrupted: "已中断",
};
const time = (value) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "尚无";
const node = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
function showOwnerLogin(result, input, projectId) {
  const line = node("span");
  result.append(line);
  const project = () => state.projects.find((p) => p.id === projectId);
  const binding = (p) => JSON.stringify([
    p?.ownerId, p?.appId, p?.bindingRevision, p?.componentHealth?.transport?.generation,
  ]);
  const original = binding(project());
  const viewedAt = performance.now();
  const tick = () => {
    if (!line.isConnected) return;
    const left = Math.min(input.expiresAt - Date.now(), input.expiresInMs - (performance.now() - viewedAt));
    if (!Number.isFinite(left) || left <= 0 || !line.closest("dialog")?.open) {
      line.textContent = "本次登录的授权时限已到或无法确认。请刷新并核对原试运行账本。";
      return;
    }
    const current = project();
    if (current?.status !== "active" || current.connectionStatus !== "connected" ||
        binding(current) !== original) {
      line.textContent = "暂时隐藏设备码。请在原连接恢复后再次查看本轮状态，无需重发。";
      return;
    }
    const seconds = Math.ceil(left / 1000);
    line.textContent = `原授权剩余 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒。请在 ${input.verificationUrl} 输入设备码 ${input.userCode} 完成官方认证。`;
    setTimeout(tick, Math.min(1000, left));
  };
  tick();
}
const button = (text, fn, cls = "") => {
  const b = node("button", cls, text);
  b.type = "button";
  b.onclick = () => run(fn);
  return b;
};
const request = async (name, input = {}) => {
  const timeoutMs = 120000;
  if (!window.orca) throw new Error("请在 Orca 插件面板中打开。");
  if (window.orca.plugin?.request)
    return window.orca.plugin.request(name, input, { timeoutMs });
  return (
    await window.orca.host.call("plugin.request", {
      name,
      input,
      timeoutMs,
    })
  ).output;
};
function notice(text) {
  $("#notice").textContent = text;
  $("#notice").hidden = !text;
}
async function run(fn) {
  try {
    await fn();
  } catch (e) {
    notice(e.message || "操作失败，请稍后重试。");
  }
}
async function refresh() {
  state = await request("snapshot");
  render();
}
function empty(container, title, description) {
  const e = node("div", "empty");
  e.append(node("strong", "", title), node("span", "", description));
  container.append(e);
}
function render() {
  const worker = $("#worker-status");
  worker.hidden = !state.worker || state.worker.status === "ready";
  worker.textContent =
    state.worker?.status === "recovering"
      ? "正在恢复项目连接，你可以先查看记录。"
      : (state.worker?.error ?? "");
  $("#active-count").textContent =
    state.panel?.counts.activeProjects ??
    state.projects.filter((p) => p.status === "active").length;
  $("#decision-count").textContent =
    state.panel?.counts.pendingDecisions ??
    state.decisions.filter(
      (d) => d.status === "pending" && d.expiresAt > Date.now(),
    ).length;
  $("#queued-count").textContent =
    state.panel?.counts.queuedItems ??
    state.deliveries.filter(
      (d) =>
        d.reportFaultAcknowledgedAt === undefined &&
        ["queued", "blocked", "uncertain"].includes(d.status),
    ).length +
      state.messages.filter(
        (m) => m.direction === "outbound" && m.status === "queued",
      ).length;
  let limitNotice = $("#snapshot-limit");
  if (!limitNotice) {
    limitNotice = node("p", "footnote");
    limitNotice.id = "snapshot-limit";
    $("#worker-status").after(limitNotice);
  }
  limitNotice.hidden = !state.panel?.limited;
  limitNotice.textContent =
    "面板使用有限预览，统计来自完整记录；完整历史仍保留在项目 CLI history。";
  renderProjects();
  renderDecisions();
  renderHistory();
  renderOnboarding();
  if (!$("#settings-form").contains(document.activeElement))
    for (const [k, v] of Object.entries(state.settings ?? {})) {
      const e = $("#settings-form").elements[k];
      if (e) e.value = v;
    }
}
function renderProjects() {
  const target = $("#projects");
  target.replaceChildren();
  for (const p of state.projects) {
    const c = node("article", "card");
    const top = node("div", "card-top");
    const title = node("div", "project-title");
    title.append(
      node("h3", "", p.name),
      node(
        "p",
        "",
        `${profiles[p.profile]} · ${harnesses[p.harness ?? "codex"]}`,
      ),
    );
    const status = p.status === "active" ? p.connectionStatus : p.status;
    top.append(
      node("div", "avatar", p.name.slice(0, 1)),
      title,
      node("span", `badge ${status}`, statuses[status] ?? "待连接"),
    );
    c.append(top);
    const latest = state.messages.filter((m) => m.projectId === p.id).at(-1);
    c.append(
      node(
        "div",
        "card-content",
        p.lastError ??
          latest?.text?.slice(0, 140) ??
          "已绑定负责人。进展与关键决策会在这里留下记录。",
      ),
    );
    if (p.nativeError)
      c.append(
        node("p", "footnote", "问题与回复同步暂不可用，请打开管理查看。"),
      );
    if (p.workerWatch) c.append(workerWatchStatus(p.workerWatch));
    if (p.reportFault) {
      const fault = p.reportFault;
      const notice =
        statuses[fault.noticeStatus] ??
        (fault.noticeStatus === "unavailable" ? "不可用" : "状态未知");
      c.append(
        node(
          "p",
          "error-text",
          `定期汇报暂停 · ${time(fault.dueAt)} 的唤醒${fault.status === "uncertain" ? "结果不明" : "受阻"}。通知：${notice}。请核对原会话。`,
        ),
      );
      if (fault.acknowledgement)
        c.append(
          button("已核对，等待下一期汇报", async () => {
            await request("acknowledge", {
              id: fault.wakeId,
              projectId: p.id,
              reportFault: fault.acknowledgement,
            });
            await refresh();
          }),
        );
      else
        c.append(
          node("p", "footnote", "原绑定已失效，无法在当前绑定确认此唤醒。"),
        );
    }
    const bottom = node("div", "card-bottom");
    bottom.append(
      node("span", "", `下次检查 ${time(p.nextCheckAt)}`),
      button("管理", () => detail(p.id)),
    );
    c.append(bottom);
    target.append(c);
  }
  if (!state.projects.length)
    empty(
      target,
      "把第一个项目接进来",
      "选择核心工作区，让负责人开始通过飞书与你沟通。",
    );
}
function renderOnboarding() {
  const target = $("#onboardings");
  target.replaceChildren();
  for (const o of state.onboardings ?? []) {
    const c = node("div", "card onboarding");
    c.append(
      node("h3", "", o.name),
      node(
        "p",
        "muted",
        o.status === "authorizing" && !o.url
          ? "准备授权链接"
          : (statuses[o.status] ?? o.status),
      ),
    );
    if (o.error) c.append(node("p", "error-text", o.error));
    c.append(
      node(
        "p",
        "footnote",
        o.readiness?.summary ?? "资源创建记录；收发试运行尚未验证。",
      ),
    );
    c.append(
      node(
        "p",
        "footnote",
        `待验证：${(o.readiness?.unverified ?? ["平台发布与审批", "owner 收件", "模型可用性", "宿主与 Agent 信任"]).join("、")}。`,
      ),
    );
    if (o.resourceSummary?.appId)
      c.append(
        node(
          "p",
          "footnote",
          `已创建应用 ${o.resourceSummary.appId}。` +
            (o.resourceSummary.credentialStatus === "saved"
              ? "凭证已安全保存。"
              : o.resourceSummary.credentialStatus === "saving"
                ? ""
                : "凭证保存未确认，请核对原应用。"),
        ),
      );
    if (o.resourceReviewNeeded)
      c.append(
        node(
          "p",
          "footnote",
          "已有资源需核对；本流程不会自动重新创建应用或会话。",
        ),
      );
    if (o.authorizationExpiresAt && o.status === "authorizing")
      c.append(
        node(
          "p",
          "footnote",
          Date.now() < o.authorizationExpiresAt
            ? `请在 ${time(o.authorizationExpiresAt)} 前完成飞书授权。`
            : "本次授权链接已过期，正在结束等待。",
        ),
      );
    if (
      o.url &&
      o.status === "authorizing" &&
      (!o.authorizationExpiresAt || Date.now() < o.authorizationExpiresAt)
    ) {
      const a = node("a", "", "在飞书中授权创建负责人 ↗");
      a.href = o.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.onclick = (e) => {
        if (window.orca?.shell) {
          e.preventDefault();
          run(() => window.orca.shell.openExternal(o.url));
        }
      };
      c.append(a);
    }
    if (["authorizing", "creating"].includes(o.status))
      c.append(
        button("取消", async () => {
          await request("cancel-registration", { id: o.id });
          await refresh();
        }),
      );
    target.append(c);
  }
}
function renderDecisions() {
  const target = $("#decisions");
  target.replaceChildren();
  for (const d of [...state.decisions].reverse()) {
    const p = state.projects.find((p) => p.id === d.projectId);
    const status =
      d.status === "pending" && d.expiresAt <= Date.now()
        ? "expired"
        : d.status;
    const c = node("article", "card");
    const top = node("div", "card-top");
    top.append(
      node("h3", "", d.title),
      node("span", "badge " + status, statuses[status]),
    );
    c.append(
      top,
      node("p", "muted", p?.name ?? "项目"),
      node("p", "card-content", d.context),
    );
    if (d.recommendation)
      c.append(node("p", "muted", "负责人建议：" + d.recommendation));
    c.append(
      node(
        "p",
        "footnote",
        d.choice ? `已选择 ${d.choice}` : `有效至 ${time(d.expiresAt)}`,
      ),
    );
    target.append(c);
  }
  if (!state.decisions.length)
    empty(
      target,
      "目前没有待决策事项",
      "负责人需要你的判断时，会发送带背景和建议的卡片。",
    );
}
function renderHistory() {
  const filter = $("#history-project");
  const selected = filter.value;
  filter.replaceChildren(new Option("全部项目", ""));
  for (const p of state.projects) filter.add(new Option(p.name, p.id));
  filter.value = selected;
  const deliveries = $("#deliveries");
  deliveries.replaceChildren();
  for (const d of state.deliveries.filter(
    (d) =>
      ["uncertain", "blocked"].includes(d.status) &&
      (!selected || d.projectId === selected),
  )) {
    const c = node("div", "card");
    c.append(
      node(
        "strong",
        "",
        `${state.projects.find((p) => p.id === d.projectId)?.name ?? ""} · ${statuses[d.status]}`,
      ),
      node("p", "error-text", d.error ?? "请在桌面核对这条输入是否已执行。"),
      node("p", "footnote", `类型：${d.kind} · ${time(d.createdAt)}`),
    );
    if (Number.isFinite(d.reportDueAt)) {
      c.append(
        node(
          "p",
          "footnote",
          d.reportFaultAcknowledgedAt === undefined
            ? "请在原项目卡片核对汇报唤醒。"
            : "已核对。原唤醒结果仍按记录保存。",
        ),
      );
    } else {
      c.append(
        button("已核对，不重发", async () => {
          await request("acknowledge", { id: d.id });
          await refresh();
        }),
      );
    }
    deliveries.append(c);
  }
  const target = $("#history");
  target.replaceChildren();
  if (state.panel)
    target.append(
      node(
        "p",
        "footnote",
        `面板仅展示最近记录与文字预览（已载入 ${state.panel.shown.messages} / ${state.panel.counts.messages} 条消息）。完整历史仍保留，可通过项目 CLI history 查询。${state.panel.limited ? "部分记录或文字已在此视图省略。" : ""}`,
      ),
    );
  for (const m of [...state.messages]
    .reverse()
    .filter((m) => !selected || m.projectId === selected)
    .slice(0, 100)) {
    const e = node("article", "message " + m.direction);
    const meta = node("div", "meta");
    meta.append(
      node(
        "span",
        "",
        `${state.projects.find((p) => p.id === m.projectId)?.name ?? "项目"} · ${m.direction === "inbound" ? "你" : "负责人"} · ${statuses[m.status] ?? m.status}`,
      ),
      node("span", "", time(m.createdAt)),
    );
    e.append(meta, node("p", "", m.text));
    target.append(e);
  }
  if (!target.children.length)
    empty(
      target,
      "沟通从这里开始",
      "消息、决策和文档评论会独立保存，不被执行日志淹没。",
    );
}
function workerWatchStatus(watch) {
  const status = {
    original_task_completed: "已确认原任务成功结算",
    original_task_failed: "已确认原任务以失败结算",
    provider_response_failed: "原回合报错，请核对原聊天",
    settlement_unverified: "结算尚未核实",
    worker_exited: "宿主报告会话已退出，原任务结算尚未核实",
    liveness_unverified: "原会话活跃状态不明",
    previous_failure_unresolved: "历史故障尚未核实结算",
    no_failure_observed: "未观察到提供方错误",
    identity_unverified: "无法核对原任务身份",
    observation_unavailable: "暂时无法读取宿主记录",
    paused: "项目已暂停检查",
  }[watch.status];
  const progress = {
    waiting_for_human: "等待人工处理原聊天",
    working: "宿主报告执行中",
    waiting: "宿主报告等待中",
    idle: "宿主报告空闲，任务进展不明",
    unverified: "任务进展不明",
  }[watch.progress];
  const details = [
    status,
    watch.status !== "paused" && progress,
    watch.noticeCount > 0 && `已记录 ${watch.noticeCount} 次回合告警`,
    watch.noticeLimit && "告警记录已满",
    watch.windowFull && "邮箱仅显示最近记录",
    watch.notifyOwner && (watch.delivery.queued + watch.delivery.sending > 0) &&
      `飞书待发送 ${watch.delivery.queued + watch.delivery.sending}`,
    watch.notifyOwner && watch.delivery.sent > 0 && `飞书已发送 ${watch.delivery.sent}`,
    watch.notifyOwner && watch.delivery.uncertain > 0 &&
      `飞书送达结果不明 ${watch.delivery.uncertain}`,
    watch.notifyOwner && watch.delivery.cancelled > 0 && `飞书已取消 ${watch.delivery.cancelled}`,
  ].filter(Boolean);
  const alert = [
    "provider_response_failed",
    "previous_failure_unresolved",
  ].includes(watch.status) || watch.delivery?.uncertain > 0;
  return node(
    "p",
    alert ? "error-text" : "footnote",
    `子 Agent 原任务 ${watch.dispatchId} · ${details.join(" · ")}`,
  );
}

async function detail(id) {
  const p = state.projects.find((p) => p.id === id);
  $("#detail-title").textContent = p.name;
  const body = $("#detail-body");
  body.replaceChildren();
  body.append(node("p", "muted", p.workspacePath));
  body.append(
    node(
      "p",
      "footnote",
      `飞书默认对象：${p.targets?.find((t) => t.id === p.defaultTarget)?.label ?? "核心负责人"}。在飞书发送 /sessions 选择会话，/owner 返回负责人；/clear 清空当前对象的上下文。`,
    ),
  );
  body.append(
    node(
      "p",
      "footnote",
      p.harness === "claude"
        ? "通过项目通讯工具收发消息；原生问题自动同步暂未接入。"
        : p.nativeError
          ? `问题与回复同步：${p.nativeError}`
          : p.nativeStatus === "connected"
            ? "问题与回复同步已连接。"
            : "问题与回复同步等待检查。",
    ),
  );
  if (p.nativeError)
    body.append(
      button("重试问题与回复同步", async () => {
        await request("sync-native", {});
        await refresh();
        $("#detail-dialog").close();
      }),
    );
  if (p.workerWatch) body.append(workerWatchStatus(p.workerWatch));
  if (
    p.status === "active" && p.workerWatch && !p.workerWatch.notifyOwner &&
    !["original_task_completed", "original_task_failed"].includes(p.workerWatch.status)
  )
    body.append(button("向项目负责人发送后续飞书告警", async () => {
      await request("watch-worker", {
        projectId: id, dispatchId: p.workerWatch.dispatchId, notifyOwner: true,
      });
      await refresh();
      $("#detail-dialog").close();
    }));
  if (
    p.status === "active" &&
    (!p.workerWatch ||
      ["original_task_completed", "original_task_failed"].includes(
        p.workerWatch.status,
      ))
  ) {
    const watchForm = node("form");
    const label = node("label", "", "子 Agent 原任务 dispatch ID");
    const dispatch = node("input");
    dispatch.required = true;
    dispatch.placeholder = "ctx_…";
    dispatch.maxLength = 104;
    label.append(dispatch);
    const notifyLabel = node("label", "worker-watch-notify");
    const notify = node("input");
    notify.type = "checkbox";
    notifyLabel.append(notify, "向项目负责人发送飞书告警");
    const submit = node("button", "secondary", "跟进原任务");
    submit.type = "submit";
    watchForm.append(label, notifyLabel, submit);
    watchForm.onsubmit = (event) => {
      event.preventDefault();
      run(async () => {
        await request("watch-worker", {
          projectId: id,
          dispatchId: dispatch.value.trim(),
          notifyOwner: notify.checked,
        });
        await refresh();
        $("#detail-dialog").close();
      });
    };
    body.append(watchForm);
  }
  if (state.managedGroupProjects?.includes(id)) {
    let proposalId;
    const groupDetails = node("p", "footnote");
    groupDetails.setAttribute("role", "status");
    const approve = button("批准此群的独立设备认证", async () => {
      renderGroup(await request("approve-managed-group", { projectId: id, proposalId }));
    });
    const revoke = button("撤销此群授权", async () => {
      renderGroup(await request("revoke-managed-group", { projectId: id, proposalId }));
    });
    approve.hidden = revoke.hidden = true;
    function renderGroup(result) {
      proposalId = result.proposalId;
      approve.hidden = result.status !== "proposed";
      revoke.hidden = result.status !== "approved";
      const scope = result.scope;
      if (!scope) { groupDetails.textContent = "群聊授权不可用。"; return; }
      const summary = [
        `群 ${scope.chatId} · 飞书应用 ${scope.appId} · 机器人 ${scope.botOpenId} · 群发起人 ${scope.ownerId}`,
        scope.requireMention ? "入站需要 @ 机器人。" : "入站配置允许不带 @，由飞书应用的群消息权限决定。",
        `订阅账户标识摘要 ${scope.account.userIdSha256} · ChatGPT 工作区 ${scope.account.workspaceId} · 计划 ${scope.account.planType} · ${scope.account.backendOrigin}`,
        `群默认 Agent ${scope.mainAgentId}`,
        scope.agents.map((a) => `${a.agentId} · ${a.workspacePath}`).join("，"),
        result.status === "proposed" ? "等待范围确认。每个群会话一次设备登录，最多提交两轮。" :
          result.status === "revoked" ? "群授权已撤销。" : "群范围已批准。",
        ...result.agents.map((a) => `${a.agentId}：${a.authorized ? "账户已核对" : a.loginUsed ? "登录意图已记录" : "等待群输入"}`),
        ...result.challenges.map((c) => `${c.agentId} 请在 ${c.verificationUrl} 输入设备码 ${c.userCode}`),
      ];
      groupDetails.textContent = summary.join("\n");
      groupDetails.style.whiteSpace = "pre-wrap";
    }
    body.append(
      button("查看群聊授权范围与设备码", async () => {
        renderGroup(await request("managed-group-status", { projectId: id }));
      }),
      groupDetails, approve, revoke,
    );
  }
  if (state.ownerPilotInspection && p.status === "active") {
    const result = node("p", "footnote");
    result.setAttribute("role", "status");
    body.append(button("核对试运行批准", async () => {
      const check = await request("inspect-owner-pilot", { projectId: id });
      result.textContent = check.status === "matched"
        ? "两份负责人决定已核对。" +
          (check.ledger?.status === "observed"
            ? `账本记录：登录意图 ${check.ledger.loginIntents}，提交 ${check.ledger.submissions}，已接纳回执 ${check.ledger.acceptedReceipts}，终态回执 ${check.ledger.terminalReceipts}。` +
              (check.ledger.inputs ?? []).map((row) =>
                ` 输入 ${row.sourceKey} · 飞书回执 ${row.externalMessageId ?? "尚未确认"}`).join("；")
            : "当前无法从原账本确认已用额度。")
        : `试运行预检未通过（${check.reason}）。`;
      if (check.successor) {
        const s=check.successor;
        result.textContent += s.status==="observed"
          ? (s.independentTrial
              ? ` 独立试验 ${s.operationId} 已用登录 ${s.loginIntents}/1、模型提交 ${s.submissions}/2。原 R9 投递 ${s.predecessorDispatchId} 已接纳一次，终态未知，计入原额度。`
              : ` 后继试验 ${s.operationId}，前序投递 ${s.predecessorDispatchId}。累计登录意图 ${s.loginIntents}、模型提交 ${s.submissions}/2。`) +
            s.inputs.map(i=>` 输入 ${i.sourceKey} · 飞书回执 ${i.externalMessageId ?? "尚未确认"}`).join("；")
          : " 后继账本回执尚未核实。";
      }
    }), result);
    if (state.ownerPilotStartAvailable) body.append(button("启动隔离试运行", async () => {
      result.textContent = "正在核对原负责人身份、账户、工作区和项目私聊连接。";
      try {
        const outcome = await request("start-owner-pilot", { projectId: id });
        result.textContent = outcome.state === "enabled" ? "试运行已启动，请查看本轮输入前缀。"
          : `试运行状态：${outcome.state}。`;
      } catch (error) {
        if (error?.code === "timeout") {
          result.textContent = "启动结果尚未确认，请查看本轮输入或核对账本。";
          return;
        }
        result.textContent = error?.code === "owner_terminal_unavailable"
          ? "原负责人终端未连接或不可写，无法启动试运行。"
          : `试运行启动未确认（${error?.code ?? "请核对项目状态"}）。`;
      }
    }));
    const prefix = node("code");
    const copy = button("复制输入前缀", async () => {
      await navigator.clipboard.writeText(prefix.textContent + "\n");
      result.textContent = "已复制前缀和换行，请在项目私聊粘贴后写入正文。";
    });
    copy.hidden = true;
    const renewal = state.ownerIndependentRenewalProjectId === id;
    const independent = renewal || state.ownerIndependentProjectId === id;
    if (independent || state.ownerPilotSuccessorProjectId===id) body.append(button(renewal ? "准备一次额外登录授权" : independent ? "准备独立两轮试验" : "准备后继试验指令", async () => {
      prefix.textContent = "";
      copy.hidden = true;
      try {
        result.textContent = "正在核对发布状态、目标项目连接和前序回执。";
        const next = await request(independent ? "prepare-independent-owner-pilot" : "prepare-owner-pilot-successor", {projectId:id});
        if (renewal && !next.selection) throw Error("缺少本次选择");
        prefix.textContent = next.command;
        copy.hidden = !navigator.clipboard?.writeText;
        result.textContent = `前序投递 ${next.predecessorDispatchId} 已结清。请在 ${Math.ceil(next.expiresInMs/1000)} 秒内从原负责人私聊发送下方指令，换行写入新的第一轮正文。${renewal ? `请核对本次选择：${next.selection.email}（${next.selection.planType}），远端工作区 ${next.selection.workspaceName ?? "未提供名称"}（${next.selection.workspaceId}），服务 ${next.selection.backendOrigin}，范围码 ${next.selection.reference}。仅当这些信息正确时发送指令，授权此范围登录一次，沿用 gpt-6.1-sol、订阅计费和两次只读提交上限。` : independent ? "新试验至多登录一次、提交两次；第一轮收到送达回执后才开放第二轮。" : next.renewedLogin ? "此指令明确授权同账户同工作区再登录一次，沿用剩余两次模型提交。" : "此指令授权开立新试验；两次试验合计限一次登录、两次模型提交。"}`;
      } catch (error) {
        result.textContent = ownerPreparationError(error);
      }
    }));
    const stop = button("结束试运行", async () => {
      const ended = await request("end-owner-pilot-input", { projectId: id });
      prefix.textContent = "";
      copy.hidden = true;
      stop.hidden = true;
      result.textContent = ended.ownerConnected
        ? "试运行已结束，原负责人终端已连接。"
        : "试运行已结束，原负责人终端连接未确认。普通飞书回复可能受阻。";
    });
    stop.hidden = true;
    body.append(button("查看本轮输入或登录码", async () => {
      const input = await request("owner-pilot-input", { projectId: id });
      prefix.textContent = input.prefix ?? "";
      copy.hidden = !input.prefix || !navigator.clipboard?.writeText;
      stop.hidden = !input.canEnd && !["ready", "login", "owner_unavailable", "awaiting_receipt", "delivered"].includes(input.state);
      result.textContent = input.state === "ready"
        ? `请将下方前缀粘贴到项目私聊，换行写入第 ${input.round} 轮正文。`
        : input.state === "preparation_failed" ? ownerPreparationError({code:input.code}) : input.state === "selection_stopped" ? "本次确认的账户或远端工作区未能复验，试验已停止。旧指令已失效，请负责人先核对已占用额度，再安排新的选择授权。" : input.state === "selection_changed" ? "原账号选择已失效。请重新准备，在面板核对当前账户与远端工作区，再使用新的指令。" : input.state === "starting" ? "负责人启动核验仍在进行，请稍后查看本轮输入。"
        : input.state === "owner_unavailable" ? "原负责人终端未连接或不可写，可结束试运行。"
        : input.state === "connection_wait" ? "原飞书连接正在重新核验。请连接恢复后再次查看面板，无需重发输入。"
        : input.state === "authorization_ended" ? "原绑定或授权已失效，本轮设备码不可用。请勿重发原输入。"
        : input.state === "login_starting" ? "本轮输入已受理，正在等待原登录流程。请稍后查看面板，无需重发。"
        : input.state === "checking_trial" ? "正在核对原输入和试运行进程。请稍后查看面板，无需重发。"
        : input.state === "checking_stop" ? "正在核对原试运行的停止回执。请勿重发或重新登录。"
        : input.state === "login_expired" ? "原本地登录期限已到，设备码已隐藏。请勿重发原输入。"
        : input.state === "login_expired_stopped" ? "本地授权期限已到，原登录已结束。请勿重发原输入。"
        : input.state === "trial_stopped" ? "原试运行进程已停止。请在账本中核对本轮结果，无需重发。"
        : input.state === "trial_processing" ? "原登录已完成，试运行正在处理。本轮无需继续输入设备码或重发。"
        : input.state === "login" ? ""
        : input.state === "startup_failed" ? (/^auth_login_start_http_|^auth_login_start_device_unavailable$/.test(input.code)
          ? "设备登录服务返回错误，没有可用的设备码。请负责人核对设备登录可用性；原输入已记录，请勿重发。"
          : input.code === "auth_login_start_rpc_rejected"
          ? "登录程序返回错误，没有可用的设备码。请负责人核对原程序的启动诊断；原输入已记录，请勿重发。"
          : "未取得可信设备码，远端签发结果未知。本次登录已占用，未提交模型；请勿重发。") + (input.additionalLoginSpent ? " 本次试验的额外登录授权也已用尽，请负责人核对账本。" : "")
        : input.state === "awaiting_receipt" ? "正在等待本轮飞书回执，可核对试运行账本。"
        : input.state === "delivered" ? "两轮飞书回执均已确认。"
        : "当前没有可选入输入的试运行会话。";
      if (input.state === "login") showOwnerLogin(result,input,id);
      if (input.ordinaryReplyTarget === "original-owner")
        result.append(" 普通飞书消息仍交给原负责人。原终端不可写时，其回复会受阻。");
    }), prefix, copy, stop);
  }
  const form = node("form");
  const profileLabel = node("label", "", "沟通节奏");
  const profile = node("select");
  profile.name = "profile";
  for (const [key, label] of Object.entries(profiles))
    profile.add(new Option(label, key));
  profile.value = p.profile;
  profileLabel.append(profile);
  form.append(profileLabel);
  const fields = {
    checkMs: "检查间隔（分钟）",
    reportMs: "汇报间隔（分钟）",
    remindMs: "催办间隔（分钟）",
  };
  const defaults = {
    focus: { checkMs: 900000, reportMs: 7200000, remindMs: 14400000 },
    standard: { checkMs: 3600000, reportMs: 28800000, remindMs: 86400000 },
    routine: { checkMs: 21600000, reportMs: 604800000, remindMs: 604800000 },
  };
  for (const [key, label] of Object.entries(fields)) {
    const l = node("label", "", label),
      i = node("input");
    i.type = "number";
    i.min = "5";
    i.max = "43200";
    i.name = key;
    i.value = (p.policy?.[key] ?? defaults[p.profile][key]) / 60000;
    l.append(i);
    form.append(l);
  }
  profile.onchange = () => {
    for (const key of Object.keys(fields))
      form.elements[key].value = defaults[profile.value][key] / 60000;
  };
  const gl = node("label", "", "允许交流的群 chat_id（每行一个）"),
    groups = node("textarea");
  groups.name = "groups";
  groups.value = p.allowedChatIds.join("\n");
  gl.append(groups);
  form.append(
    gl,
    node(
      "p",
      "footnote",
      "群内仅接收你的 @ 机器人消息。其他成员的消息不会成为执行指令。",
    ),
  );
  const save = node("button", "primary", "保存沟通约定");
  form.append(save);
  form.onsubmit = (e) => {
    e.preventDefault();
    run(async () => {
      const policy = Object.fromEntries(
        Object.keys(fields).map((k) => [
          k,
          Number(form.elements[k].value) * 60000,
        ]),
      );
      await request("policy", {
        id,
        profile: profile.value,
        policy,
        allowedChatIds: groups.value
          .split("\n")
          .map((x) => x.trim())
          .filter(Boolean),
        snoozedUntil: p.snoozedUntil ?? null,
      });
      await refresh();
      $("#detail-dialog").close();
    });
  };
  body.append(form);
  const actions = node("div", "actions");
  actions.append(
    button(p.status === "active" ? "暂停项目" : "恢复项目", async () => {
      await request("status", {
        id,
        status: p.status === "active" ? "paused" : "active",
      });
      await refresh();
      $("#detail-dialog").close();
    }),
    button("暂缓联系 24 小时", async () => {
      await request("policy", {
        id,
        profile: p.profile,
        policy: p.policy ?? {},
        allowedChatIds: p.allowedChatIds,
        snoozedUntil: Date.now() + 86400000,
      });
      await refresh();
      $("#detail-dialog").close();
    }),
    button("归档", async () => {
      await request("status", { id, status: "archived" });
      await refresh();
      $("#detail-dialog").close();
    }),
    button("重新连接与初始化", async () => {
      await request("reconnect", { id });
      await refresh();
      $("#detail-dialog").close();
    }),
  );
  body.append(actions);
  const rlabel = node("label", "", "更换负责人会话"),
    select = node("select");
  rlabel.append(select);
  body.append(
    rlabel,
    button("绑定此会话", async () => {
      await request("rebind", { id, terminalHandle: select.value });
      await refresh();
      $("#detail-dialog").close();
    }),
  );
  $("#detail-dialog").showModal();
  const terminals = await request("terminals", p);
  for (const t of terminals.filter(
    (t) =>
      t.agentIdentity === (p.harness ?? "codex") &&
      t.worktreeId === p.worktreeId,
  ))
    select.add(new Option(t.title ?? t.handle, t.handle));
  select.value = p.terminalHandle;
}
async function loadTerminals() {
  const w = workspaces.find((w) => w.id === $("#workspace").value);
  const select = $("#terminal");
  select.replaceChildren(new Option("选择负责人", ""));
  if (!w) return;
  const terminals = await request("terminals", {
    worktreeId: w.id,
    workspacePath: w.path,
  });
  // Ignore a response if the user chose another workspace while it loaded.
  if ($("#workspace").value !== w.id) return;
  for (const t of terminals.filter(
    (t) => Object.hasOwn(harnesses, t.agentIdentity) && t.worktreeId === w.id,
  )) {
    const option = new Option(
      `${t.title ?? t.handle} · ${harnesses[t.agentIdentity]}`,
      t.handle,
    );
    option.dataset.harness = t.agentIdentity;
    select.add(option);
  }
  if (select.options.length === 2) select.selectedIndex = 1;
}
$("#add-project").onclick = () =>
  run(async () => {
    const form = $("#project-form");
    form.reset();
    $("#existing-fields").hidden = false;
    $("#brief-field").hidden = true;
    $("#manual").hidden = false;
    $("#project-dialog").showModal();
    workspaces = await request("workspaces");
    $("#workspace").replaceChildren(new Option("选择核心工作区", ""));
    for (const w of workspaces)
      $("#workspace").add(
        new Option(`${w.displayName ?? w.branch ?? "项目"} · ${w.path}`, w.id),
      );
  });
$("#workspace").onchange = () => run(loadTerminals);
$("#project-form").elements.mode.onchange = (e) => {
  $("#existing-fields").hidden = e.target.value === "new";
  $("#brief-field").hidden = e.target.value !== "new";
  $("#manual").hidden = e.target.value === "new";
};
$("#project-form").onsubmit = (e) => {
  e.preventDefault();
  run(async () => {
    const form = e.target;
    const data = new FormData(form);
    const input = {
      name: data.get("name"),
      profile: data.get("profile"),
      brief: data.get("brief") || "继续推进已有项目。",
    };
    if (data.get("mode") === "existing") {
      const w = workspaces.find((w) => w.id === data.get("workspace"));
      const harness = $("#terminal").selectedOptions[0]?.dataset.harness;
      if (!w || !data.get("terminal") || !Object.hasOwn(harnesses, harness))
        throw new Error("请选择工作区和 Codex 或 Claude Code 负责人会话。");
      Object.assign(input, {
        workspacePath: w.path,
        worktreeId: w.id,
        terminalHandle: data.get("terminal"),
        harness,
      });
    }
    $("#submit-project").disabled = true;
    try {
      if (data.get("appId") && data.get("mode") === "existing") {
        await request("bind", {
          ...input,
          appId: data.get("appId"),
          appSecret: data.get("appSecret"),
          ownerId: data.get("ownerId"),
        });
      } else await request("register", input);
      form.reset();
      $("#project-dialog").close();
      await refresh();
    } finally {
      $("#submit-project").disabled = false;
    }
  });
};
$("#settings-form").onsubmit = (e) => {
  e.preventDefault();
  run(async () => {
    const d = new FormData(e.target);
    await request("settings", {
      timezone: d.get("timezone"),
      quietStart: Number(d.get("quietStart")),
      quietEnd: Number(d.get("quietEnd")),
      dailyBudget: Number(d.get("dailyBudget")),
    });
    notice("偏好已保存。");
  });
};
$("#detail-dialog").addEventListener("close", () => $("#detail-body").replaceChildren());
for (const b of document.querySelectorAll("[data-close]"))
  b.onclick = () => document.getElementById(b.dataset.close).close();
for (const b of document.querySelectorAll(".tab"))
  b.onclick = () => {
    for (const tab of document.querySelectorAll(".tab"))
      tab.classList.toggle("selected", tab === b);
    for (const view of document.querySelectorAll(".view"))
      view.hidden = view.id !== b.dataset.view + "-view";
  };
$("#history-project").onchange = renderHistory;
$("#refresh").onclick = () => run(refresh);
window.orca?.plugin?.on?.("changed", () => run(refresh));
setInterval(() => run(refresh), 15000);
run(refresh);
