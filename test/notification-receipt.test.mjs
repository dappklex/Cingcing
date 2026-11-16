import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
const now = Date.parse("2026-11-15T12:46:00Z");
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "notification-receipt-")),
    store = new Store(join(dir, "state.json"));
  await store.load();
  const calls = [];
  const transport = {
    async connect() {},
    async close() {},
    async sendText(input) {
      calls.push(input);
      return { messageId: "synthetic-receipt" };
    },
    async sendCard(input) {
      calls.push(input);
      return { messageId: "synthetic-card" };
    },
    async updateCard() {},
  };
  const secrets = new Map(),
    runtime = new Runtime({
      store,
      secrets: {
        async get(k) {
          return secrets.get(k);
        },
        async set(k, v) {
          secrets.set(k, v);
        },
      },
      orca: {
        async send() {
          return { status: "input_accepted" };
        },
      },
      connectionFactory: () => transport,
      clock: () => now,
      cliPath: "/SYNTHETIC/cli.mjs",
    });
  runtime.endpoint = "http://127.0.0.1:12345";
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  await runtime.bind({
    id: "p",
    name: "Synthetic",
    workspacePath: dir,
    worktreeId: "synthetic-worktree",
    terminalHandle: "synthetic-terminal",
    harness: "codex",
    appId: "synthetic-app",
    appSecret: "SYNTHETIC_ONLY",
    ownerId: "synthetic-owner",
    profile: "standard",
  });
  calls.length = 0;
  await store.transact((s) => {
    s.settings = {
      timezone: "Asia/Shanghai",
      quietStart: 22,
      quietEnd: 8,
      dailyBudget: 10,
    };
  });
  return { dir, store, runtime, transport, calls };
}
function sent(s, projectId, n) {
  for (let i = 0; i < n; i++)
    s.messages.push({
      id: `sent-${projectId}-${i}`,
      projectId,
      direction: "outbound",
      status: "sent",
      purpose: "progress",
      urgency: "normal",
      sentAt: now,
    });
}
test("SEND no longer queues under exhausted shared budget compatibility metadata", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    sent(s, "other-a", 5);
    sent(s, "other-b", 5);
  });
  const result = await f.runtime.agentAction("p", {
    action: "send",
    text: "Synthetic progress",
  });
  assert.equal(result.status, "sent");
  assert.equal(result.queue, undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(result.purpose, "progress");
  assert.equal(result.replyTo, undefined);
  assert.equal(
    f.store.snapshot().messages.find((m) => m.id === result.id).queue,
    undefined,
  );
});
test("SEND no longer queues under exhausted own24 compatibility metadata", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects[0].progressDailyBudget = 24;
    sent(s, "other", 10);
    sent(s, "p", 24);
  });
  const result = await f.runtime.agentAction("p", {
    action: "send",
    text: "Own-budget progress",
  });
  assert.equal(result.status, "sent");
  assert.equal(result.queue, undefined);
  assert.equal(f.calls.length, 1);
});
test("SEND readiness reasons never promise a future connection or expose the raw transport", async (t) => {
  const f = await fixture(t);
  f.runtime.unreadyProjects.add("p");
  let result = await f.runtime.agentAction("p", {
    action: "send",
    text: "Unready",
  });
  assert.deepEqual(result.queue, {
    reason: "unready",
    nextPolicyEligibleAt: null,
  });
  f.runtime.unreadyProjects.delete("p");
  f.runtime.connections.delete("p");
  result = await f.runtime.agentAction("p", {
    action: "send",
    text: "Missing connection",
  });
  assert.deepEqual(result.queue, {
    reason: "missing_connection",
    nextPolicyEligibleAt: null,
  });
  assert.equal(f.calls.length, 0);
  assert.equal(Object.keys(result.queue).length, 2);
});
test("SEND diagnostic uses post-await inactive project state rather than the admitted project copy", async (t) => {
  const f = await fixture(t);
  let release, entered;
  const held = new Promise((r) => {
      release = r;
    }),
    started = new Promise((r) => {
      entered = r;
    });
  const prior = f.store.transact(async (s) => {
    entered();
    await held;
    s.projects[0].status = "paused";
  });
  await started;
  const sending = f.runtime.agentAction("p", {
    action: "send",
    text: "Paused while queued",
  });
  release();
  await prior;
  const result = await sending;
  assert.equal(result.status, "queued");
  assert.deepEqual(result.queue, {
    reason: "inactive",
    nextPolicyEligibleAt: null,
  });
  assert.equal(f.calls.length, 0);
});
test("SEND cannot forecast policy time for a source group revoked while its action awaited persistence", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["synthetic-group"];
    s.settings.dndUntil = Date.parse("2026-11-15T15:00:00Z");
    sent(s, "p", 10);
  });
  let release, entered;
  const held = new Promise((r) => {
      release = r;
    }),
    started = new Promise((r) => {
      entered = r;
    });
  const prior = f.store.transact(async (s) => {
    entered();
    await held;
    s.projects[0].allowedChatIds = [];
  });
  await started;
  const sending = f.runtime.agentAction("p", {
    action: "send",
    chatId: "synthetic-group",
    text: "Revoked group",
  });
  release();
  await prior;
  const result = await sending;
  assert.equal(result.status, "queued");
  assert.deepEqual(result.queue, {
    reason: "source_unknown",
    nextPolicyEligibleAt: null,
  });
  assert.equal(f.calls.length, 0);
});
for (const field of ["ownerId", "appId"])
  test(`SEND reports unknown source after ${field} changes during its persistence await`, async (t) => {
    const f = await fixture(t);
    await f.store.transact((s) => {
      sent(s, "p", 10);
      s.settings.dndUntil = Date.parse("2026-11-15T15:00:00Z");
    });
    let release, entered;
    const held = new Promise((r) => {
        release = r;
      }),
      started = new Promise((r) => {
        entered = r;
      });
    const prior = f.store.transact(async (s) => {
      entered();
      await held;
      s.projects[0][field] = "synthetic-replacement";
    });
    await started;
    const sending = f.runtime.agentAction("p", {
      action: "send",
      text: "Source changed",
    });
    release();
    await prior;
    const result = await sending;
    assert.equal(result.status, "queued");
    assert.deepEqual(result.queue, {
      reason: "source_unknown",
      nextPolicyEligibleAt: null,
    });
    assert.equal(f.calls.length, 0);
  });
test("SEND unknown final policy clock never invents an eligibility timestamp", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    sent(s, "p", 10);
    s.settings.dndUntil = Date.parse("2026-11-15T15:00:00Z");
  });
  const flush = f.runtime.flush.bind(f.runtime);
  f.runtime.flush = async (...args) => {
    await flush(...args);
    f.runtime.clock = () => NaN;
  };
  const result = await f.runtime.agentAction("p", {
    action: "send",
    text: "Unknown final clock",
  });
  assert.equal(result.status, "queued");
  assert.deepEqual(result.queue, {
    reason: "unknown",
    nextPolicyEligibleAt: null,
  });
  assert.equal(f.calls.length, 0);
});
test("valid reply origin SEND is sent despite policy restrictions while unknown reply IDs refuse", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects[0].allowedChatIds = ["synthetic-group"];
    s.projects[0].snoozedUntil = now + 3600000;
    s.settings.dndUntil = now + 3600000;
    sent(s, "p", 10);
  });
  await f.runtime.incoming("p", {
    eventId: "synthetic-event",
    messageId: "synthetic-inbound",
    actorId: "synthetic-owner",
    chatId: "synthetic-group",
    chatType: "group",
    mentionedBot: true,
    text: "Synthetic question",
  });
  const origin = f.store.snapshot().deliveries.at(-1),
    result = await f.runtime.agentAction("p", {
      action: "send",
      replyTo: origin.id,
      text: "Synthetic answer",
    });
  assert.equal(result.status, "sent");
  assert.equal(result.purpose, "reply");
  assert.equal(result.queue, undefined);
  assert.equal(f.calls.length, 1);
  await assert.rejects(
    f.runtime.agentAction("p", {
      action: "send",
      replyTo: "unknown-origin",
      text: "Must refuse",
    }),
  );
  assert.equal(f.calls.length, 1);
});
test("uncertain SEND receipt remains uncertain and is never labeled queued or eligible", async (t) => {
  const f = await fixture(t);
  f.transport.sendText = async () => {
    f.calls.push({});
    throw Object.assign(Error("PRIVATE_UPSTREAM"), { code: "TIMEOUT" });
  };
  const result = await f.runtime.agentAction("p", {
    action: "send",
    text: "Synthetic failure",
  });
  assert.equal(result.status, "uncertain");
  assert.equal(result.errorCode, "TIMEOUT");
  assert.equal(result.queue, undefined);
  assert.equal(f.calls.length, 1);
  assert(!JSON.stringify(result).includes("PRIVATE_UPSTREAM"));
});
async function cli(file, input) {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["src/cli.mjs", "--connection", file],
      { env: {}, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "",
      overflow = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 10000);
    const collect = (field) => (chunk) => {
      if (field === "stdout") stdout += chunk;
      else stderr += chunk;
      if (stdout.length + stderr.length > 32768) {
        overflow = true;
        child.kill("SIGKILL");
      }
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (overflow || signal || code) reject(Error("Synthetic CLI failed"));
      else resolve({ stdout, stderr });
    });
    child.stdin.end(JSON.stringify(input));
  });
}
test("actual CLI output retains queued policy metadata and exact sent/uncertain statuses", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    sent(s, "p", 10);
    s.settings.dndUntil = Date.parse("2026-11-15T15:00:00Z");
  });
  const queued = await f.runtime.agentAction("p", {
    action: "send",
    text: "CLI synthetic progress",
  });
  const origin = f.store
    .snapshot()
    .deliveries.find((d) => d.kind === "bootstrap");
  const delivered = await f.runtime.agentAction("p", {
    action: "send",
    replyTo: origin.id,
    text: "CLI actual synthetic reply",
  });
  assert.equal(delivered.status, "sent");
  f.transport.sendText = async () => {
    f.calls.push({});
    throw Object.assign(Error("PRIVATE_UPSTREAM"), { code: "TIMEOUT" });
  };
  const uncertain = await f.runtime.agentAction("p", {
    action: "send",
    replyTo: origin.id,
    text: "CLI actual synthetic uncertainty",
  });
  assert.equal(uncertain.status, "uncertain");
  assert.equal(f.calls.length, 2);
  const results = [queued, delivered, uncertain];
  const server = createServer(async (req, res) => {
    for await (const chunk of req) {
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, result: results.shift() }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const file = join(f.dir, "fake-cli.json");
  await writeFile(
    file,
    JSON.stringify({
      endpoint: `http://127.0.0.1:${server.address().port}`,
      token: "SYNTHETIC_TOKEN",
      projectId: "p",
    }),
  );
  const a = JSON.parse(
    (await cli(file, { action: "send", text: "Synthetic" })).stdout,
  );
  assert.equal(a.status, "queued");
  assert.deepEqual(a.queue, {
    reason: "dnd",
    nextPolicyEligibleAt: Date.parse("2026-11-16T00:00:00Z"),
  });
  for (const status of ["sent", "uncertain"]) {
    const result = JSON.parse(
      (await cli(file, { action: "send", text: "Synthetic" })).stdout,
    );
    assert.equal(result.status, status);
    assert.equal(result.queue, undefined);
  }
  const help = execFileSync(process.execPath, ["src/cli.mjs", "--help"], {
    env: {},
    encoding: "utf8",
  });
  assert.match(help, /nextPolicyEligibleAt/);
  assert.match(help, /不保证|not.*deliver/i);
});
