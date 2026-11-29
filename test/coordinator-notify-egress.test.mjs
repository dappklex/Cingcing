import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-notify-egress-"));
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
    flush: () => runtime.flushMessagesNow({ projectId: "p1" }),
  };
}

// 静默时段 22–08（上海）：normal 紧迫度排队的最简办法。时钟 04:00 UTC =
// 12:00 上海，不在静默段；开静默前先把钟拨到 23:00 上海。
async function quietFixture(t) {
  const f = await fixture(t);
  await f.runtime.change((s) => {
    s.settings = { timezone: "Asia/Shanghai", quietStart: 22, quietEnd: 8 };
    delete s.projects.find((p) => p.id === "p1").lastContactAt;
  });
  f.advance(11 * 3_600_000); // → 23:00 上海
  return f;
}

const notifyRow = (f, notificationId) =>
  f.store
    .snapshot()
    .messages.find(
      (m) =>
        m.kind === "coordinator-notify" &&
        m.coordinatorNotify?.notificationId === notificationId,
    );

test("协调通知发送一次；行出队后重复 flush 不重发", async (t) => {
  const f = await fixture(t);
  await f.notify("once", "只发一次");
  assert.equal(f.sent.length, 1);
  await f.flush();
  await f.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(notifyRow(f, "once").status, "sent");
});

test("过期：normal 29:59 存活 / 30:00 取消（cancelReason=expired）且不再发送", async (t) => {
  const f = await quietFixture(t);
  await f.notify("ttl", "等 30 分钟", "executing");
  assert.equal(notifyRow(f, "ttl").status, "queued");
  assert.equal(f.sent.length, 0);
  f.advance(29 * 60_000 + 59_000);
  await f.flush();
  assert.equal(notifyRow(f, "ttl").status, "queued");
  f.advance(1000);
  await f.flush();
  const row = notifyRow(f, "ttl");
  assert.equal(row.status, "cancelled");
  assert.deepEqual(row.coordinatorNotify.cancelReason, "expired");
  assert.equal(f.sent.length, 0);
  await f.flush();
  assert.equal(f.sent.length, 0);
});

test("过期：urgent 11:59:59 存活 / 12:00:00 取消且不再发送", async (t) => {
  // urgent 绕过静默段，用 snooze（对 urgent 仍生效）让它排队。
  const f = await fixture(t);
  await f.runtime.change((s) => {
    s.projects.find((p) => p.id === "p1").snoozedUntil = f.now() + 13 * 3_600_000;
  });
  await f.notify("ttl-urgent", "等 12 小时", "blocked");
  assert.equal(notifyRow(f, "ttl-urgent").status, "queued");
  f.advance(11 * 3_600_000 + 59 * 60_000 + 59_000);
  await f.flush();
  assert.equal(notifyRow(f, "ttl-urgent").status, "queued");
  f.advance(1000);
  await f.flush();
  const row = notifyRow(f, "ttl-urgent");
  assert.equal(row.status, "cancelled");
  assert.deepEqual(row.coordinatorNotify.cancelReason, "expired");
  assert.equal(f.sent.length, 0);
});

test("篡改行（text/urgency/coordinatorNotify.status/chatId）认领前取消、零发送", async (t) => {
  const f = await quietFixture(t);
  const tamper = (notificationId, mutate) =>
    f.runtime.change((s) => {
      const row = s.messages.find(
        (m) =>
          m.kind === "coordinator-notify" &&
          m.coordinatorNotify?.notificationId === notificationId,
      );
      mutate(row);
    });
  const cases = [
    ["text", (row) => (row.text = "被换掉的正文")],
    ["urgency", (row) => (row.urgency = "urgent")],
    ["coordinatorNotify.status", (row) => (row.coordinatorNotify.status = "blocked")],
    ["chatId", (row) => (row.chatId = "oc_group")],
    ["id", (row) => (row.id = "coordinator-notify-" + "0".repeat(32))],
  ];
  let index = 0;
  for (const [label, mutate] of cases) {
    const key = `tamper-${index++}`;
    f.advance(60_000); // 拉开最小间隔
    await f.notify(key, `原正文 ${key}`, "executing");
    await tamper(key, mutate);
    await f.flush();
    const row = notifyRow(f, key);
    assert.equal(row.status, "cancelled", label);
    assert.equal(row.coordinatorNotify.cancelReason, undefined, label);
  }
  assert.equal(f.sent.length, 0);
});

test("重启：未过期的排队行重启后照常发送；已过期行重启后取消不发送", async (t) => {
  // 未过期：snooze 压住的 urgent 行 → 重启 → snooze 过后仍在 TTL 内 → 送出
  const f = await fixture(t);
  await f.runtime.change((s) => {
    s.projects.find((p) => p.id === "p1").snoozedUntil = f.now() + 25 * 60_000;
  });
  await f.notify("across", "跨重启", "blocked");
  assert.equal(notifyRow(f, "across").status, "queued");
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
  assert.equal(notifyRow(f, "across").status, "queued");
  f.advance(26 * 60_000); // snooze 已过；行龄 26 分钟 < urgent TTL 12 小时
  await restarted.flushMessagesNow({ projectId: "p1" });
  assert.equal(notifyRow(f, "across").status, "sent");
  assert.equal(f.sent.length, 1);

  // 已过期：snooze 压住的 normal 行 → 越过 TTL 之后重启 → 取消、零发送
  await f.runtime.change((s) => {
    s.projects.find((p) => p.id === "p1").snoozedUntil = f.now() + 25 * 60_000;
  });
  await restarted.agentAction("p1", {
    action: "notify",
    notificationId: "stale",
    status: "executing",
    text: "注定过期",
  });
  assert.equal(notifyRow(f, "stale").status, "queued");
  f.advance(31 * 60_000); // snooze 已过；行龄 31 分钟 > normal TTL 30 分钟
  const again = new Runtime({
    store: f.store,
    secrets: f.runtime.secrets,
    orca: f.runtime.orca,
    connectionFactory: f.runtime.connectionFactory,
    cliPath: f.runtime.cliPath,
    clock: f.runtime.clock,
  });
  again.endpoint = "http://127.0.0.1:54322";
  await again.start();
  assert.equal(notifyRow(f, "stale").status, "cancelled");
  assert.deepEqual(notifyRow(f, "stale").coordinatorNotify.cancelReason, "expired");
  assert.equal(f.sent.length, 1);
  await again.flushMessagesNow({ projectId: "p1" });
  assert.equal(f.sent.length, 1);
});

test("协调通知不更新 project.lastContactAt；普通 send 仍然更新", async (t) => {
  const f = await fixture(t);
  const lastContact = () =>
    f.store.snapshot().projects.find((p) => p.id === "p1").lastContactAt;
  const before = lastContact();
  assert.ok(Number.isFinite(before), "开场白先建立了 lastContactAt");
  // 推进时钟：突变「去掉 notify 的 kind 排除」会把 lastContactAt 写成
  // notify 时刻（before+5s），断言才转红——无此前推时钟断言恒真。
  f.advance(5_000);
  await f.notify("lc", "不算联系");
  assert.equal(lastContact(), before);
  f.advance(5_000);
  await f.runtime.agentAction("p1", { action: "send", text: "普通进展" });
  assert.ok(lastContact() > before);
});

test("fence 命中的 notify 行认领前落 cancelled(fenced)、不记 SEND_UNCERTAIN；同键同内容回 duplicate{cancelled}", async (t) => {
  const f = await fixture(t);
  // 入队时已 fence（authority 墓碑）：入队成功，发送认领前被守卫压住。
  await f.runtime.change((s) => {
    s.managedAuthorityFence = { blockedProjectIds: ["p1"], allBlocked: false };
  });
  await f.notify("fen1", "被 fence 压住", "executing");
  await f.flush();
  const row = notifyRow(f, "fen1");
  assert.equal(row.status, "cancelled");
  assert.equal(row.coordinatorNotify.cancelReason, "fenced");
  assert.equal(f.sent.length, 0, "零 wire");
  const project = f.store.snapshot().projects.find((p) => p.id === "p1");
  assert.equal(
    project.componentHealth?.egress?.fault?.code,
    undefined,
    "不记 SEND_UNCERTAIN",
  );
  assert.notEqual(
    project.lastError,
    "发送结果不确定，请检查飞书；系统不会自动重复发送。",
  );
  // F-P1B-2 契约不变：同键同内容重试 → duplicate 原样携带原行结局。
  const retry = await f.notify("fen1", "被 fence 压住", "executing");
  assert.equal(retry.duplicate.status, "cancelled");
  assert.equal(f.sent.length, 0);
});
