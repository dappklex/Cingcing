import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { coordinatorNotifyId } from "../src/coordinator-notify.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-notify-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "state.json"));
  await store.load();
  const secrets = new Map();
  const sent = [];
  const transport = {
    connect: async () => {},
    close: async () => {},
    sendText: async (data) => {
      sent.push(data);
      return { messageId: "om-" + sent.length };
    },
    sendCard: async (data) => {
      sent.push(data);
      return { messageId: "om-" + sent.length };
    },
    updateCard: async () => {},
  };
  let now = Date.UTC(2026, 10, 9, 4);
  const runtime = new Runtime({
    store,
    secrets: {
      get: async (k) => secrets.get(k),
      set: async (k, v) => secrets.set(k, v),
    },
    orca: {
      send: async () => ({ status: "input_accepted" }),
    },
    connectionFactory: () => transport,
    clock: () => now,
    cliPath: "/app/cli.mjs",
  });
  runtime.endpoint = "http://127.0.0.1:12345";
  await runtime.bind({
    id: "p1",
    name: "项目一",
    workspacePath: dir,
    worktreeId: "r::" + dir,
    terminalHandle: "term1",
    harness: "codex",
    appId: "cli_1",
    appSecret: "secret",
    ownerId: "ou_owner",
    profile: "standard",
  });
  sent.length = 0;
  return {
    runtime,
    store,
    dir,
    sent,
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
    notify: (notificationId, text, status = "executing") =>
      runtime.agentAction("p1", {
        action: "notify",
        notificationId,
        status,
        text,
      }),
  };
}

const notifyRow = (f, notificationId) =>
  f.store
    .snapshot()
    .messages.find(
      (m) => m.kind === "coordinator-notify" && m.coordinatorNotify?.notificationId === notificationId,
    );

test("notify 入队行形状固定；sent 回执保留投递状态并带幂等键", async (t) => {
  const f = await fixture(t);
  const receipt = await f.notify("coord-1", "卡住了", "blocked");
  assert.equal(receipt.status, "sent");
  assert.equal(receipt.externalId, "om-1");
  assert.equal(receipt.notificationId, "coord-1");
  assert.equal(receipt.coordinatorStatus, "blocked");
  const row = notifyRow(f, "coord-1");
  assert.equal(row.id, coordinatorNotifyId("p1", "coord-1"));
  assert.equal(row.projectId, "p1");
  assert.equal(row.ownerId, "ou_owner");
  assert.equal(row.direction, "outbound");
  assert.equal(row.kind, "coordinator-notify");
  assert.equal(row.purpose, "progress");
  assert.equal(row.urgency, "urgent");
  assert.equal(row.text, "卡住了\n\n【阻塞】");
  assert.deepEqual(row.coordinatorNotify, {
    notificationId: "coord-1",
    status: "blocked",
    text: "卡住了",
  });
  // owner 私聊：receiveId = ownerId，wire 文本带运行时追加的标签
  assert.deepEqual(f.sent[0], {
    receiveId: "ou_owner",
    text: "卡住了\n\n【阻塞】",
    uuid: row.id,
  });
  // 入队即计数：限速草稿记入状态
  const draft = f.store.snapshot().coordinatorNotify.p1;
  assert.equal(draft.timestamps.length, 1);
  assert.equal(draft.ids["coord-1"].messageId, row.id);
  assert.equal(typeof draft.ids["coord-1"].digest, "string");
  assert.equal(draft.ids["coord-1"].digest.length, 32);
});

test("同键同内容幂等去重（零写入零发送）；同键不同内容拒绝（零写入）", async (t) => {
  const f = await fixture(t);
  const first = await f.notify("coord-1", "第一次", "executing");
  assert.equal(first.status, "sent");
  const row = notifyRow(f, "coord-1");
  const afterFirst = f.store.snapshot();
  assert.equal(f.sent.length, 1);
  const dup = await f.notify("coord-1", "第一次", "executing");
  assert.deepEqual(dup.duplicate, {
    id: row.id,
    status: "sent",
    createdAt: row.createdAt,
  });
  assert.equal(dup.notificationId, "coord-1");
  assert.equal(dup.coordinatorStatus, "executing");
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.store.snapshot(), afterFirst);
  await assert.rejects(
    f.notify("coord-1", "改成别的内容", "executing"),
    /幂等键已用于不同内容的通知，不能复用。/,
  );
  assert.deepEqual(f.store.snapshot(), afterFirst);
  assert.equal(f.sent.length, 1);
});

test("目标字段/伪装字段/正文标签/坏状态拒绝且零写入", async (t) => {
  const f = await fixture(t);
  const before = f.store.snapshot();
  for (const [label, input] of [
    ["chatId", { action: "notify", notificationId: "x", status: "executing", text: "进展", chatId: "oc_x" }],
    ["kind", { action: "notify", notificationId: "x", status: "executing", text: "进展", kind: "message" }],
    ["urgency", { action: "notify", notificationId: "x", status: "executing", text: "进展", urgency: "urgent" }],
    ["target", { action: "notify", notificationId: "x", status: "executing", text: "进展", target: { id: "owner" } }],
    ["标签开头", { action: "notify", notificationId: "x", status: "blocked", text: "【阻塞】进展" }],
    ["标签结尾", { action: "notify", notificationId: "x", status: "blocked", text: "进展【阻塞】" }],
    ["坏状态", { action: "notify", notificationId: "x", status: "paused", text: "进展" }],
    ["空正文", { action: "notify", notificationId: "x", status: "executing", text: "  " }],
  ]) {
    await assert.rejects(f.runtime.agentAction("p1", input), Error, label);
  }
  assert.deepEqual(f.store.snapshot(), before);
  assert.equal(f.sent.length, 0);
});

test("限速：60 秒最小间隔与每小时 20 条各自拒绝并给出重试时间", async (t) => {
  const f = await fixture(t);
  await f.notify("n1", "第一条");
  const t0 = f.now();
  f.advance(1000);
  await assert.rejects(
    f.notify("n2", "一分钟内第二条"),
    (e) =>
      /协调通知被限速（每项目每小时 20 条、最小间隔 60 秒）；可在 /.test(e.message) &&
      e.retryAt === t0 + 60_000,
  );
  // 60 秒后放行
  f.advance(60_000);
  await f.notify("n2", "一分钟后第二条");
  // 小时累计：再排满至 20 条（间隔 60 秒）
  for (let i = 3; i <= 20; i++) {
    f.advance(60_000);
    await f.notify(`n${i}`, `第 ${i} 条`);
  }
  const firstAt = f.store.snapshot().coordinatorNotify.p1.timestamps[0];
  f.advance(60_000);
  await assert.rejects(
    f.notify("n21", "第 21 条"),
    (e) =>
      /协调通知被限速/.test(e.message) &&
      e.retryAt === firstAt + 3_600_000,
  );
  assert.equal(f.store.snapshot().messages.filter((m) => m.kind === "coordinator-notify").length, 20);
});

test("限速草稿跨运行时重启持久（state 落盘）", async (t) => {
  const f = await fixture(t);
  const t0 = f.now();
  await f.notify("n1", "重启前");
  // 磁盘上有草稿
  const disk = new Store(join(f.dir, "state.json"));
  await disk.load();
  assert.equal(disk.snapshot().coordinatorNotify.p1.timestamps.length, 1);
  // 同一 store 上换一个运行时：限速状态仍在
  const restarted = new Runtime({
    store: f.store,
    secrets: f.runtime.secrets,
    orca: f.runtime.orca,
    connectionFactory: f.runtime.connectionFactory,
    cliPath: f.runtime.cliPath,
    clock: f.runtime.clock,
  });
  restarted.endpoint = "http://127.0.0.1:54321";
  await restarted.start();
  f.advance(1000);
  await assert.rejects(
    restarted.agentAction("p1", {
      action: "notify",
      notificationId: "n2",
      status: "executing",
      text: "重启后一分钟内",
    }),
    (e) => e.retryAt === t0 + 60_000,
  );
});

test("policy：quiet hours 压住 normal（排队附原因）、urgent 直达；snooze 先于 urgent 压住", async (t) => {
  const f = await fixture(t);
  await f.runtime.change((s) => {
    s.settings = { timezone: "Asia/Shanghai", quietStart: 22, quietEnd: 8 };
  });
  f.advance(11 * 3_600_000); // 04:00 UTC → 23:00 上海（静默时段内）
  const quiet = await f.notify("q1", "夜里例行", "executing");
  assert.equal(quiet.status, "queued");
  assert.equal(quiet.queue.reason, "quiet_hours");
  assert.equal(notifyRow(f, "q1").status, "queued");
  assert.equal(f.sent.length, 0);
  f.advance(60_000); // 排队也计数：与 q1 拉开最小间隔
  const urgent = await f.notify("q2", "夜里阻塞", "blocked");
  assert.equal(urgent.status, "sent");
  assert.equal(f.sent.length, 1);
  await f.runtime.change((s) => {
    s.projects.find((p) => p.id === "p1").snoozedUntil = f.now() + 3_600_000;
  });
  f.advance(60_000);
  const snoozed = await f.notify("q3", "暂停期间的阻塞", "blocked");
  assert.equal(snoozed.status, "queued");
  assert.equal(snoozed.queue.reason, "snoozed");
  assert.equal(f.sent.length, 1);
});

test("history 保留协调通知；context(p) 不给项目 Agent", async (t) => {
  const f = await fixture(t);
  const marker = "协调密语Kx7q";
  await f.notify("h1", marker);
  const history = await f.runtime.agentAction("p1", { action: "history" });
  assert.ok(
    history.messages.some(
      (m) =>
        m.kind === "coordinator-notify" &&
        m.text === `${marker}\n\n【执行中】`,
    ),
    "history 必须保留协调通知行",
  );
  const prompt = f.runtime.context(f.runtime.project("p1"));
  assert.ok(!prompt.includes(marker), "context 不得把协调通知喂给 Agent");
  assert.ok(!prompt.includes('"action":"notify"'), "ownerPrompt 不宣传 notify");
});

test("notify 不产生 agent deliveries、不触碰托管路由状态", async (t) => {
  const f = await fixture(t);
  const before = f.store.snapshot().deliveries.length;
  await f.notify("d1", "无交付", "idle");
  const snap = f.store.snapshot();
  assert.equal(snap.deliveries.length, before);
  assert.equal(snap.managedRuntimeRoutes, undefined);
  assert.equal(snap.managedAuthorityFence, undefined);
  assert.equal(snap.messages.filter((m) => m.kind === "coordinator-notify").length, 1);
});

test("已发送协调通知不能替代 introduction；普通出站行仍然可以", async (t) => {
  const f = await fixture(t);
  const clearIntroduction = () =>
    f.runtime.change((s) => {
      s.messages = s.messages.filter((m) => m.kind !== "introduction");
      delete s.projects.find((p) => p.id === "p1").introductionEstablished;
    });
  await clearIntroduction();
  await f.notify("i1", "只有协调通知", "executing");
  await f.runtime.connect("p1");
  let snap = f.store.snapshot();
  assert.equal(
    snap.projects.find((p) => p.id === "p1").introductionEstablished,
    undefined,
    "协调通知的已发送行不得置位 introductionEstablished",
  );
  assert.ok(
    snap.messages.some((m) => m.kind === "introduction"),
    "introduction 仍然补发",
  );
  // 对照：普通出站行已发送则确立
  await clearIntroduction();
  await f.runtime.agentAction("p1", { action: "send", text: "普通进展" });
  await f.runtime.connect("p1");
  snap = f.store.snapshot();
  assert.equal(
    snap.projects.find((p) => p.id === "p1").introductionEstablished,
    true,
  );
});

test("原型键 status 经真实 agentAction 拒绝：「无效的状态。」、零写入、零发送、限速草稿不增长（F-P1B-1）", async (t) => {
  const f = await fixture(t);
  const before = JSON.stringify(f.store.snapshot());
  await assert.rejects(
    f.runtime.agentAction("p1", {
      action: "notify",
      notificationId: "n-proto",
      status: "constructor",
      text: "进展",
    }),
    /无效的状态。/,
  );
  assert.equal(
    JSON.stringify(f.store.snapshot()),
    before,
    "快照逐字节相等（零行、零写入）",
  );
  assert.equal(f.sent.length, 0, "零发送");
  assert.equal(
    f.store.snapshot().coordinatorNotify?.p1?.timestamps?.length ?? 0,
    0,
    "限速草稿不增长",
  );
});
