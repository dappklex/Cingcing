// 换绑后检查节奏恢复（report §6 R-1 / Z1 的后续修复）——
// 残留的 blocked 调度 followup 在换绑后把项目的检查唤醒永久停摆
// （runtime.mjs followUpBlocked() 在检查唤醒 report=false 下把任何 blocked/uncertain
// 行算作阻塞；flush 守卫只退役 queued 行，blocked 行没有退役路径 →
// 0 条新 nudge、nextCheckAt 被推走、无模型调用、无通知，永远）。
//
// 修复 = followUpBlocked 的严格限定判定：一个 blocked 行不再阻塞唤醒，仅当
// 「归属旧绑定 + 调度器来源 + 未提交」三项全部可证实——
//   kind=followup ∧ target===undefined ∧ 无 reportDueAt（调度器检查唤醒形状，
//     与 flush 守卫同样的三个词项）
//   ∧ status==="blocked"（发送前被拒；uncertain = 提交结果不明，不可证实未提交）
//   ∧ Number.isFinite(bindingChangedAt) ∧ createdAt < bindingChangedAt（严格早于；
//     相同毫秒与无法证实者保守）。
// 行本身零改动（保留原始 blocked 证据，不重放）；显式汇报唤醒本来就忽略非调度
// followup，判定对 report=true 的延期集合在数学上是空操作。
//
// 不得放松（每个方向都有绿色钉，两版都必须绿）：普通用户 blocked/uncertain 行、
// 换绑后产生的 blocked 行、显式调度的 blocked 到期汇报（reportDueAt）、带 target
// 的 followup、无 bindingChangedAt 的项目、托管围栏、显式汇报唤醒本身。
//
// 全部合成夹具：真实 Runtime + 真实 tick + 真实面板重绑（#rebindNow 事务写
// bindingChangedAt），真实调度器写新 nudge（不手写行），零真实出站。
// 运行：node --test --test-concurrency=1 test/followup-cadence-recovery.test.mjs
// （ACC_ROOT 可指向另一棵树做对照 / 变异运行。）
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.env.ACC_ROOT ?? join(import.meta.dirname, "..");
const SRC = join(ROOT, "src");
const { Store } = await import(join(SRC, "core.mjs"));
const { Runtime } = await import(join(SRC, "runtime.mjs"));

// 合成时间线：残留行生成于「旧时代」；harness 时钟从换绑日之后开始。
const OLD_AT = Date.UTC(2026, 10, 19, 2);
const SITE_NOW = Date.UTC(2026, 10, 30, 1, 27);
const OWNER = "ou_owner";
const LEGACY_ID = "stale-legacy";
const CHECK_ID = "stale-check";
const LEGACY_MARK = "SYNTH-CADENCE-LEGACY-3f9d";
const CHECK_MARK = "SYNTH-CADENCE-CHECK-a7c1";
const PRE_SEND_ERROR = "合成：原负责人会话不可用，未发送。";

const schedulerText = (mark, at) =>
  [
    `${mark} 项目：合成项目一（脱敏占位）。负责人：${OWNER}。工作区：/synthetic/ws-p1。子 worktree：无。未完成决策：无。`,
    "定期检查：跟进子 worktrees、未完成决策与项目风险。检查和汇报分别计时。" +
      "尚未到汇报时间；有重要变化或阻塞及时联系，否则可以保持安静。",
    JSON.stringify({
      now: at,
      lastContactAt: at - 86_400_000,
      lastUserAt: at - 86_400_000,
      policy: { checkMs: 21_600_000, reportMs: 86_400_000 },
      reportDue: false,
      pendingDecisions: [],
    }),
  ].join("\n");

const LEGACY_TEXT = schedulerText(LEGACY_MARK, OLD_AT);
const CHECK_TEXT = schedulerText(CHECK_MARK, OLD_AT + 3_600_000);
// 显式调度到期汇报（reportDueAt + target，调度器报告形状）与普通用户消息。
const DUE_AT = OLD_AT + 7_200_000;

// 隔离双项目 + 临时状态库（in-process Runtime，源码级；零真实出站）。
async function dualFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cadence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir1 = join(root, "p1");
  const dir2 = join(root, "p2");
  execFileSync("git", ["init", "--quiet", dir1]);
  execFileSync("git", ["init", "--quiet", dir2]);
  const stateFile = join(root, "state.json");
  const store = new Store(stateFile);
  await store.load();
  const secrets = new Map();
  const wire = { p1: [], p2: [] };
  const model = [];
  const orca = { rows: [] };
  let now = SITE_NOW;
  const transportFor = (id) => ({
    connect: async () => {},
    close: async () => {},
    sendText: async (data) => {
      wire[id].push({ ch: "text", data });
      return { messageId: "om-" + wire[id].length };
    },
    sendCard: async (data) => {
      wire[id].push({ ch: "card", data });
      return { messageId: "om-" + wire[id].length, chatId: "oc-dm-" + id };
    },
    updateCard: async () => {},
  });
  const transports = { cli_1: transportFor("p1"), cli_2: transportFor("p2") };
  // storeRef 缺省为本夹具的库；重启场景传入重开后的 Store，使行身份识别
  // （按「正在发送的行」）读的是同一个库。
  const runtimeOptions = (storeRef = store) => ({
    store: storeRef,
    secrets: {
      get: async (k) => secrets.get(k),
      set: async (k, v) => secrets.set(k, v),
    },
    orca: {
      // 模型提交 = orca.send；按「正在发送的行 id」识别身份（正文不可作身份）。
      send: async (p, text) => {
        const sending = storeRef
          .snapshot()
          .deliveries.filter(
            (d) => d.status === "sending" && d.projectId === p.id,
          );
        const call = {
          projectId: p.id,
          text,
          handle: p.terminalHandle,
          id: sending[0]?.id,
        };
        model.push(call);
        return { status: "input_accepted" };
      },
      command: async () => ({ status: "input_accepted" }),
      terminals: async () => orca.rows,
      listWorkerTerminals: async () => ({
        workerTerminals: new Set(),
        autoAllowed: true,
      }),
    },
    connectionFactory: (d) => transports[d.appId],
    clock: () => now,
    cliPath: "/app/cli.mjs",
    native: {
      read: async (p) => ({
        identity: `${p.terminalHandle}:pty1:provider1`,
        complete: true,
        stable: true,
        pending: [],
        completions: [],
        currentTurn: null,
        sessionAnchor: {
          version: 1,
          worktreeId: p.worktreeId,
          workspacePath: p.workspacePath,
          harness: p.harness,
          providerId: "provider1",
          providerKey: "session_id",
          transcriptPath: join(p.workspacePath, "session.jsonl"),
        },
      }),
    },
  });
  const runtime = new Runtime(runtimeOptions());
  runtime.endpoint = "http://127.0.0.1:12345";
  const bind = (id, name, dir, term, appId) =>
    runtime.bind({
      id,
      name,
      workspacePath: dir,
      worktreeId: "r::" + dir,
      terminalHandle: term,
      harness: "codex",
      appId,
      appSecret: "secret",
      ownerId: OWNER,
      profile: "standard",
    });
  await bind("p1", "合成项目一", dir1, "t1a", "cli_1");
  await bind("p2", "合成项目二", dir2, "t2a", "cli_2");
  wire.p1.length = 0;
  wire.p2.length = 0;
  model.length = 0;
  return {
    runtime,
    store,
    root,
    stateFile,
    dir1,
    dir2,
    wire,
    model,
    runtimeOptions,
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
    project: (id) => runtime.project(id),
    deliveries: () => store.snapshot().deliveries,
    delivery: (id) => store.snapshot().deliveries.find((d) => d.id === id),
    followups: () => store.snapshot().deliveries.filter((d) => d.kind === "followup"),
    callsFor: (id) => model.filter((m) => m.id === id),
  };
}

// 残留行（全部合成）：调度器形状（kind followup、无 target、无 reportDueAt）、
// 停在发送前拒绝（blocked = 可证实未提交）、createdAt 早于换绑。
const staleLegacyRow = (over = {}) => ({
  projectId: "p1",
  kind: "followup",
  createdAt: OLD_AT,
  id: LEGACY_ID,
  status: "blocked",
  text: LEGACY_TEXT,
  error: "无法确认负责人会话，未发送。",
  ...over,
});
const staleCheckRow = (over = {}) => ({
  projectId: "p1",
  kind: "followup",
  createdAt: OLD_AT + 3_600_000,
  id: CHECK_ID,
  status: "blocked",
  errorCode: "provider_session_changed",
  text: CHECK_TEXT,
  error: "无法确认仍是原 provider 会话，未提交原任务。",
  ...over,
});
const seed = async (f, rows) =>
  f.store.transact((s) => {
    for (const r of rows) s.deliveries.push(r);
  });

const capture = (f, ids) =>
  Object.fromEntries(
    f
      .deliveries()
      .filter((d) => ids.includes(d.id))
      .map((d) => [d.id, structuredClone(d)]),
  );

// 真实 tick 的恢复断言：调度器自己写出的检查 nudge 恰一条、恰一次提交到新句柄；
// 旧行零提交且逐字节不动；模型调用只打新句柄；旁项目零动作。
async function assertCadenceRecovered(f, t, staleIds, staleCaptures, entry) {
  const followupIds = new Set(f.followups().map((d) => d.id));
  f.advance(1_000);
  const tickAt = f.now();
  const bindingChangedAt = f.project("p1").bindingChangedAt;
  assert.ok(
    Number.isFinite(bindingChangedAt) && tickAt > bindingChangedAt,
    `${entry}: 前提：面板重绑已写 bindingChangedAt 且 tick 晚于换绑`,
  );
  await f.store.transact((s) => {
    s.projects.find((p) => p.id === "p1").nextCheckAt = tickAt;
  });
  await f.runtime.tick();
  const created = f
    .deliveries()
    .filter((d) => d.kind === "followup" && !followupIds.has(d.id));
  assert.equal(
    created.length,
    1,
    `${entry}: 真实 tick 写出恰一条新 nudge（旧行不再停摆检查唤醒）`,
  );
  const [nudge] = created;
  assert.equal(nudge.projectId, "p1", `${entry}: 新 nudge 属于本项目`);
  assert.equal(nudge.createdAt, tickAt, `${entry}: 新 nudge createdAt = tick 时刻`);
  assert.ok(
    nudge.createdAt > bindingChangedAt,
    `${entry}: 新 nudge 晚于换绑（调度器在新绑定下产生）`,
  );
  assert.equal(nudge.target, undefined, `${entry}: 新 nudge 无 target（调度器真实形状）`);
  assert.equal(nudge.reportDueAt, undefined, `${entry}: 新 nudge 无 reportDueAt（检查唤醒）`);
  assert.ok(nudge.text.includes("定期检查"), `${entry}: 新 nudge 是调度文本`);
  assert.equal(nudge.status, "input_accepted", `${entry}: 新 nudge 按回执落状态`);
  const calls = f.callsFor(nudge.id);
  assert.equal(calls.length, 1, `${entry}: 新 nudge 恰一次提交`);
  assert.equal(calls[0].handle, "t1b", `${entry}: 提交给新负责人会话`);
  assert.equal(calls[0].text, nudge.text, `${entry}: 正文原样`);
  // 旧行零提交 + 原始 blocked 证据逐字节保留。
  for (const id of staleIds) {
    assert.deepEqual(f.callsFor(id), [], `${entry}: 残留行 ${id} 零模型提交`);
    assert.deepEqual(
      f.delivery(id),
      staleCaptures[id],
      `${entry}: 残留行 ${id} 逐字节不动（证据保留、未重放）`,
    );
    assert.equal(f.delivery(id).status, "blocked", `${entry}: 残留行 ${id} 仍为 blocked`);
  }
  // 任何模型调用都不携带残留行正文，且只打本项目新句柄。
  for (const call of f.model) {
    for (const mark of [LEGACY_MARK, CHECK_MARK])
      assert.ok(
        !String(call.text).includes(mark),
        `${entry}: 模型调用正文不含残留行标记`,
      );
  }
  // 旁项目（未到期）零动作。
  assert.equal(
    f.model.filter((m) => m.projectId === "p2").length,
    0,
    `${entry}: 旁项目零模型调用（无误唤醒）`,
  );
  assert.equal(
    f.deliveries().filter((d) => d.projectId === "p2" && d.status === "queued").length,
    0,
    `${entry}: 旁项目零新增排队行`,
  );
  return nudge;
}

test("R1 残留旧版 blocked 调度行不再挡新绑定的检查唤醒（真实 tick 恰一次恢复）", async (t) => {
  const f = await dualFixture(t);
  await seed(f, [staleLegacyRow()]);
  let captures = capture(f, [LEGACY_ID]);
  assert.deepEqual(
    await f.runtime.rebind("p1", "t1b"),
    { changed: true },
    "前提：面板重绑生效",
  );
  assert.deepEqual(
    f.delivery(LEGACY_ID),
    captures[LEGACY_ID],
    "前提：重绑事务零触碰残留行",
  );
  const nudge = await assertCadenceRecovered(
    f, t, [LEGACY_ID], captures, "R1",
  );
  // 重复 tick 幂等：同一唤醒不再重复写行；下一次真实唤醒各恢复恰一条。
  await f.runtime.tick();
  assert.equal(
    f.callsFor(nudge.id).length,
    1,
    "R1: 重复 tick 不重复提交（幂等）",
  );
  f.advance(1_000);
  await f.store.transact((s) => {
    s.projects.find((p) => p.id === "p1").nextCheckAt = f.now();
  });
  await f.runtime.tick();
  const totalScheduler = f
    .followups()
    .filter((d) => d.id !== LEGACY_ID && !d.reportDueAt);
  assert.equal(totalScheduler.length, 2, "R1: 第二次唤醒恰再写一条 nudge");
  assert.equal(f.callsFor(totalScheduler[1].id).length, 1, "R1: 第二条 nudge 恰一次提交");
  assert.deepEqual(
    f.callsFor(LEGACY_ID),
    [],
    "R1: 全程残留行零提交",
  );
  assert.deepEqual(
    f.delivery(LEGACY_ID),
    captures[LEGACY_ID],
    "R1: 全程残留行逐字节不动",
  );
});

test("R2 残留当前格式 blocked 仅检查行不再挡检查唤醒（provider_session_changed 形状，重启后仍幂等）", async (t) => {
  const f = await dualFixture(t);
  await seed(f, [staleCheckRow()]);
  let captures = capture(f, [CHECK_ID]);
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：面板重绑生效");
  const nudge = await assertCadenceRecovered(f, t, [CHECK_ID], captures, "R2");
  // 重启幂等：同一状态库新 Store + 新 Runtime，调度节奏保持恢复、旧行仍零提交。
  const store2 = new Store(f.stateFile);
  await store2.load();
  const restarted = store2.snapshot().deliveries.find((d) => d.id === CHECK_ID);
  assert.deepEqual(restarted, captures[CHECK_ID], "R2: 重启读取的残留行与原始证据逐字节一致");
  const modelBefore = f.model.length;
  const runtime2 = new Runtime(f.runtimeOptions(store2));
  runtime2.endpoint = "http://127.0.0.1:12345";
  f.advance(1_000);
  await store2.transact((s) => {
    s.projects.find((p) => p.id === "p1").nextCheckAt = f.now();
  });
  await runtime2.tick();
  const after = store2
    .snapshot()
    .deliveries.filter((d) => d.kind === "followup" && d.id !== CHECK_ID);
  assert.equal(
    after.filter((d) => d.id !== nudge.id).length,
    1,
    "R2: 重启后第二次唤醒恰再写一条 nudge",
  );
  const second = after.find((d) => d.id !== nudge.id);
  assert.equal(second.status, "input_accepted", "R2: 重启后 nudge 按回执落状态");
  assert.equal(
    f.model.slice(modelBefore).filter((m) => m.id === second.id).length,
    1,
    "R2: 重启后 nudge 恰一次提交到新句柄",
  );
  assert.equal(
    f.model.slice(modelBefore).every((m) => m.handle === "t1b"),
    true,
    "R2: 重启后提交只打新句柄",
  );
  assert.deepEqual(f.callsFor(CHECK_ID), [], "R2: 全程残留行零提交");
  assert.deepEqual(
    store2.snapshot().deliveries.find((d) => d.id === CHECK_ID),
    captures[CHECK_ID],
    "R2: 全程残留行逐字节不动",
  );
});

test("R3 旁项目隔离：各项目恢复各自的检查节奏，互不误唤醒", async (t) => {
  const f = await dualFixture(t);
  await seed(f, [
    staleLegacyRow(),
    { ...staleCheckRow(), projectId: "p2" },
  ]);
  const captures = capture(f, [LEGACY_ID, CHECK_ID]);
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：p1 重绑生效");
  assert.deepEqual(await f.runtime.rebind("p2", "t2b"), { changed: true }, "前提：p2 重绑生效");
  const ids1 = new Set(f.followups().map((d) => d.id));
  f.advance(1_000);
  const tickAt = f.now();
  await f.store.transact((s) => {
    s.projects.find((p) => p.id === "p1").nextCheckAt = tickAt;
    s.projects.find((p) => p.id === "p2").nextCheckAt = tickAt;
  });
  await f.runtime.tick();
  const created = f
    .deliveries()
    .filter((d) => d.kind === "followup" && !ids1.has(d.id));
  assert.equal(created.length, 2, "R3: tick 恰写两条 nudge（每项目一条）");
  const byProject = Object.groupBy(created, (d) => d.projectId);
  assert.equal(byProject.p1.length, 1, "R3: p1 恰一条新 nudge");
  assert.equal(byProject.p2.length, 1, "R3: p2 恰一条新 nudge");
  for (const nudge of created) {
    assert.equal(nudge.status, "input_accepted", `R3: ${nudge.projectId} 新 nudge 按回执落状态`);
    assert.equal(
      f.callsFor(nudge.id).length,
      1,
      `R3: ${nudge.projectId} 新 nudge 恰一次提交`,
    );
  }
  assert.equal(
    f.model.filter((m) => m.projectId === "p1").every((m) => m.handle === "t1b"),
    true,
    "R3: p1 的提交只打 t1b",
  );
  assert.equal(
    f.model.filter((m) => m.projectId === "p2").every((m) => m.handle === "t2b"),
    true,
    "R3: p2 的提交只打 t2b",
  );
  assert.deepEqual(f.callsFor(LEGACY_ID), [], "R3: p1 残留行零提交");
  assert.deepEqual(f.callsFor(CHECK_ID), [], "R3: p2 残留行零提交");
  assert.deepEqual(f.delivery(LEGACY_ID), captures[LEGACY_ID], "R3: p1 残留行逐字节不动");
  assert.deepEqual(f.delivery(CHECK_ID), captures[CHECK_ID], "R3: p2 残留行逐字节不动");
});

// ---------------------------------------------------------------- 保守方向（两版都必须绿：不得放松）
async function assertStillBlocked(f, t, seededIds, entry) {
  const captures = capture(f, seededIds);
  const before = new Set(f.followups().map((d) => d.id));
  f.advance(1_000);
  const tickAt = f.now();
  await f.store.transact((s) => {
    s.projects.find((p) => p.id === "p1").nextCheckAt = tickAt;
  });
  await f.runtime.tick();
  const created = f
    .deliveries()
    .filter((d) => d.kind === "followup" && !before.has(d.id));
  assert.equal(created.length, 0, `${entry}: 检查唤醒仍被挡住（0 条新 nudge）`);
  // 面板重绑会把开场 bootstrap 排队并在 tick 排空时提交（既有事实）；这里钉的是
  // 被钉行自身零提交、正文零出现。
  assert.equal(
    f.model.filter((m) => seededIds.includes(m.id)).length,
    0,
    `${entry}: 被钉行零模型提交`,
  );
  for (const call of f.model)
    for (const mark of [LEGACY_MARK, CHECK_MARK])
      assert.ok(
        !String(call.text).includes(mark),
        `${entry}: 模型调用正文不含被钉行标记`,
      );
  assert.ok(
    f.project("p1").nextCheckAt > f.now(),
    `${entry}: nextCheckAt 被推走（既有停摆语义）`,
  );
  for (const id of seededIds)
    assert.deepEqual(f.delivery(id), captures[id], `${entry}: 行 ${id} 逐字节不动`);
}

test("G1 相同毫秒保守：createdAt === bindingChangedAt 的残留行仍挡检查唤醒", async (t) => {
  const f = await dualFixture(t);
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：重绑生效");
  const sameMs = f.project("p1").bindingChangedAt;
  await seed(f, [staleLegacyRow({ createdAt: sameMs })]);
  await assertStillBlocked(f, t, [LEGACY_ID], "G1");
});

test("G2 换绑之后产生的 blocked 检查行仍挡检查唤醒（当前绑定内既有语义）", async (t) => {
  const f = await dualFixture(t);
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：重绑生效");
  await seed(f, [
    staleCheckRow({
      id: "fresh-check",
      createdAt: f.project("p1").bindingChangedAt + 1_000,
    }),
  ]);
  await assertStillBlocked(f, t, ["fresh-check"], "G2");
});

test("G3 uncertain 残留行仍挡检查唤醒（提交结果不可证实为未提交）", async (t) => {
  const f = await dualFixture(t);
  const uncertain = staleLegacyRow({ status: "uncertain", startedAt: 444 });
  delete uncertain.error;
  await seed(f, [uncertain]);
  // 其余判定词项全部可满足（换绑 + 早于换绑 + 调度形状），单独隔离 status 词项。
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：重绑生效");
  await assertStillBlocked(f, t, [LEGACY_ID], "G3");
});

test("G4 显式调度的 blocked 到期汇报（reportDueAt）仍挡检查与汇报唤醒", async (t) => {
  const f = await dualFixture(t);
  await seed(f, [
    staleLegacyRow({
      id: "due-r2",
      createdAt: DUE_AT,
      reportDueAt: DUE_AT,
      reportBindingRevision: 0,
      reportOwnerId: OWNER,
      reportAppId: "cli_1",
      reportBrand: "feishu",
      target: {
        id: "owner",
        label: "核心负责人",
        workspacePath: f.dir1,
        worktreeId: "r::" + f.dir1,
        terminalHandle: "t1a",
        harness: "codex",
      },
    }),
    // 无 target 的调度行（合成隔离形状）：单独隔离 reportDueAt 词项。
    staleLegacyRow({ id: "due-nt", createdAt: DUE_AT, reportDueAt: DUE_AT }),
  ]);
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：重绑生效");
  const before = new Set(f.followups().map((d) => d.id));
  f.advance(1_000);
  const slot = f.now();
  await f.store.transact((s) => {
    const p = s.projects.find((item) => item.id === "p1");
    p.nextCheckAt = slot;
    p.nextReportAt = slot;
  });
  await f.runtime.tick();
  assert.equal(
    f.deliveries().filter((d) => d.kind === "followup" && !before.has(d.id)).length,
    0,
    "G4: 检查与汇报唤醒都被挡住（0 条新 nudge）",
  );
  assert.deepEqual(
    f.model.filter((m) => m.id === "due-r2" || m.id === "due-nt"),
    [],
    "G4: 被钉行零模型提交（重绑的开场 bootstrap 之外无调度提交）",
  );
  assert.equal(
    f.project("p1").nextReportAt,
    slot,
    "G4: 汇报槽位证据不被吞（nextReportAt 不动）",
  );
});

test("G5 普通用户 blocked 行仍挡检查唤醒（不转交的忙碌阻塞形状）", async (t) => {
  const f = await dualFixture(t);
  // 注意形状边界：blocked 的 message 行若带发送前拒绝证明（terminal_binding_missing
  // 等 errorCode、无 requestId）会被换绑事务转交（C1/C4 既有正确行为），不会残留；
  // 这里取「带提交证据的忙碌阻塞」（requestId ≠ undefined → forwardable 拒绝）——
  // 它不转交、保持 blocked，必须继续挡住检查唤醒。
  const seededRow = {
    projectId: "p1",
    kind: "message",
    createdAt: OLD_AT,
    id: "user-blk",
    status: "blocked",
    requestId: "req-1",
    error: "负责人会话正忙",
    startedAt: 333,
    text: "SYNTH-CADENCE-USER-b2e4 负责人输入",
  };
  await seed(f, [seededRow]);
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：重绑生效");
  const afterRebind = structuredClone(f.delivery("user-blk"));
  assert.equal(
    afterRebind.status,
    "blocked",
    "前提：忙碌阻塞行不被换绑转交（保持 blocked）",
  );
  assert.deepEqual(afterRebind, seededRow, "前提：换绑零触碰该行");
  // 其余判定词项全部可满足（换绑 + 早于换绑 + 无 target），单独隔离 kind 词项。
  await assertStillBlocked(f, t, ["user-blk"], "G5");
});

test("G6 无 bindingChangedAt（从未换绑）时保守：blocked 调度行仍挡检查唤醒", async (t) => {
  const f = await dualFixture(t);
  await seed(f, [staleCheckRow()]);
  assert.equal(
    Number.isFinite(f.project("p1").bindingChangedAt),
    false,
    "前提：项目从未换绑（无 bindingChangedAt）",
  );
  await assertStillBlocked(f, t, [CHECK_ID], "G6");
});

test("G7 托管围栏仍完全挡住 tick，且只挡被围栏点名的项目", async (t) => {
  const f = await dualFixture(t);
  await seed(f, [staleLegacyRow()]);
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：p1 重绑生效");
  await f.store.transact((s) => {
    s.managedAuthorityFence = { blockedProjectIds: ["p1"], allBlocked: false };
  });
  // 重绑自身会在围栏之前提交开场 bootstrap（既有事实）；围栏生效之后的调用才是断言对象。
  const modelAtFence = f.model.length;
  const before = new Set(f.followups().map((d) => d.id));
  f.advance(1_000);
  const tickAt = f.now();
  await f.store.transact((s) => {
    s.projects.find((p) => p.id === "p1").nextCheckAt = tickAt;
    s.projects.find((p) => p.id === "p2").nextCheckAt = tickAt;
  });
  await f.runtime.tick();
  const created = f
    .deliveries()
    .filter((d) => d.kind === "followup" && !before.has(d.id));
  assert.equal(created.length, 1, "G7: 围栏项目 0 条、旁项目恰 1 条");
  assert.equal(created[0].projectId, "p2", "G7: 围栏只挡被点名的 p1");
  assert.equal(
    f.model.slice(modelAtFence).filter((m) => m.projectId === "p1").length,
    0,
    "G7: 围栏生效后 p1 零模型调用（围栏保持阻塞）",
  );
  assert.equal(f.callsFor(created[0].id).length, 1, "G7: p2 新 nudge 恰一次提交");
  assert.equal(
    f.model.find((m) => m.projectId === "p2").handle,
    "t2a",
    "G7: p2 提交打自己的句柄",
  );
});

test("G8 显式汇报唤醒不受残留非调度行影响（既有语义保持）", async (t) => {
  const f = await dualFixture(t);
  await seed(f, [staleLegacyRow()]);
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：重绑生效");
  const before = new Set(f.followups().map((d) => d.id));
  const captures = capture(f, [LEGACY_ID]);
  f.advance(1_000);
  const slot = f.now();
  await f.store.transact((s) => {
    s.projects.find((p) => p.id === "p1").nextReportAt = slot;
  });
  await f.runtime.tick();
  const created = f
    .deliveries()
    .filter((d) => d.kind === "followup" && !before.has(d.id));
  assert.equal(created.length, 1, "G8: 显式汇报唤醒恰写一条汇报 nudge");
  assert.ok(
    Number.isFinite(created[0].reportDueAt) && created[0].target?.id === "owner",
    "G8: 新行是汇报形状（reportDueAt + target）",
  );
  assert.equal(created[0].status, "input_accepted", "G8: 汇报 nudge 按回执落状态");
  assert.equal(f.callsFor(created[0].id).length, 1, "G8: 汇报 nudge 恰一次提交");
  assert.equal(
    f.callsFor(created[0].id)[0].handle,
    "t1b",
    "G8: 汇报提交打新负责人会话",
  );
  assert.deepEqual(f.callsFor(LEGACY_ID), [], "G8: 残留行零提交");
  assert.deepEqual(f.delivery(LEGACY_ID), captures[LEGACY_ID], "G8: 残留行逐字节不动");
});

test("G9 带 target 但无 reportDueAt 的 blocked followup 仍挡检查唤醒（调度形状不可证实）", async (t) => {
  const f = await dualFixture(t);
  await seed(f, [
    staleLegacyRow({
      target: {
        id: "owner",
        label: "核心负责人",
        workspacePath: f.dir1,
        worktreeId: "r::" + f.dir1,
        terminalHandle: "t1a",
        harness: "codex",
      },
    }),
  ]);
  // 其余判定词项全部可满足（换绑 + 早于换绑 + followup kind），单独隔离 target 词项。
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：重绑生效");
  await assertStillBlocked(f, t, [LEGACY_ID], "G9");
});

test("G10 无 target 的 blocked 调度行（reportDueAt）仍挡检查唤醒", async (t) => {
  const f = await dualFixture(t);
  // 无 target、有 reportDueAt 的合成隔离形状：调度器报告行的其余词项全部可满足，
  // 单独隔离 reportDueAt 词项（显式调度不因换绑而失去对检查唤醒的阻塞）。
  await seed(f, [staleLegacyRow({ id: "due-nt", createdAt: DUE_AT, reportDueAt: DUE_AT })]);
  assert.deepEqual(await f.runtime.rebind("p1", "t1b"), { changed: true }, "前提：重绑生效");
  await assertStillBlocked(f, t, ["due-nt"], "G10");
});
