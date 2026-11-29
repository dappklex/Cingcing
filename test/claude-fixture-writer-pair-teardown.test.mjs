// Teardown of the synthetic writer pairs the prepare-after-handover /
// prepare-after-settlement fixtures spawn (a `node -e` leader and its unique
// Context child). The pair is started in ITS OWN process group, so the
// teardown owns the exact set it created: the leader through its
// ChildProcess handle, the Context child through the identity captured when
// it was verifiably the leader's child, and — when the leader died before the
// pid could be captured — through the group, whose members are signalled only
// when their command is exactly the Context child's. Nothing that merely
// mentions the Context path is ever touched, a pid that no longer carries the
// captured identity is refused, and a group member that is not verifiably the
// Context child is reported, never killed. A leader spawned without a group
// of its own is refused when the pair is made, so the sweep never enumerates
// a group that is not the pair's.
//
// Every process here is spawned by this file (scratch dirs of its own) and
// reaped by handle or by its exact pid after an identity check; the host's
// other processes are never touched.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureWriterContext,
  killWriterPair,
  writerPair,
} from "./fixtures/retired-tail-close-helpers.mjs";

const ps = (args) =>
  spawnSync("/bin/ps", ["-ww", ...args], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  }).stdout.trim();
const row = (pid) => ps(["-p", String(pid), "-o", "pid=,ppid=,pgid=,stat=,command="]);
const groupRows = (pgid) => ps(["-g", String(pgid), "-o", "pid=,stat=,command="]);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const groupAlive = (pgid) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};
// A DIRECT child is a zombie until this event loop reaps it, so liveness of
// a decoy is read off its handle, never off kill(pid, 0).
const living = (child) => child.exitCode === null && child.signalCode === null;
const until = async (predicate, what) => {
  for (let i = 0; i < 300 && !predicate(); i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(predicate(), what);
};

function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A harmless decoy this file owns: its command line mentions the Context
// path without being the Context child. Killed by handle after the case.
async function decoy(t, label, command, args, marker) {
  const child = spawn(command, args, { stdio: "ignore" });
  t.after(async () => {
    if (!living(child)) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
  });
  await until(() => row(child.pid).includes(marker), label + " never started");
  return { label, child };
}

// The three shapes a substring scan of the command line confuses with the
// Context child: the path as another command's argument, as the argument of
// another node invocation, and as a file-name PREFIX of a longer script.
async function mentionDecoys(t, contextPath) {
  // The script exists before the decoys: `tail -f` must have a file to hold.
  writeFileSync(contextPath, "setInterval(() => {}, 1000);\n");
  writeFileSync(contextPath + ".bak", "setInterval(() => {}, 1000);\n");
  return [
    await decoy(t, "tail -f <contextPath>", "/usr/bin/tail", ["-f", contextPath], "tail -f " + contextPath),
    await decoy(t, "node -e … <contextPath>", process.execPath, [
      "-e", "setInterval(() => {}, 1000)", contextPath,
    ], "-e setInterval(() => {}, 1000) " + contextPath),
    await decoy(t, "node <contextPath>.bak", process.execPath, [contextPath + ".bak"], contextPath + ".bak"),
  ];
}
// Read after a yield: a SIGKILLed direct child shows on its handle only once
// its exit event has been delivered.
const allLiving = async (decoys) => {
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const { label, child } of decoys)
    assert.ok(living(child), label + " was killed by the teardown (" + (child.signalCode ?? child.exitCode) + ")");
};

// The leader's script: spawn the Context child, write its pidfile, optionally
// spawn one more child that is not the Context child, then live on (or exit
// at once, before the pidfile).
const leaderScript = ({ writePid, exitAtOnce, extraChild }) => [
  'const { spawn } = require("node:child_process");',
  'const fs = require("node:fs");',
  'const child = spawn(process.execPath, [process.env.PCTX], { stdio: "ignore" });',
  writePid ? "fs.writeFileSync(process.env.PPIDFILE, String(child.pid));" : "",
  extraChild === null ? "" :
    'const other = spawn(process.execPath, ["-e", ' + JSON.stringify(extraChild) + '], { stdio: "ignore" });' +
    "fs.writeFileSync(process.env.POTHER, String(other.pid));",
  exitAtOnce ? "process.exit(0);" : "setInterval(() => {}, 1000);",
].filter(Boolean).join("\n");
const leaderEnv = (dir, contextPath, pidfile) => ({
  ...process.env, PCTX: contextPath, PPIDFILE: pidfile, POTHER: join(dir, "other.pid"),
});
// Wait for a pidfile this file's leader writes and return the pid it names.
async function pidFromFile(pidfile, what) {
  await until(() => existsSync(pidfile), what);
  return Number(readFileSync(pidfile, "utf8"));
}
// The pair leader exactly as the fixtures spawn it — `node -e <script>
// <loader tail>`, detached, its Context child spawned with stdio ignore —
// with the hooks the failure paths need: skipping the pidfile and exiting at
// once, or spawning one more child that is not the Context child.
function pairLeader(t, { dir, contextPath, pidfile, writePid = true, exitAtOnce = false, extraChild = null }) {
  writeFileSync(contextPath, "setInterval(() => {}, 1000);\n");
  const leader = spawn(process.execPath, ["-e", leaderScript({ writePid, exitAtOnce, extraChild }), "loader-tail"], {
    env: leaderEnv(dir, contextPath, pidfile),
    stdio: "ignore",
    detached: true,
  });
  const pair = writerPair(leader, contextPath);
  // The extra member is this file's own too: its pid is captured here — before
  // the case body can fail — and its hook kills it by exact command line.
  const extra = { pid: null, command: process.execPath + " -e " + extraChild };
  // Safety net: whatever a case asserted of its own teardown, the hook runs
  // the real one again (idempotent) so a case that fails midway leaks nothing.
  t.after(async () => {
    // The extra member first, so the group sweep that follows neither waits
    // on it nor has to refuse it.
    if (extra.pid !== null && commandOf(extra.pid) === extra.command) {
      process.kill(extra.pid, "SIGKILL");
      await untilGone(extra.pid);
    }
    await killWriterPair(pair).catch(() => {});
  });
  if (extraChild !== null) {
    for (let i = 0; i < 300 && !existsSync(join(dir, "other.pid")); i++)
      spawnSync("/bin/sleep", ["0.02"]);
    if (!existsSync(join(dir, "other.pid"))) throw new Error("the extra member never started");
    extra.pid = Number(readFileSync(join(dir, "other.pid"), "utf8"));
  }
  return { pair, tear: () => killWriterPair(pair), other: extra.pid };
}
const commandOf = (pid) => ps(["-p", String(pid), "-o", "command="]);
// launchd reaps the extra member (not our child once the leader is gone),
// so a kill(pid, 0) poll converges; bounded, and only a wait — the group
// sweep behind it reports whatever is left.
const untilGone = async (pid) => {
  for (let i = 0; i < 250 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
};

const contextCommand = (contextPath) => process.execPath + " " + contextPath;
// Whole command lines equal to the Context child's — never a substring,
// which `node <path>.bak` would satisfy too.
const runningContextChild = (contextPath) =>
  ps(["-ax", "-o", "command="]).split("\n").filter((line) => line.trim() === contextCommand(contextPath));

test("a captured pair is reaped exactly: the leader's handle and the verified Context child, while every process that merely mentions the path survives", async t => {
  const dir = scratch(t, "rr-fc-pair-ok-");
  const contextPath = join(dir, "context-worker.mjs");
  const pidfile = join(dir, "context.pid");
  const decoys = await mentionDecoys(t, contextPath);
  const { pair, tear } = pairLeader(t, { dir, contextPath, pidfile });
  await until(() => existsSync(pidfile), "the pidfile never appeared");
  captureWriterContext(pair, Number(readFileSync(pidfile, "utf8")));
  const { leader, pgid, contextPid } = pair;
  assert.equal(row(contextPid).includes(contextCommand(contextPath)), true, "the captured pid is the Context child");
  assert.match(row(contextPid), new RegExp("^\\s*" + contextPid + "\\s+" + leader.pid + "\\s+" + pgid + "\\s"), "the Context child is the leader's child in the pair's group");
  assert.equal(pgid, leader.pid, "the pair's group is the leader's own");

  await tear();

  assert.equal(leader.signalCode, "SIGKILL", "the leader was killed through its handle and awaited");
  assert.equal(row(contextPid), "", "the Context child is reaped");
  assert.equal(groupAlive(pgid), false, "the pair's process group is empty");
  await allLiving(decoys);
  // Tearing down again is a no-op, as the t.after hook of a case that already
  // tore the pair down itself would be.
  await killWriterPair(pair);
});

test("the leader died before writing the pidfile: the Context child is recovered from the pair's own process group and the mention decoys survive", async t => {
  const dir = scratch(t, "rr-fc-pair-nopid-");
  const contextPath = join(dir, "context-worker.mjs");
  const pidfile = join(dir, "context.pid");
  const decoys = await mentionDecoys(t, contextPath);
  const { pair, tear } = pairLeader(t, { dir, contextPath, pidfile, writePid: false, exitAtOnce: true });
  await until(
    () => !living(pair.leader) && groupRows(pair.pgid).includes(contextCommand(contextPath)),
    "the orphaned Context child never showed up in the pair's group",
  );
  assert.equal(pair.contextPid, null, "no pid was captured");
  assert.equal(existsSync(pidfile), false);

  const error = await tear().then(() => null, (e) => e);

  await allLiving(decoys);
  assert.equal(error, null, "the teardown of a pair without a captured pid must not fail");
  assert.equal(groupAlive(pair.pgid), false, "the pair's process group is empty");
  assert.deepEqual(runningContextChild(contextPath), [], "no process runs the Context child any more");
});

test("a recorded pid that no longer carries the captured identity is refused, not signalled", async t => {
  const dir = scratch(t, "rr-fc-pair-reused-");
  const contextPath = join(dir, "context-worker.mjs");
  const pidfile = join(dir, "context.pid");
  const { pair, tear } = pairLeader(t, { dir, contextPath, pidfile });
  await until(() => existsSync(pidfile), "the pidfile never appeared");
  captureWriterContext(pair, Number(readFileSync(pidfile, "utf8")));
  // The real Context child dies and is reaped; the recorded pid then belongs
  // to a process that merely mentions the path — the state pid reuse leaves
  // the teardown with (the mechanism itself cannot be forced).
  process.kill(pair.contextPid, "SIGKILL");
  await until(() => !alive(pair.contextPid), "the real Context child was not reaped");
  const impostor = await decoy(t, "node -e … <contextPath> holding the recorded pid", process.execPath, [
    "-e", "setInterval(() => {}, 1000)", contextPath,
  ], "-e setInterval(() => {}, 1000) " + contextPath);
  pair.contextPid = impostor.child.pid;

  await assert.rejects(tear(), /now names another process/);

  assert.ok(living(impostor.child), "the impostor was signalled");
  assert.equal(row(impostor.child.pid).includes(contextPath), true, "the impostor still runs");
  assert.equal(groupAlive(pair.pgid), false, "nothing of the pair is left");
});

test("a recorded pid whose command has nothing to do with the Context child is refused too", async t => {
  const dir = scratch(t, "rr-fc-pair-stranger-");
  const contextPath = join(dir, "context-worker.mjs");
  const pidfile = join(dir, "context.pid");
  const { pair, tear } = pairLeader(t, { dir, contextPath, pidfile });
  await until(() => existsSync(pidfile), "the pidfile never appeared");
  captureWriterContext(pair, Number(readFileSync(pidfile, "utf8")));
  process.kill(pair.contextPid, "SIGKILL");
  await until(() => !alive(pair.contextPid), "the real Context child was not reaped");
  const stranger = await decoy(t, "an unrelated node process", process.execPath, [
    "-e", "setInterval(() => {}, 1000)",
  ], "-e setInterval(() => {}, 1000)");
  pair.contextPid = stranger.child.pid;

  await assert.rejects(tear(), /now names another process/);

  assert.ok(living(stranger.child), "the stranger was signalled");
});

test("a leader that exited on its own is a no-op for the handle and its captured Context child is still reaped", async t => {
  const dir = scratch(t, "rr-fc-pair-deadleader-");
  const contextPath = join(dir, "context-worker.mjs");
  const pidfile = join(dir, "context.pid");
  const decoys = await mentionDecoys(t, contextPath);
  const { pair, tear } = pairLeader(t, { dir, contextPath, pidfile });
  await until(() => existsSync(pidfile), "the pidfile never appeared");
  captureWriterContext(pair, Number(readFileSync(pidfile, "utf8")));
  pair.leader.kill("SIGTERM");
  await until(() => !living(pair.leader), "the leader never exited");
  assert.equal(alive(pair.contextPid), true, "the Context child outlives its leader");

  await tear();

  assert.equal(row(pair.contextPid), "", "the Context child is reaped");
  assert.equal(groupAlive(pair.pgid), false, "the pair's process group is empty");
  await allLiving(decoys);
});

test("a member of the pair's group that is not the Context child is reported, never killed", async t => {
  const dir = scratch(t, "rr-fc-pair-extra-");
  const contextPath = join(dir, "context-worker.mjs");
  const pidfile = join(dir, "context.pid");
  const extraScript = "setInterval(() => {}, 1000); // rr-fc-other-child";
  const { pair, tear, other } = pairLeader(t, { dir, contextPath, pidfile, extraChild: extraScript });
  await until(() => existsSync(pidfile), "the pidfile never appeared");
  captureWriterContext(pair, Number(readFileSync(pidfile, "utf8")));
  assert.equal(commandOf(other), process.execPath + " -e " + extraScript, "the other child runs the extra script");

  await assert.rejects(tear(), /not the Context child/);

  assert.equal(row(pair.contextPid), "", "the Context child is reaped");
  assert.equal(alive(other), true, "the other member was signalled");
  assert.equal(row(other).includes(extraScript), true, "the other member still runs");
});

test("a leader that heads no group of its own is refused at fixture time and killed, so no teardown ever enumerates a group that is not the pair's", async t => {
  const dir = scratch(t, "rr-fc-pair-nodetach-");
  const contextPath = join(dir, "context-worker.mjs");
  const pidfile = join(dir, "context.pid");
  writeFileSync(contextPath, "setInterval(() => {}, 1000);\n");
  // NOT detached: the leader sits in this test runner's own process group,
  // which the group sweep must never get to enumerate.
  const leader = spawn(process.execPath, ["-e", leaderScript({ writePid: true }), "loader-tail"], {
    env: leaderEnv(dir, contextPath, pidfile),
    stdio: "ignore",
  });
  const contextPid = await pidFromFile(pidfile, "the pidfile never appeared");
  assert.equal(row(contextPid).includes(contextCommand(contextPath)), true, "the Context child runs the fixture script");
  // The refused leader's Context child is launchd's once the leader is gone;
  // this file's own, reaped by exact command line whatever the case asserts
  // (and the leader by handle, were the refusal not to kill it).
  t.after(async () => {
    if (commandOf(contextPid) === contextCommand(contextPath)) {
      process.kill(contextPid, "SIGKILL");
      await untilGone(contextPid);
    }
    if (living(leader)) {
      const exited = new Promise((resolve) => leader.once("exit", resolve));
      leader.kill("SIGKILL");
      await exited;
    }
  });

  assert.throws(() => writerPair(leader, contextPath), /must head its own process group/);

  await until(() => !living(leader), "the refused leader was not killed");
  assert.equal(leader.signalCode, "SIGKILL");
  assert.equal(alive(contextPid), true, "the refusal does not reach the Context child by itself");
});

after(() => {
  // No leak: nothing this file started outlives it (checked before the
  // scratch dirs' rm hooks have had every case's processes reaped). The extra
  // member's command line carries no path, so it is matched as a whole line.
  const extraCommand = process.execPath + " -e setInterval(() => {}, 1000); // rr-fc-other-child";
  const left = ps(["-ax", "-o", "command="]).split("\n").filter((line) =>
    /rr-fc-pair-(ok|nopid|reused|stranger|deadleader|extra|nodetach)-/.test(line) || line.trim() === extraCommand
  );
  assert.deepEqual(left, [], "processes of this file's pairs outlived it");
});
