#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const execute = promisify(execFile);
const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const help = `Cingcing source install（Node.js 22+）
  node scripts/install.mjs [--dry-run | --prepare-only | --approve <fingerprint>]
  npm run install:plugin -- --help
--dry-run       仅显示计划，不执行命令、不写入文件
--prepare-only  构建并验证，不安装到宿主
--approve       只传递你审阅后提供的 Orca 授权指纹；不自动批准
--help          显示帮助
安装固定使用 --environment local。先在 Orca 中卸载/停用开发实例并保留状态，避免重复 worker。
首次安装可能以退出码 3 要求授权。审阅 Orca 输出后，再显式传入 --approve。`;
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const display = (command, args) => [command, ...args].map(quote).join(" ");

function parseArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (
      !["--help", "--dry-run", "--prepare-only", "--approve"].includes(flag) ||
      options[flag] !== undefined
    )
      throw new Error(`未知或重复选项：${flag}`);
    if (flag === "--approve") {
      const value = args[++i];
      if (
        !value ||
        value.startsWith("--") ||
        !value.trim() ||
        /[\x00-\x1f\x7f]/.test(value)
      )
        throw new Error("--approve 需要一个非空授权指纹。");
      options[flag] = value;
    } else options[flag] = true;
  }
  if (Object.keys(options).length > 1)
    throw new Error(
      "--help、--dry-run、--prepare-only 与 --approve 不能组合。",
    );
  return options;
}

function version(value) {
  const match = String(value)
    .trim()
    .match(
      /^(?:Orca\s+)?v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i,
    );
  return (
    match && {
      parts: match.slice(1, 4).map(Number),
      prerelease: Boolean(match[4]),
    }
  );
}
function atLeast(actual, minimum) {
  const a = version(actual),
    b = version(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] > b.parts[i];
  }
  return !a.prerelease;
}

export async function runInstaller(
  args,
  {
    run = execute,
    env = process.env,
    platform = process.platform,
    nodeVersion = process.versions.node,
    log = console.log,
  } = {},
) {
  let active;
  try {
    const options = parseArgs(args);
    if (options["--help"]) {
      log(help);
      return 0;
    }
    const manifest = JSON.parse(
      await readFile(join(sourceRoot, "orca-plugin.json"), "utf8"),
    );
    const minimum = manifest.engines.orca.match(/^>=(\d+\.\d+\.\d+)$/)?.[1];
    if (!minimum)
      throw new Error("无法识别 manifest 的最低 Orca 版本；请检查源码。");
    const orca =
      env.ORCA_CLI_COMMAND ||
      (env.ORCA_DEV_REPO_ROOT
        ? "orca-dev"
        : platform === "linux"
          ? "orca-ide"
          : "orca");
    const staging = join(sourceRoot, "dist/install/cingcing");
    const steps = [
      ["npm", ["--version"]],
      [orca, ["--version"]],
      ["npm", ["ci"]],
      ["npm", ["run", "check"]],
      ["npm", ["test"]],
      ["npm", ["run", "build"], { ...env, CINGCING_BUILD_DIR: staging }],
      [orca, ["plugin", "validate", staging, "--json"]],
    ];
    if (!options["--prepare-only"])
      steps.push([
        orca,
        [
          "plugin",
          "install",
          staging,
          "--environment",
          "local",
          "--json",
          ...(options["--approve"] ? ["--approve", options["--approve"]] : []),
        ],
      ]);
    log(
      `Cingcing source install: ${sourceRoot}\n暂存目录：${staging}\n需要 Node.js >=22、Orca >=${minimum}。请先停用开发实例；安装器不会自动卸载或终止 worker。`,
    );
    if (options["--dry-run"]) {
      for (const [command, argv, stepEnv] of steps)
        log(
          `${stepEnv ? `CINGCING_BUILD_DIR=${quote(staging)} ` : ""}${display(command, argv)}`,
        );
      return 0;
    }
    if (!atLeast(nodeVersion, "22.0.0"))
      throw new Error(`需要 Node.js >=22.0.0（当前 ${nodeVersion}）。`);
    for (let i = 0; i < steps.length; i++) {
      const [command, argv, stepEnv] = steps[i];
      active = { command, argv };
      log(`> ${display(command, argv)}`);
      const result = await run(command, argv, {
        cwd: sourceRoot,
        env: stepEnv ?? env,
        shell: false,
        timeout: i < 2 ? 30000 : 600000,
        maxBuffer: 8 * 1024 * 1024,
      });
      if (result.stdout) log(result.stdout.trimEnd());
      if (result.stderr) log(result.stderr.trimEnd());
      if (i === 1 && !atLeast(result.stdout, minimum))
        throw new Error(
          `需要 Orca >=${minimum}；当前版本输出无法满足要求。检查 ORCA_CLI_COMMAND / ORCA_DEV_REPO_ROOT。`,
        );
    }
    log(
      options["--prepare-only"]
        ? `已准备并验证：${staging}`
        : "安装命令已完成。请在 Orca 检查插件状态和授权结果。",
    );
    return 0;
  } catch (error) {
    log(`安装停止：${error.message}`);
    if (error.stdout) log(String(error.stdout).trimEnd());
    if (error.stderr) log(String(error.stderr).trimEnd());
    if (active) log(`失败命令：${display(active.command, active.argv)}`);
    if (error.code === 3 && !error.killed && !error.signal)
      log(
        `Orca 要求人工审阅授权。确认权限和来源后运行：\n${display(process.execPath, [join(sourceRoot, "scripts/install.mjs"), "--approve", "<fingerprint>"])}\n将占位符替换为 Orca 显示的指纹。安装器不会提取或自动使用它。`,
      );
    if (error.killed || error.signal)
      log(
        "命令超时或被中断；安装结果可能不明确。请先检查 Orca 插件状态，再决定是否重试。",
      );
    return Number.isInteger(error.code) &&
      error.code > 0 &&
      error.code < 256 &&
      !error.killed &&
      !error.signal
      ? error.code
      : 1;
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  process.exitCode = await runInstaller(process.argv.slice(2));
