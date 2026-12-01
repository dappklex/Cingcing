// 分层验收：buildLiveSnapshot 与只读适配器住在 src/daily-retrospective-live.mjs
// （纯库，无顶层执行、无 argv 依赖）；scripts/daily-retrospective.mjs 是薄 CLI，
// 只在真被当作入口执行时进 main。运行时代码（daily-retrospective-job）只导入
// 库——此前打包的 context-worker/main 作为主脚本时会满足 CLI 的 isMain 判定并
// 在启动期输出 usage（现场配对复核发现）；本文件钉住修复后的三个事实：
// 1. 发布形态 esbuild 打出的 context-worker 与 main bundle 都不再携带 CLI 入口
//    分发（静态）；
// 2. 实际 bundle 的无参数 fork（生产 spawn 形状，ipc 通道）：无意外 usage、
//    退出码干净、无 CLI 文件写入，且 IPC init/close 完整可用；
// 3. 隔离 CLI 对照：无参数仍是 usage + 退出码 0，export/report 命令格式不变。
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
// scripts/build.mjs 的 context-worker 形状（node24 目标、同 banner）。
const release = {
  absWorkingDir: root,
  bundle: true,
  platform: "node",
  format: "esm",
  banner: {
    js: "import { createRequire as __cingcingCreateRequire } from 'node:module'; import { fileURLToPath as __cingcingFileURLToPath } from 'node:url'; import { dirname as __cingcingDirname } from 'node:path'; const require = __cingcingCreateRequire(import.meta.url); const __filename = __cingcingFileURLToPath(import.meta.url); const __dirname = __cingcingDirname(__filename);",
  },
};

async function bundleTo(stage, entryPoint, target) {
  const outfile = join(stage, entryPoint.replace(/^src\//, "").replace(/\.mjs$/, "") + ".bundle.mjs");
  await build({
    ...release,
    target,
    entryPoints: [entryPoint],
    outfile,
  });
  return outfile;
}

const exec = promisify(execFile);

test("the release-shaped bundles carry no CLI entry dispatch", async (t) => {
  const stage = await mkdtemp(join(tmpdir(), "dr-bundle-static-"));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const worker = await bundleTo(stage, "src/context-worker.mjs", "node24");
  const main = await bundleTo(stage, "src/main.mjs", "node22");
  for (const [name, text] of [
    ["context-worker", await readFile(worker, "utf8")],
    ["main", await readFile(main, "utf8")],
  ]) {
    assert.equal(text.split("usage:").length - 1, 0, name + " must not inline the CLI dispatch");
    assert.equal(text.split("export --state-dir").length - 1, 0, name + " must not inline the CLI command surface");
    assert.doesNotMatch(text, /if \(isMain\) await main\(\)/, name + " must not carry a top-level CLI run");
  }
});

test("the actual bundled context-worker forks cleanly with no arguments: no usage, IPC init/close intact, no CLI writes", async (t) => {
  const stage = await mkdtemp(join(tmpdir(), "dr-bundle-fork-"));
  const cwd = join(stage, "cwd");
  await mkdir(cwd);
  t.after(() => rm(stage, { recursive: true, force: true }));
  const bundle = await bundleTo(stage, "src/context-worker.mjs", "node24");
  const child = fork(bundle, [], {
    cwd,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { PATH: process.env.PATH ?? "", LANG: "C.UTF-8" },
  });
  let stdout = "",
    stderr = "";
  child.stdout?.on("data", (d) => {
    stdout += d;
  });
  child.stderr?.on("data", (d) => {
    stderr += d;
  });
  const exitCode = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  let id = 0;
  const call = (action, args) =>
    new Promise((resolve, reject) => {
      const mine = "ctl-" + ++id;
      const onMessage = (message) => {
        if (message?.id !== mine) return;
        child.off("message", onMessage);
        message.error
          ? reject(new Error(message.error.code ?? "control_failed"))
          : resolve(message.result);
      };
      child.on("message", onMessage);
      child.send({ id: mine, action, args });
    });
  try {
    const init = await call("init", { databasePath: join(cwd, "context-store.sqlite") });
    assert.equal(typeof init.endpoint, "string");
    assert.ok(init.bootId);
    assert.equal(typeof init.ledgerFileId, "string");
    await call("close", {});
    assert.equal(
      await Promise.race([
        exitCode.then((code) => (code === 0 ? "clean" : "exit-" + code)),
        new Promise((r) => setTimeout(() => r("timeout"), 10000)),
      ]),
      "clean",
      "the closed worker must exit 0 on its own",
    );
  } finally {
    child.kill("SIGKILL");
  }
  assert.equal(stdout, "", "no spurious CLI usage on the forked bundle's stdout");
  assert.doesNotMatch(stderr, /usage:/);
  // 无 CLI 文件写入：目录里只允许孩子自己的 context store（init 给出的
  // databasePath 及其 owner 伴生库）。
  const files = (await readdir(cwd)).sort();
  assert.deepEqual(
    files.filter((n) => !n.startsWith("context-store.sqlite")),
    [],
    "no CLI export/report artifacts may appear: " + JSON.stringify(files),
  );
});

test("the isolated CLI is unchanged: no-args is usage + exit 0, export/report still round-trip", async (t) => {
  const stage = await mkdtemp(join(tmpdir(), "dr-cli-contrast-"));
  const stateDir = join(stage, "state");
  t.after(() => rm(stage, { recursive: true, force: true }));
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "state.json"),
    JSON.stringify({
      version: 1,
      settings: { timezone: "Asia/Shanghai" },
      projects: [{ id: "p1" }],
      messages: [
        {
          id: "m1",
          projectId: "p1",
          direction: "outbound",
          kind: "message",
          status: "sent",
          createdAt: 1796000000000,
          attemptedAt: 1796000001000,
          sentAt: 1796000002000,
          externalId: "om_synthetic_cli_contrast",
          text: "synthetic",
        },
      ],
      decisions: [],
      deliveries: [],
      events: [],
      workerWatches: [],
    }),
  );
  const cli = "scripts/daily-retrospective.mjs";
  // 无参数：usage + 退出码 0（历史行为）。
  const bare = await exec(process.execPath, [cli], { cwd: root });
  assert.match(bare.stdout, /usage:/);
  assert.match(bare.stdout, /export --state-dir/);
  assert.match(bare.stdout, /report --snapshot/);
  assert.equal(bare.code ?? 0, 0);
  // export → snapshot；report → md。命令格式与产物路径不变。
  const exported = await exec(process.execPath, [
    cli,
    "export",
    "--state-dir",
    stateDir,
    "--environment",
    "production",
    "--version",
    "contrast",
    "--out",
    join(stage, "snap.json"),
  ], { cwd: root });
  assert.match(exported.stdout, /snapshot written/);
  const rendered = await exec(process.execPath, [
    cli,
    "report",
    "--snapshot",
    join(stage, "snap.json"),
    "--date",
    "2026-11-29",
    "--out",
    join(stage, "report.md"),
  ], { cwd: root });
  assert.match(rendered.stdout, /report written/);
  assert.match(await readFile(join(stage, "report.md"), "utf8"), /# 日复盘/);
});
