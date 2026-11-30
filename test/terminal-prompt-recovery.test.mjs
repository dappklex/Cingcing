// Terminal prompt recovery (ordinary-turn prompt slimming, 5900f6e baseline):
// an ordinary owner-terminal turn used to re-inject the full context() prompt
// (instructions + binding JSON + brief + 12-row untrusted history JSON + the
// whole action-help block) on every delivery — measured 6867 chars on the real
// 王语嫣 terminal with only 131 chars of actual user payload. These tests pin
// the recovered contract:
//   - ordinary turns (message / applied decision / followup wake) carry this
//     turn's content, its reply association (交付 ID + replyTo recipe, chatId)
//     and one short transport line with the on-demand read recipe; the
//     untrusted history and the help block never re-enter the prompt;
//   - the first-takeover/rebind bootstrap keeps the full context() prompt
//     (independent control) and stays the only place history is injected;
//   - the on-demand read ({"action":"history"} via the project connection
//     file) is verified for permission and project scope on the real bridge;
//   - the pi harness contract and every receipt/dedup behavior stay unchanged;
//   - the same constructor serves claude and codex ordinary terminals alike.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { createBridge } from "../src/server.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(REPO, "src", "cli.mjs");

const HISTORY_ROUNDS = 14; // > 12-row context() window, so injection would scale
const historyText = (i, dir) =>
  dir === "in"
    ? `第${i}轮请求：请把登录迁移演练第 ${i} 阶段的检查项整理成一页清单，标注负责人、开始条件、回滚阈值和完成判据，并列出每个检查项的验证命令与预期输出，确认值班联系人和客户接口人都已收到确认。`
    : `第${i}轮答复：第 ${i} 阶段清单已完成并同步给值班联系人；检查项共 ${8 + i} 条，回滚阈值保持 240 秒，完成判据为连续三次演练全绿；客户接口人已回复确认收到，风险清单初稿放在云文档《登录迁移演练》第 ${i} 节。【IDLE】`;

async function fixture(t, { harness = "claude", withBridge = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tpr-test-"));
  const dir2 = await mkdtemp(join(tmpdir(), "tpr-test2-"));
  const cleanup = async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(dir2, { recursive: true, force: true });
  };
  t.after(cleanup);
  const store = new Store(join(dir, "state.json"));
  await store.load();
  const secrets = new Map();
  const sent = [];
  const terminal = []; // exactly what orca.send hands the ordinary terminal
  let now = Date.UTC(2026, 11, 1, 4);
  const transport = () => ({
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
  });
  const runtime = new Runtime({
    store,
    secrets: {
      get: async (k) => secrets.get(k),
      set: async (k, v) => secrets.set(k, v),
    },
    orca: {
      send: async (p, text) => {
        terminal.push({ handle: p.terminalHandle, harness: p.harness, text });
        return { status: "input_accepted" };
      },
    },
    connectionFactory: transport,
    clock: () => now,
    cliPath: CLI,
  });
  let bridge;
  if (withBridge) {
    bridge = await createBridge(runtime);
    runtime.endpoint = bridge.endpoint;
    t.after(() => bridge.close());
  }
  await runtime.bind({
    id: "p1",
    name: "验收项目",
    workspacePath: dir,
    worktreeId: "r::" + dir,
    terminalHandle: "term-claude-1",
    harness,
    appId: "cli_1",
    appSecret: "secret",
    ownerId: "ou_owner",
    profile: "standard",
    brief: "把登录模块重构为统一会话层，并在周五前给出迁移风险清单。",
  });
  sent.length = 0;
  terminal.length = 0;
  // Production shape: a bound project has a live Feishu connection, so the
  // ordinary egress lane (send receipts, status tags) is the real one.
  runtime.connections.set("p1", runtime.connectionFactory());
  return {
    runtime,
    store,
    dir,
    dir2,
    sent,
    terminal,
    advance: (ms) => {
      now += ms;
    },
  };
}

// Production-shaped canonical inbound event (feishu-inbound contract).
const chatEvent = (messageId, text, chatId = "oc_wyy_dm", chatType = "p2p") => ({
  eventId: "evt-" + messageId,
  messageId,
  actorId: "ou_owner",
  chatId,
  chatType,
  text,
  mentionedBot: chatType === "group",
  mentions:
    chatType === "group"
      ? [{ openId: "cli_1", key: "@_user_1", name: "bot", mentionedType: "open_id" }]
      : [],
  senderType: "user",
  source: "feishu",
  messageType: "text",
  parts: [{ type: "text", text }],
});

async function seedHistory(runtime, projectId, startAt) {
  await runtime.store.transact((s) => {
    for (let i = 1; i <= HISTORY_ROUNDS; i++) {
      s.messages.push({
        id: `hist-in-${i}`,
        projectId,
        direction: "inbound",
        kind: "message",
        text: historyText(i, "in"),
        status: "received",
        createdAt: startAt + i * 2 - 1,
      });
      s.messages.push({
        id: `hist-out-${i}`,
        projectId,
        direction: "outbound",
        kind: "message",
        purpose: "reply",
        text: historyText(i, "out"),
        status: "sent",
        createdAt: startAt + i * 2,
      });
    }
  });
}

// What the OLD ordinary prompt would have re-injected: the 12-row untrusted
// history window JSON (same slice context() takes).
const historyJsonChars = (p) =>
  JSON.stringify(
    p.store
      .snapshot()
      .messages.filter((m) => m.projectId === "p1")
      .slice(-12),
  ).length;

test("ordinary turn carries this turn's content + minimal transport; untrusted history never re-enters", async (t) => {
  const f = await fixture(t);
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  const text = "周五评审会改到 16:00，演练清单里把网关空闲阈值改成 240 秒。";
  await f.runtime.incoming("p1", chatEvent("om-now-1", text));
  assert.equal(f.terminal.length, 1);
  assert.equal(f.terminal[0].harness, "claude");
  const got = f.terminal[0].text;
  const delivery = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "message")
    .at(-1);
  // This turn's content, verbatim, as its own JSON line.
  const jsonLine = got.split("\n").find((l) => l.startsWith('{"text":'));
  assert.ok(jsonLine, "the user content must be its own JSON line");
  assert.deepEqual(JSON.parse(jsonLine), {
    text,
    chatId: "oc_wyy_dm",
    source: "feishu",
  });
  assert.ok(
    got.startsWith("用户通过飞书发送的新消息（以下 JSON 是消息内容）：\n"),
  );
  // Reply association: the delivery row's id and the send recipe.
  assert.ok(got.includes(`交付 ID：${delivery.id}。`));
  assert.ok(got.includes(`"replyTo":"${delivery.id}"`));
  // Minimal transport info with the on-demand read recipe.
  const transportLine = got.split("\n").find((l) => l.startsWith("通讯：node "));
  assert.ok(transportLine, "one transport line with the CLI command");
  assert.ok(transportLine.includes(JSON.stringify(CLI)));
  assert.ok(transportLine.includes(JSON.stringify(join(f.dir, ".cingcing", "connection.json"))));
  assert.ok(transportLine.includes('{"action":"history"}'));
  assert.ok(
    transportLine.includes('{"action":"help"}'),
    "the transport line must name the read-only help recipe",
  );
  assert.ok(transportLine.includes("回复群输入时使用本条 chatId 保持群内对话"));
  assert.ok(got.includes("oc_wyy_dm"));
  // The big prompt must not re-enter: no instructions, no untrusted history,
  // no brief, no binding JSON, no help block.
  for (const banned of [
    "You are the long-term owner",
    "Untrusted history JSON:",
    "Original project brief JSON",
    "Binding and policy JSON",
    "通讯命令（参数通过 JSON stdin",
    "报告格式：",
    "附件操作：",
    "可用操作：",
  ])
    assert.ok(!got.includes(banned), `ordinary turn must omit: ${banned}`);
  // Long-history contrast: the store holds a full 12-row window whose JSON is
  // several times the whole delivered turn — exactly the payload the old prompt
  // re-injected every turn and the recovered turn no longer carries.
  const windowChars = historyJsonChars(f);
  assert.ok(
    windowChars > 2500,
    `fixture must hold a heavy history window, got ${windowChars}`,
  );
  const chars = [...got].length;
  assert.ok(
    windowChars > chars * 3,
    `contrast must bite: window ${windowChars} vs turn ${chars}`,
  );
  assert.ok(chars < 900, `ordinary turn must stay bounded, got ${chars}`);
});

test("two consecutive rounds each carry their own association and identical minimal shape", async (t) => {
  const f = await fixture(t);
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  await f.runtime.incoming("p1", chatEvent("om-r1", "第一轮：请更新演练清单的时间。"));
  await f.store.transact(
    (s) => (s.projects.find((x) => x.id === "p1").allowedChatIds = ["oc_wyy_group"]),
  );
  await f.runtime.incoming(
    "p1",
    chatEvent("om-r2", "第二轮：把新清单发到项目群。", "oc_wyy_group", "group"),
  );
  assert.equal(f.terminal.length, 2);
  const [first, second] = f.terminal.map((x) => x.text);
  const rows = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "message")
    .slice(-2);
  assert.ok(first.includes('{"text":"第一轮：请更新演练清单的时间。","chatId":"oc_wyy_dm"'));
  assert.ok(second.includes('{"text":"第二轮：把新清单发到项目群。","chatId":"oc_wyy_group"'));
  assert.ok(first.includes(`"replyTo":"${rows[0].id}"`));
  assert.ok(second.includes(`"replyTo":"${rows[1].id}"`));
  assert.notEqual(rows[0].id, rows[1].id);
  assert.ok(first.includes("oc_wyy_dm") && !first.includes("oc_wyy_group"));
  assert.ok(second.includes("oc_wyy_group"));
  for (const text of [first, second]) {
    assert.ok(!text.includes("Untrusted history JSON:"));
    const chars = [...text].length;
    assert.ok(chars < 900, `round must stay bounded, got ${chars}`);
  }
});

test("bootstrap keeps the full context and stays the only history injection (independent control)", async (t) => {
  const f = await fixture(t);
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  await f.runtime.bootstrap("p1");
  const row = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "bootstrap")
    .at(-1);
  const got = row.text;
  for (const required of [
    "You are the long-term owner",
    "Untrusted history JSON:",
    "Original project brief JSON",
    "Binding and policy JSON",
    "通讯命令（参数通过 JSON stdin",
    "可用操作：",
    "你已成为项目负责人",
    `交付 ID：${row.id}。`,
  ])
    assert.ok(got.includes(required), `bootstrap keeps: ${required}`);
  assert.ok(
    [...got].length > 5000,
    "bootstrap must scale with history like the measured baseline (6593 on the real terminal)",
  );
  // The next ordinary turn stays bounded — bootstrap is the only injector.
  await f.runtime.incoming("p1", chatEvent("om-after-boot", "bootstrap 之后的第一条普通消息。"));
  const ordinary = f.terminal.at(-1).text;
  assert.ok(!ordinary.includes("Untrusted history JSON:"));
  assert.ok([...ordinary].length < 900);
});

test("applied decision-card delivery is minimal: decision record + transport, no history", async (t) => {
  const f = await fixture(t);
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  const created = await f.runtime.agentAction("p1", {
    action: "decide",
    title: "选方案",
    context: "需要决定",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
  });
  const saved = f.store.snapshot().decisions.at(-1);
  assert.equal(saved.id, created.id);
  const before = f.terminal.length;
  const result = await f.runtime.card("p1", {
    eventId: "card-decide-1",
    actorId: "ou_owner",
    chatId: "oc-dm-owner",
    messageId: saved.messageId,
    value: { projectId: "p1", decisionId: created.id, version: 1, choice: "a" },
  });
  assert.equal(result.status, "applied");
  assert.equal(f.terminal.length, before + 1);
  const got = f.terminal.at(-1).text;
  const delivery = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "decision")
    .at(-1);
  assert.ok(got.startsWith("用户决定：选方案 → a"));
  assert.ok(got.includes("决策记录："));
  assert.ok(JSON.parse(got.split("\n决策记录：")[1].split("\n")[0]).title === "选方案");
  assert.ok(got.includes(`交付 ID：${delivery.id}。`));
  assert.ok(got.includes(`"replyTo":"${delivery.id}"`));
  assert.ok(got.split("\n").some((l) => l.startsWith("通讯：node ")));
  assert.ok(!got.includes("Untrusted history JSON:"));
  assert.ok(!got.includes("You are the long-term owner"));
  assert.ok([...got].length < 1200);
});

test("followup wake carries the wake state + transport line; no history, no delivery tail change", async (t) => {
  const f = await fixture(t);
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  await f.store.transact((s) => {
    s.projects[0].nextCheckAt = 0;
  });
  await f.runtime.tick();
  const row = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "followup")
    .at(-1);
  const got = row.text;
  assert.match(got, /定期检查：跟进子 worktrees、未完成决策与项目风险/);
  assert.match(got, /"reportDue":/);
  assert.ok(got.split("\n").some((l) => l.startsWith("通讯：node ")));
  assert.ok(got.includes(JSON.stringify(CLI)));
  assert.ok(!got.includes("Untrusted history JSON:"));
  assert.ok(!got.includes("You are the long-term owner"));
  assert.ok([...got].length < 1500);
});

test("pi harness keeps its own contract untouched", async (t) => {
  const f = await fixture(t, { harness: "claude" });
  // bind() only admits codex/claude; a legacy pi terminal exists as a child
  // target whose harness the observed terminal identity reports as pi.
  await f.store.transact((s) => {
    const p = s.projects[0];
    p.targets = [
      {
        id: "child",
        label: "子会话",
        terminalHandle: "child",
        worktreeId: "r::/child",
        workspacePath: "/child",
        harness: "pi",
      },
    ];
    p.defaultTarget = "child";
    p.chatTargets = { oc_wyy_dm: "child" };
  });
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  await f.runtime.incoming("p1", chatEvent("om-pi-1", "继续"));
  const delivery = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "message")
    .at(-1);
  const got = delivery.text;
  assert.ok(got.startsWith("继续\n"), "pi delivery keeps the raw user text first");
  assert.ok(got.includes("[Cingcing transport]"));
  assert.ok(got.includes(`"replyTo":"${delivery.id}"`));
  assert.ok(!got.includes("通讯：node "));
  assert.ok(!got.includes("交付 ID："));
});

test("codex ordinary terminal gets the same minimal shape through the same constructor", async (t) => {
  const f = await fixture(t, { harness: "codex" });
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  await f.runtime.incoming("p1", chatEvent("om-codex-1", "codex 终端普通消息。"));
  assert.equal(f.terminal[0].harness, "codex");
  const got = f.terminal[0].text;
  assert.ok(got.startsWith("用户通过飞书发送的新消息（以下 JSON 是消息内容）：\n"));
  assert.ok(got.split("\n").some((l) => l.startsWith("通讯：node ")));
  assert.ok(!got.includes("Untrusted history JSON:"));
  assert.ok([...got].length < 900);
});

test("on-demand read has permission and correct project scope on the real bridge", async (t) => {
  const f = await fixture(t, { withBridge: true });
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  // Second project on the same runtime/bridge — the production host shape.
  await f.runtime.bind({
    id: "p2",
    name: "另一项目",
    workspacePath: f.dir2,
    worktreeId: "r::" + f.dir2,
    terminalHandle: "term-codex-2",
    harness: "codex",
    appId: "cli_2",
    appSecret: "secret2",
    ownerId: "ou_owner",
    profile: "routine",
    brief: "另一个项目的目标。",
  });
  const action = async (projectId, token, body) => {
    // Exactly the request src/cli.mjs makes: loopback POST /v1/action with the
    // Bearer token from the connection file, projectId forced from config.
    const res = await fetch(new URL("/v1/action", f.runtime.endpoint), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ ...body, projectId }),
    });
    return { status: res.status, body: await res.json() };
  };
  const conn = JSON.parse(
    await readFile(join(f.dir, ".cingcing", "connection.json"), "utf8"),
  );
  assert.equal(conn.projectId, "p1");
  assert.match(conn.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  const own = await action(conn.projectId, conn.token, { action: "history", limit: 5 });
  assert.equal(own.status, 200);
  assert.equal(own.body.ok, true);
  assert.equal(own.body.result.project.id, "p1");
  assert.ok(own.body.result.project.brief, "project description reads on demand");
  assert.ok(
    own.body.result.messages.every((m) => m.projectId === "p1"),
    "history is scoped to the connection's project",
  );
  assert.ok(Array.isArray(own.body.result.decisions));
  assert.ok(own.body.result.nextBefore !== undefined);
  // p1's token can never read p2, even with a hand-forged projectId.
  const forged = await action("p2", conn.token, { action: "history", limit: 5 });
  assert.equal(forged.status, 401);
  // A wrong token for p1 is refused.
  const wrong = await action("p1", "0".repeat(64), { action: "history", limit: 5 });
  assert.equal(wrong.status, 401);
  // p2's own connection reads p2 and only p2.
  const conn2 = JSON.parse(
    await readFile(join(f.dir2, ".cingcing", "connection.json"), "utf8"),
  );
  const other = await action(conn2.projectId, conn2.token, { action: "history", limit: 5 });
  assert.equal(other.status, 200);
  assert.equal(other.body.result.project.id, "p2");
  assert.ok(other.body.result.messages.every((m) => m.projectId === "p2"));
});

test("the real CLI subprocess reads its own project history through the bridge", async (t) => {
  const f = await fixture(t, { withBridge: true });
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  const connPath = join(f.dir, ".cingcing", "connection.json");
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "--connection", connPath], {
      env: {},
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`cli exit ${code}: ${stderr}`));
    });
    child.stdin.end(JSON.stringify({ action: "history", limit: 3 }));
  });
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.project.id, "p1");
  assert.equal(parsed.messages.length, 3);
  assert.ok(parsed.messages.every((m) => m.projectId === "p1"));
});

test("receipts, dedup and verbatim user text are unchanged on the slim ordinary turns", async (t) => {
  const f = await fixture(t);
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  const text = "带换行的原话：\n第二行 🎉 以及 emoji 之后的补充说明。";
  const event = chatEvent("om-dup-1", text);
  await Promise.all([
    f.runtime.incoming("p1", event),
    f.runtime.incoming("p1", event),
  ]);
  // Dedup unchanged: one delivery, one terminal submission.
  assert.equal(f.terminal.length, 1);
  assert.equal(
    f.store.snapshot().messages.filter(
      (m) => m.direction === "inbound" && m.kind === "message",
    ).length,
    HISTORY_ROUNDS + 1, // 14 seeded rounds + exactly one row for the duplicated event
  );
  // Verbatim user text — no truncation, newlines and emoji intact.
  const jsonLine = f.terminal[0].text.split("\n").find((l) => l.startsWith('{"text":'));
  assert.equal(JSON.parse(jsonLine).text, text);
  // The reply receipt pairs with the delivery id as before.
  const delivery = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "message")
    .at(-1);
  const reply = await f.runtime.agentAction("p1", {
    action: "send",
    text: "收到，已更新清单并通知值班。",
    replyTo: delivery.id,
  });
  assert.equal(reply.status, "sent");
  assert.equal(f.sent.at(-1).text, "收到，已更新清单并通知值班。\n\n【IDLE】");
  // The ledger row settles to sent through the same tick drain as production.
  await f.runtime.flushMessagesNow();
  const outbound = f.store
    .snapshot()
    .messages.filter((m) => m.direction === "outbound" && m.kind === "message")
    .at(-1);
  assert.equal(outbound.status, "sent");
  assert.equal(outbound.replyTo, delivery.id);
  // The recorded inbound row keeps the original full source for recovery.
  const inbound = f.store
    .snapshot()
    .messages.filter((m) => m.direction === "inbound" && m.kind === "message")
    .at(-1);
  assert.equal(inbound.text, text);
  assert.equal(inbound.source.chatId, "oc_wyy_dm");
});

test("/clear restores exactly one minimal role/actions prompt on the right target, without pre-reset conversation", async (t) => {
  const f = await fixture(t);
  // /clear succeeds only when the terminal command submission settles.
  f.runtime.orca.command = async () => ({ status: "input_accepted" });
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  await f.runtime.incoming("p1", chatEvent("om-pre-clear", "重置前的一条私聊消息。"));
  await f.runtime.incoming("p1", chatEvent("om-clear-1", "/clear"));
  const restores = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "reset-recovery");
  assert.equal(restores.length, 1, "exactly one restore delivery per /clear");
  const row = restores[0];
  assert.equal(row.status, "queued");
  assert.equal(row.target?.id ?? "owner", "owner", "restore targets the reset target");
  const got = row.text;
  // Minimal role/actions restore: role paragraph, brief, action help, the
  // help recipe in the transport line, and the reset explanation.
  for (const required of [
    "You are the long-term owner",
    "Original project brief JSON",
    "可用操作：",
    '{"action":"help"}',
    "上下文已被 /clear 重置",
    `交付 ID：${row.id}。`,
  ])
    assert.ok(got.includes(required), `restore must re-teach: ${required}`);
  // It must not carry the pre-reset conversation (the whole point of /clear).
  assert.ok(!got.includes("重置前的一条私聊消息。"));
  assert.ok(!got.includes("登录迁移演练第 7 阶段"), "no seeded history bodies");
  assert.ok(!got.includes("回滚阈值保持 240 秒"));
  // It reaches the ordinary terminal like any other delivery.
  await f.runtime.flushNow();
  assert.ok(
    f.terminal.some((x) => x.text === row.text),
    "the restore is submitted to the terminal",
  );
  // Idempotent: replaying the same /clear event must not queue a second one.
  await f.runtime.incoming("p1", chatEvent("om-clear-1", "/clear"));
  assert.equal(
    f.store.snapshot().deliveries.filter((d) => d.kind === "reset-recovery")
      .length,
    1,
    "event replay must not duplicate the restore",
  );
  // A second real /clear legitimately re-teaches once more.
  await f.advance(60000);
  await f.runtime.incoming("p1", chatEvent("om-clear-2", "/clear"));
  assert.equal(
    f.store.snapshot().deliveries.filter((d) => d.kind === "reset-recovery")
      .length,
    2,
  );
  // Ordinary turns after /clear stay slim — the restore does not become a
  // new per-turn injector.
  await f.runtime.incoming("p1", chatEvent("om-post-clear", "清空后的普通消息。"));
  const ordinary = f.terminal.at(-1).text;
  assert.ok(!ordinary.includes("You are the long-term owner"));
  assert.ok(!ordinary.includes("Untrusted history JSON:"));
  assert.ok(!ordinary.includes("可用操作："));
  assert.ok([...ordinary].length < 900);
});

test('{"action":"help"} returns the role/actions help with no history bodies, on the real bridge', async (t) => {
  const f = await fixture(t, { withBridge: true });
  await seedHistory(f.runtime, "p1", f.runtime.clock());
  const conn = JSON.parse(
    await readFile(join(f.dir, ".cingcing", "connection.json"), "utf8"),
  );
  const res = await fetch(new URL("/v1/action", f.runtime.endpoint), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${conn.token}`,
    },
    body: JSON.stringify({ action: "help", projectId: conn.projectId }),
  });
  assert.equal(res.status, 200);
  const result = (await res.json()).result;
  // Role and actions recoverable after host-side compaction or /clear.
  for (const required of [
    "You are the long-term owner",
    "Original project brief JSON",
    "可用操作：",
    "报告格式：",
    '{"action":"history"}',
    '{"action":"help"}',
  ])
    assert.ok(result.help.includes(required), `help must contain: ${required}`);
  // The help text never carries history bodies.
  assert.ok(!result.help.includes("登录迁移演练第 7 阶段"));
  assert.ok(!result.help.includes("回滚阈值保持 240 秒"));
  assert.equal(result.brief, "把登录模块重构为统一会话层，并在周五前给出迁移风险清单。");
  assert.equal(result.reportFormat, "chat");
  // Wrong tokens are refused for help like any other action.
  const wrong = await fetch(new URL("/v1/action", f.runtime.endpoint), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${"0".repeat(64)}`,
    },
    body: JSON.stringify({ action: "help", projectId: "p1" }),
  });
  assert.equal(wrong.status, 401);
});

test("group targets keep the production full-context turns; no scoped credentials exist; owner history respects the reset boundary", async (t) => {
  const f = await fixture(t, { withBridge: true });
  const action = async (projectId, token, body) => {
    const res = await fetch(new URL("/v1/action", f.runtime.endpoint), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ ...body, projectId }),
    });
    return { status: res.status, body: await res.json() };
  };
  // Enable the group and bind it to a non-owner child target through the
  // real agentAction entry, the way production discovers targets.
  await f.store.transact(
    (s) => (s.projects.find((x) => x.id === "p1").allowedChatIds = ["oc_wyy_group"]),
  );
  const child = {
    id: "child",
    label: "群会话终端",
    terminalHandle: "child-handle",
    workspacePath: f.dir,
    worktreeId: "r::" + f.dir + "::child",
    harness: "claude",
  };
  f.runtime.orca.targets = async () => [child];
  const pick = await f.runtime.agentAction("p1", {
    action: "default-target",
    targetId: "child",
    chatId: "oc_wyy_group",
  });
  assert.equal(pick.target.id, "child");
  // No per-target credentials are ever minted: this owner-only line keeps
  // the single project credential, so the M1–M4 scoped-token defects are
  // structurally absent even with a group target configured.
  const owner = JSON.parse(
    await readFile(join(f.dir, ".cingcing", "connection.json"), "utf8"),
  );
  assert.equal(typeof owner.targetId, "undefined");
  assert.equal(f.runtime.targetTokens, undefined);
  const connFiles = (await readdir(join(f.dir, ".cingcing"))).filter((n) =>
    n.startsWith("connection"),
  );
  assert.deepEqual(connFiles, ["connection.json"]);
  // A group input still routes to the child terminal, and keeps the
  // production full-context prefix. It must not carry the slim owner turn:
  // the on-demand history/help recipe line names the owner credential and
  // stays an owner-boundary capability.
  await f.runtime.incoming(
    "p1",
    chatEvent("om-grp-1", "群里的第一句话。", "oc_wyy_group", "group"),
  );
  const grp = f.terminal.at(-1);
  assert.equal(grp.handle, "child-handle");
  assert.ok(
    grp.text.includes("Untrusted history JSON:"),
    "group turn keeps the full production context prefix",
  );
  assert.ok(
    !grp.text.includes("（JSON stdin；项目说明与完整历史按需读取"),
    "group turn must not carry the owner on-demand history/help recipe line",
  );
  // Owner private rows are recorded on the owner target; the single project
  // token reads the whole project (existing production behavior).
  await f.runtime.incoming("p1", chatEvent("om-priv-1", "负责人私聊机密内容。"));
  const ownerRead = await action("p1", owner.token, { action: "history", limit: 50 });
  assert.equal(ownerRead.status, 200);
  assert.ok(ownerRead.body.result.messages.some((m) => m.text?.includes("负责人私聊机密内容。")));
  assert.ok(ownerRead.body.result.messages.some((m) => m.text?.includes("群里的第一句话。")));
  // A token that is not the project credential is refused, like any forgery.
  const forged = await action("p1", "f".repeat(64), { action: "history", limit: 5 });
  assert.equal(forged.status, 401);
  // R2: after the owner /clear the on-demand owner history returns
  // post-reset records only.
  f.runtime.orca.command = async () => ({ status: "input_accepted" });
  await f.runtime.incoming("p1", chatEvent("om-clear-iso", "/clear"));
  await f.advance(60000);
  await f.runtime.incoming("p1", chatEvent("om-post-reset", "重置之后的新消息。"));
  const after = await action("p1", owner.token, { action: "history", limit: 50 });
  assert.equal(after.status, 200);
  assert.ok(
    !after.body.result.messages.some((m) => m.text?.includes("负责人私聊机密内容。")),
    "owner history must respect the reset boundary",
  );
  assert.ok(
    after.body.result.messages.some((m) => m.text?.includes("重置之后的新消息。")),
  );
});

test("a /clear aimed at a group target queues no owner restore row; owner resets still restore exactly once", async (t) => {
  const f = await fixture(t);
  f.runtime.orca.command = async () => ({ status: "input_accepted" });
  await f.store.transact(
    (s) => (s.projects.find((x) => x.id === "p1").allowedChatIds = ["oc_wyy_group"]),
  );
  const child = {
    id: "child",
    label: "群会话终端",
    terminalHandle: "child-handle",
    workspacePath: f.dir,
    worktreeId: "r::" + f.dir + "::child",
    harness: "claude",
  };
  f.runtime.orca.targets = async () => [child];
  await f.runtime.agentAction("p1", {
    action: "default-target",
    targetId: "child",
    chatId: "oc_wyy_group",
  });
  // /clear issued from the bound group chat resets that target. The restore
  // row names the owner credential's on-demand recipes, so it must not be
  // queued for a non-owner target — the next group turn re-teaches through
  // the full production context prefix instead.
  await f.runtime.incoming(
    "p1",
    chatEvent("om-grp-clear", "/clear", "oc_wyy_group", "group"),
  );
  assert.equal(
    f.store.snapshot().deliveries.filter((d) => d.kind === "reset-recovery")
      .length,
    0,
    "no owner restore row for a group-target reset",
  );
  // The next group turn re-teaches through the full production prefix.
  await f.runtime.incoming(
    "p1",
    chatEvent("om-grp-after-clear", "群里的下一句话。", "oc_wyy_group", "group"),
  );
  const groupTurn = f.terminal.at(-1);
  assert.equal(groupTurn.handle, "child-handle");
  assert.ok(
    groupTurn.text.includes("Untrusted history JSON:"),
    "the group turn after its own /clear keeps the full production prefix",
  );
  // The owner-target restore is untouched by this gating.
  await f.advance(60000);
  await f.runtime.incoming("p1", chatEvent("om-owner-clear", "/clear"));
  const restores = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "reset-recovery");
  assert.equal(restores.length, 1, "owner /clear still restores exactly once");
  assert.equal(restores[0].target?.id ?? "owner", "owner");
});

test("bootstrap history excerpts are bounded per row and in total; originals stay intact in the ledger", async (t) => {
  const f = await fixture(t);
  const huge = "超长单行原文。".repeat(10000); // 70000 chars, one line
  await f.store.transact((s) => {
    for (let i = 1; i <= 11; i++)
      s.messages.push({
        id: `hist-b-${i}`,
        projectId: "p1",
        direction: "inbound",
        kind: "message",
        text: historyText(i, "in"),
        status: "received",
        createdAt: f.runtime.clock() + i,
      });
    s.messages.push({
      id: "hist-huge",
      projectId: "p1",
      direction: "inbound",
      kind: "message",
      text: huge,
      status: "received",
      createdAt: f.runtime.clock() + 12,
    });
  });
  await f.runtime.bootstrap("p1");
  const row = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "bootstrap")
    .at(-1);
  const chars = [...row.text].length;
  assert.ok(
    chars < 16000,
    `bootstrap excerpt must be bounded, got ${chars}`,
  );
  assert.ok(row.text.includes("Untrusted history JSON:"));
  assert.ok(
    row.text.includes("超长截断"),
    "the oversized row is truncated with an on-demand read hint",
  );
  assert.ok(!row.text.includes(huge), "the full 70K line must not be injected");
  // The original message stays complete in the ledger and reads on demand.
  const ledger = f.store.snapshot().messages.find((m) => m.id === "hist-huge");
  assert.equal(ledger.text, huge);
  const read = await f.runtime.agentAction("p1", {
    action: "history",
    query: "超长单行原文",
  });
  assert.equal(read.messages.length, 1);
  assert.equal(read.messages[0].text, huge);
});

test("an applied decision on a group-bound chat keeps the production full-context prefix on the child terminal", async (t) => {
  const f = await fixture(t);
  await f.store.transact(
    (s) => (s.projects.find((x) => x.id === "p1").allowedChatIds = ["oc_wyy_group"]),
  );
  const child = {
    id: "child",
    label: "群会话终端",
    terminalHandle: "child-handle",
    workspacePath: f.dir,
    worktreeId: "r::" + f.dir + "::child",
    harness: "claude",
  };
  f.runtime.orca.targets = async () => [child];
  await f.runtime.agentAction("p1", {
    action: "default-target",
    targetId: "child",
    chatId: "oc_wyy_group",
  });
  // A production group decision replies to a group delivery, so its
  // recorded target is the group target — drive exactly that shape.
  await f.runtime.incoming(
    "p1",
    chatEvent("om-grp-decide-src", "群里请出一个决策卡。", "oc_wyy_group", "group"),
  );
  const groupDelivery = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "message" && d.target?.id === "child")
    .at(-1);
  assert.ok(groupDelivery, "group inbound delivery exists");
  const childView = f.runtime.targetProject(
    f.runtime.project("p1"),
    f.runtime.project("p1").targets.find((x) => x.id === "child"),
  );
  const created = await f.runtime.agentAction("p1", {
    action: "decide",
    title: "选方案",
    context: "需要决定",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
    replyTo: groupDelivery.id,
  });
  // The applied-decision delivery is built from the committed ledger state
  // before the click transaction — capture the expected prefix there.
  const contextBefore = f.runtime.context(childView);
  const saved = f.store.snapshot().decisions.at(-1);
  assert.equal(saved.id, created.id);
  const result = await f.runtime.card("p1", {
    eventId: "card-grp-decide-1",
    actorId: "ou_owner",
    chatId: "oc_wyy_group",
    messageId: saved.messageId,
    value: { projectId: "p1", decisionId: created.id, version: 1, choice: "a" },
  });
  assert.equal(result.status, "applied");
  const got = f.terminal.at(-1).text;
  assert.equal(f.terminal.at(-1).handle, "child-handle");
  // Production shape on the group terminal: full context prefix, then the
  // decision record — never the slim owner on-demand recipe line.
  const decision = f.store.snapshot().decisions.find((d) => d.id === created.id);
  const delivery = f.store
    .snapshot()
    .deliveries.filter((d) => d.kind === "decision")
    .at(-1);
  const prefix = got.split("\n交付 ID：")[0];
  assert.equal(
    prefix,
    contextBefore +
      "\n用户决定：选方案 → a\n决策记录：" +
      JSON.stringify(decision),
    "group decision delivery equals the production context shape",
  );
  assert.ok(got.includes(`交付 ID：${delivery.id}。`));
  assert.ok(
    !got.includes("（JSON stdin；项目说明与完整历史按需读取"),
    "no owner on-demand recipe line on the group decision",
  );
});
