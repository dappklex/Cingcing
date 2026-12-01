// The stage wiring of prepare-after-handover and inspect-handover-predecessor:
// the successor-of-P2 prepare binds its predecessor by evidence (the commit-1
// module) and refuses unless --confirm repeats the inspected digest verbatim.
// The CLI cases run the real stage script against a synthetic home whose host
// CLI is a driver-written shim (the rehearsal interception mechanism: an
// overlay commit in a detached snapshot worktree redirects owner-pilot-site's
// `cli` constant), so no real orca host is ever started. The dead-mode seal
// gains a residual-worker.lock recovery: the recorded dead writer's own lock
// is renamed into the new stage as evidence — never deleted, anything else
// refuses. Rehearsal facts only: no production, no Feishu, no model.
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  ConversationStore,
  DatabaseSync,
  authorizationMessage,
  chainHistory,
  coreState,
  identities,
  join,
  ledgerDigest,
  mkdtempSync,
  realpathSync,
  reconcileRetiredOwnerTail,
  rmSync as rmTree,
  seedChain,
  sha,
} from "./fixtures/retired-tail-close-helpers.mjs";
import { handoverHome, SHIM_STATE_NAME } from "./fixtures/handover-predecessor-home.mjs";
import { ownerPilotSettlementSite } from "../scripts/release/owner-pilot-settlement-site.mjs";
import { pilotLedgerFileId } from "../scripts/release/pilot-settlement.mjs";
import {
  exited,
  hostArchive,
  identity,
  loader,
  ordinary281HostHash,
  originalProcess,
  writableHolders,
} from "../scripts/release/owner-pilot-site.mjs";
import { candidateGeneration } from "../scripts/release/owner-pilot-site.mjs";
import { handoverDigest, projectActivations } from "../src/managed-owner-pilot-handover.mjs";

const root = () => fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root(), path), "utf8");

const tempHome = (t, prefix) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmTree(dir, { recursive: true, force: true }));
  return dir;
};

// A file manifest of everything under a folder (relative name → sha256),
// the same shape the stage script and the evidence module use.
function manifest(folder) {
  const out = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out[path.slice(folder.length + 1)] = sha(readFileSync(path));
    }
  };
  walk(folder);
  return out;
}

// A real live process, killed at test end.
function livePid(t) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  });
  return child.pid;
}

// A real process that is killed and reaped before use (its pid is ESRCH).
async function deadPid(t) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  });
  child.kill("SIGKILL");
  for (let i = 0; i < 300; i++) {
    if (exited(child.pid)) return child.pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the killed child never got reaped");
}

// =====================================================================
// The synthetic handed-over-P2 home: a real settled v6 ledger with Core's
// handover record and a real fixed Claude ledger, the P2 stage as seal and
// record-candidate and the switch left it, and a REAL writer pair — the
// worker's command line ends with the installed loader path (the shape the
// evidence module and candidateGeneration require) and its unique Context
// child runs the candidate's own context-worker.mjs while holding both
// ledgers open. The host CLI is the shim (below); nothing real is started.
// =====================================================================


// The synthetic host CLI the overlay installs: host identity and plugin list
// come from a driver-writable state file beside the state directory (hostQuery
// runs with cwd = dirname(stateDir)).
const shimSource = () => `#!${process.execPath}
import { readFileSync } from "node:fs";
const argv = process.argv.slice(2).filter(
  (a) => a !== "--environment" && a !== "local" && a !== "--json",
);
const state = JSON.parse(
  readFileSync(process.cwd() + "/${SHIM_STATE_NAME}", "utf8"),
);
const out = (result) =>
  process.stdout.write(JSON.stringify({ ok: true, result }) + "\\n");
if (argv[0] === "status") {
  out({
    app: { pid: state.hostPid, running: true },
    runtime: { runtimeId: state.runtimeId, appVersion: state.appVersion },
  });
} else if (argv[0] === "plugin" && argv[1] === "list") {
  out({ plugins: state.plugins ?? [] });
} else if (argv.join(" ") === "plugin dev request " + state.snapshotPath + " snapshot" && state.snapshot) {
  out({ name: "snapshot", result: state.snapshot });
} else {
  process.stdout.write(
    JSON.stringify({ ok: false, requestCode: "shim_unexpected_command", args: argv }) + "\\n",
  );
  process.exit(5);
}
`;

function cleanWorktree(t) {
  const base = tempHome(t, "cingcing-pah-worktree-");
  const wt = join(base, "wt");
  const git = (args, env = {}, cwd = root()) => {
    const r = spawnSync("git", args, {
      cwd, encoding: "utf8", env: { ...process.env, ...env },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  // Snapshot the working tree as it stands into a dangling temp commit (via
  // a temporary index — no branch, ref or working-file changes here) and
  // check it out detached: the CLI under test then sees the exact code under
  // test while its own `git diff --quiet HEAD` gate stays true.
  const idxEnv = { GIT_INDEX_FILE: join(base, "index") };
  git(["add", "--all"], idxEnv);
  const temp = git(
    [
      "commit-tree",
      git(["write-tree"], idxEnv).trim(),
      "-p",
      git(["rev-parse", "HEAD"]).trim(),
      "-m",
      "prepare-after-handover CLI harness",
    ],
    {
      GIT_AUTHOR_NAME: "harness",
      GIT_AUTHOR_EMAIL: "harness@invalid",
      GIT_COMMITTER_NAME: "harness",
      GIT_COMMITTER_EMAIL: "harness@invalid",
    },
  ).trim();
  git(["worktree", "add", "--detach", wt, temp]);
  t.after(() => {
    try {
      spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: root(), stdio: "ignore" });
    } catch {}
  });
  if (!existsSync(join(wt, "node_modules")))
    symlinkSync(join(root(), "node_modules"), join(wt, "node_modules"), "dir");
  return { wt, git };
}

// The shim overlay: write the synthetic host CLI into the worktree, redirect
// the tracked `cli` constant to it, and re-snapshot the worktree as one
// mechanical overlay commit so the git-clean gate stays true.
function shimWorktree(t) {
  const { wt, git } = cleanWorktree(t);
  const shimPath = join(wt, "scripts", "rehearsal", "orca-handover-status-shim.mjs");
  writeFileSync(shimPath, shimSource(), { mode: 0o755 });
  const helper = join(wt, "scripts", "release", "owner-pilot-site.mjs");
  const before = readFileSync(helper, "utf8");
  const redirected = before.replace(
    'export const cli = "/Applications/Orca.app/Contents/Resources/bin/orca";',
    `export const cli = ${JSON.stringify(shimPath)};`,
  );
  assert.notEqual(redirected, before, "the cli constant was not found");
  writeFileSync(helper, redirected);
  const idxEnv = { GIT_INDEX_FILE: join(tempHome(t, "cingcing-pah-idx-"), "index") };
  git(["add", "--all"], idxEnv, wt);
  const overlay = git(
    [
      "commit-tree",
      git(["write-tree"], idxEnv, wt).trim(),
      "-p",
      git(["rev-parse", "HEAD"], {}, wt).trim(),
      "-m",
      "prepare-after-handover harness overlay (synthetic host CLI)",
    ],
    {
      GIT_AUTHOR_NAME: "harness",
      GIT_AUTHOR_EMAIL: "harness@invalid",
      GIT_COMMITTER_NAME: "harness",
      GIT_COMMITTER_EMAIL: "harness@invalid",
    },
    wt,
  ).trim();
  git(["reset", "--hard", overlay], {}, wt);
  return { wt };
}

const runStage = (script, args, env = {}) =>
  spawnSync(process.execPath, [script, ...args], {
    cwd: root(),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });


// =====================================================================
// S1. The wiring exists end to end: both actions registered, the branch
//     splits before the worker.lock read, the carried site fields, the
//     predecessor record, the verify/seal edits, and the 1.4.281 host arm.
// =====================================================================

test("S1 the stage script wires inspect-handover-predecessor and prepare-after-handover end to end", () => {
  const stage = read("scripts/stage-owner-pilot.mjs");
  assert.match(
    stage,
    /"prepare-after-settlement",\s*"inspect-handover-predecessor",\s*"prepare-after-handover",/,
  );
  // The handover branch splits BEFORE the ordinary prepare's worker.lock read:
  // in dead mode that lock may be a stale residue or absent.
  const branch = stage.indexOf('if (action === "inspect-handover-predecessor"');
  const lockRead = stage.indexOf('const oldWorker = Number(readFileSync(join(stateDir, "worker.lock")');
  assert.ok(branch > 0 && lockRead > branch, "the handover branch must precede the worker.lock read");
  // The evidence module is imported and both modes are reachable.
  assert.match(stage, /from "\.\/release\/claude-handover-predecessor\.mjs"/);
  assert.match(stage, /liveHandoverPredecessor\(\{ stateDir, state, host \}\)/);
  assert.match(stage, /deadHandoverPredecessor\(\{\s*failedStage,\s*stateDir,\s*state,\s*host,\s*pluginList/);
  // The confirm digest is compared verbatim against the recomputed evidence.
  assert.match(stage, /evidence changed since inspect/);
  // The deployment flags are not accepted here — the loop only admits
  // --confirm/--failed-stage, and --confirm only for prepare.
  assert.match(stage, /flag === "--confirm" \|\| flag === "--failed-stage"/);
  // The new site carries the predecessor's settled-blood fields and adds the
  // handover predecessor record.
  assert.match(stage, /ownerPilotSettledCandidate: oldSpec\.ownerPilotSettledCandidate/);
  assert.match(stage, /ownerPilotSettlementSite: oldSpec\.ownerPilotSettlementSite/);
  assert.match(stage, /managedClaudeRouting: oldSpec\.managedClaudeRouting/);
  // The P3 handover is RE-DERIVED from the current Core (in-effect entry
  // included) — the old site record is comparison material only, never copied.
  assert.match(
    stage,
    /managedClaudeHandover: rederiveSuccessorHandover\(\{\s*stateDir,\s*state,\s*projectId: oldSpec\.projectId,\s*oldHandover: oldSpec\.managedClaudeHandover,\s*\}\)/,
  );
  assert.match(stage, /projectId: oldSpec\.projectId/);
  assert.match(
    stage,
    /ownerPilotHandoverPredecessor: \{[\s\S]*?stage: evidence\.predecessorStage,[\s\S]*?artifactsSha: evidence\.fileSha256\["artifacts\.json"\],[\s\S]*?generation: complete\.generation,[\s\S]*?mode: evidence\.mode,[\s\S]*?hostPid: evidence\.predecessor\.hostPid,[\s\S]*?hostProcess: evidence\.predecessor\.hostProcess,/,
  );
  // The current Core-fixed Claude ledger identity — the predecessor's null
  // (pre-handover) value must never carry over.
  assert.match(stage, /initialSchema: 6,\s*claudeLedgerId: identity\(claudeLedgerPath\)/);
  // oldWorker/oldContext are the predecessor's own pids, dead included.
  assert.match(stage, /oldWorker: evidence\.predecessor\.pid,\s*oldContext: evidence\.predecessor\.contextPid/);
  // The old P2 candidate archives into its own stage, never the new one.
  assert.match(stage, /retiredRoot: join\(evidence\.predecessorStage, "retired-pilot-root"\)/);
  // The predecessor site's source must be a git ancestor of this HEAD.
  assert.match(stage, /"merge-base", "--is-ancestor", oldPrepared\.source/);
  assert.match(stage, /The predecessor source is not an ancestor of this HEAD/);
  // The new candidate's plugin manifest is byte-identical to the
  // predecessor's (identity continuity across the successor prepare).
  assert.match(stage, /not byte-identical to the predecessor's/);
  assert.match(stage, /readFileSync\(join\(site\.candidate, "orca-plugin\.json"\)\)\.equals\(/);
  // verify: the handover branch precedes the settled branch in
  // verifyLivePackage, and the call passes the predecessor record.
  const vlp = stage.slice(stage.indexOf("function verifyLivePackage"));
  assert.ok(
    vlp.indexOf("if (handover) {") >= 0 &&
      vlp.indexOf("if (handover) {") < vlp.indexOf("if (settled) {"),
    "the handover branch must precede the settled branch",
  );
  assert.match(stage, /Handover predecessor inventory changed/);
  assert.match(
    stage,
    /Boolean\(spec\.ordinaryR13\), spec\.ownerPilotSettledCandidate, spec\.ownerPilotHandoverPredecessor\)/,
  );
  // verify dead mode: the evidence chain is re-run, no live items.
  assert.match(stage, /deadHandoverPredecessor\(\{\s*failedStage: spec\.ownerPilotHandoverPredecessor\.stage/);
  assert.match(stage, /Dead predecessor evidence re-verified/);
  // seal dead mode: the residual lock is renamed into the new stage, never
  // deleted, and only the recorded dead writer's own lock qualifies. Every
  // read-only quiescence gate runs BEFORE the rename — a quiescence refusal
  // must never leave the rename already written — and the retirement target
  // and the lock's plain-unlinked shape are checked before it too. The rename
  // itself precedes the full quiescence re-check and the writer exclusion.
  assert.match(stage, /renameSync\(stalePath, join\(stage, "stale-worker-lock\.json"\)\)/);
  assert.match(stage, /Residual worker\.lock does not name the dead predecessor writer/);
  assert.match(stage, /Residual worker\.lock's writer generation is not all dead/);
  assert.match(stage, /Residual worker\.lock's retirement target already exists/);
  assert.match(stage, /Residual worker\.lock is not a plain unlinked file/);
  assert.match(stage, /from "\.\/release\/owner-pilot-site\.mjs"/);
  assert.ok(/\bassertQuiescentHostReadonly\b/.test(stage), "the read-only quiescence half is imported");
  const sealStart = stage.indexOf('} else if (action === "seal") {');
  const gone = stage.indexOf("Residual worker.lock's writer generation is not all dead", sealStart);
  const readonlyGate = stage.indexOf("assertQuiescentHostReadonly(spec);", sealStart);
  const targetAbsent = stage.indexOf('absent(join(stage, "stale-worker-lock.json"))', sealStart);
  const plainLock = stage.indexOf("lstatSync(stalePath)", sealStart);
  const recovery = stage.indexOf('renameSync(stalePath, join(stage, "stale-worker-lock.json"))');
  const manifests = stage.indexOf("verifyManifests(spec);", sealStart);
  const quiescent = stage.indexOf("checkQuiescentHost(spec);", sealStart);
  const exclusion = stage.indexOf("writerExclusion(spec.stateDir)", sealStart);
  assert.ok(
    recovery > manifests,
    "the stale-lock recovery must sit after verifyManifests",
  );
  assert.ok(
    gone > manifests &&
      readonlyGate > gone &&
      targetAbsent > readonlyGate &&
      plainLock > targetAbsent &&
      recovery > plainLock &&
      recovery < quiescent &&
      quiescent < exclusion,
    "the recovery order must be: pid/gone → read-only gates → target absent → plain-unlinked lock → rename → full quiescence → writer exclusion",
  );
  assert.ok(!stage.includes('unlinkSync(join(spec.stateDir, "worker.lock"))'), "the residual lock is never bare-deleted");
  // The 1.4.281 host pin covers the handover line, in both files.
  assert.match(stage, /hostStatus\.runtime\.appVersion === "1\.4\.281"/);
  const siteHelpers = read("scripts/release/owner-pilot-site.mjs");
  assert.match(
    siteHelpers,
    /spec\.ordinaryR13 \|\| spec\.ownerPilotSettledCandidate \|\| spec\.ownerPilotHandoverPredecessor \? ordinary281HostHash/,
  );
});

// =====================================================================
// S2. seal's dead-mode stale-lock recovery.
// =====================================================================

// A dead-mode seal fixture: the new stage with matching manifests and a
// residual worker.lock in the synthetic state directory. assertHost is made
// to refuse deterministically (a hostProcess line no live process carries),
// so the only write under test is the recovery itself.
function sealFixture(t, { oldWorker, oldContext, lockContent, hostPid }) {
  const home = tempHome(t, "cingcing-pah-seal-");
  const stateDir = join(home, "state");
  mkdirSync(stateDir, { recursive: true });
  const stage = join(home, "p3-stage");
  const candidate = join(stage, "candidate");
  const rollback = join(stage, "rollback");
  mkdirSync(candidate, { recursive: true });
  mkdirSync(rollback, { recursive: true });
  writeFileSync(join(candidate, "main.mjs"), "candidate main\n");
  writeFileSync(join(rollback, "main.mjs"), "rollback main\n");
  writeFileSync(join(stage, "artifacts.json"), JSON.stringify({
    candidate: manifest(candidate),
    rollback: manifest(rollback),
  }));
  if (lockContent !== undefined)
    writeFileSync(join(stateDir, "worker.lock"), String(lockContent));
  const spec = {
    stage,
    stateDir,
    initialSchema: 6,
    // verifyManifests probes this; it stays absent, so the candidate package
    // resolves to the stage's own candidate/ directory.
    retiredCandidate: join(stage, "retired-pilot-root"),
    hostPid,
    hostProcess: "seal-fixture host line no process carries",
    oldWorker,
    oldContext,
    ownerPilotHandoverPredecessor: {
      mode: "dead",
      stage: join(home, "failed-p2-stage"),
      candidate: join(home, "failed-p2-stage", "candidate"),
      artifactsSha: "b".repeat(64),
      generation: {},
      hostPid: oldWorker,
      runtimeId: "rt-old",
      hostProcess: "seal-fixture predecessor host line",
    },
  };
  writeFileSync(join(stage, "site.json"), JSON.stringify(spec));
  return { home, stateDir, stage, spec };
}

test("S2a seal refuses at the host gate before recovering the residual worker.lock, leaving it untouched", async (t) => {
  const oldWorker = await deadPid(t);
  const oldContext = await deadPid(t);
  const predHost = await deadPid(t);
  const { home, stateDir, stage, spec } = sealFixture(t, {
    oldWorker, oldContext, lockContent: oldWorker, hostPid: process.pid,
  });
  const lockBytes = readFileSync(join(stateDir, "worker.lock"));
  const before = manifest(home);
  const run = runStage(
    join(root(), "scripts", "stage-owner-pilot.mjs"),
    ["seal", stage, "--stable-administrator-inputs", "--no-independent-config-server"],
    { HOME: home },
  );
  assert.notEqual(run.status, 0, "seal must still refuse on this synthetic home");
  assert.match(run.stderr, /Orca host\/build changed since staging/);
  // The read-only quiescence gates precede the recovery: this refusal (the
  // pid and gone checks passed, the host gate refused) leaves the residual
  // lock exactly where the dead writer left it, and the home untouched.
  assert.deepEqual(readFileSync(join(stateDir, "worker.lock")), lockBytes, "the residual lock is untouched");
  assert.ok(!existsSync(join(stage, "stale-worker-lock.json")), "nothing was renamed");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
  void spec;
});

test("S2b seal refuses a residual worker.lock that names another writer, leaving it in place", async (t) => {
  const oldWorker = await deadPid(t);
  const oldContext = await deadPid(t);
  const foreign = await deadPid(t);
  const { home, stateDir, stage } = sealFixture(t, {
    oldWorker, oldContext, lockContent: foreign, hostPid: process.pid,
  });
  const lockBytes = readFileSync(join(stateDir, "worker.lock"));
  const before = manifest(home);
  const run = runStage(
    join(root(), "scripts", "stage-owner-pilot.mjs"),
    ["seal", stage, "--stable-administrator-inputs", "--no-independent-config-server"],
    { HOME: home },
  );
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Residual worker\.lock does not name the dead predecessor writer/);
  assert.deepEqual(readFileSync(join(stateDir, "worker.lock")), lockBytes, "the foreign lock is untouched");
  assert.ok(!existsSync(join(stage, "stale-worker-lock.json")), "nothing was renamed");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
});

test("S2c seal refuses the recovery while the recorded writer generation is not all dead", async (t) => {
  const oldContext = await deadPid(t);
  const alive = livePid(t);
  const { home, stateDir, stage } = sealFixture(t, {
    oldWorker: alive, oldContext, lockContent: alive, hostPid: process.pid,
  });
  const lockBytes = readFileSync(join(stateDir, "worker.lock"));
  const before = manifest(home);
  const run = runStage(
    join(root(), "scripts", "stage-owner-pilot.mjs"),
    ["seal", stage, "--stable-administrator-inputs", "--no-independent-config-server"],
    { HOME: home },
  );
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Residual worker\.lock's writer generation is not all dead/);
  assert.deepEqual(readFileSync(join(stateDir, "worker.lock")), lockBytes, "the live writer's lock is untouched");
  assert.ok(!existsSync(join(stage, "stale-worker-lock.json")), "nothing was renamed");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
});

// A seal fixture whose every read-only quiescence gate passes against the
// shim host CLI (C1's harness): the real host pid and process line, the real
// pinned 1.4.281 host archive and loader hashes, an empty ledger pair with
// matching identities, a retired plugin root, and the shim answer file beside
// the state directory (hostQuery runs with cwd = dirname(stateDir)). The
// stage script under test is the worktree's own copy, so the redirected
// `cli` constant serves the shim. Skips when this machine's host archive is
// not the pinned 1.4.281 generation — the rehearsal's disclosed skip
// mapping — since assertHost's build pin would then refuse every case
// identically.
async function sealQuiescentFixture(t, label) {
  if (sha(readFileSync(hostArchive)) !== ordinary281HostHash)
    t.skip("this machine's host archive is not the pinned 1.4.281 generation");
  const { wt } = shimWorktree(t);
  const home = tempHome(t, "cingcing-pah-sealq-");
  const stateDir = join(home, "state");
  mkdirSync(stateDir, { recursive: true });
  const stage = join(home, "p3-stage");
  const candidate = join(stage, "candidate");
  const rollback = join(stage, "rollback");
  const retiredRoot = join(home, "retired-root");
  mkdirSync(candidate, { recursive: true });
  mkdirSync(rollback, { recursive: true });
  mkdirSync(retiredRoot, { recursive: true });
  writeFileSync(join(candidate, "main.mjs"), "candidate main\n");
  writeFileSync(join(rollback, "main.mjs"), "rollback main\n");
  writeFileSync(join(stage, "artifacts.json"), JSON.stringify({
    candidate: manifest(candidate),
    rollback: manifest(rollback),
  }));
  const oldWorker = await deadPid(t);
  const oldContext = await deadPid(t);
  writeFileSync(join(stateDir, "conversations.sqlite"), "");
  writeFileSync(join(stateDir, "conversations.sqlite.owner.sqlite"), "");
  writeFileSync(join(stateDir, "worker.lock"), String(oldWorker));
  // The shim answer file: hostQuery runs with cwd = dirname(stateDir).
  writeFileSync(join(home, SHIM_STATE_NAME), JSON.stringify({
    hostPid: process.pid,
    runtimeId: "rt-sealq-" + label,
  }));
  const spec = {
    stage,
    stateDir,
    home,
    initialSchema: 6,
    retiredCandidate: join(stage, "retired-pilot-root"),
    hostPid: process.pid,
    hostProcess: originalProcess(process.pid),
    loaderHash: sha(readFileSync(loader)),
    runtimeId: "rt-sealq-" + label,
    hostProfile: join(home, "host-profile"),
    oldWorker,
    oldContext,
    sqliteId: identity(join(stateDir, "conversations.sqlite")),
    stateDirId: identity(stateDir, true),
    retiredRoot,
    oldRootId: identity(retiredRoot, true),
    oldRoot: join(home, "old-root"),
    ownerPilotHandoverPredecessor: {
      mode: "dead",
      stage: join(home, "failed-p2-stage"),
      candidate: join(home, "failed-p2-stage", "candidate"),
      artifactsSha: "b".repeat(64),
      generation: {},
      hostPid: oldWorker,
      runtimeId: "rt-old",
      hostProcess: "seal-fixture predecessor host line",
    },
  };
  writeFileSync(join(stage, "site.json"), JSON.stringify(spec));
  return {
    home, stateDir, stage,
    stageScript: join(wt, "scripts", "stage-owner-pilot.mjs"),
    retired: join(stage, "stale-worker-lock.json"),
  };
}

const sealArgs = (stage) =>
  ["seal", stage, "--stable-administrator-inputs", "--no-independent-config-server"];

test("S2d seal refuses the recovery when the stage already holds a retired lock, zero-write", async (t) => {
  const f = await sealQuiescentFixture(t, "s2d");
  const lockBytes = readFileSync(join(f.stateDir, "worker.lock"));
  writeFileSync(f.retired, "previous retirement evidence\n");
  const before = manifest(f.home);
  const run = runStage(f.stageScript, sealArgs(f.stage), { HOME: f.home });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Residual worker\.lock's retirement target already exists/);
  assert.deepEqual(readFileSync(join(f.stateDir, "worker.lock")), lockBytes, "the residual lock is untouched");
  assert.equal(
    readFileSync(f.retired, "utf8"),
    "previous retirement evidence\n",
    "the earlier retirement evidence is not overwritten",
  );
  assert.deepEqual(manifest(f.home), before, "the refusal wrote nothing");
});

test("S2e seal refuses a residual worker.lock that is not a plain unlinked file, zero-write", async (t) => {
  for (const shape of ["symlink", "hardlink"]) {
    const f = await sealQuiescentFixture(t, "s2e-" + shape);
    const lockBytes = readFileSync(join(f.stateDir, "worker.lock"));
    if (shape === "symlink") {
      const target = join(f.home, "symlink-lock-target");
      writeFileSync(target, lockBytes);
      rmSync(join(f.stateDir, "worker.lock"));
      symlinkSync(target, join(f.stateDir, "worker.lock"));
    } else {
      linkSync(join(f.stateDir, "worker.lock"), join(f.home, "hardlink-peer"));
    }
    const before = manifest(f.home);
    const run = runStage(f.stageScript, sealArgs(f.stage), { HOME: f.home });
    assert.notEqual(run.status, 0, `expected a refusal for the ${shape} lock`);
    assert.match(run.stderr, /Residual worker\.lock is not a plain unlinked file/);
    assert.deepEqual(
      manifest(f.home),
      before,
      `the ${shape} refusal wrote nothing`,
    );
  }
});

test("S2f on the passing path the rename is the only write before the writer exclusion lock", async (t) => {
  const f = await sealQuiescentFixture(t, "s2f");
  const lockBytes = readFileSync(join(f.stateDir, "worker.lock"));
  const before = manifest(f.home);
  const run = runStage(f.stageScript, sealArgs(f.stage), { HOME: f.home });
  // Every pre-lock gate passes, so the seal proceeds through the recovery,
  // the full quiescence re-check and the writer exclusion lock, then refuses
  // at the first body gate (this synthetic home carries no credential audit
  // history). The exclusion lock is released by the finally; the only write
  // that remains is the renamed residual lock.
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Credential writes require reconciliation/);
  const { [join(f.stateDir, "worker.lock").slice(f.home.length + 1)]: _moved, ...withoutLock } = before;
  assert.deepEqual(readFileSync(f.retired), lockBytes, "the lock content is preserved verbatim");
  assert.ok(!existsSync(join(f.stateDir, "worker.lock")), "the exclusion lock was released");
  assert.deepEqual(
    manifest(f.home),
    { ...withoutLock, [f.retired.slice(f.home.length + 1)]: sha(lockBytes) },
    "the rename is the only write before taking the exclusion lock",
  );
});

test("S2g a held SQLite writer refuses the seal's read-only half before the recovery renames anything, zero-write", async (t) => {
  // D8/M15: the dead-mode seal runs assertQuiescentHostReadonly FIRST, and
  // its ledger-writers branch refuses while any writable holder still has
  // the pilot or owner ledger open — so the residual-lock recovery (the
  // rename, a write) can never run under a live writer. A real open
  // read-write fd (lsof reports it "aw") stands in for the writer.
  const f = await sealQuiescentFixture(t, "s2g");
  const fd = openSync(join(f.stateDir, "conversations.sqlite"), "r+");
  t.after(() => {
    try {
      closeSync(fd);
    } catch {}
  });
  const lockBytes = readFileSync(join(f.stateDir, "worker.lock"));
  const before = manifest(f.home);
  const run = runStage(f.stageScript, sealArgs(f.stage), { HOME: f.home });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /A previous SQLite writer is still open/);
  // Nothing was written: no retired copy of the lock appeared, the lock is
  // still in place, and the home is byte-for-byte what it was.
  assert.ok(!existsSync(f.retired), "the recovery rename never ran");
  assert.ok(existsSync(join(f.stateDir, "worker.lock")), "the residual lock was not touched");
  assert.deepEqual(readFileSync(join(f.stateDir, "worker.lock")), lockBytes);
  assert.deepEqual(manifest(f.home), before, "the refusal wrote nothing");
});

// =====================================================================
// C2b. The usage gate admits any 64-hex string in either case (D6: an
//      operator pasting an uppercased inspect digest is not a usage error);
//      the verbatim strict compare deeper in the flow is what refuses a
//      case-variant (it is not the evidence digest, never normalized).
//      A 64-character NON-hex confirm is still a usage refusal.
// =====================================================================

test("C2b a case-variant confirm digest passes the usage gate and refuses deeper, zero-write", (t) => {
  const home = tempHome(t, "cingcing-pah-case-");
  const stage = join(home, "pah-c2b");
  const stageScript = join(root(), "scripts", "stage-owner-pilot.mjs");
  const usage = /Usage: stage-owner-pilot\.mjs prepare-after-handover <new-release-dir> --confirm <digest>/;
  const before = manifest(home);
  // Uppercase and mixed-case hex: the usage gate admits them, so the refusal
  // comes from DEEPER (here: the fixture-less filesystem gates) — the usage
  // message must never appear for a well-shaped digest.
  for (const digest of ["F".repeat(64), "a".repeat(32) + "A".repeat(32)]) {
    const run = runStage(stageScript, ["prepare-after-handover", stage, "--confirm", digest], {
      HOME: home,
    });
    assert.notEqual(run.status, 0, `expected a refusal for ${digest}`);
    assert.doesNotMatch(run.stderr, usage, `the case variant must pass the usage gate (${digest})`);
    assert.ok(!existsSync(stage), `no stage directory was created for ${digest}`);
  }
  // 64 non-hex characters is not a digest shape: the usage gate refuses.
  const nonHex = runStage(
    stageScript,
    ["prepare-after-handover", stage, "--confirm", "g".repeat(64)],
    { HOME: home },
  );
  assert.notEqual(nonHex.status, 0);
  assert.match(nonHex.stderr, usage);
  assert.ok(!existsSync(stage));
  assert.deepEqual(manifest(home), before, "the refusals wrote nothing");
});

// =====================================================================
// C1. CLI live flow: inspect prints the canonical digest; prepare refuses a
//     foreign confirm zero-write, and a matching confirm outside the release
//     archive refuses at the archive gate, also zero-write.
// =====================================================================

test("C1 inspect prints the evidence digest; prepare refuses a foreign confirm and a foreign archive, zero-write", (t) => {
  const { wt } = shimWorktree(t);
  const { home, stage, stateDir, id, digestBefore } = handoverHome(t);
  const newStage = join(wt, ".superpowers", "releases", "pah-c1");
  const stageScript = join(wt, "scripts", "stage-owner-pilot.mjs");
  const env = { HOME: home };
  const before = manifest(home);
  const inspect = runStage(stageScript, ["inspect-handover-predecessor", newStage], env);
  assert.equal(inspect.status, 0, inspect.stderr);
  const report = JSON.parse(inspect.stdout.trim());
  assert.equal(report.mode, "live");
  assert.equal(report.predecessorStage, stage);
  assert.match(report.digest, /^[0-9a-f]{64}$/);
  assert.equal(report.checks.coreHandover, "PASS");
  assert.deepEqual(manifest(home), before, "inspect wrote nothing");
  // The digest is stable across reads.
  const again = runStage(stageScript, ["inspect-handover-predecessor", newStage], env);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout.trim()).digest, report.digest);
  // A foreign confirm refuses with the evidence-drift message, zero-write.
  const mismatch = runStage(
    stageScript,
    ["prepare-after-handover", newStage, "--confirm", "f".repeat(64)],
    env,
  );
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /evidence changed since inspect/);
  assert.ok(!existsSync(newStage), "no stage directory was created");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
  // The matching confirm leaves the evidence gate — and refuses at the
  // release-archive gate, because the harness stage is not under the
  // production archive. Still zero-write.
  const matched = runStage(
    stageScript,
    ["prepare-after-handover", newStage, "--confirm", report.digest],
    env,
  );
  assert.notEqual(matched.status, 0);
  assert.match(matched.stderr, /Stage under the existing unwatched release archive/);
  assert.ok(!existsSync(newStage), "no stage directory was created");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
  // D6/M17: an UPPERCASED copy of the very same inspect digest passes the
  // usage gate and is refused by the verbatim compare — the digest is never
  // case-normalized (a case-insensitive compare here would let this prepare
  // proceed past the evidence gate and start writing).
  const upperStage = join(wt, ".superpowers", "releases", "pah-c1-upper");
  const upper = runStage(
    stageScript,
    ["prepare-after-handover", upperStage, "--confirm", report.digest.toUpperCase()],
    env,
  );
  assert.notEqual(upper.status, 0);
  assert.doesNotMatch(upper.stderr, /Usage: stage-owner-pilot/, "the uppercase digest must pass the usage gate");
  assert.match(upper.stderr, /evidence changed since inspect/);
  assert.ok(!existsSync(upperStage), "the refused uppercase prepare wrote nothing");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
  assert.equal(ledgerDigest(join(stateDir, "conversations.sqlite")), digestBefore, "the ledger is untouched");

  // The old predecessor exposes only its existing snapshot call. The
  // synthetic host serves that view independently of the Core file.
  const statePath = join(stateDir, "state.json");
  const state = JSON.parse(readFileSync(statePath));
  state.worker = { lifecycle: "running", startup: "complete" };
  for (const project of state.projects.filter((p) => p.status === "active")) {
    project.connectionStatus = "connected";
    project.componentHealth = { transport: { generation: 35, state: "connected", capability: "available" } };
  }
  writeFileSync(statePath, JSON.stringify(state));
  const snapshot = structuredClone(state);
  const fault = snapshot.projects.find((p) => p.id === id.project);
  fault.connectionStatus = "error";
  fault.componentHealth.transport.state = "blocked";
  const hostPath = join(home, ".local", "share", SHIM_STATE_NAME);
  const hostState = JSON.parse(readFileSync(hostPath));
  hostState.snapshotPath = join(stage, "candidate");
  hostState.snapshot = snapshot;
  writeFileSync(hostPath, JSON.stringify(hostState));
  const stagedArgs = ["--admission-gate", id.project];
  const staged = runStage(stageScript, ["inspect-handover-predecessor", newStage, ...stagedArgs], env);
  assert.equal(staged.status, 0, staged.stderr);
  const ticket = JSON.parse(staged.stdout);
  assert.deepEqual(ticket.fault, { id: id.project, generation: 35 });
  assert.deepEqual(ticket.protectedProjects, [id.project]);
  const bogusOnline = runStage(stageScript, ["inspect-handover-predecessor", newStage, "--admission-gate", "all-online"], env);
  assert.notEqual(bogusOnline.status, 0);
  assert.match(bogusOnline.stderr, /lacks a confirmed live connection/);
  const wrongStage = runStage(stageScript, [
    "prepare-after-handover", upperStage, ...stagedArgs, "--confirm", ticket.digest,
  ], env);
  assert.notEqual(wrongStage.status, 0);
  assert.match(wrongStage.stderr, /evidence changed since inspect/);
  assert.ok(!existsSync(upperStage));
});

// =====================================================================
// C2. Usage refusals before any read, zero-write.
// =====================================================================

test("C2 the handover actions refuse the deployment flags and malformed usage before any read, zero-write", (t) => {
  const home = tempHome(t, "cingcing-pah-flags-");
  const stage = join(home, "pah-c2");
  const stageScript = join(root(), "scripts", "stage-owner-pilot.mjs");
  const env = { HOME: home };
  const usage = /Usage: stage-owner-pilot\.mjs prepare-after-handover <new-release-dir> --confirm <digest>/;
  const cases = [
    ["prepare-after-handover", stage, "--confirm", "f".repeat(64), "--managed-claude-proposal", join(home, "proposal.json")],
    ["prepare-after-handover", stage, "--confirm", "f".repeat(64), "--owner-settlement-message-id", "msg_1"],
    ["prepare-after-handover", stage, "--confirm", "f".repeat(64), "--managed-group-proposal", join(home, "group.json")],
    ["prepare-after-handover", stage],
    ["inspect-handover-predecessor", stage, "--confirm", "f".repeat(64)],
    ["prepare-after-handover", stage, "--confirm", "not-a-digest"],
    ["prepare-after-handover", stage, "--confirm", "f".repeat(64), "--failed-stage", "relative/stage"],
    ["prepare-after-handover", stage, "--confirm"],
    ["prepare-after-handover", stage, "--confirm", "f".repeat(64), "--confirm", "a".repeat(64)],
    ["inspect-handover-predecessor", stage, "--failed-stage", join(home, "failed"), "--admission-gate", "ri"],
    ["inspect-handover-predecessor", stage, "--admission-gate", "ri", "--admission-gate", "other"],
  ];
  for (const args of cases) {
    const run = runStage(stageScript, args, env);
    assert.notEqual(run.status, 0, `expected refusal for ${args.join(" ")}`);
    assert.match(run.stderr, usage);
    assert.ok(!existsSync(stage), `no stage directory was created for ${args.join(" ")}`);
  }
});

// =====================================================================
// C3. A P1-form predecessor (a staged candidate without the Claude
//     handover) refuses the inspect read-only.
// =====================================================================

test("C3 a P1-form predecessor (no Claude handover) refuses the inspect read-only", (t) => {
  const { wt } = shimWorktree(t);
  const { home, stage } = handoverHome(t, { withHandover: false });
  const newStage = join(wt, ".superpowers", "releases", "pah-c3");
  const stageScript = join(wt, "scripts", "stage-owner-pilot.mjs");
  const before = manifest(home);
  const run = runStage(
    stageScript,
    ["inspect-handover-predecessor", newStage],
    { HOME: home },
  );
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Predecessor carries no Claude handover/);
  assert.ok(!run.stdout.includes("digest"), "no digest is printed on refusal");
  assert.ok(!existsSync(newStage), "no stage directory was created");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
  void stage;
});

// =====================================================================
// C4. A dead predecessor that died on the current host refuses — the failed
//     stage's own site record still names the host in hand.
// =====================================================================

test("C4 a dead predecessor that died on the current host refuses, zero-write", (t) => {
  const { wt } = shimWorktree(t);
  const home = tempHome(t, "cingcing-pah-dead-");
  const stateDir = join(home, ".local", "share", "cingcing");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(home, "Library", "Application Support", "orca"), { recursive: true });
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({ projects: [] }));
  writeFileSync(join(home, ".local", "share", SHIM_STATE_NAME), JSON.stringify({
    hostPid: process.pid,
    runtimeId: "rt-dead-current",
    appVersion: "1.4.281",
    plugins: [],
  }));
  const failed = join(home, "failed-p2-stage");
  mkdirSync(failed, { recursive: true });
  writeFileSync(join(failed, "site.json"), JSON.stringify({
    stage: failed,
    managedClaudeHandover: { version: 1 },
    hostPid: process.pid,
    runtimeId: "rt-dead-current",
    hostProcess: originalProcess(process.pid),
  }));
  const newStage = join(wt, ".superpowers", "releases", "pah-c4");
  const stageScript = join(wt, "scripts", "stage-owner-pilot.mjs");
  const env = { HOME: home };
  const before = manifest(home);
  const inspect = runStage(
    stageScript,
    ["inspect-handover-predecessor", newStage, "--failed-stage", failed],
    env,
  );
  assert.notEqual(inspect.status, 0);
  assert.match(inspect.stderr, /predecessor died on this host \(predecessor_died_on_current_host\)/);
  assert.ok(!existsSync(newStage), "no stage directory was created");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
  const prepare = runStage(
    stageScript,
    ["prepare-after-handover", newStage, "--confirm", "f".repeat(64), "--failed-stage", failed],
    env,
  );
  assert.notEqual(prepare.status, 0);
  assert.match(prepare.stderr, /predecessor died on this host \(predecessor_died_on_current_host\)/);
  assert.ok(!existsSync(newStage), "no stage directory was created");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
});

// =====================================================================
// C5 the reviewed single-field executable migration: the real stage script
//     accepts the reviewed flag pair only together, parses and scopes the
//     review before any read, and a well-formed review travels the whole
//     evidence path to the archive gate (the harness's disclosed boundary —
//     the full staging runs in the clone rehearsal). Zero-write everywhere.
// =====================================================================
test("C5 the executable migration flags parse, scope and bind before any write", (t) => {
  const { wt } = shimWorktree(t);
  const { home, stage } = handoverHome(t);
  const newStage = join(wt, ".superpowers", "releases", "pah-c5");
  const stageScript = join(wt, "scripts", "stage-owner-pilot.mjs");
  const env = { HOME: home };
  // The census excludes only the reviewed file itself: the driver rewrites it
  // between cases, by design (each rewrite is the reviewed bytes + the hash
  // the case passes). Everything else must stay byte-stable.
  const census = (m) =>
    Object.fromEntries(
      Object.entries(m).filter(([name]) => name !== "exec-migration-review.json"),
    );
  const store = join(home, "cli-store");
  mkdirSync(join(store, "node_modules/@anthropic-ai/claude-code"), { recursive: true });
  const entry = join(store, "node_modules/@anthropic-ai/claude-code/cli.js");
  writeFileSync(entry, "#!/usr/bin/env node\nprocess.stdout.write(\"2.1.81 (Claude Code)\\n\");\n");
  chmodSync(entry, 0o755);
  writeFileSync(join(store, "package.json"), "{}");
  const predecessor = JSON.parse(readFileSync(join(stage, "site.json")));
  const review = {
    version: 1,
    kind: "claude-executable-migration",
    predecessorStage: stage,
    successorStage: newStage,
    predecessorSiteSha256: sha(readFileSync(join(stage, "site.json"))),
    executable: entry,
    entrySha256: sha(readFileSync(entry)),
    cliTreeSha256: "c".repeat(64),
    cliVersion: "2.1.81",
    packageIntegrity:
      "sha512-CyQmbrsCccqx7kNgg7/4+L9GcUG6VaTZYtB51zPHy85z1VvbPrnRP+jFP4seyR9L/c3XHSDU1LVHzKKyd1IcGQ==",
  };
  const reviewFile = join(home, "exec-migration-review.json");
  const write = (object) => {
    writeFileSync(reviewFile, JSON.stringify(object, null, 2) + "\n");
    return sha(readFileSync(reviewFile));
  };
  // One flag alone is a usage refusal.
  const half = runStage(
    stageScript,
    ["prepare-after-handover", newStage, "--confirm", "a".repeat(64),
     "--claude-executable-migration", reviewFile],
    env,
  );
  const before = census(manifest(home));
  assert.notEqual(half.status, 0);
  assert.match(half.stderr, /Usage: stage-owner-pilot\.mjs prepare-after-handover/);
  assert.ok(!existsSync(newStage), "no stage directory was created");
  assert.deepEqual(census(manifest(home)), before, "the refusal wrote nothing");
  // A hash that is not the file bytes' refuses before any read.
  const bytes = JSON.stringify(review, null, 2) + "\n";
  writeFileSync(reviewFile, bytes);
  const wrongHash = runStage(
    stageScript,
    ["prepare-after-handover", newStage, "--confirm", "a".repeat(64),
     "--claude-executable-migration", reviewFile,
     "--claude-executable-migration-sha256", "b".repeat(64)],
    env,
  );
  assert.notEqual(wrongHash.status, 0);
  assert.match(wrongHash.stderr, /Missing or changed approved executable migration review/);
  assert.ok(!existsSync(newStage));
  assert.deepEqual(census(manifest(home)), before, "the refusal wrote nothing");
  // A foreign successor scope refuses zero-write.
  const foreignSha = write({ ...review, successorStage: join(home, "elsewhere") });
  const foreign = runStage(
    stageScript,
    ["prepare-after-handover", newStage, "--confirm", "a".repeat(64),
     "--claude-executable-migration", reviewFile,
     "--claude-executable-migration-sha256", foreignSha],
    env,
  );
  assert.notEqual(foreign.status, 0);
  assert.match(foreign.stderr, /review does not match this predecessor and successor/);
  assert.ok(!existsSync(newStage));
  assert.deepEqual(census(manifest(home)), before, "the refusal wrote nothing");
  // A predecessor binding that is not this staging's evidence refuses before
  // any read, too.
  const wrongPredSha = write({ ...review, predecessorSiteSha256: "d".repeat(64) });
  const wrongPred = runStage(
    stageScript,
    ["prepare-after-handover", newStage, "--confirm", "a".repeat(64),
     "--claude-executable-migration", reviewFile,
     "--claude-executable-migration-sha256", wrongPredSha],
    env,
  );
  assert.notEqual(wrongPred.status, 0);
  assert.ok(!existsSync(newStage));
  assert.deepEqual(census(manifest(home)), before, "the refusal wrote nothing");
  // A well-formed review travels the whole evidence path: the refusal comes
  // from the release-archive gate, not from the migration or the usage.
  const goodSha = write(review);
  const good = runStage(
    stageScript,
    ["inspect-handover-predecessor", newStage,
     "--claude-executable-migration", reviewFile,
     "--claude-executable-migration-sha256", goodSha],
    env,
  );
  assert.notEqual(good.status, 0);
  assert.match(good.stderr, /Usage: stage-owner-pilot\.mjs prepare-after-handover/);
  assert.ok(!existsSync(newStage));
  assert.deepEqual(census(manifest(home)), before, "the refusal wrote nothing");
  const inspect = runStage(stageScript, ["inspect-handover-predecessor", newStage], env);
  assert.equal(inspect.status, 0, inspect.stderr);
  const digest = JSON.parse(inspect.stdout.trim()).digest;
  const matched = runStage(
    stageScript,
    ["prepare-after-handover", newStage, "--confirm", digest,
     "--claude-executable-migration", reviewFile,
     "--claude-executable-migration-sha256", goodSha],
    env,
  );
  assert.notEqual(matched.status, 0);
  assert.match(matched.stderr, /Stage under the existing unwatched release archive/);
  assert.ok(!existsSync(newStage), "no stage directory was created");
  assert.deepEqual(census(manifest(home)), before, "the refusal wrote nothing");
  void predecessor;
});
