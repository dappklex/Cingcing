// Offline loader checks. Only the observer harness copy gains a private export.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loader, sha } from "./release/owner-pilot-site.mjs";
import { startInstalledLoader } from "./fixtures/installed-loader-client.mjs";

assert.ok(process.versions.electron, "Run with the installed Orca Helper and ELECTRON_RUN_AS_NODE=1");
const stage = realpathSync(process.argv[2]);
const inventory = JSON.parse(readFileSync(join(stage, "artifacts.json")));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-atomic-package-")));
const executable = "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
try {
  for (const [name, pattern] of [["candidate", /Unexpected production owner pilot loader/], ["rollback", /Unexpected fallback loader/]]) {
    const pluginRoot = join(stage, name);
    for (const [file, hash] of Object.entries(inventory[name]))
      assert.equal(sha(readFileSync(join(pluginRoot, file))), hash);
    await assert.rejects(startInstalledLoader({ pluginRoot, loader, executable, home: temp, dir: temp }), pattern);
    console.log(name, "exact default entry refused the independent loader before opening a writer");
  }
  const root = join(stage, "candidate");
  const bundle = readFileSync(join(root, "main.mjs"), "utf8");
  assert.equal(sha(bundle), inventory.candidate["main.mjs"]);
  writeFileSync(join(temp, "main.mjs"), bundle + "\nexport {observeOwnerCodexAccount};\n");
  copyFileSync(join(root, "owner-codex-account-probe.py"), join(temp, "owner-codex-account-probe.py"));
  writeFileSync(join(temp, "entry.mjs"), `
    import cp from "node:child_process";
    import {observeOwnerCodexAccount} from "./main.mjs";
    export default host => host.commands.register("staged-observer", async () => {
      const sync = cp.execFileSync, asyncExec = cp.execFile;
      try {
        cp.execFileSync = () => JSON.stringify({identity:"a".repeat(64)});
        cp.execFile = () => { throw Object.assign(Error("private sentinel"), {code:"EACCES"}); };
        await observeOwnerCodexAccount({assertBindingCurrent(){},threadId:"00000000-0000-4000-8000-000000000001",workspacePath:process.cwd()});
      } finally { cp.execFileSync=sync; cp.execFile=asyncExec; }
    });
  `);
  const child = fork(loader, [], { execPath: executable, execArgv: [], cwd: temp,
    env: { ELECTRON_RUN_AS_NODE: "1", HOME: temp, TMPDIR: temp, PATH: "/usr/bin:/bin" },
    stdio: ["ignore","ignore","ignore","ipc"] });
  const exit = once(child, "exit");
  const watchdog = setTimeout(() => child.kill("SIGTERM"), 12000);
  try {
    const result = new Promise((ok, fail) => {
      child.once("exit", () => fail(Error("Loader exited before stage receipt")));
      child.on("message", m => {
        if (m.event === "ready") child.send({orca:1,kind:"req",id:1,method:"command.invoke",params:{commandId:"staged-observer",args:{}}});
        if (m.kind === "res" && m.id === 1) ok(m.error?.message);
        if (m.event === "fatal" || m.kind === "req") fail(Error("Unexpected fixture capability or fatal"));
      });
    });
    child.send({orca:1,kind:"evt",event:"init",payload:{pluginId:"local.cingcing-offline",pluginRoot:temp,mainEntry:"entry.mjs",grantedCapabilities:[]}});
    const message = await result;
    assert.match(message, /observe\/OWNER_ACCOUNT_HELPER_PERMISSION_DENIED/);
    assert.ok(!message.includes("private sentinel"));
    console.log("staged observer in installed loader: observe/OWNER_ACCOUNT_HELPER_PERMISSION_DENIED");
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exit;
  }
} finally { rmSync(temp, {recursive:true,force:true}); }
