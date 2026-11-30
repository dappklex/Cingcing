// 本轮合并（0332a14 + 0765517 + 6760af3）的隔离双项目集成钉：
// 一个场景里同时存在「已发送的协调通知行」与「已发送的状态通知行」，
// 逐条验证合并裁决的四处排除（context 两处 + lastContactAt 两处）——
// 去掉任意一行，本文件对应断言即红。隔离 fake transport，零真实出站。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { STATUS_NOTICE_KIND } from "../src/status-notice.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cingcing-status-int-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir1 = join(root, "p1");
  const dir2 = join(root, "p2");
  execFileSync("git", ["init", "--quiet", dir1]);
  execFileSync("git", ["init", "--quiet", dir2]);
  const store = new Store(join(root, "state.json"));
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
      send: async (p, text) => {
        prompts.push({ projectId: p.id, text });
        return { status: "input_accepted" };
      },
    },
    connectionFactory: () => transport,
    clock: () => now,
    cliPath: "/app/cli.mjs",
  });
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
      ownerId: "ou_owner",
      profile: "standard",
    });
  await bind("p1", "项目一", dir1, "term1", "cli_1");
  await bind("p2", "项目二", dir2, "term2", "cli_2");
  // 两个项目的开场白都已在 bind 里发送并建立 lastContactAt。
  sent.length = 0;
  prompts.length = 0;
  return {
    runtime,
    store,
    root,
    dir1,
    dir2,
    sent,
    prompts,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    project: (id) => runtime.project(id),
    context: (id) => runtime.context(runtime.project(id)),
  };
}

const sessionAnchor = (dir) => ({
  version: 1,
  worktreeId: "r::" + dir,
  workspacePath: dir,
  harness: "codex",
  providerId: "provider1",
  providerKey: "session_id",
  transcriptPath: join(dir, "session.jsonl"),
});

const nativeSnapshot = (dir, term, { turn, stable = true, ...extra } = {}) => ({
  identity: `${term}:pty1:provider1`,
  complete: true,
  stable,
  pending: [],
  completions: [],
  sessionAnchor: sessionAnchor(dir),
  ...(turn ? { currentTurn: { ...turn, stable } } : {}),
  ...extra,
});

test("双项目隔离：两种通知不进上下文、不动联系时间，协调通知不双发，业务回复带标签回原私聊", async (t) => {
  const f = await fixture(t);

  // p1 先建立已验证的 native 会话；p2 空闲（带 currentTurn:null 键）。
  f.runtime.native = {
    read: async (p) =>
      p.id === "p1"
        ? nativeSnapshot(f.dir1, "term1")
        : nativeSnapshot(f.dir2, "term2", { currentTurn: null }),
  };
  await f.runtime.syncNative();
  f.runtime.orca.send = async (p, prompt) => {
    f.prompts.push({ projectId: p.id, text: prompt });
    f.advance(5000);
    return { status: "turn_started" };
  };
  await f.runtime.incoming("p1", {
    eventId: "e1",
    messageId: "m1",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "dm",
    text: "开始任务",
  });
  const d1 = f.store.snapshot().deliveries.at(-1);
  assert.equal(d1.projectId, "p1");

  // 基线在状态通知发送「之前」取证：去掉任一 lastContactAt 排除，
  // 下面的等值断言才会转红（后取证会把突变值吞进基线，钉无判别力）。
  const contact0 = f.project("p1").lastContactAt;
  const contactP2 = f.project("p2").lastContactAt;
  assert.ok(Number.isFinite(contact0), "开场白先建立了 p1 联系时间");
  assert.ok(Number.isFinite(contactP2), "开场白先建立了 p2 联系时间");

  // receipt-start 过稳定窗 → 恰好一条 start 状态通知，发回原私聊 dm。
  f.runtime.native = {
    read: async (p) =>
      p.id === "p1"
        ? nativeSnapshot(f.dir1, "term1", { currentTurn: null })
        : nativeSnapshot(f.dir2, "term2", { currentTurn: null }),
  };
  f.advance(25000);
  await f.runtime.syncNative();
  const notices = f.store
    .snapshot()
    .messages.filter((m) => m.kind === STATUS_NOTICE_KIND);
  assert.equal(notices.length, 1);
  const notice = notices[0];
  assert.equal(notice.projectId, "p1");
  assert.equal(notice.status, "sent");
  assert.equal(notice.chatId, "dm");
  assert.ok(notice.text.endsWith("【执行中】"));
  const noticeWire = f.sent.find((w) => w.uuid === notice.id);
  // 状态通知按交付来源回原私聊（receiveId = 原会话 chatId dm）。
  assert.equal(noticeWire.receiveId, "dm");
  assert.equal(noticeWire.text, notice.text);

  // 协调通知：sent、发 owner 私聊、wire 文本带运行时追加的标签。
  f.advance(5000);
  const receipt = await f.runtime.agentAction("p1", {
    action: "notify",
    notificationId: "coord-1",
    status: "executing",
    text: "进展通报",
  });
  assert.equal(receipt.status, "sent");
  const coordRow = f.store
    .snapshot()
    .messages.find(
      (m) =>
        m.kind === "coordinator-notify" &&
        m.coordinatorNotify?.notificationId === "coord-1",
    );
  assert.equal(coordRow.projectId, "p1");
  assert.equal(coordRow.text, "进展通报\n\n【执行中】");
  const coordWire = f.sent.find((w) => w.uuid === coordRow.id);
  assert.equal(coordWire.receiveId, "ou_owner");
  assert.equal(coordWire.text, "进展通报\n\n【执行中】");

  // 同键同内容重复调用：duplicate 原样返回，零 wire 双发。
  const afterNotices = f.sent.length;
  const dup = await f.runtime.agentAction("p1", {
    action: "notify",
    notificationId: "coord-1",
    status: "executing",
    text: "进展通报",
  });
  assert.ok(dup.duplicate);
  assert.equal(dup.duplicate.id, coordRow.id);
  assert.equal(dup.duplicate.status, "sent");
  assert.equal(f.sent.length, afterNotices, "重复协调通知零 wire");

  // 两种通知都不刷新项目联系时间（合并裁决的两处 lastContactAt 排除）。
  assert.equal(f.project("p1").lastContactAt, contact0);
  assert.equal(f.project("p2").lastContactAt, contactP2);

  // 业务回复：发往原私聊、状态标签完整、联系时间刷新。
  f.advance(65000);
  await f.runtime.agentAction("p1", { action: "send", text: "业务回复：阶段完成" });
  const bizRow = f.store
    .snapshot()
    .messages.filter((m) => m.kind === "message" && m.direction === "outbound")
    .at(-1);
  assert.equal(bizRow.status, "sent");
  const bizWire = f.sent.find((w) => w.uuid === bizRow.id);
  assert.equal(bizWire.receiveId, "ou_owner");
  assert.equal(bizWire.text, "业务回复：阶段完成\n\n【IDLE】");
  assert.ok(f.project("p1").lastContactAt > contact0, "普通 send 刷新联系时间");
  assert.equal(f.project("p2").lastContactAt, contactP2, "p1 的活动不波及 p2");

  // 合并裁决的两处 context 排除：两种通知都不进 owner 上下文，
  // 业务回复仍在历史里；ownerPrompt 不宣传 notify 动作。
  const c1 = f.context("p1");
  const c2 = f.context("p2");
  assert.doesNotMatch(c1, /进展通报/);
  assert.doesNotMatch(c1, /已开始处理这条消息/);
  assert.doesNotMatch(c1, /"action":"notify"/);
  assert.match(c1, /业务回复：阶段完成/);
  assert.doesNotMatch(c2, /进展通报|已开始处理这条消息|业务回复：阶段完成|开始任务/);

  // 跨项目隔离：通知行与限速草稿都只挂在 p1 名下。
  const s = f.store.snapshot();
  assert.equal(
    s.messages.filter(
      (m) => m.kind === STATUS_NOTICE_KIND && m.projectId === "p2",
    ).length,
    0,
  );
  assert.equal(
    s.messages.filter(
      (m) => m.kind === "coordinator-notify" && m.projectId === "p2",
    ).length,
    0,
  );
  assert.ok(s.coordinatorNotify.p1, "限速草稿挂在 p1");
  assert.equal(s.coordinatorNotify.p2, undefined);
});
