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
  existsSync,
  mkdirSync,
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
import { ownerPilotSettlementSite } from "../scripts/release/owner-pilot-settlement-site.mjs";
import { pilotLedgerFileId } from "../scripts/release/pilot-settlement.mjs";
import {
  exited,
  identity,
  loader,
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

const SHIM_STATE_NAME = ".orca-rehearsal-shim-state.json";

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

// A synthetic handed-over-P2 world with a real writer pair. Returns the home,
// the pids, the P2 stage and the live writer pair — everything the stage
// script's evidence recompute reads, plus the shim state file it answers from.
function handoverHome(t, { withHandover = true } = {}) {
  const home = tempHome(t, "cingcing-pah-home-");
  const stateDir = join(home, ".local", "share", "cingcing");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(home, "Library", "Application Support", "orca"), {
    recursive: true,
  });
  const ledgerFile = join(stateDir, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const id = identities({ ledgerFileId: pilotLedgerFileId(ledgerFile) });
  const db = new DatabaseSync(ledgerFile);
  db.exec("BEGIN");
  seedChain(db, id);
  db.exec("COMMIT");
  db.close();
  const ownerLedger = join(stateDir, "conversations.sqlite.owner.sqlite");
  const odb = new DatabaseSync(ownerLedger);
  odb.exec("CREATE TABLE holder (x TEXT)");
  odb.close();
  const state = coreState(id);
  const message = authorizationMessage(id);
  state.messages.push(message);
  const pin = ownerPilotSettlementSite({
    state,
    projectId: id.project,
    ledgerFile,
    messageId: message.id,
  });
  reconcileRetiredOwnerTail(state, chainHistory(id), {
    authorizationMessageId: message.id,
    ledgerFileId: pin.ledgerFileId,
  });
  // Core's handover record, matching the switched receipt written below.
  const anchorDigest = handoverDigest(state.ownerPilotLedger);
  const activationsDigest = handoverDigest(projectActivations(state, id.project));
  const decidedAt = 1764379200000;
  const notBefore = decidedAt + 60000;
  state.ownerPilotClaudeHandover = {
    version: 1,
    projectId: id.project,
    handovers: [{ decidedAt, notBefore, anchorDigest, activationsDigest }],
  };
  // The Claude ledger the handover route created, fixed in Core by identity.
  const claudeLedger = join(stateDir, "managed-claude.sqlite");
  const cdb = new DatabaseSync(claudeLedger);
  cdb.exec(
    "CREATE TABLE agents (id TEXT);" +
      "CREATE TABLE channels (id TEXT);" +
      "CREATE TABLE conversations (id TEXT);" +
      "CREATE TABLE messages (id TEXT);" +
      "CREATE TABLE claude_dm_sources (project TEXT, message_id TEXT);" +
      "CREATE TABLE claude_fenced_sources (project TEXT, message_id TEXT);" +
      "CREATE TABLE claude_withdrawn_turns (project TEXT, turn_id TEXT);" +
      "INSERT INTO claude_dm_sources VALUES ('p', 'm1');",
  );
  cdb.close();
  const claudeGeneration = sha("claude-ledger-generation");
  const claudeFileId = sha(identity(claudeLedger));
  state.claudeLedger = {
    version: 1,
    generation: claudeGeneration,
    fileId: claudeFileId,
    history: [
      { kind: "created", at: 1, handover: "h", generation: claudeGeneration, fileId: claudeFileId },
    ],
  };
  // The P2 stage as its prepare, seal, record-candidate and switch left it.
  const stage = join(home, "p2-handover-stage");
  const candidate = join(stage, "candidate");
  mkdirSync(candidate, { recursive: true });
  mkdirSync(join(stage, "stopped-backup"), { recursive: true });
  writeFileSync(join(candidate, "main.mjs"), "candidate main\n");
  writeFileSync(join(candidate, "cli.mjs"), "candidate cli\n");
  writeFileSync(join(candidate, "orca-plugin.json"), '{\n  "name": "cingcing"\n}\n');
  // The Context child the pair will really run: it holds both ledgers open.
  writeFileSync(
    join(candidate, "context-worker.mjs"),
    'import { DatabaseSync } from "node:sqlite";\n' +
      'const a = new DatabaseSync(process.env.PAH_DB);\n' +
      'const b = new DatabaseSync(process.env.PAH_DB + ".owner.sqlite");\n' +
      "setInterval(() => {}, 1000);\n",
  );
  writeFileSync(join(stage, "stopped-backup", "handoff.json"), JSON.stringify({
    stage, connected: [id.project], files: {},
  }));
  // The real writer pair: the worker's command line ends with the installed
  // loader path; its unique Context child runs the candidate's context worker.
  const pidfile = join(home, "context.pid");
  const workerScript =
    'const { spawn } = require("node:child_process");\n' +
    'const fs = require("node:fs");\n' +
    'const child = spawn(process.execPath, [process.env.PAH_CONTEXT], { stdio: "ignore", env: process.env });\n' +
    'fs.writeFileSync(process.env.PAH_PIDFILE, String(child.pid));\n' +
    "setInterval(() => {}, 1000);\n";
  const worker = spawn(
    process.execPath,
    ["-e", workerScript, loader],
    {
      env: {
        ...process.env,
        PAH_CONTEXT: join(candidate, "context-worker.mjs"),
        PAH_PIDFILE: pidfile,
        PAH_DB: ledgerFile,
      },
      stdio: "ignore",
    },
  );
  t.after(() => {
    worker.kill("SIGKILL");
    try {
      process.kill(Number(readFileSync(pidfile, "utf8")), "SIGKILL");
    } catch {}
  });
  for (let i = 0; i < 200 && !existsSync(pidfile); i++)
    spawnSync("/bin/sleep", ["0.02"]);
  if (!existsSync(pidfile)) throw new Error("the synthetic Context child never started");
  const contextPid = Number(readFileSync(pidfile, "utf8"));
  // The pidfile is written at spawn; the child only holds both ledgers open
  // once it has executed. candidateGeneration demands exactly that, so wait
  // for it before recording the generation.
  for (let i = 0; i < 250 && JSON.stringify(writableHolders(ledgerFile)) !== JSON.stringify([contextPid]); i++)
    spawnSync("/bin/sleep", ["0.02"]);
  assert.deepEqual(writableHolders(ledgerFile), [contextPid], "the Context child never held both ledgers");
  const hostPid = process.pid;
  const runtimeId = "rt-handover-1";
  writeFileSync(join(stateDir, "worker.lock"), String(worker.pid));
  const sqliteId = identity(ledgerFile);
  const candidateId = identity(candidate, true);
  const stateDirId = identity(stateDir, true);
  writeFileSync(join(stage, "candidate-writer.json"), JSON.stringify({
    stage, pid: worker.pid, contextPid, sqliteId,
  }));
  writeFileSync(join(stage, "candidate-attempt.json"), JSON.stringify({
    pid: worker.pid, hostPid,
  }));
  const artifacts = { candidate: manifest(candidate), rollback: {} };
  writeFileSync(join(stage, "artifacts.json"), JSON.stringify(artifacts));
  // The recorded generation is the REAL candidateGeneration of this pair.
  const siteLike = {
    stage,
    candidate,
    backup: join(stage, "stopped-backup"),
    stateDir,
    sqliteId,
    candidateId,
    stateDirId,
    hostPid,
    hostProcess: originalProcess(hostPid),
    runtimeId,
  };
  const generation = candidateGeneration(siteLike, worker.pid, contextPid);
  writeFileSync(join(stage, "candidate-complete.json"), JSON.stringify({
    generation,
    roster: [id.project],
    connected: [id.project],
    artifactsSha256: sha(readFileSync(join(stage, "artifacts.json"))),
    recordedAt: 1,
  }));
  writeFileSync(join(stage, "claude-handover-switched.json"), JSON.stringify({
    stage,
    runtimeId,
    generation,
    entry: { projectId: id.project, decidedAt, notBefore, anchorDigest, activationsDigest },
  }));
  const site = {
    stage,
    candidate,
    runtimeId,
    hostPid,
    hostProcess: originalProcess(hostPid),
    sqliteId,
    candidateId,
    stateDirId,
    stateDir,
    projectId: id.project,
    activeProjects: [id.project],
    backup: join(stage, "stopped-backup"),
    ...(withHandover && {
      managedClaudeHandover: {
        version: 1,
        projectId: id.project,
        anchorDigest,
        activationsDigest,
        inEffect: { decidedAt, notBefore },
      },
    }),
    ownerPilotSettlementSite: pin,
    ownerPilotSettledCandidate: {
      stage: join(home, "p1-stage"),
      candidate: join(home, "p1-stage", "candidate"),
      artifactsSha: "a".repeat(64),
    },
    managedClaudeRouting: { profile: { id: "claude-x" }, projects: [id.project] },
    claudeRoutingSelection: [id.project],
    connectedAtPrepare: [id.project],
  };
  writeFileSync(join(stage, "site.json"), JSON.stringify(site));
  // A predecessor prepared.json naming a real ancestor of this HEAD.
  const ancestor = spawnSync("git", ["rev-parse", "HEAD~1"], {
    cwd: root(), encoding: "utf8",
  }).stdout.trim();
  writeFileSync(join(stage, "prepared.json"), JSON.stringify({ source: ancestor }));
  // The synthetic host CLI's answer file, beside the state directory
  // (hostQuery runs with cwd = dirname(stateDir)).
  writeFileSync(join(home, ".local", "share", SHIM_STATE_NAME), JSON.stringify({
    hostPid,
    runtimeId,
    appVersion: "1.4.281",
    plugins: [{ pluginKey: "local.cingcing", isDev: true, status: "running", needsReconsent: false }],
  }));
  writeFileSync(join(stateDir, "state.json"), JSON.stringify(state));
  return { home, stateDir, stage, workerPid: worker.pid, contextPid, id, digestBefore: ledgerDigest(ledgerFile) };
}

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
  assert.match(stage, /managedClaudeHandover: oldSpec\.managedClaudeHandover/);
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
  // deleted, and only the recorded dead writer's own lock qualifies.
  assert.match(stage, /renameSync\(stalePath, join\(stage, "stale-worker-lock\.json"\)\)/);
  assert.match(stage, /Residual worker\.lock does not name the dead predecessor writer/);
  assert.match(stage, /Residual worker\.lock's writer generation is not all dead/);
  const sealStart = stage.indexOf('} else if (action === "seal") {');
  const recovery = stage.indexOf('renameSync(stalePath, join(stage, "stale-worker-lock.json"))');
  const manifests = stage.indexOf("verifyManifests(spec);", sealStart);
  const quiescent = stage.indexOf("checkQuiescentHost(spec);", sealStart);
  assert.ok(
    recovery > manifests && recovery < quiescent,
    "the stale-lock recovery must sit between verifyManifests and checkQuiescentHost",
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

test("S2a seal recovers the dead predecessor's residual worker.lock into the new stage, content preserved", async (t) => {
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
  const renamed = join(stage, "stale-worker-lock.json");
  assert.ok(existsSync(renamed), "the residual lock was renamed into the new stage");
  assert.deepEqual(readFileSync(renamed), lockBytes, "the lock content is preserved verbatim");
  assert.ok(!existsSync(join(stateDir, "worker.lock")), "the residual lock left the state directory");
  const { [join(stateDir, "worker.lock").slice(home.length + 1)]: _moved, ...withoutLock } = before;
  assert.deepEqual(
    manifest(home),
    { ...withoutLock, [join(stage, "stale-worker-lock.json").slice(home.length + 1)]: sha(lockBytes) },
    "the rename is the only write",
  );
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

// =====================================================================
// C1. CLI live flow: inspect prints the canonical digest; prepare refuses a
//     foreign confirm zero-write, and a matching confirm outside the release
//     archive refuses at the archive gate, also zero-write.
// =====================================================================

test("C1 inspect prints the evidence digest; prepare refuses a foreign confirm and a foreign archive, zero-write", (t) => {
  const { wt } = shimWorktree(t);
  const { home, stage, stateDir, digestBefore } = handoverHome(t);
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
  assert.equal(ledgerDigest(join(stateDir, "conversations.sqlite")), digestBefore, "the ledger is untouched");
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
