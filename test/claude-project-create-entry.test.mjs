// Project creation from the owner's private chat on the normal managed Claude
// route. The composition is src-direct createAtomicPlugin over the isolated
// Feishu stand-in, the real Claude Code CLI and the loopback model — nothing
// reaches Feishu, a host or a live gateway, and no real application is
// registered. The 11:14 request, with its name and goal replaced by synthetic
// ones, is sent at the production-equivalent entry. The facts pinned here:
//   A. the request creates exactly one project through Lifecycle, attributed
//      to the source project, owner, app and message; the authorization link
//      reaches the same owner; no model turn and nothing on the source
//      project's owner terminal — the new project's own owner agent is
//      initialized on its own terminal; its redelivery, a same-name resend and
//      the 11:18 authorization create nothing;
//   B. a reply, a negation and a question are ordinary conversation;
//   C. a direct request without a usable name gets the form to send;
//   D. a stranger and a group chat never reach the creation;
//   E. a creation a restart interrupted, a shutdown cancelled or whose receipt
//      never reached the owner is reconciled from its record on the next live
//      transport — reported, never created again.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createAtomicPlugin } from "../src/main.mjs";
import { Store } from "../src/core.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import { trailingStatusTag } from "../src/status-tag.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

const executable = await (async () => {
  const run = promisify(execFile);
  for (const candidate of [
    process.env.CLAUDE_CODE_EXECUTABLE,
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter(Boolean)) {
    try {
      const binary = await realpath(candidate);
      const { stdout } = await run(binary, ["--version"], {
        env: { PATH: process.env.PATH },
        timeout: 20000,
      });
      if (stdout.trim().startsWith("2.1.81 ")) return binary;
    } catch {}
  }
  return null;
})();
const skip = executable ? false : "Claude Code 2.1.81 is not installed";

// The 11:14 request with synthetic identifiers: same shape, no real project.
const NAME = "合成验收项目1130";
const GOAL =
  "合成验收专用测试——验证私聊创建入口至新项目初始化与负责人绑定；一次性测试，不承载业务工作。";
const REQUEST = `请创建一个测试项目，名称「${NAME}」，目标：${GOAL}`;
// The 11:18 statement about operation permission: conversation, never a request.
const PERMISSION = "可以创建项目了，我授权你创建";
const REPLY = "收到，这是普通会话回复。";
const target = { projectId: "p", ownerId: "FAKE-OWNER", appId: "FAKE-APP" };
const channel = "dm:FAKE-OWNER";
const approvalId =
  "claude-dm:" +
  createHash("sha256")
    .update(JSON.stringify(["claude-loopback", "p", channel, "FAKE-OWNER", "FAKE-APP"]))
    .digest("hex");
const contract =
  "You answer the project owner's current Feishu message using only this conversation.";

const rawEventFor = (
  messageId,
  text,
  { chat = "oc_dm", actor = target.ownerId, chatType = "p2p", parent, root } = {},
) => ({
  event_id: "evt_" + messageId,
  sender: { sender_type: "user", sender_id: { open_id: actor } },
  message: {
    message_id: messageId,
    chat_id: chat,
    chat_type: chatType,
    message_type: "text",
    content: JSON.stringify({ text }),
    ...(parent ? { parent_id: parent } : {}),
    ...(root ? { root_id: root } : {}),
  },
});

// The wire element is the body, a blank line, and the trailing status tag.
const bodyOf = (t) => {
  const tag = trailingStatusTag(t);
  return (tag === null ? t : t.slice(0, t.length - tag.length)).trim();
};
const textOf = (request) => {
  try {
    return bodyOf(JSON.parse(request.data.content).text);
  } catch {
    return "";
  }
};
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One isolated site per test: a seeded source project "p" under the managed
// Claude route, a loopback model that answers one fixed sentence, and the
// registration, provisioning and terminal send replaced by recorders.
async function harness(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "claude-project-create-")));
  const model = await localModel(() => Promise.resolve({ type: "text", text: REPLY }));
  const outbound = [],
    legacy = [],
    registrations = [],
    provisions = [],
    gates = [],
    steps = [];
  const knobs = { holdRegistration: false, failReceipt: false, release: null };
  const f = await fixture(null, {
    base,
    wsFixture(n) {
      gates[n - 1] ??= new Int32Array(new SharedArrayBuffer(64));
      steps[n - 1] ??= [];
      return { gate: gates[n - 1].buffer, rawSteps: steps[n - 1] };
    },
    onRestClient(client) {
      client.im.message.create = async (request) => {
        if (knobs.failReceipt && /已收到创建请求/.test(request.data.content)) {
          knobs.failReceipt = false;
          throw new Error("feishu send unavailable");
        }
        outbound.push(request);
        return { code: 0, data: { message_id: "om_out" + outbound.length } };
      };
    },
  });
  // Every plugin this harness composes is closed at teardown, the newest first.
  const plugins = [];
  const cleanups = [
    async () => {
      for (const plugin of plugins.reverse()) await plugin.close();
      await rm(base, { recursive: true, force: true });
    },
    async () => model.close(),
  ];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
  });
  await f.seed();
  const ledgerPath = join(f.domain.actualRoot, "managed-claude.sqlite");
  const eventually = async (fn, label, timeout = 30000) => {
    const end = Date.now() + timeout;
    for (;;) {
      const result = await fn();
      if (result) return result;
      if (Date.now() >= end) {
        const g = gates[0];
        t.diagnostic(
          `timed out waiting for ${label}; gate(emitted,acks,acked,starts,events,closes)=${g ? [0, 2, 4, 5, 6, 11].map((i) => Atomics.load(g, i)) : null}`,
        );
        assert.ok(false, "waiting for " + label);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const emit = (gate) => {
    Atomics.add(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  const activate = async (pSteps = []) => {
    const next = f.counts.workers + 1;
    gates[next - 1] ??= new Int32Array(new SharedArrayBuffer(64));
    steps[next - 1] = pSteps;
    const before = f.callbacks.length;
    const plugin = createAtomicPlugin(
      f.host,
      {
        ...f.config,
        assertOwnerPilotSiteCurrent() {},
        ownerPilotStartupInputs: {
          sourceCommit: launch.buildSourceCommit,
          stableAdministratorInputs: true,
          independentConfigServer: "absent",
        },
        managedClaudeRouting: {
          projects: [target],
          profile: {
            id: "claude-loopback",
            provider: "claude",
            mode: "fixture",
            executable,
            model: "claude-sonnet-4-6",
            contractVersion: "claude-dm-v1",
            contract,
            endpoint: model.endpoint,
          },
        },
      },
      {
        native: null,
        registerBot: async ({ name, onUrl }) => {
          registrations.push(name);
          if (knobs.holdRegistration) {
            knobs.holdRegistration = false;
            await new Promise((resolve) => (knobs.release = resolve));
          } else await onUrl("https://open.feishu.cn/FAKE-AUTH", { expireIn: 600 });
          return {
            appId: "FAKE-NEW-APP",
            appSecret: "FAKE-NEW-SECRET",
            ownerId: "FAKE-OWNER",
            brand: "feishu",
          };
        },
        orca: {
          async workspaces() {
            return [];
          },
          async send(project, text) {
            legacy.push({ terminal: project?.terminalHandle, text });
            return { status: "input_accepted" };
          },
          async provision(path) {
            provisions.push(path);
            return { worktreeId: "FAKE-NEW-W", terminalHandle: "FAKE-NEW-T" };
          },
        },
      },
    );
    plugins.push(plugin);
    f.handle = plugin;
    const instance = await plugin.ready;
    await instance.recovery;
    await eventually(() => f.callbacks.length >= before + 1, "connection", 20000);
    assert.equal(f.callbacks[before].appId, "FAKE-APP", "the source project connects first");
    return { plugin, instance, gate: gates[next - 1] };
  };
  const ledger = () => {
    if (!existsSync(ledgerPath))
      return { claims: [], fences: [], turns: 0, dispatches: 0, enrollments: 0 };
    const db = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
      const has = (name) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !==
        undefined;
      const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
      const count = (name) => (has(name) ? rows(`SELECT COUNT(*) AS n FROM ${name}`)[0].n : 0);
      return {
        claims: rows(
          "SELECT project, channel, message_id, event_id, actor_id, pending_event FROM claude_dm_sources ORDER BY claimed_at",
        ),
        fences: rows(
          "SELECT message_id, reason FROM claude_fenced_sources ORDER BY fenced_at",
        ),
        turns: count("managed_turns"),
        dispatches: count("managed_dispatches"),
        enrollments: count("managed_enrollments"),
      };
    } finally {
      db.close();
    }
  };
  // A claim a previous process wrote: the route's own registration rows plus
  // the receipt with its canonical pending event.
  const seedClaim = (messageId, text, options) => {
    const event = parseFeishuInbound(rawEventFor(messageId, text, options), "FAKE-BOT");
    const store = new ConversationStore(ledgerPath, { claudeRouting: true });
    try {
      store.registerAgent({ projectId: "p", agentId: "claude" });
      store.registerChannel({
        projectId: "p",
        channelId: channel,
        kind: "private",
        mainAgentId: "claude",
      });
      assert.equal(
        store.claimClaudeSource({
          projectId: "p",
          channelId: channel,
          messageId,
          eventId: event.eventId,
          actorId: event.actorId,
          claimedAt: 1,
          pendingEvent: JSON.stringify({ v: 1, approvalId, event }),
        }),
        true,
      );
    } finally {
      store.close();
    }
  };
  const seedOnboarding = async (row) => {
    const store = new Store(join(f.domain.actualRoot, "state.json"));
    await store.load();
    await store.transact((s) => {
      s.onboardings ??= [];
      s.onboardings.push(row);
    });
  };
  // Between activations only: a receipt that reached the owner while the
  // process died before its fence was written.
  const deleteFence = (messageId) => {
    const db = new DatabaseSync(ledgerPath, { timeout: 10000 });
    try {
      db.prepare("DELETE FROM claude_fenced_sources WHERE message_id=?").run(messageId);
    } finally {
      db.close();
    }
  };
  return {
    base,
    activate,
    eventually,
    emit,
    ledger,
    seedClaim,
    seedOnboarding,
    deleteFence,
    knobs,
    get outbound() {
      return outbound;
    },
    // Everything the route itself sent to the owner's chat.
    get receipts() {
      return outbound
        .filter(
          (o) => o.data.receive_id === "oc_dm" && o.params?.receive_id_type === "chat_id",
        )
        .map(textOf);
    },
    get sent() {
      return outbound.map(textOf);
    },
    get modelRequests() {
      return model.requests.length;
    },
    get registrations() {
      return registrations;
    },
    get provisions() {
      return provisions;
    },
    get legacy() {
      return legacy;
    },
    get values() {
      return f.values;
    },
    get callbacks() {
      return f.callbacks;
    },
  };
}

test("the reconcile sentence names the record's own state and never promises a new creation", async () => {
  const { claudeProjectCreateReconcileText } = await import("../src/managed-claude-routing.mjs");
  const id = "11111111-2222-4333-8444-555555555555";
  const text = (status) => claudeProjectCreateReconcileText({ id, name: NAME, status });
  assert.match(text("authorizing"), new RegExp(`项目「${NAME}」已在创建中（登记号 11111111）`));
  assert.match(text("authorizing"), /未重复创建/);
  assert.match(text("creating"), /已在创建中/);
  assert.match(text("verifying"), /已创建并登记/);
  assert.match(text("complete"), /已创建并登记/);
  assert.match(text("complete"), /请在面板核对初始化状态/);
  for (const status of ["cancelled", "interrupted", "failed"])
    assert.match(text(status), new RegExp(`此前的创建未完成（${status}）`));
  assert.match(text("interrupted"), /请先在面板核对已有资源，再决定是否重新发起/);
  assert.doesNotMatch(text("interrupted"), /已创建|正在创建/);
});

test(
  "A: the 11:14 request creates exactly one project on the managed route — registered, attributed to its source, initialized — and nothing else creates anything",
  { timeout: 300000 },
  async (t) => {
    if (skip) return t.skip(skip);
    const h = await harness(t);
    const a = await h.activate([
      rawEventFor("om_create_1", REQUEST),
      rawEventFor("om_create_1", REQUEST), // Feishu-style redelivery of the same source
      rawEventFor("om_create_2", REQUEST), // the owner sends the same request again as a new message
      rawEventFor("om_perm_1", PERMISSION), // the 11:18 statement about permission
    ]);
    h.emit(a.gate); // om_create_1
    await h.eventually(() => h.receipts.length >= 1, "the creation receipt", 120000);
    assert.match(h.receipts[0], /已收到创建请求/, "a creation request is answered by the route, not by a model turn");
    assert.match(h.receipts[0], new RegExp(`正在创建项目「${NAME}」`));
    assert.match(h.receipts[0], /授权链接会发到本会话/);
    assert.equal(h.modelRequests, 0, "no model turn for a creation request");
    await h.eventually(
      () => h.callbacks.some((c) => c.appId === "FAKE-NEW-APP"),
      "the new project's own bot connects",
      120000,
    );
    await h.eventually(
      () => h.knobs.release === null && h.registrations.length === 1,
      "one registration",
      30000,
    );
    // The new bot connects when the project is bound, while the row still
    // reads `creating`; verifying is written after the binding.
    await h.eventually(
      () => a.instance.store.snapshot().onboardings?.[0]?.status === "verifying",
      "registration, workspace, provisioning and binding",
      120000,
    );
    const [row] = a.instance.store.snapshot().onboardings ?? [];
    assert.equal(row.name, NAME);
    assert.equal(row.brief, GOAL, "the brief is the goal named in the request");
    assert.equal(row.harness, "codex");
    assert.equal(row.sourceProjectId, "p");
    assert.equal(row.sourceOwnerId, "FAKE-OWNER");
    assert.equal(row.sourceAppId, "FAKE-APP");
    assert.equal(row.sourceMessageId, "om_create_1", "the creation is bound to the very message that asked for it");
    assert.equal(row.status, "verifying", "registration, workspace, provisioning and binding completed");
    assert.equal(row.projectId, row.id);
    const project = a.instance.store.snapshot().projects.find((p) => p.id === row.id);
    assert.ok(project, "the project is registered under the onboarding id");
    assert.equal(project.status, "active");
    assert.equal(project.appId, "FAKE-NEW-APP");
    assert.equal(project.ownerId, "FAKE-OWNER", "the new project's owner is the one who asked");
    assert.equal(project.name, NAME);
    assert.equal(project.worktreeId, "FAKE-NEW-W");
    assert.equal(project.terminalHandle, "FAKE-NEW-T");
    assert.equal(project.workspacePath, h.provisions[0]);
    assert.ok(project.workspacePath.startsWith(join(h.base, "projects")), "an isolated directory, never the real one");
    assert.ok(existsSync(join(project.workspacePath, ".git")), "the workspace is initialized");
    assert.equal(h.values.get("onboarding-app:" + row.id), "FAKE-NEW-SECRET", "the new bot's secret is checkpointed");
    assert.equal(h.values.get("app:" + row.id), "FAKE-NEW-SECRET");
    assert.deepEqual(h.registrations, [NAME]);
    assert.deepEqual(
      h.legacy.filter((m) => m.terminal === "t"),
      [],
      "nothing is sent to the source project's owner terminal",
    );
    assert.equal(h.legacy.length, 1, "the new project's own owner agent is initialized once");
    assert.equal(h.legacy[0].terminal, "FAKE-NEW-T", "on the new project's own terminal");
    assert.match(h.legacy[0].text, /你已成为项目负责人/);
    const invitation = h.outbound.find((o) => textOf(o).includes("https://open.feishu.cn/FAKE-AUTH"));
    assert.ok(invitation, "the authorization link is sent");
    assert.equal(invitation.data.receive_id, "FAKE-OWNER", "to the owner, through the source project's own outbox");
    assert.ok(textOf(invitation).includes(NAME));
    let l = h.ledger();
    assert.deepEqual(
      l.claims.map((c) => [c.project, c.channel, c.message_id, c.actor_id]),
      [["p", channel, "om_create_1", "FAKE-OWNER"]],
      "the route consumed the raw source and recorded its claim",
    );
    assert.equal(JSON.parse(l.claims[0].pending_event).event.text, REQUEST);
    assert.deepEqual(l.fences, [{ message_id: "om_create_1", reason: "project_create" }]);
    assert.equal(l.turns, 0, "no managed turn");
    assert.equal(l.dispatches, 0, "no dispatch");
    assert.equal(l.enrollments, 0, "no enrollment: the read-only session never opens");

    const receiptsBefore = h.receipts.length;
    h.emit(a.gate); // the redelivery of om_create_1
    await h.eventually(() => Atomics.load(a.gate, 4) >= 2, "the redelivery acknowledged", 30000);
    await settle(1000);
    assert.equal(h.receipts.length, receiptsBefore, "a redelivered source is a duplicate: nothing is answered again");
    assert.equal(a.instance.store.snapshot().onboardings.length, 1);
    assert.deepEqual(h.registrations, [NAME]);

    h.emit(a.gate); // om_create_2: the same request as a new message
    await h.eventually(() => h.receipts.length >= receiptsBefore + 1, "the same-name answer", 60000);
    assert.match(h.receipts.at(-1), /未能创建项目/);
    assert.match(h.receipts.at(-1), /已有同名创建任务或已确认资源/, "Lifecycle's own same-name rule");
    assert.match(h.receipts.at(-1), /未重复登记/);
    assert.equal(a.instance.store.snapshot().onboardings.length, 1, "no second onboarding");
    assert.deepEqual(h.registrations, [NAME], "no second registration");
    assert.equal(h.modelRequests, 0);
    l = h.ledger();
    assert.deepEqual(
      l.fences,
      [
        { message_id: "om_create_1", reason: "project_create" },
        { message_id: "om_create_2", reason: "project_create_refused" },
      ],
      "both handled sources are recorded with their own reason",
    );

    h.emit(a.gate); // om_perm_1: the 11:18 permission statement
    await h.eventually(() => h.receipts.includes(REPLY), "the model's reply to ordinary conversation", 120000);
    assert.equal(h.modelRequests, 1, "the authorization is one ordinary conversation turn");
    assert.equal(a.instance.store.snapshot().onboardings.length, 1, "and creates nothing");
    assert.equal((await h.ledger()).turns, 1);
  },
);

test(
  "B: a reply, a negation and a question about creating are ordinary conversation — model turns, nothing created",
  { timeout: 300000 },
  async (t) => {
    if (skip) return t.skip(skip);
    const h = await harness(t);
    const a = await h.activate([
      rawEventFor("om_reply_1", REQUEST, { parent: "om_prev", root: "om_prev" }),
      rawEventFor("om_root_1", REQUEST, { root: "om_prev" }),
      rawEventFor("om_neg_1", "请不要创建一个叫「合成项目」的项目"),
      rawEventFor("om_ask_1", "我想了解新建项目的流程"),
    ]);
    for (let i = 1; i <= 4; i++) {
      h.emit(a.gate);
      await h.eventually(() => h.modelRequests >= i, `model request ${i}`, 120000);
      await h.eventually(
        () => h.receipts.filter((text) => text === REPLY).length >= i,
        `reply ${i}`,
        120000,
      );
    }
    assert.equal(h.modelRequests, 4);
    assert.equal(a.instance.store.snapshot().onboardings?.length ?? 0, 0, "no onboarding");
    assert.deepEqual(h.registrations, []);
    assert.deepEqual(
      a.instance.store.snapshot().projects.map((p) => p.id),
      ["p"],
    );
    const l = h.ledger();
    assert.equal(l.claims.length, 4, "each was a claimed source served by the route");
    assert.deepEqual(l.fences, [], "nothing fenced: each was served through to an answer");
    assert.equal(l.turns, 4);
  },
);

test(
  "C: a direct creation request without a usable name gets the form to send, and nothing is created",
  { timeout: 300000 },
  async (t) => {
    if (skip) return t.skip(skip);
    const h = await harness(t);
    const a = await h.activate([
      rawEventFor("om_noname_1", "帮我创建一个项目"),
      rawEventFor("om_bad_1", "请创建一个项目，名称「a/b」"),
    ]);
    h.emit(a.gate);
    await h.eventually(() => h.receipts.length >= 1, "the clarify answer", 120000);
    assert.match(h.receipts[0], /没有可用的项目名称/);
    assert.match(h.receipts[0], /创建一个叫「项目名」的项目/);
    h.emit(a.gate);
    await h.eventually(() => h.receipts.length >= 2, "the second clarify answer", 120000);
    assert.match(h.receipts[1], /没有可用的项目名称/);
    assert.equal(h.modelRequests, 0, "clarified by the route, not by a model turn");
    assert.equal(a.instance.store.snapshot().onboardings?.length ?? 0, 0);
    assert.deepEqual(h.registrations, []);
    assert.deepEqual(
      (await h.ledger()).fences,
      [
        { message_id: "om_noname_1", reason: "project_create_clarify" },
        { message_id: "om_bad_1", reason: "project_create_clarify" },
      ],
    );
  },
);

test(
  "D: a stranger in the private chat and a group chat carrying the same request never reach the creation",
  { timeout: 300000 },
  async (t) => {
    if (skip) return t.skip(skip);
    const h = await harness(t);
    const a = await h.activate([
      rawEventFor("om_stranger_1", REQUEST, { actor: "ou_stranger" }),
      rawEventFor("om_group_1", REQUEST, { chat: "oc_group", chatType: "group" }),
      rawEventFor("om_plain_1", "项目进展如何"),
    ]);
    h.emit(a.gate);
    await h.eventually(() => Atomics.load(a.gate, 4) >= 1, "the stranger's message acknowledged", 30000);
    h.emit(a.gate);
    await h.eventually(() => Atomics.load(a.gate, 4) >= 2, "the group message acknowledged", 30000);
    await settle(1000);
    assert.equal(a.instance.store.snapshot().onboardings?.length ?? 0, 0, "no onboarding");
    assert.deepEqual(h.registrations, []);
    assert.deepEqual(h.receipts, [], "the route answers neither in the owner's chat");
    let l = await h.ledger();
    assert.equal(l.claims.length, 0, "neither is claimed by the owner's binding");
    assert.equal(h.modelRequests, 0, "neither reaches the owner's session");
    // The owner's own ordinary text is still served.
    h.emit(a.gate);
    await h.eventually(() => h.receipts.includes(REPLY), "the owner's own turn", 120000);
    assert.equal(h.modelRequests, 1);
    l = await h.ledger();
    assert.deepEqual(l.claims.map((c) => c.message_id), ["om_plain_1"]);
  },
);

test(
  "E1: a creation a restart interrupted is reconciled from its record on the next live transport — reported, never created again",
  { timeout: 300000 },
  async (t) => {
    if (skip) return t.skip(skip);
    const h = await harness(t);
    const prior = "11111111-2222-4333-8444-555555555555";
    await h.seedOnboarding({
      id: prior,
      name: NAME,
      brief: GOAL,
      profile: "standard",
      harness: "codex",
      status: "authorizing",
      phase: "registration",
      registrationStatus: "not_started",
      createdAt: 1,
      updatedAt: 1,
      sourceProjectId: "p",
      sourceOwnerId: "FAKE-OWNER",
      sourceAppId: "FAKE-APP",
      sourceMessageId: "om_e1",
    });
    // The previous process claimed the source and died before its turn.
    h.seedClaim("om_e1", REQUEST);
    const a = await h.activate();
    await h.eventually(() => h.receipts.length >= 1, "the resumed source's answer", 120000);
    assert.match(h.receipts[0], /已收到创建请求/, "resumed by the route, not by a model turn");
    assert.match(h.receipts[0], new RegExp(`项目「${NAME}」此前的创建未完成（interrupted）`));
    assert.match(h.receipts[0], /登记号 11111111/);
    assert.match(h.receipts[0], /未重复创建/);
    assert.equal(h.modelRequests, 0);
    const [row] = a.instance.store.snapshot().onboardings;
    assert.equal(row.id, prior, "the same record, not a new one");
    assert.equal(row.status, "interrupted");
    assert.deepEqual(h.registrations, []);
    const l = await h.ledger();
    assert.deepEqual(l.fences, [{ message_id: "om_e1", reason: "project_create" }], "handled once, then fenced");
    assert.equal(l.turns, 0);
  },
);

test(
  "E2: a creation a shutdown cancelled is reconciled the same way after the restart",
  { timeout: 300000 },
  async (t) => {
    if (skip) return t.skip(skip);
    const h = await harness(t);
    h.knobs.holdRegistration = true;
    const a = await h.activate([rawEventFor("om_e2", REQUEST)]);
    h.emit(a.gate);
    await h.eventually(() => h.receipts.length >= 1, "the creation receipt", 120000);
    assert.match(h.receipts[0], /已收到创建请求/);
    await h.eventually(() => h.registrations.length === 1, "the registration begins", 30000);
    assert.equal(a.instance.store.snapshot().onboardings[0].status, "authorizing");
    assert.deepEqual((await h.ledger()).fences, [{ message_id: "om_e2", reason: "project_create" }]);
    // The shutdown cancels the creation; the provider answers late.
    const closing = a.plugin.close();
    h.knobs.release();
    await closing;
    h.deleteFence("om_e2"); // the receipt reached the owner, the fence was never written
    const b = await h.activate();
    await h.eventually(() => h.receipts.length >= 2, "the reconcile receipt on the next live transport", 120000);
    assert.match(h.receipts[1], /此前的创建未完成（cancelled）/);
    assert.match(h.receipts[1], new RegExp(`「${NAME}」`));
    assert.match(h.receipts[1], /未重复创建/);
    assert.match(h.receipts[1], /请先在面板核对已有资源/);
    assert.equal(h.modelRequests, 0);
    assert.deepEqual(h.registrations, [NAME], "no second registration");
    const rows = b.instance.store.snapshot().onboardings;
    assert.equal(rows.length, 1, "no second onboarding");
    assert.equal(rows[0].status, "cancelled");
    assert.deepEqual((await h.ledger()).fences, [{ message_id: "om_e2", reason: "project_create" }]);
  },
);

test(
  "E3: a creation whose receipt never reached the owner is reconciled after the restart — the record is reported, nothing is created again",
  { timeout: 300000 },
  async (t) => {
    if (skip) return t.skip(skip);
    const h = await harness(t);
    h.knobs.failReceipt = true;
    const a = await h.activate([rawEventFor("om_e3", REQUEST)]);
    h.emit(a.gate);
    await h.eventually(
      () => a.instance.store.snapshot().onboardings?.some((o) => o.status === "verifying"),
      "the creation completes without its receipt",
      120000,
    );
    const [row] = a.instance.store.snapshot().onboardings;
    assert.equal(row.sourceMessageId, "om_e3");
    assert.deepEqual(h.receipts, [], "the receipt never reached the owner");
    assert.deepEqual((await h.ledger()).fences, [], "an unconfirmed receipt leaves the claim resumable");
    await a.plugin.close();
    const b = await h.activate();
    await h.eventually(() => h.receipts.length >= 1, "the reconcile receipt on the next live transport", 120000);
    assert.match(h.receipts[0], new RegExp(`项目「${NAME}」已创建并登记（登记号 ${row.id.slice(0, 8)}）`));
    assert.match(h.receipts[0], /未重复创建/);
    assert.equal(h.modelRequests, 0);
    assert.deepEqual(h.registrations, [NAME], "no second registration");
    assert.equal(b.instance.store.snapshot().onboardings.length, 1, "no second onboarding");
    assert.deepEqual(
      b.instance.store.snapshot().projects.map((p) => p.appId),
      ["FAKE-APP", "FAKE-NEW-APP"],
    );
    assert.deepEqual((await h.ledger()).fences, [{ message_id: "om_e3", reason: "project_create" }]);
  },
);
