import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store, createProject } from "../src/core.mjs";
import { activatePlugin } from "../src/main.mjs";
import { Runtime } from "../src/runtime.mjs";
import { createAuthorityTracker } from "../src/authority-tracker.mjs";
import { createProjectWorkerWatch } from "../src/project-worker-watch.mjs";
import {
  collectProgressEvidence,
  progressSweepNeeded,
  progressSummaryText,
  settleProgressHistory,
} from "../src/project-progress.mjs";

// 脱敏夹具：全部 ID/路径/凭据都是测试值，不含真实站点信息。
async function fixture(t, { progress = true, projects = 1, table = {} } = {}) {
  const dirs = [];
  const mk = async () => {
    const dir = await mkdtemp(join(tmpdir(), "cingcing-progress-"));
    execFileSync("git", ["init", "--quiet", dir]);
    dirs.push(dir);
    return dir;
  };
  const dir1 = await mk();
  const dir2 = projects > 1 ? await mk() : null;
  t.after(() =>
    Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))),
  );
  const store = new Store(join(dir1, "state.json"));
  await store.load();
  const secrets = new Map();
  const sent = [];
  const prompts = [];
  const transport = {
    connect: async () => {},
    close: async () => {},
    sendText: async (data) => {
      sent.push(data);
      return { messageId: "om-" + sent.length };
    },
    sendCard: async (data) => {
      sent.push(data);
      return { messageId: "om-" + sent.length, chatId: "oc-dm-owner" };
    },
    updateCard: async () => {},
  };
  let now = Date.UTC(2026, 10, 30, 4);
  const adapter = host(table);
  const runtime = new Runtime({
    store,
    secrets: {
      get: async (k) => secrets.get(k),
      set: async (k, v) => secrets.set(k, v),
    },
    orca: {
      send: async (p, text) => {
        prompts.push({ p, text });
        return { status: "input_accepted" };
      },
      call: (args, cwd, signal) => adapter.call(args, cwd, signal),
    },
    connectionFactory: () => transport,
    clock: () => now,
    cliPath: "/app/cli.mjs",
    progress,
  });
  runtime.endpoint = "http://127.0.0.1:12345";
  await runtime.bind({
    id: "p1",
    name: "项目一",
    workspacePath: dir1,
    worktreeId: "r::" + dir1,
    terminalHandle: "term1",
    harness: "codex",
    appId: "cli_1",
    appSecret: "secret",
    ownerId: "ou_owner",
    profile: "standard",
  });
  const bindings = { p1: "r::" + dir1 };
  if (dir2) {
    await runtime.bind({
      id: "p2",
      name: "项目二",
      workspacePath: dir2,
      worktreeId: "r::" + dir2,
      terminalHandle: "term2",
      harness: "codex",
      appId: "cli_2",
      appSecret: "secret2",
      ownerId: "ou_owner2",
      profile: "standard",
    });
    bindings.p2 = "r::" + dir2;
  }
  sent.length = 0;
  prompts.length = 0;
  return {
    runtime,
    store,
    dir1,
    dir2,
    bindings,
    sent,
    prompts,
    adapter,
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
  };
}

const session = "progress-session";
const handle = "structworker_progress";
const settledShow = ({
  id,
  workspaceId,
  status = "completed",
  outcome = "succeeded",
  liveness = "live",
  activity = "working",
}) => ({
  dispatch: {
    id,
    runId: "run_" + id.slice(4),
    taskId: "task_" + id.slice(4),
    status,
    assigneeHandle: handle + "_" + id.slice(4, 8),
    assigneePaneKey:
      "structured-agent-session-" + session + id.slice(4, 8) + ":leaf",
    processIncarnation: "structured:" + session + id.slice(4, 8),
  },
  projection: {
    host: { kind: "local", id: "local" },
    dispatchId: id,
    runId: "run_" + id.slice(4),
    taskId: "task_" + id.slice(4),
    workspace: { id: workspaceId },
    stage: { detail: status === "completed" || status === "failed" ? "settled" : "input_accepted", activity },
    ...(status === "completed" || status === "failed"
      ? { outcome }
      : {}),
    liveness: { verdict: liveness },
  },
  worker: { dispatchId: id, worktreeId: workspaceId },
});

const doneReceipt = (
  show,
  { outcome = "succeeded", id = "msg_done_" + show.dispatch.id.slice(4, 8), sequence = 3100 } = {},
) => ({
  id,
  type: "worker_done",
  sequence,
  run_id: show.dispatch.runId,
  from_handle: show.dispatch.assigneeHandle,
  to_handle: "run:" + show.dispatch.runId,
  sender_pane_key: show.dispatch.assigneePaneKey,
  payload: JSON.stringify({
    dispatchId: show.dispatch.id,
    taskId: show.dispatch.taskId,
    outcome,
  }),
});

// 受支持接口的固定词表：诊断只允许这几条只读命令出现。
const allowedCall = (args) => {
  if (args[0] === "orchestration" && args[1] === "worker-show") return true;
  if (args[0] === "orchestration" && args[1] === "inbox") return true;
  if (args[0] === "orchestration" && args[1] === "task-list") return true;
  if (args[0] === "worktree" && args[1] === "ps") return true;
  if (args[0] === "worktree" && args[1] === "show") return true;
  return false;
};

function host(table) {
  const calls = [];
  return {
    calls,
    async call(args, cwd, signal) {
      calls.push(args);
      if (!allowedCall(args))
        throw Error("unexpected host call: " + args.join(" "));
      if (args[1] === "worker-show") {
        const view = table.shows?.[args[3]];
        if (!view) throw Error("worker identity unavailable");
        return view;
      }
      if (args[1] === "inbox")
        return table.inbox?.[args[3].replace(/^run:/, "")] ?? { messages: [] };
      if (args[1] === "task-list") {
        if (!table.tasks) throw Error("task list unavailable");
        return table.tasks;
      }
      if (args[1] === "ps") {
        if (!table.ps) throw Error("worker observation unavailable");
        return table.ps;
      }
      if (args[1] === "show") {
        const row = table.show?.[args[3].replace(/^id:/, "")];
        if (!row) throw Error("worker identity unavailable");
        return { worktree: row };
      }
      throw Error("unexpected host call");
    },
  };
}

const psPage = ({ root = null, child = null, decoy = null, truncated = false, total = 1 }) => ({
  worktrees: [root, ...(child ? [child] : []), ...(decoy ? [decoy] : [])].filter(
    Boolean,
  ),
  truncated,
  totalCount: total,
});

const rootRow = (worktreeId, agents = []) => ({
  worktreeId,
  hostId: "local",
  parentWorktreeId: null,
  childWorktreeIds: [],
  terminalVerdict: "live",
  agents,
});

async function watchFixture(t, f, table, { progress = true } = {}) {
  const authority = createAuthorityTracker(f.store);
  const watch = createProjectWorkerWatch({
    store: f.store,
    authority,
    adapter: f.adapter,
    onChange: () => {},
    pinTarget: (project) => ({
      id: "owner",
      label: "核心负责人",
      workspacePath: project.workspacePath,
      worktreeId: project.worktreeId,
      terminalHandle: project.terminalHandle,
      harness: project.harness,
    }),
    sendNotices: async () => {},
    progress,
  });
  t.after(() => watch.stop());
  return watch;
}

const incoming = async (f, text, { id = "p1", actorId = "ou_owner" } = {}) =>
  f.runtime.incoming(id, {
    eventId: "ev-" + Math.random().toString(36).slice(2),
    messageId: "omsg-" + Math.random().toString(36).slice(2),
    actorId,
    chatType: "p2p",
    chatId: "dm-" + id,
    text,
  });

const flush = async (f) => {
  await f.runtime.flushMessagesNow();
  await f.runtime.flushMessagesNow();
};

const lastReply = (f) => f.sent.at(-1)?.text ?? "";

const runKey = (id) => "run_" + id.slice(4);

test("闭环：已核实结算且无待交付 → 自动收尾历史行，零消息，重复 tick 与重启幂等", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { table });
  const show = settledShow({ id: "ctx_aaa1", workspaceId: f.bindings.p1 });
  table.shows.ctx_aaa1 = show;
  table.inbox[runKey("ctx_aaa1")] = { messages: [doneReceipt(show)] };
  table.ps = psPage({ root: rootRow(f.bindings.p1) });
  const watch = await watchFixture(t, f, table);
  const saved = await watch.register({ projectId: "p1", dispatchId: "ctx_aaa1" });
  assert.equal(saved.status, "original_task_completed");
  // register 的同一事务已写历史行：零主动消息。
  let state = f.store.snapshot();
  assert.equal(state.progressHistory?.length, 1);
  assert.equal(state.progressHistory[0].dispatchId, "ctx_aaa1");
  assert.equal(state.progressHistory[0].projectId, "p1");
  assert.equal(state.progressHistory[0].completionMessageId, "msg_done_aaa1");
  assert.equal(f.sent.length, 0);
  // 重复 tick 幂等：仍是一行，零消息。
  await watch.tick();
  await watch.tick();
  assert.equal(f.store.snapshot().progressHistory.length, 1);
  assert.equal(f.sent.length, 0);
  // 重启（新工厂同一 store）后 tick 兜底也不重复、不补发。
  const watch2 = await watchFixture(t, f, table);
  await watch2.tick();
  assert.equal(f.store.snapshot().progressHistory.length, 1);
  assert.equal(f.sent.length, 0);
});

test("兜底扫描：先行完结的历史行由 tick 补写；待交付守卫由纯函数把守", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { table });
  table.ps = psPage({ root: rootRow(f.bindings.p1) });
  // 直接种入一个「旧版本已完成、尚无历史行」的 watch 行。
  await f.store.transact((s) => {
    s.workerWatches ??= [];
    s.workerWatches.push({
      projectId: "p1",
      dispatchId: "ctx_bbb2",
      binding: "0".repeat(64),
      cursor: "a".repeat(64),
      failureSequence: 0,
      status: "original_task_completed",
      progress: "completed",
      completionMessageId: "msg_done_bbb2",
      noticeLimit: false,
      windowFull: false,
    });
  });
  const watch = await watchFixture(t, f, table);
  await watch.tick();
  const rows = f.store.snapshot().progressHistory;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dispatchId, "ctx_bbb2");
  assert.equal(rows[0].completionMessageId, "msg_done_bbb2");
  assert.equal(f.sent.length, 0);
  // 再 tick 不重复。
  await watch.tick();
  assert.equal(f.store.snapshot().progressHistory.length, 1);
  // 待交付守卫（纯函数）：queued/sending 阻止收尾，其余放行。
  const base = {
    workerWatches: [
      {
        projectId: "p1",
        dispatchId: "ctx_bbb2",
        status: "original_task_completed",
      },
    ],
    progressHistory: [],
    messages: [],
  };
  assert.equal(progressSweepNeeded(base), true);
  assert.equal(
    progressSweepNeeded({
      ...base,
      progressHistory: [{ dispatchId: "ctx_bbb2" }],
    }),
    true,
    "已完结但尚未退役的登记仍需收尾扫描",
  );
  assert.equal(
    progressSweepNeeded({
      ...base,
      messages: [
        { kind: "worker-fault-notice", workerDispatchId: "ctx_bbb2", status: "queued" },
      ],
    }),
    false,
  );
  assert.equal(
    progressSweepNeeded({
      ...base,
      messages: [
        { kind: "worker-fault-notice", workerDispatchId: "ctx_bbb2", status: "sending" },
      ],
    }),
    false,
  );
  assert.equal(
    progressSweepNeeded({
      ...base,
      messages: [
        { kind: "worker-fault-notice", workerDispatchId: "ctx_bbb2", status: "sent" },
      ],
    }),
    true,
  );
  assert.equal(
    progressSweepNeeded({
      ...base,
      workerWatches: [
        { projectId: "p1", dispatchId: "ctx_bbb2", status: "no_failure_observed" },
      ],
    }),
    false,
  );
});

test("R2：结算退役活动登记并保留历史凭据；已有 256 条完结证据时第 257 个登记成功", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { table });
  table.ps = psPage({ root: rootRow(f.bindings.p1) });
  await f.store.transact((s) => {
    s.workerWatches = Array.from({ length: 256 }, (_, i) => {
      const dispatchId = `ctx_legacy${String(i).padStart(3, "0")}`;
      return {
        projectId: "p1",
        dispatchId,
        binding: "0".repeat(64),
        cursor: "a".repeat(64),
        failureSequence: 0,
        status: "original_task_completed",
        progress: "completed",
        completionMessageId: `msg_legacy${String(i).padStart(3, "0")}`,
        noticeLimit: false,
        windowFull: false,
      };
    });
  });
  table.shows.ctx_new257 = settledShow({
    id: "ctx_new257",
    workspaceId: f.bindings.p1,
    status: "running",
  });
  const watch = await watchFixture(t, f, table);
  const saved = await watch.register({
    projectId: "p1",
    dispatchId: "ctx_new257",
  });
  assert.equal(saved.status, "no_failure_observed");
  const state = f.store.snapshot();
  assert.deepEqual(
    state.workerWatches.map((row) => row.dispatchId),
    ["ctx_new257"],
    "完结登记已退役，活动容量只留给未完成项",
  );
  assert.equal(state.progressHistory.length, 256);
  assert.equal(state.progressHistory[0].dispatchId, "ctx_legacy000");
  assert.equal(
    state.progressHistory[0].completionMessageId,
    "msg_legacy000",
  );
});

test("R2：历史容量有界，新增收尾只淘汰最旧行并保留最新凭据", () => {
  const state = {
    progressHistory: Array.from({ length: 1024 }, (_, i) => ({
      projectId: "p1",
      dispatchId: `ctx_old${String(i).padStart(4, "0")}`,
      status: "original_task_completed",
      endedAt: i + 1,
      completionMessageId: `msg_old${String(i).padStart(4, "0")}`,
    })),
    workerWatches: [
      {
        projectId: "p1",
        dispatchId: "ctx_newest",
        status: "original_task_failed",
        completionMessageId: "msg_newest",
      },
    ],
    messages: [],
  };
  assert.equal(settleProgressHistory(state, 9999), true);
  assert.equal(state.progressHistory.length, 1024);
  assert.equal(state.progressHistory[0].dispatchId, "ctx_old0001");
  assert.equal(state.progressHistory.at(-1).dispatchId, "ctx_newest");
  assert.equal(
    state.progressHistory.at(-1).completionMessageId,
    "msg_newest",
  );
  assert.equal(state.workerWatches.length, 0);
});

test("例行结算零上报；故障升级走既有链恰一次，核实结算后取消并收尾", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { table });
  const ok = settledShow({ id: "ctx_ok1", workspaceId: f.bindings.p1 });
  table.shows.ctx_ok1 = ok;
  table.inbox[runKey("ctx_ok1")] = { messages: [doneReceipt(ok)] };
  // 故障样本：运行中 + 提供方报错升级（未结算）。
  const bad = settledShow({ id: "ctx_bad1", workspaceId: f.bindings.p1, status: "running" });
  table.shows.ctx_bad1 = bad;
  table.inbox[runKey("ctx_bad1")] = {
    messages: [
      {
        id: "msg_chaterr_" + "b1bad1",
        type: "escalation",
        sequence: 3099,
        run_id: bad.dispatch.runId,
        from_handle: bad.dispatch.assigneeHandle,
        to_handle: "run:" + bad.dispatch.runId,
        sender_pane_key: null,
        payload: JSON.stringify({
          dispatchId: "ctx_bad1",
          taskId: bad.dispatch.taskId,
          handle: bad.dispatch.assigneeHandle,
          sessionId: bad.dispatch.processIncarnation.slice("structured:".length),
          turnOutcome: "failure",
          failureKind: "providerResponseFailed",
          requestId: "req-1",
        }),
      },
    ],
  };
  table.ps = psPage({ root: rootRow(f.bindings.p1) });
  const watch = await watchFixture(t, f, table);
  await watch.register({ projectId: "p1", dispatchId: "ctx_ok1", notifyOwner: true });
  assert.equal(f.sent.length, 0, "干净结算不发任何消息");
  await watch.register({ projectId: "p1", dispatchId: "ctx_bad1", notifyOwner: true });
  let notices = f.store
    .snapshot()
    .messages.filter((m) => m.kind === "worker-fault-notice");
  assert.equal(
    notices.filter((m) => m.workerDispatchId === "ctx_bad1").length,
    1,
    "故障升级恰好一次",
  );
  let rows = f.store.snapshot().progressHistory;
  assert.deepEqual(rows.map((r) => r.dispatchId), ["ctx_ok1"], "未结算项不收尾");
  // 原任务随后核实结算（失败）→ 同一事务：queued 通知取消 + 历史行写入。
  table.shows.ctx_bad1 = settledShow({
    id: "ctx_bad1",
    workspaceId: f.bindings.p1,
    status: "failed",
    outcome: "failed",
  });
  table.inbox[runKey("ctx_bad1")].messages.push({
    id: "msg_fail_bad1",
    type: "worker_done",
    sequence: 3101,
    run_id: bad.dispatch.runId,
    from_handle: table.shows.ctx_bad1.dispatch.assigneeHandle,
    to_handle: "run:" + bad.dispatch.runId,
    sender_pane_key: table.shows.ctx_bad1.dispatch.assigneePaneKey,
    payload: JSON.stringify({
      dispatchId: "ctx_bad1",
      taskId: "task_bad1",
      outcome: "failed",
    }),
  });
  table.tasks = {
    runId: "run_bad1",
    tasks: [{ id: "task_bad1", run_id: "run_bad1", status: "failed" }],
  };
  await watch.tick();
  notices = f.store
    .snapshot()
    .messages.filter((m) => m.kind === "worker-fault-notice");
  assert.equal(
    notices.find((m) => m.workerDispatchId === "ctx_bad1").status,
    "cancelled",
    "已核实结算后待发通知取消",
  );
  rows = f.store.snapshot().progressHistory;
  assert.deepEqual(
    rows.map((r) => r.dispatchId).sort(),
    ["ctx_bad1", "ctx_ok1"],
    "失败结算也是已核实终态，可收尾",
  );
  assert.equal(f.sent.length, 0, "全程零主动消息");
});

test("「项目进度」：owner 私聊得到三面摘要；后台命令退出不可验证不计入执行中", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { table });
  const show = settledShow({ id: "ctx_aaa1", workspaceId: f.bindings.p1 });
  const running = settledShow({
    id: "ctx_run1",
    workspaceId: f.bindings.p1,
    status: "running",
  });
  table.shows.ctx_aaa1 = show;
  table.shows.ctx_run1 = running;
  table.inbox[runKey("ctx_aaa1")] = { messages: [doneReceipt(show)] };
  table.ps = psPage({
    root: rootRow(f.bindings.p1, [
      {
        state: "working",
        mainAgent: { state: "working" },
        subagentObservation: "live",
        activity: { status: "monitoring" },
        children: [
          {
            providerId: "bgcmd1",
            kind: "command",
            description: "Run probe in background",
            state: "unverifiable",
            observedAt: Date.UTC(2026, 10, 30, 3),
          },
          {
            providerId: "sub1",
            kind: "agent",
            description: "Explore",
            state: "working",
          },
        ],
      },
    ]),
  });
  const watch = await watchFixture(t, f, table);
  // 登记顺序受既有约束（每项目至多一个未完结 watch）：先登记立即结算项。
  await watch.register({ projectId: "p1", dispatchId: "ctx_aaa1" });
  await watch.register({ projectId: "p1", dispatchId: "ctx_run1" });
  await incoming(f, "项目进度");
  await flush(f);
  const text = lastReply(f);
  // 三面分列。
  assert.match(text, /【项目进度】项目一/);
  assert.match(text, /ctx_aaa1 · 已收尾/);
  assert.match(text, /已结算 · .*凭据 msg_done_aaa1/);
  assert.match(text, /派工理由未记录/);
  // 宿主命令：退出不可验证，且明确不列入执行中。
  assert.match(text, /Run probe in background · 退出不可验证（不计入执行中）/);
  // 宿主资源行。
  assert.match(text, /宿主资源：工作区 live/);
  // 未结算项如实显示，不因观察缺失断言退出。
  assert.match(text, /ctx_run1/);
  // 命令词表：只有只读调用，零新增 checkout（无 provision/worktree add/terminal send）。
  for (const args of f.adapter.calls) assert.ok(allowedCall(args), args.join(" "));
  assert.equal(f.prompts.length, 0, "进度命令不进 agent 通道");
});

test("取消回执 + 退出不可验证 → 照实显示「已收取消凭据」，不列为执行中（回放覆盖）", async (t) => {
  const table = { ps: null };
  const f = await fixture(t, { table });
  const project = { id: "p1", name: "项目一", worktreeId: "r::wt", workspacePath: "/tmp/x" };
  table.ps = psPage({
    root: rootRow("r::wt", [
      {
        state: "done",
        activity: { status: "monitoring" },
        children: [
          {
            providerId: "bg1",
            kind: "command",
            description: "Rerun probe",
            state: "unverifiable",
            observedAt: Date.UTC(2026, 10, 29, 18),
          },
        ],
      },
    ]),
  });
  const evidence = await collectProgressEvidence({
    adapter: f.adapter,
    project,
    watches: [],
    receipts: [{ projectId: "p1", providerId: "bg1", kind: "cancel" }],
  });
  const text = progressSummaryText({ project, evidence, now: f.now() });
  assert.match(text, /Rerun probe/);
  assert.match(text, /已收取消凭据，进程退出未验证（不计入执行中）/);
  // 没有可登记的追踪项，也没有把命令列进任何「执行中」清单。
  assert.doesNotMatch(text, /进行中（\d）/);
  assert.match(text, /进行中：无已登记原任务在追踪/);
  assert.match(text, /宿主观测 2026-11-29T18/);
});

test("邮箱窗口已满 → 明示「不据此断言未结算」，不宣判已结算", async (t) => {
  const table = {};
  const f = await fixture(t, { table });
  const project = { id: "p1", name: "项目一", worktreeId: "r::wt", workspacePath: "/tmp/x" };
  table.shows = {
    ctx_win1: settledShow({
      id: "ctx_win1",
      workspaceId: "r::wt",
      status: "running",
    }),
  };
  table.inbox = {
    run_win1: {
      messages: Array.from({ length: 500 }, (_, i) => ({
        id: "m" + i,
        type: "worker_done",
        sequence: i + 1,
        to_handle: "run:run_win1",
        sender_pane_key: table.shows.ctx_win1.dispatch.assigneePaneKey,
        payload: "{}",
      })),
    },
  };
  table.ps = psPage({ root: rootRow("r::wt") });
  const evidence = await collectProgressEvidence({
    adapter: f.adapter,
    project,
    watches: [
      {
        projectId: "p1",
        dispatchId: "ctx_win1",
        status: "no_failure_observed",
        progress: "working",
        completionMessageId: null,
        notifyOwner: false,
      },
    ],
  });
  assert.equal(evidence.items[0].windowFull, true);
  const text = progressSummaryText({ project, evidence, now: f.now() });
  assert.match(text, /不据此断言未结算/);
  assert.doesNotMatch(text, /已结算/);
});

test("双项目隔离：p1 摘要不含 p2 的原任务与 decoy 行；非 owner 不获得摘要", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { projects: 2, table });
  const p1show = settledShow({ id: "ctx_p1a", workspaceId: f.bindings.p1 });
  const p2show = settledShow({ id: "ctx_p2z", workspaceId: f.bindings.p2 });
  table.shows.ctx_p1a = p1show;
  table.shows.ctx_p2z = p2show;
  table.inbox[runKey("ctx_p1a")] = { messages: [doneReceipt(p1show)] };
  table.inbox[runKey("ctx_p2z")] = { messages: [doneReceipt(p2show)] };
  table.ps = psPage({
    // p1 根行声称 r::liar 是它的子树，但该行自报的父指针指向别的树：
    // 双向证明不一致 → 不属于本项目，其后台命令不得出现在 p1 摘要里。
    root: {
      ...rootRow(f.bindings.p1),
      childWorktreeIds: ["r::liar"],
    },
    child: rootRow("r::liar", [
      {
        state: "working",
        children: [
          {
            providerId: "liarbg",
            kind: "command",
            description: "liar",
            state: "unverifiable",
          },
        ],
      },
    ]),
    decoy: rootRow("r::other-project", [
      {
        state: "working",
        children: [
          {
            providerId: "decoybg",
            kind: "command",
            description: "decoy",
            state: "unverifiable",
          },
        ],
      },
    ]),
    total: 3,
  });
  const watch = await watchFixture(t, f, table);
  await watch.register({ projectId: "p1", dispatchId: "ctx_p1a" });
  // 同项目合法子树里的 worker：登记走 worktree show 父子核验，摘要须标注独立子树。
  table.shows.ctx_child1 = settledShow({
    id: "ctx_child1",
    workspaceId: "r::p1child",
  });
  table.show = {
    "r::p1child": {
      id: "r::p1child",
      parentWorktreeId: f.bindings.p1,
      hostId: "local",
    },
    [f.bindings.p1]: {
      id: f.bindings.p1,
      path: f.dir1,
      hostId: "local",
      childWorktreeIds: ["r::p1child"],
    },
  };
  await watch.register({ projectId: "p1", dispatchId: "ctx_child1" });
  await watch.register({ projectId: "p2", dispatchId: "ctx_p2z" });
  await incoming(f, "项目进度");
  await flush(f);
  const text = lastReply(f);
  assert.match(text, /ctx_p1a/);
  assert.match(text, /ctx_child1 · 独立子树（登记时已核父关系）/);
  assert.doesNotMatch(text, /ctx_child1 · 同树/);
  assert.doesNotMatch(text, /ctx_p2z/);
  // 摘要渲染后台命令用 description（缺省才回落 providerId）：按描述钉。
  assert.doesNotMatch(text, /· decoy ·/);
  assert.doesNotMatch(text, /· liar ·/);
  // 原始代码里 p1 树没有任何后台命令：出现该区段即子树过滤失守。
  assert.doesNotMatch(text, /后台命令/);
  assert.doesNotMatch(text, /other-project/);
  // p1 的折叠命令对 p2 的历史行无效。
  await incoming(f, "进度折叠 ctx_p2z");
  await flush(f);
  assert.match(lastReply(f), /没有可折叠/);
  // p2 的 owner 查 p2：只看到自己的。
  await incoming(f, "项目进度", { id: "p2", actorId: "ou_owner2" });
  await flush(f);
  const p2text = lastReply(f);
  assert.match(p2text, /ctx_p2z/);
  assert.doesNotMatch(p2text, /ctx_p1a/);
  // 陌生人在 p1 上发「项目进度」：无摘要（既有行为：未授权文本被吞，不投递）。
  const beforePrompts = f.prompts.length;
  const beforeSent = f.sent.length;
  await incoming(f, "项目进度", { actorId: "ou_stranger" });
  await flush(f);
  assert.equal(f.prompts.length, beforePrompts);
  assert.equal(f.sent.length, beforeSent);
});

test("折叠/恢复可逆：已收尾项可折叠、可恢复；未收尾与未登记拒绝", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { table });
  const show = settledShow({ id: "ctx_aaa1", workspaceId: f.bindings.p1 });
  const open = settledShow({
    id: "ctx_open1",
    workspaceId: f.bindings.p1,
    status: "running",
  });
  table.shows.ctx_aaa1 = show;
  table.shows.ctx_open1 = open;
  table.inbox[runKey("ctx_aaa1")] = { messages: [doneReceipt(show)] };
  table.ps = psPage({ root: rootRow(f.bindings.p1) });
  const watch = await watchFixture(t, f, table);
  await watch.register({ projectId: "p1", dispatchId: "ctx_aaa1" });
  await watch.register({ projectId: "p1", dispatchId: "ctx_open1" });
  await incoming(f, "进度折叠 ctx_open1");
  await flush(f);
  assert.match(lastReply(f), /没有可折叠/);
  assert.equal(f.store.snapshot().progressHistory[0].foldedAt, undefined);
  await incoming(f, "进度折叠 ctx_aaa1");
  await flush(f);
  assert.match(lastReply(f), /已折叠 ctx_aaa1/);
  assert.notEqual(f.store.snapshot().progressHistory[0].foldedAt, undefined);
  // 凭据不抹除：行仍在。
  assert.equal(f.store.snapshot().progressHistory.length, 1);
  await incoming(f, "进度恢复 ctx_aaa1");
  await flush(f);
  assert.match(lastReply(f), /已恢复显示 ctx_aaa1/);
  assert.equal(f.store.snapshot().progressHistory[0].foldedAt, undefined);
  await incoming(f, "进度恢复 ctx_nope1");
  await flush(f);
  assert.match(lastReply(f), /没有可恢复显示/);
});

test("默认关闭：进度命令按普通文本投递，watch 也不写历史行", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { progress: false, table });
  const show = settledShow({ id: "ctx_aaa1", workspaceId: f.bindings.p1 });
  table.shows.ctx_aaa1 = show;
  table.inbox[runKey("ctx_aaa1")] = { messages: [doneReceipt(show)] };
  table.ps = psPage({ root: rootRow(f.bindings.p1) });
  const watch = await watchFixture(t, f, table, { progress: false });
  await watch.register({ projectId: "p1", dispatchId: "ctx_aaa1" });
  await watch.tick();
  assert.equal(f.store.snapshot().progressHistory, undefined);
  const before = f.prompts.length;
  await incoming(f, "项目进度");
  await flush(f);
  assert.equal(f.prompts.length, before + 1, "关闭时按普通文本投递给 agent");
  assert.equal(f.sent.length, 0, "关闭时不产生进度摘要回复");
});

test("R1：真实插件入口读取 project-progress.json，默认关闭且开关可测", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-progress-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const handlers = new Map();
  const secrets = new Map();
  let commands = 0;
  const orca = {
    workspaces: async () => [],
    command: async () => {
      commands++;
      return { status: "input_accepted" };
    },
    call: async (args) =>
      args[1] === "ps"
        ? { worktrees: [rootRow("r::config")], truncated: false }
        : {},
  };
  const host = {
    host: {
      has: () => true,
      call: async (name, args) => {
        if (name === "secrets.get")
          return { value: secrets.get(args.key) ?? null };
        if (name === "secrets.set") {
          secrets.set(args.key, args.value);
          return { ok: true };
        }
        return {};
      },
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
  };
  const event = (id) => ({
    eventId: "ev-config-" + id,
    messageId: "omsg-config-" + id,
    actorId: "ou_config",
    chatType: "p2p",
    chatId: "dm-config",
    text: "项目进度",
  });
  const seed = async (instance) => {
    if (instance.store.snapshot().projects.some((p) => p.id === "pconfig"))
      return;
    await instance.store.transact((s) =>
      s.projects.push(
        createProject(
          {
            id: "pconfig",
            name: "配置项目",
            workspacePath: dir,
            worktreeId: "r::config",
            terminalHandle: "term-config",
            harness: "codex",
            appId: "cli-config",
            ownerId: "ou_config",
          },
          Date.now(),
        ),
      ),
    );
  };

  const options = {
    stateDirectory: dir,
    orca,
    bridgeFactory: async () => ({
      endpoint: "http://127.0.0.1:1",
      close: async () => {},
    }),
  };
  const off = await activatePlugin(host, options);
  t.after(() => off.close());
  await off.recovery;
  await seed(off);
  await off.runtime.incoming("pconfig", event("off"));
  assert.equal(commands, 0);
  assert.ok(
    off.store
      .snapshot()
      .deliveries.some((d) => String(d.text).includes("用户通过飞书发送的新消息")),
    "无配置时项目进度按普通文本进入 agent 投递",
  );
  assert.ok(
    !off.store
      .snapshot()
      .messages.some((m) => String(m.text).startsWith("【项目进度】")),
  );
  await off.close();

  await writeFile(
    join(dir, "project-progress.json"),
    JSON.stringify({ enabled: true }),
  );
  const on = await activatePlugin(host, options);
  t.after(() => on.close());
  await on.recovery;
  await seed(on);
  const onDeliveries = on.store.snapshot().deliveries.length;
  await on.runtime.incoming("pconfig", event("on"));
  assert.ok(
    on.store.snapshot().deliveries.length === onDeliveries,
    "开启后进度命令不转给 agent",
  );
  assert.ok(
    on.store
      .snapshot()
      .messages.some((m) => String(m.text).startsWith("【项目进度】")),
  );
});

test("限额只约束本轮重核：五条收尾 + 一条在跑 → 全部如实列出，当前任务不消失（B1）", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { table });
  table.ps = psPage({ root: rootRow(f.bindings.p1) });
  const watch = await watchFixture(t, f, table);
  for (const i of [1, 2, 3, 4, 5]) {
    const id = "ctx_hist" + i;
    const show = settledShow({ id, workspaceId: f.bindings.p1 });
    table.shows[id] = show;
    table.inbox[runKey(id)] = {
      messages: [doneReceipt(show, { id: "msg_done_h" + i })],
    };
    await watch.register({ projectId: "p1", dispatchId: id });
  }
  table.shows.ctx_run1 = settledShow({
    id: "ctx_run1",
    workspaceId: f.bindings.p1,
    status: "running",
  });
  await watch.register({ projectId: "p1", dispatchId: "ctx_run1" });
  await incoming(f, "项目进度");
  await flush(f);
  const text = lastReply(f);
  // 当前在跑项不因限额消失，也不得断言「无追踪」。
  assert.match(text, /进行中（1）/);
  assert.match(text, /ctx_run1 · /);
  assert.doesNotMatch(text, /进行中：无已登记原任务在追踪/);
  // 五条历史全部在列，计数真实。
  assert.match(text, /已收尾·追踪已结束（5）/);
  for (const i of [1, 2, 3, 4, 5])
    assert.match(text, new RegExp("ctx_hist" + i + " · "));
  assert.match(text, /凭据 msg_done_h3/);
  // 限额只约束重核对象：在跑项本轮必须被真实重核。
  const rechecked = f.adapter.calls.filter(
    (args) => args[1] === "worker-show" && args[3] === "ctx_run1",
  );
  assert.ok(rechecked.length >= 1, "在跑项必须本轮重核");
  // 历史收尾行的结算结论随凭据定格（成功/失败可区分）。
  assert.doesNotMatch(text, /ctx_hist1[\s\S]*已结算（失败/);
  assert.equal(f.prompts.length, 0);
});

test("R3：进度三命令仅限 owner 私聊 — 已授权群聊与类别缺失一律零摘要零修改", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { table });
  table.ps = psPage({ root: rootRow(f.bindings.p1) });
  await f.store.transact((s) => {
    s.projects.find((p) => p.id === "p1").allowedChatIds.push("oc_g1");
  });
  const before = f.store.snapshot();
  const beforeEvents = before.events?.length ?? 0;
  const beforeMessages = before.messages.length;
  await f.runtime.incoming("p1", {
    eventId: "ev-group1",
    messageId: "omsg-group1",
    actorId: "ou_owner",
    chatType: "group",
    chatId: "oc_g1",
    mentionedBot: true,
    text: "项目进度",
  });
  await flush(f);
  assert.equal(f.sent.length, 0, "群消息零摘要");
  let s = f.store.snapshot();
  assert.equal(s.events?.length ?? 0, beforeEvents, "群消息零修改：不入事件");
  assert.equal(s.messages.length, beforeMessages, "群消息零修改：不入消息");
  await f.runtime.incoming("p1", {
    eventId: "ev-nochat1",
    messageId: "omsg-nochat1",
    actorId: "ou_owner",
    chatId: "dm-x",
    text: "进度折叠 ctx_aaa1",
  });
  await flush(f);
  s = f.store.snapshot();
  assert.equal(f.sent.length, 0);
  assert.equal(s.events?.length ?? 0, beforeEvents);
  assert.equal(s.messages.length, beforeMessages);
  table.shows.ctx_aaa1 = settledShow({
    id: "ctx_aaa1",
    workspaceId: f.bindings.p1,
  });
  table.inbox[runKey("ctx_aaa1")] = {
    messages: [doneReceipt(table.shows.ctx_aaa1)],
  };
  const watch = await watchFixture(t, f, table);
  await watch.register({ projectId: "p1", dispatchId: "ctx_aaa1" });
  await incoming(f, "进度折叠 ctx_aaa1");
  await flush(f);
  assert.match(lastReply(f), /已折叠 ctx_aaa1/);
});

test("R4：真实子树已登记为其它项目 → 内容排除，只留结构计数", async (t) => {
  const table = { shows: {}, inbox: {}, ps: null };
  const f = await fixture(t, { projects: 2, table });
  table.shows.ctx_p1a = settledShow({
    id: "ctx_p1a",
    workspaceId: f.bindings.p1,
  });
  table.inbox[runKey("ctx_p1a")] = {
    messages: [doneReceipt(table.shows.ctx_p1a)],
  };
  table.ps = psPage({
    root: { ...rootRow(f.bindings.p1), childWorktreeIds: [f.bindings.p2] },
    child: {
      ...rootRow(f.bindings.p2, [
        {
          state: "working",
          children: [
            {
              providerId: "p2bg",
              kind: "command",
              description: "p2 private probe",
              state: "running",
              observedAt: Date.UTC(2026, 10, 30, 3),
            },
          ],
        },
      ]),
      parentWorktreeId: f.bindings.p1,
    },
    decoy: rootRow("r::unregistered", [
      {
        state: "working",
        children: [
          {
            providerId: "foreignbg",
            kind: "command",
            description: "foreign probe",
            state: "unverifiable",
          },
        ],
      },
    ]),
    total: 3,
  });
  const watch = await watchFixture(t, f, table);
  await watch.register({ projectId: "p1", dispatchId: "ctx_p1a" });
  await incoming(f, "项目进度");
  await flush(f);
  const text = lastReply(f);
  assert.doesNotMatch(text, /p2 private probe/);
  assert.match(text, /1 个子树已登记为其它项目，其内容已排除/);
  assert.match(text, /直接子树 1 个/);
  assert.doesNotMatch(text, /foreign probe/);
  assert.doesNotMatch(text, /后台命令/);
  await incoming(f, "项目进度", { id: "p2", actorId: "ou_owner2" });
  await flush(f);
  assert.doesNotMatch(lastReply(f), /ctx_p1a/);
  assert.match(lastReply(f), /p2 private probe/);
  assert.match(lastReply(f), /宿主资源：工作区 live/);
});

test("宿主不可达 → 降级展示登记结果与覆盖说明，绝不断言退出或已结算", async (t) => {
  const table = {};
  const f = await fixture(t, { table });
  const project = { id: "p1", name: "项目一", worktreeId: "r::wt", workspacePath: "/tmp/x" };
  const evidence = await collectProgressEvidence({
    adapter: f.adapter,
    project,
    watches: [
      {
        projectId: "p1",
        dispatchId: "ctx_dead1",
        status: "no_failure_observed",
        progress: "working",
        completionMessageId: null,
        notifyOwner: false,
      },
    ],
  });
  const text = progressSummaryText({ project, evidence, now: f.now() });
  assert.match(text, /登记结果（本轮未重核）/);
  assert.match(text, /ctx_dead1 宿主此刻不可达，以上为登记结果/);
  assert.match(text, /宿主工作区观测不可用/);
  assert.doesNotMatch(text, /已结算/);
  assert.doesNotMatch(text, /已退出/);
});

test("页面截断 → 覆盖不足注明，不断言工作区状态", async (t) => {
  const table = { ps: psPage({ truncated: true, total: 999 }) };
  const f = await fixture(t, { table });
  const project = { id: "p1", name: "项目一", worktreeId: "r::wt", workspacePath: "/tmp/x" };
  const evidence = await collectProgressEvidence({
    adapter: f.adapter,
    project,
    watches: [],
  });
  const text = progressSummaryText({ project, evidence, now: f.now() });
  assert.match(text, /工作区行不在本页（页面截断），未断言其状态/);
  assert.doesNotMatch(text, /宿主资源：/);
});
