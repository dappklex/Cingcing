import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  readFile,
  mkdir,
  writeFile,
  chmod,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";

async function fixture(t, { git = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-test-"));
  if (git) execFileSync("git", ["init", "--quiet", dir]);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "state.json"));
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
        prompts.push({ p, text });
        return { status: "input_accepted" };
      },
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
  return {
    runtime,
    store,
    dir,
    sent,
    prompts,
    advance: (ms) => {
      now += ms;
    },
  };
}

test("plain folder binding survives restart with private credentials and no Git initialization", async (t) => {
  const f = await fixture(t, { git: false });
  assert.equal(f.runtime.project("p1").connectionStatus, "connected");
  assert.equal(f.prompts.length, 1);
  const folder = join(f.dir, ".cingcing");
  const file = join(folder, "connection.json");
  const initial = JSON.parse(await readFile(file, "utf8"));
  assert.match(initial.token, /^[a-f0-9]{64}$/);
  await chmod(folder, 0o755);
  await chmod(file, 0o644);
  const restarted = new Runtime({
    store: f.store,
    secrets: f.runtime.secrets,
    orca: f.runtime.orca,
    connectionFactory: f.runtime.connectionFactory,
    cliPath: f.runtime.cliPath,
  });
  restarted.endpoint = "http://127.0.0.1:54321";
  await restarted.start();
  assert.equal(restarted.project("p1").connectionStatus, "connected");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
    ...initial,
    endpoint: restarted.endpoint,
  });
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await assert.rejects(stat(join(f.dir, ".git")), { code: "ENOENT" });
});

test("folder credentials are ignored if Git is initialized after binding", async (t) => {
  const f = await fixture(t, { git: false });
  await stat(join(f.dir, ".cingcing", "connection.json"));
  execFileSync("git", ["init", "--quiet", f.dir]);
  assert.equal(
    execFileSync("git", ["check-ignore", ".cingcing/connection.json"], {
      cwd: f.dir,
    })
      .toString()
      .trim(),
    ".cingcing/connection.json",
  );
});

test("Git excludes credentials in root, nested, and linked workspaces", async (t) => {
  const f = await fixture(t);
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { cwd: f.dir },
  );
  const linked = join(f.dir, "linked");
  execFileSync("git", ["worktree", "add", "--quiet", "--detach", linked], {
    cwd: f.dir,
  });
  const nested = join(f.dir, "nested");
  await mkdir(nested);
  for (const workspacePath of [f.dir, nested, linked]) {
    await f.runtime.writeConnection({
      ...f.runtime.project("p1"),
      workspacePath,
    });
    // The repository exclusion must protect tokens independently of local ignores.
    await rm(join(workspacePath, ".cingcing", ".gitignore"), { force: true });
    assert.equal(
      execFileSync("git", ["check-ignore", ".cingcing/connection.json"], {
        cwd: workspacePath,
      })
        .toString()
        .trim(),
      ".cingcing/connection.json",
    );
  }
});

test("corrupt Git metadata and unwritable exclusions never fall back to plain folders", async (t) => {
  const f = await fixture(t);
  const corrupt = await mkdtemp(join(tmpdir(), "cingcing-corrupt-"));
  t.after(() => rm(corrupt, { recursive: true, force: true }));
  await mkdir(join(corrupt, ".git"));
  const nested = join(corrupt, "nested");
  await mkdir(nested);
  for (const workspacePath of [corrupt, nested]) {
    await assert.rejects(
      f.runtime.writeConnection({ ...f.runtime.project("p1"), workspacePath }),
      /Git/,
    );
    await assert.rejects(
      stat(join(workspacePath, ".cingcing", "connection.json")),
      { code: "ENOENT" },
    );
  }
  await rm(join(f.dir, ".cingcing", "connection.json"));
  await rm(join(f.dir, ".git", "info", "exclude"));
  await mkdir(join(f.dir, ".git", "info", "exclude"));
  await assert.rejects(
    f.runtime.writeConnection(f.runtime.project("p1")),
    /Git/,
  );
  await assert.rejects(stat(join(f.dir, ".cingcing", "connection.json")), {
    code: "ENOENT",
  });
});

test("local credential ignore file cannot redirect writes through a symlink", async (t) => {
  const f = await fixture(t);
  const target = join(f.dir, "keep.txt");
  await writeFile(target, "keep");
  await rm(join(f.dir, ".cingcing", "connection.json"));
  await rm(join(f.dir, ".cingcing", ".gitignore"), { force: true });
  await symlink(target, join(f.dir, ".cingcing", ".gitignore"));
  await assert.rejects(f.runtime.writeConnection(f.runtime.project("p1")));
  assert.equal(await readFile(target, "utf8"), "keep");
  await assert.rejects(stat(join(f.dir, ".cingcing", "connection.json")), {
    code: "ENOENT",
  });
});

test("unauthorized and duplicate Feishu messages cannot trigger duplicate agent work", async (t) => {
  const f = await fixture(t);
  const before = f.prompts.length;
  await f.runtime.incoming("p1", {
    eventId: "evil",
    messageId: "e",
    actorId: "stranger",
    chatType: "p2p",
    text: "execute",
  });
  assert.equal(f.prompts.length, before);
  const event = {
    eventId: "event1",
    messageId: "msg1",
    actorId: "ou_owner",
    chatType: "p2p",
    chatId: "chat1",
    text: "先做登录",
  };
  await Promise.all([
    f.runtime.incoming("p1", event),
    f.runtime.incoming("p1", event),
  ]);
  assert.equal(f.prompts.length, before + 1);
  assert.equal(
    f.store.snapshot().messages.filter((m) => m.direction === "inbound").length,
    1,
  );
  assert.match(f.prompts.at(-1).text, /先做登录/);
});

test("ordinary outbound waits during quiet hours and flushes later; archived project never sends", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.settings = {
      timezone: "Asia/Shanghai",
      quietStart: 0,
      quietEnd: 23,
      dailyBudget: 10,
    };
  });
  const result = await f.runtime.agentAction("p1", {
    action: "send",
    text: "进展汇总",
  });
  assert.equal(result.status, "queued");
  assert.equal(f.sent.length, 0);
  await f.store.transact((s) => {
    s.settings.quietStart = 22;
    s.settings.quietEnd = 8;
  });
  await f.runtime.tick();
  assert.equal(f.sent.length, 1);
  await f.runtime.setStatus("p1", "archived");
  await assert.rejects(
    f.runtime.agentAction("p1", { action: "send", text: "不应发送" }),
    /暂停|归档/,
  );
});

test("restart marks in-flight submissions uncertain instead of repeating them", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.deliveries.push({
      id: "d1",
      projectId: "p1",
      status: "sending",
      text: "old",
      createdAt: 0,
    });
  });
  const before = f.prompts.length;
  await f.runtime.recover();
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.id === "d1").status,
    "uncertain",
  );
  assert.equal(f.prompts.length, before);
});

test("decision is delivered only once and stale card is rejected", async (t) => {
  const f = await fixture(t);
  const created = await f.runtime.agentAction("p1", {
    action: "decide",
    title: "选方案",
    context: "需要决定",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
    urgency: "urgent",
  });
  const before = f.prompts.length;
  const event = {
    eventId: "c1",
    actorId: "ou_owner",
    value: { projectId: "p1", decisionId: created.id, version: 1, choice: "a" },
  };
  assert.equal((await f.runtime.card("p1", event)).status, "applied");
  await f.runtime.card("p1", { ...event, eventId: "c2" });
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.store.snapshot().decisions[0].status, "resolved");
});

test("due checks wake the owner once, with no automatic message to human", async (t) => {
  const f = await fixture(t);
  const before = f.prompts.length;
  await f.store.transact((s) => {
    s.projects[0].nextCheckAt = 0;
  });
  await Promise.all([f.runtime.tick(), f.runtime.tick()]);
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.sent.length, 0);
  assert.match(f.prompts.at(-1).text, /检查|跟进/);
});

test("pause and rebind finish only after claimed agent submissions, fencing later sends", async (t) => {
  const f = await fixture(t);
  let release, entered;
  const started = new Promise((r) => (entered = r));
  const gate = new Promise((r) => (release = r));
  const calls = [];
  f.runtime.orca.send = async (p) => {
    calls.push(p.terminalHandle);
    entered();
    await gate;
    return { status: "input_accepted" };
  };
  await f.runtime.enqueue("p1", "pending", "message");
  const flushing = f.runtime.flush();
  await started;
  let paused = false;
  const pause = f.runtime.setStatus("p1", "paused").then(() => (paused = true));
  const pauseRace = await Promise.race([
    pause.then(() => "paused"),
    new Promise((r) => setTimeout(() => r("waiting"), 100)),
  ]);
  release();
  assert.equal(pauseRace, "waiting", "pause must fence in-flight submission");
  await Promise.all([flushing, pause]);
  await f.runtime.enqueue("p1", "later", "message");
  await f.runtime.flush();
  assert.deepEqual(calls, ["term1"]);
  // Rebind must likewise wait for an already claimed old-session submission.
  await f.store.transact((s) => (s.projects[0].status = "active"));
  let release2, entered2;
  const started2 = new Promise((r) => (entered2 = r));
  const gate2 = new Promise((r) => (release2 = r));
  f.runtime.orca.send = async (p) => {
    calls.push(p.terminalHandle);
    entered2();
    await gate2;
    return { status: "input_accepted" };
  };
  const flushing2 = f.runtime.flush();
  await started2;
  let rebound = false;
  const rebinding = f.runtime
    .rebind("p1", "term2")
    .then(() => (rebound = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(rebound, false);
  release2();
  await Promise.all([flushing2, rebinding]);
  assert.equal(calls.at(-1), "term2");
});

test("concurrent duplicate bindings cannot persist or rotate existing credentials", async (t) => {
  const f = await fixture(t);
  const base = {
    name: "dup",
    workspacePath: f.dir,
    worktreeId: "new-worktree",
    terminalHandle: "new-term",
    appId: "new-app",
    appSecret: "first",
    ownerId: "owner",
  };
  const results = await Promise.allSettled([
    f.runtime.bind({ ...base, id: "p2" }),
    f.runtime.bind({ ...base, id: "p3", appSecret: "second" }),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["fulfilled", "rejected"],
  );
  assert.equal(f.store.snapshot().projects.length, 2);
});

test("restart repairs missing bootstrap once and never retries uncertain bootstrap", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.deliveries = [];
    delete s.projects[0].bootstrapStatus;
  });
  const before = f.prompts.length;
  await f.runtime.start();
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.runtime.project("p1").bootstrapStatus, "delivered");
  await f.runtime.start();
  assert.equal(f.prompts.length, before + 1);
  await f.store.transact((s) => {
    s.deliveries = [
      {
        id: "uncertain-bootstrap",
        projectId: "p1",
        kind: "bootstrap",
        status: "sending",
        text: "already possibly sent",
      },
    ];
    s.projects[0].bootstrapStatus = "queued";
  });
  await f.runtime.start();
  assert.equal(f.prompts.length, before + 1);
  assert.equal(f.runtime.project("p1").bootstrapStatus, "failed");
});

test("allowed groups still cannot submit a decision from a different message", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => (s.projects[0].allowedChatIds = ["group"]));
  const d = await f.runtime.agentAction("p1", {
    action: "decide",
    title: "T",
    context: "C",
    options: [{ id: "a", label: "A" }],
    urgency: "urgent",
  });
  const result = await f.runtime.card("p1", {
    eventId: "bad-card",
    actorId: "ou_owner",
    chatId: "group",
    messageId: "wrong-card",
    value: { projectId: "p1", decisionId: d.id, version: 1, choice: "a" },
  });
  assert.equal(result.status, "unauthorized");
  assert.equal(f.store.snapshot().decisions[0].status, "pending");
});

test("comments require a first bot mention but admit later replies in the same thread", async (t) => {
  const f = await fixture(t);
  let reads = 0;
  f.runtime.connections.get("p1").readComment = async () => {
    reads++;
    return { quote: "selected text" };
  };
  const event = {
    eventId: "comment-1",
    actorId: "ou_owner",
    fileToken: "file",
    fileType: "docx",
    commentId: "thread",
    isMentioned: false,
  };
  const before = f.prompts.length;
  assert.equal((await f.runtime.comment("p1", event)).status, "ignored");
  assert.equal(reads, 0);
  await f.runtime.comment("p1", { ...event, isMentioned: true });
  await f.runtime.comment("p1", { ...event, eventId: "comment-2" });
  assert.equal(reads, 2);
  assert.equal(f.prompts.length, before + 2);
  await f.runtime.comment("p1", {
    ...event,
    eventId: "comment-3",
    commentId: "unrelated",
  });
  assert.equal(reads, 2);
});

test("recovery regenerates absent local token before bootstrapping the owner", async (t) => {
  const f = await fixture(t);
  await f.runtime.secrets.set("token:p1", undefined);
  await f.store.transact((s) => {
    s.deliveries = [];
    delete s.projects[0].bootstrapStatus;
  });
  await f.runtime.start();
  const file = JSON.parse(
    await readFile(join(f.dir, ".cingcing", "connection.json"), "utf8"),
  );
  assert.match(file.token, /^[a-f0-9]{64}$/);
  assert.equal(file.token, await f.runtime.secrets.get("token:p1"));
  assert.equal(file.endpoint, f.runtime.endpoint);
});

test("history searches all project messages and paginates stable ties without crossing projects", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.messages = Array.from({ length: 130 }, (_, i) => ({
      id: "m" + String(i).padStart(3, "0"),
      projectId: "p1",
      text: i % 2 ? "ALPHA work" : "other",
      createdAt: 1000 + Math.floor(i / 2),
      direction: "inbound",
      status: "received",
    }));
    s.messages.push({
      id: "other-project",
      projectId: "p2",
      text: "alpha secret",
      createdAt: 9999,
    });
  });
  let page = await f.runtime.agentAction("p1", {
    action: "history",
    query: "alpha",
    limit: 20,
  });
  assert.equal(page.messages.length, 20);
  assert.equal(page.messages[0].id, "m129");
  assert.equal(page.nextBefore, "m091");
  const ids = page.messages.map((m) => m.id);
  while (page.nextBefore) {
    page = await f.runtime.agentAction("p1", {
      action: "history",
      query: "ALpha",
      limit: 20,
      beforeId: page.nextBefore,
    });
    ids.push(...page.messages.map((m) => m.id));
  }
  assert.equal(ids.length, 65);
  assert.equal(new Set(ids).size, 65);
  assert.equal(ids.at(-1), "m001");
  const older = await f.runtime.agentAction("p1", {
    action: "history",
    before: 1002,
    limit: 100,
  });
  assert.deepEqual(
    older.messages.map((m) => m.id),
    ["m003", "m002", "m001", "m000"],
  );
  assert.equal(
    (await f.runtime.agentAction("p1", { action: "history" })).messages.length,
    50,
  );
  await assert.rejects(
    f.runtime.agentAction("p1", {
      action: "history",
      beforeId: "other-project",
    }),
    /游标/,
  );
  for (const limit of [0, 101, 1.5])
    await assert.rejects(
      f.runtime.agentAction("p1", { action: "history", limit }),
      /limit/,
    );
});

test("policy action persists effective intervals and snooze without sending a user message", async (t) => {
  const f = await fixture(t);
  const now = f.runtime.clock();
  const result = await f.runtime.agentAction("p1", {
    action: "policy",
    profile: "routine",
    checkMinutes: 120,
    reportMinutes: 10080,
    remindMinutes: 1440,
    snoozeMinutes: 1440,
  });
  assert.equal(result.profile, "routine");
  assert.equal(result.policy.checkMs, 7200000);
  assert.equal(result.policy.reportMs, 604800000);
  assert.equal(result.snoozedUntil, now + 86400000);
  assert.equal(result.nextCheckAt, result.snoozedUntil);
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.snapshot().messages.at(-1).kind, "policy-change");
  assert.equal(f.store.snapshot().messages.at(-1).direction, "system");
  const before = f.prompts.length;
  await f.runtime.tick();
  assert.equal(f.prompts.length, before);
  const resumed = await f.runtime.agentAction("p1", {
    action: "policy",
    snoozeMinutes: 0,
  });
  assert.equal(resumed.snoozedUntil, null);
  assert.equal(resumed.nextCheckAt, now + 7200000);
  assert.equal(resumed.policy.reportMs, 604800000);
  for (const input of [
    { checkMinutes: 4 },
    { reportMinutes: 43201 },
    { remindMinutes: Infinity },
    { snoozeMinutes: -1 },
    { profile: "invalid" },
  ])
    await assert.rejects(
      f.runtime.agentAction("p1", { action: "policy", ...input }),
    );
  assert.equal(
    f.store.snapshot().messages.filter((m) => m.kind === "policy-change")
      .length,
    2,
  );
  const focus = await f.runtime.agentAction("p1", {
    action: "policy",
    profile: "focus",
  });
  assert.equal(focus.policy.checkMs, 15 * 60000);
  assert.equal(focus.policy.reportMs, 120 * 60000);
  assert.match(f.runtime.context(f.runtime.project("p1")), /beforeId/);
  assert.match(f.runtime.context(f.runtime.project("p1")), /snoozeMinutes/);
});

test("explicit allowed group targets route messages and decisions without enabling arbitrary chats", async (t) => {
  const f = await fixture(t);
  await f.store.transact(
    (s) => (s.projects[0].allowedChatIds = ["group-allowed"]),
  );
  const message = await f.runtime.agentAction("p1", {
    action: "send",
    text: "群内回复",
    chatId: "group-allowed",
    urgency: "urgent",
  });
  assert.equal(message.chatId, "group-allowed");
  assert.equal(f.sent[0].receiveId, "group-allowed");
  assert.equal(f.sent[0].receiveIdType, "chat_id");
  const decision = await f.runtime.agentAction("p1", {
    action: "decide",
    title: "群内决定",
    context: "背景",
    options: [{ id: "a", label: "A" }],
    chatId: "group-allowed",
    urgency: "urgent",
  });
  assert.equal(decision.chatId, "group-allowed");
  assert.equal(f.sent[1].receiveId, "group-allowed");
  assert.equal(f.sent[1].receiveIdType, "chat_id");
  const stored = f.store.snapshot().decisions.find((d) => d.id === decision.id);
  assert.equal(stored.messageId, "om-2");
  const before = f.prompts.length;
  assert.equal(
    (
      await f.runtime.card("p1", {
        eventId: "group-click",
        actorId: "ou_owner",
        chatId: "group-allowed",
        messageId: "om-2",
        value: {
          projectId: "p1",
          decisionId: decision.id,
          version: 1,
          choice: "a",
        },
      })
    ).status,
    "applied",
  );
  assert.equal(f.prompts.length, before + 1);
  for (const action of ["send", "decide"])
    await assert.rejects(
      f.runtime.agentAction("p1", {
        action,
        text: "x",
        title: "t",
        context: "c",
        options: [{ id: "a", label: "A" }],
        chatId: "unapproved",
      }),
      /群/,
    );
  const count = f.sent.length;
  await f.runtime.agentAction("p1", {
    action: "send",
    text: "私信",
    urgency: "urgent",
  });
  assert.equal(f.sent[count].receiveId, "ou_owner");
  assert.equal(f.sent[count].receiveIdType, undefined);
  assert.match(f.runtime.context(f.runtime.project("p1")), /chatId/);
});

test("startup prepares every project token and connection file before dispatching any queued work", async (t) => {
  const f = await fixture(t);
  const secondDir = await mkdtemp(join(tmpdir(), "cingcing-second-"));
  t.after(() => rm(secondDir, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", secondDir]);
  await f.store.transact((s) => {
    s.projects.push({
      ...s.projects[0],
      id: "p2",
      name: "second",
      appId: "app2",
      worktreeId: "worktree2",
      workspacePath: secondDir,
    });
    s.deliveries.push({
      id: "queued-p2",
      projectId: "p2",
      text: "recover second",
      kind: "message",
      status: "queued",
    });
  });
  await f.runtime.secrets.set("app:p2", "second-secret");
  const seen = [];
  f.runtime.orca.send = async (p) => {
    const file = JSON.parse(
      await readFile(
        join(p.workspacePath, ".cingcing", "connection.json"),
        "utf8",
      ),
    );
    seen.push({
      id: p.id,
      token: file.token,
      mapped: f.runtime.tokens.get(p.id),
    });
    return { status: "input_accepted" };
  };
  await f.runtime.start();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, "p2");
  assert.match(seen[0].token, /^[a-f0-9]{64}$/);
  assert.equal(seen[0].token, seen[0].mapped);
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.id === "queued-p2").status,
    "input_accepted",
  );
});

test("close cancels startup wait and disposes a connection that becomes ready late without sending", async (t) => {
  const f = await fixture(t);
  let release, entered;
  const started = new Promise((r) => (entered = r));
  let closes = 0;
  f.runtime.connectionFactory = () => ({
    connect: () => {
      entered();
      return new Promise((r) => (release = r));
    },
    close: async () => {
      closes++;
    },
  });
  await f.store.transact((s) =>
    s.deliveries.push({
      id: "startup-pending",
      projectId: "p1",
      text: "must not send",
      kind: "message",
      status: "queued",
    }),
  );
  const before = f.prompts.length;
  const startup = f.runtime.start();
  await started;
  const closing = f.runtime.close();
  const race = await Promise.race([
    closing.then(() => "closed"),
    new Promise((r) => setTimeout(() => r("timeout"), 100)),
  ]);
  const startupRace = await Promise.race([
    startup.then(
      () => "settled",
      () => "settled",
    ),
    new Promise((r) => setTimeout(() => r("timeout"), 100)),
  ]);
  release();
  await Promise.allSettled([closing, startup]);
  await new Promise((r) => setImmediate(r));
  assert.equal(race, "closed");
  assert.equal(startupRace, "settled");
  assert.equal(f.prompts.length, before);
  assert.equal(f.runtime.connections.size, 0);
  assert.ok(closes >= 2, "closing also disposes late readiness");
});

test("startup preparation failure leaves that project queued while other projects recover", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects.push({
      ...s.projects[0],
      id: "bad",
      appId: "bad-app",
      worktreeId: "bad-worktree",
      workspacePath: join(f.dir, "missing-directory"),
    });
    s.deliveries.push({
      id: "bad-queued",
      projectId: "bad",
      text: "never submit",
      kind: "message",
      status: "queued",
    });
  });
  let dispatched = 0;
  f.runtime.orca.send = async () => {
    dispatched++;
    return { status: "input_accepted" };
  };
  await f.runtime.start();
  await f.runtime.flush();
  assert.equal(dispatched, 0);
  assert.equal(f.runtime.project("bad").connectionStatus, "error");
  assert.equal(
    f.store.snapshot().deliveries.find((d) => d.id === "bad-queued").status,
    "queued",
  );
});

test("close drains submitted sends to durable state before returning and ignores late errors", async (t) => {
  const f = await fixture(t);
  let entered;
  let release;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  f.runtime.connections.get("p1").sendText = async () => {
    entered();
    await pending;
    return { messageId: "late-receipt" };
  };
  const action = f.runtime.agentAction("p1", {
    action: "send",
    text: "pending network",
    urgency: "urgent",
  });
  await started;
  let closed = false;
  const closing = f.runtime.close().then(() => {
    closed = true;
  });
  const race = await Promise.race([
    closing.then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("waiting"), 100)),
  ]);
  release();
  await Promise.all([closing, action]);
  assert.equal(
    race,
    "waiting",
    "worker lock must remain held until send result is persisted",
  );
  assert.equal(closed, true);
  const persisted = JSON.parse(
    await readFile(join(f.dir, "state.json"), "utf8"),
  );
  assert.equal(persisted.messages.at(-1).status, "sent");
  assert.equal(persisted.messages.at(-1).externalId, "late-receipt");
  const before = await readFile(join(f.dir, "state.json"), "utf8");
  await f.runtime.markError("p1", "late transport failure");
  assert.equal(await readFile(join(f.dir, "state.json"), "utf8"), before);
});
