// commit 5：CLI 端到端。真实 src/cli.mjs 子进程（--connection 文件 + stdin
// JSON）→ 真实 createBridge HTTP 服务 → runtime.agentAction("notify")。
// server.mjs 无动作白名单，notify 原样透传；这里钉住：help 列出动作、
// 成功回执 JSON、拒绝路径 exit 1 + 中文 stderr、token/离线失败路径、
// ownerPrompt 不宣传 notify、core.mjs 对基线零改动。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { createBridge } from "../src/server.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "src", "cli.mjs");
// 集成基线：本候选 = merge(merge(0332a14, 0765517), 6760af3)。
// 原基线 09f0ec5 是 P1-B 线自己的集成基线——并入 P0 修复线后，其 core.mjs
// 改动（STATUS_TAG_RULE 进 ownerPrompt）合法存在于 HEAD，固定旧基线的
// 零改动钉在集成树上恒红。改用 P0 修复头作基线：0332a14..HEAD 的
// core.mjs 零改动 = 两次合并（P1-B、P1-A）都未触碰核心校验。
const BASE = "0332a14";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-notify-cli-"));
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
  const bridge = await createBridge(runtime);
  t.after(() => bridge.close());
  const connectionPath = join(dir, "connection.json");
  await writeFile(
    connectionPath,
    JSON.stringify({
      endpoint: bridge.endpoint,
      token: runtime.tokens.get("p1"),
      projectId: "p1",
    }),
    { mode: 0o600 },
  );
  const runCli = (input, connectionFile = connectionPath) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [CLI, "--connection", connectionFile],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      const out = [];
      const err = [];
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("CLI 子进程超时"));
      }, 15_000);
      child.stdout.on("data", (c) => out.push(c));
      child.stderr.on("data", (c) => err.push(c));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          code,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
        });
      });
      child.stdin.end(input === undefined ? "" : JSON.stringify(input));
    });
  return {
    runtime,
    store,
    dir,
    sent,
    connectionPath,
    runCli,
    advance: (ms) => {
      now += ms;
    },
  };
}

const notifyRow = (f, notificationId) =>
  f.store
    .snapshot()
    .messages.find(
      (m) =>
        m.kind === "coordinator-notify" &&
        m.coordinatorNotify?.notificationId === notificationId,
    );

test("--help 列出 notify 动作与四种状态", () => {
  const help = execFileSync(process.execPath, [CLI, "--help"], {
    encoding: "utf8",
  });
  assert.match(
    help,
    /notify \(notificationId, status: executing\|idle\|waiting_decision\|blocked, text\)/,
  );
});

test("CLI 端到端：notify 经 /v1/action 送达 owner，stdout 输出发送回执 JSON", async (t) => {
  const f = await fixture(t);
  const r = await f.runCli({
    action: "notify",
    notificationId: "cli-1",
    status: "blocked",
    text: "端到端阻塞",
  });
  assert.equal(r.code, 0, r.stderr);
  const receipt = JSON.parse(r.stdout);
  assert.equal(receipt.status, "sent");
  assert.equal(receipt.externalId, "om-1");
  assert.equal(receipt.notificationId, "cli-1");
  assert.equal(receipt.coordinatorStatus, "blocked");
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "ou_owner");
  assert.equal(f.sent[0].text, "端到端阻塞\n\n【阻塞】");
  assert.equal(f.sent[0].uuid, notifyRow(f, "cli-1").id);
});

test("CLI 拒绝路径：坏状态与幂等键复用 exit 1、中文原因在 stderr、零发送", async (t) => {
  const f = await fixture(t);
  const bad = await f.runCli({
    action: "notify",
    notificationId: "x",
    status: "paused",
    text: "y",
  });
  assert.equal(bad.code, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /无效的状态。/);
  assert.equal(f.sent.length, 0);

  await f.runCli({
    action: "notify",
    notificationId: "dup",
    status: "executing",
    text: "第一次",
  });
  assert.equal(f.sent.length, 1);
  const reuse = await f.runCli({
    action: "notify",
    notificationId: "dup",
    status: "executing",
    text: "同键不同内容",
  });
  assert.equal(reuse.code, 1);
  assert.match(reuse.stderr, /幂等键已用于不同内容的通知，不能复用。/);
  assert.equal(f.sent.length, 1);
});

test("CLI 失败路径：错误 token 拒于服务、离线端点给出离线提示", async (t) => {
  const f = await fixture(t);
  const writeConn = async (name, over) => {
    const config = JSON.parse(await readFile(f.connectionPath, "utf8"));
    const path = join(f.dir, name);
    await writeFile(path, JSON.stringify({ ...config, ...over }), {
      mode: 0o600,
    });
    return path;
  };
  // 同一桥接、错误 token：401 拒绝在服务端发生。
  const r = await f.runCli(
    { action: "history" },
    await writeConn("connection-badtoken.json", { token: "wrong-token" }),
  );
  assert.equal(r.code, 1);
  assert.match(r.stderr, /项目凭证无效。/);
  assert.equal(f.sent.length, 0);

  // 离线端点：连接被拒 → 固定中文提示。
  const offline = await f.runCli(
    { action: "notify", notificationId: "off", status: "idle", text: "离线" },
    await writeConn("connection-offline.json", {
      endpoint: "http://127.0.0.1:1",
    }),
  );
  assert.equal(offline.code, 1);
  assert.match(offline.stderr, /通讯服务离线，请打开 Orca 并启用 Cingcing 插件。/);
  assert.equal(f.sent.length, 0);
});

test("ownerPrompt 不宣传 notify；src/core.mjs 对基线零改动", async (t) => {
  const f = await fixture(t);
  const prompt = f.runtime.context(f.runtime.project("p1"));
  assert.ok(!prompt.includes('"action":"notify"'), "ownerPrompt 不得宣传 notify");
  const zero = execFileSync(
    "git",
    ["diff", `${BASE}..HEAD`, "--", "src/core.mjs"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(zero, "", "src/core.mjs 相对基线必须零改动");
});
