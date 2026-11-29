// The prepare-after-settlement stage action: the P2 (Claude handover) package's
// prepare binds its predecessor by evidence, not by archive paths — the live
// writer (worker.lock holder + its unique Context child) must BE the settled
// P1 candidate, proven against P1's own records: the stage's site.json, the
// recorded candidateGeneration (candidate-complete.json), the P1 manifest, and
// a settlement in Core that matches the P1 site record's seven-field pin
// field by field. Today's prepare-after-r13-diagnostics is hardbound to the
// r13 archive paths and mechanically refuses once P1 has archived the r13
// ordinary — that red control and every evidence refusal here are zero-write.
// Rehearsal facts only: synthetic site, no production, no Feishu, no model.
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  ConversationStore,
  DatabaseSync,
  chainHistory,
  coreState,
  authorizationMessage,
  identities,
  join,
  ledgerDigest,
  mkdtempSync,
  randomUUID,
  realpathSync,
  reconcileRetiredOwnerTail,
  rmSync,
  seedChain,
  sha,
  killWriterPair,
} from "./fixtures/retired-tail-close-helpers.mjs";
import { ownerPilotSettlementSite } from "../scripts/release/owner-pilot-settlement-site.mjs";
import { pilotLedgerFileId } from "../scripts/release/pilot-settlement.mjs";
import { loader } from "../scripts/release/owner-pilot-site.mjs";
import {
  assertSettledPredecessor,
  liveSettledCandidate,
} from "../scripts/release/owner-pilot-settled-predecessor.mjs";

const read = (path) => readFileSync(join(root(), path), "utf8");
const root = () => fileURLToPath(new URL("..", import.meta.url));

const tempHome = (t, prefix) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A file manifest of a staged package (the same shape the stage script's
// manifest() produces: relative name → sha256 of the bytes).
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

// The synthetic post-P1 world: a real v6 ledger settled through the real
// reconcile (mechanically what the trusted close does), the P1 site record
// with its seven-field pin, and P1's stage artifacts as the trusted writer
// recorded them — everything the new prepare must bind to before it stages.
function settledWorld(t, { settle = true } = {}) {
  const dir = tempHome(t, "cingcing-pas-world-");
  const ledgerFile = join(dir, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  t.after(() => {
    try { db.close(); } catch {}
  });
  const id = identities({ ledgerFileId: pilotLedgerFileId(ledgerFile) });
  db.exec("BEGIN");
  seedChain(db, id);
  db.exec("COMMIT");
  const state = coreState(id);
  const message = authorizationMessage(id);
  state.messages.push(message);
  // P1's prepare derived the pin while the tail was still enabled.
  const pin = ownerPilotSettlementSite({
    state,
    projectId: id.project,
    ledgerFile,
    messageId: message.id,
  });
  // P1's panel close settled Core through the real module.
  const record = settle
    ? reconcileRetiredOwnerTail(state, chainHistory(id), {
        authorizationMessageId: message.id,
        ledgerFileId: pin.ledgerFileId,
      })
    : undefined;
  // P1's stage as record-candidate left it.
  const stage = join(dir, "p1-stage");
  const candidate = join(stage, "candidate");
  mkdirSync(candidate, { recursive: true });
  writeFileSync(join(candidate, "main.mjs"), "candidate main\n");
  writeFileSync(join(candidate, "context-worker.mjs"), "candidate context\n");
  writeFileSync(join(candidate, "cli.mjs"), "candidate cli\n");
  const artifacts = { candidate: manifest(candidate), rollback: {} };
  writeFileSync(join(stage, "artifacts.json"), JSON.stringify(artifacts));
  const p1Spec = {
    stage,
    candidate,
    runtimeId: "rt-1",
    hostPid: 4242,
    hostProcess: "  1   0 /sbin/launchd host",
    sqliteId: "1/2/3",
    candidateId: "4/5/6",
    stateDirId: "7/8/9",
    projectId: id.project,
    ownerPilotSettlementSite: pin,
  };
  writeFileSync(join(stage, "site.json"), JSON.stringify(p1Spec));
  const generation = {
    stage,
    runtimeId: "rt-1",
    hostPid: 4242,
    pid: 500,
    contextPid: 501,
    sqliteId: "1/2/3",
    candidateId: "4/5/6",
    stateDirId: "7/8/9",
    main: "500 main line",
    context: "501 context line",
    ownerSqliteId: "10/11/12",
    lockId: "13/14/15",
    writerHash: sha("writer"),
    attemptHash: sha("attempt"),
    sealHash: sha("seal"),
  };
  writeFileSync(join(stage, "candidate-writer.json"), JSON.stringify({
    stage, pid: 500, contextPid: 501, sqliteId: "1/2/3",
  }));
  writeFileSync(join(stage, "candidate-attempt.json"), JSON.stringify({
    pid: 500, hostPid: 4242,
  }));
  writeFileSync(join(stage, "candidate-complete.json"), JSON.stringify({
    generation, roster: [id.project], connected: [id.project],
    artifactsSha256: sha(readFileSync(join(stage, "artifacts.json"))),
    recordedAt: 1,
  }));
  const psOutput = [
    "    1     0 /sbin/launchd",
    "  4242     1 /Applications/Orca.app host child",
    "  500  4242 /Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js /stage/main.mjs",
    `  501   500 /Applications/Orca.app/electron ${candidate}/context-worker.mjs`,
  ].join("\n");
  return {
    dir, ledgerFile, db, id, state, message, pin, record,
    stage, candidate, p1Spec, generation, psOutput,
  };
}

const predecessorOf = (world) =>
  liveSettledCandidate({ psOutput: world.psOutput, workerPid: 500 });

const evidenceOf = (world, ledgerFile = world.ledgerFile) =>
  assertSettledPredecessor({
    state: world.state,
    ledgerFile,
    predecessor: predecessorOf(world),
    candidateGeneration: () => world.generation,
  });

// =====================================================================
// S1. The wiring exists end to end: the action, the evidence-bound
//     predecessor, the refusal of the settlement flag, and the truth
//     lists the marker joins downstream.
// =====================================================================

test("S1 the stage script wires prepare-after-settlement with evidence-bound predecessor checks", () => {
  const stage = read("scripts/stage-owner-pilot.mjs");
  // The action exists in both gates.
  assert.match(stage, /"prepare-after-settlement"/);
  // The settlement flag is accepted-and-refused with the reason, before any
  // read: the pin rides the settled P1's site record, a new one is not
  // derivable after the close.
  assert.match(
    stage,
    /prepare-after-settlement derives no settlement pin[^"]*the tail is closed/,
  );
  // The live writer identifies the predecessor: worker.lock holder, its
  // unique Context child, basename candidate, P1's own site record.
  assert.match(stage, /liveSettledCandidate\(\{\s*psOutput: ps,\s*workerPid: oldWorker,?\s*\}\)/);
  assert.match(stage, /assertSettledPredecessor\(\{/);
  // The r13 package verification is skipped for the settled predecessor and
  // the R4 fallback-established block can never fire for it.
  assert.match(stage, /if \(!settledPredecessor\) verifyLivePackage/);
  assert.match(
    stage,
    /initialSchema === 6 && !atomic && !recovered && !ordinaryR13 && !settledPredecessor/,
  );
  // The retained-ledger check and the 1.4.281 host pin cover the new action.
  assert.match(stage, /\(atomic \|\| recovered \|\| ordinaryR13 \|\| settledPredecessor\) && identity/);
  assert.match(stage, /ordinaryR13 \|\| settledPredecessor \? "1\.4\.281"/);
  // The carried pin rides the site record like every site key, and the
  // marker records the P1 stage identity for the downstream steps.
  assert.match(stage, /settledEvidence\.pin\b/);
  assert.match(stage, /ownerPilotSettledCandidate: \{/);
  // Downstream truth lists: host hash, verifyLivePackage's settled branch,
  // verify and seal retained-ledger checks, connection baselines. The
  // ownerPilotHandoverPredecessor arm rode in with prepare-after-handover
  // (the successor line): the ordinary-281 host pin and verify's live
  // predecessor call cover it exactly like the settled candidate.
  const siteHelpers = read("scripts/release/owner-pilot-site.mjs");
  assert.match(
    siteHelpers,
    /spec\.ordinaryR13 \|\| spec\.ownerPilotSettledCandidate \|\| spec\.ownerPilotHandoverPredecessor \? ordinary281HostHash/,
  );
  assert.match(
    siteHelpers,
    /!site\.recoveredR8 && !site\.ordinaryR13 && !site\.ownerPilotSettledCandidate/,
  );
  assert.match(
    stage,
    /verifyLivePackage\(dirname\(stage\), spec\.oldRoot, spec\.initialSchema, spec\.atomicPredecessor, spec\.recoveredR8, Boolean\(spec\.ordinaryR13\), spec\.ownerPilotSettledCandidate, spec\.ownerPilotHandoverPredecessor\)/,
  );
  assert.match(
    stage,
    /\(spec\.atomicPredecessor \|\| spec\.recoveredR8 \|\| spec\.ordinaryR13 \|\| spec\.ownerPilotSettledCandidate\) && spec\.sqliteId/,
  );
  // The P1 seal must accept its own ordinaryR13 marker the same way — the
  // asymmetry with verify would refuse P1's own seal.
  assert.match(stage, /spec\.recoveredR8 \|\| spec\.ordinaryR13 \|\| spec\.ownerPilotSettledCandidate/);
  // record-candidate writes the inventory receipt the P2 evidence check binds:
  // a consistent package+manifest swap after P1 cannot re-arm it.
  assert.match(
    stage,
    /artifactsSha256:\s*sha\(readFileSync\(join\(stage,\s*"artifacts\.json"\)\)\)/,
  );
  assert.match(
    read("scripts/release/owner-pilot-settled-predecessor.mjs"),
    /Settled predecessor inventory receipt changed/,
  );
});

// =====================================================================
// S2. Module green: on a settled synthetic site the evidence check passes
//     and returns exactly the P1 pin — writing nothing.
// =====================================================================

test("S2 the settled predecessor binds live writer, P1 records, manifest and settlement, and writes nothing", t => {
  const world = settledWorld(t);
  const digestBefore = ledgerDigest(world.ledgerFile);
  const predecessor = predecessorOf(world);
  assert.equal(predecessor.candidateRoot, world.candidate);
  assert.equal(predecessor.p1Stage, world.stage);
  assert.equal(predecessor.contextPid, 501);
  const evidence = evidenceOf(world);
  assert.deepEqual({ ...evidence.pin }, {
    projectId: world.id.project,
    activationId: world.pin.activationId,
    ledgerFileId: world.id.ledgerFileId,
    ownerId: world.id.owner,
    chatId: world.id.chat,
    messageId: world.message.id,
    feishuMessageId: world.message.source.messageId,
  });
  assert.equal(evidence.artifactsSha, sha(readFileSync(join(world.stage, "artifacts.json"))));
  assert.deepEqual(evidence.generation, world.generation);
  assert.equal(ledgerDigest(world.ledgerFile), digestBefore, "the check wrote nothing");
});

// =====================================================================
// S3. Module reds: every broken piece of evidence refuses, zero-write.
// =====================================================================

function refusedPredecessor(t, mutate, pattern, options = {}) {
  const world = settledWorld(t, options);
  mutate(world);
  const digestBefore = ledgerDigest(world.ledgerFile);
  assert.throws(() => evidenceOf(world), pattern);
  assert.equal(ledgerDigest(world.ledgerFile), digestBefore, "the refusal wrote nothing");
}

test("S3a an unsettled site refuses: no record, or a record without a settled gate", t => {
  // No settlement record at all.
  refusedPredecessor(
    t,
    (world) => { delete world.state.ownerPilotSettlement; },
    /Core carries no settlement record/,
  );
  // A forged record on an open tail is still not a settlement: the real
  // release gate stays red and the predecessor refuses.
  const world = settledWorld(t, { settle: false });
  world.state.ownerPilotSettlement = {
    activationId: world.pin.activationId,
    approvalId: "a",
    authorizationMessageId: world.message.id,
    ledgerFileId: world.pin.ledgerFileId,
    settledAt: 1,
    evidenceDigest: "d",
  };
  assert.throws(() => evidenceOf(world), /The P1 settlement is not current in Core/);
});

test("S3b the settlement record must match the P1 pin field by field", t => {
  const cases = [
    [(w) => { w.state.ownerPilotSettlement.activationId = randomUUID(); },
      /Settlement activation is not the pinned one/],
    [(w) => { w.state.ownerPilotSettlement.authorizationMessageId = randomUUID(); },
      /Settlement message is not the pinned one/],
    [(w) => { w.state.ownerPilotSettlement.ledgerFileId = "f".repeat(64); },
      /Settlement ledger is not the pinned one/],
    [(w) => { w.state.ownerPilotLedger.projectId = "other"; },
      /The anchor binding is not the pinned site/],
    [(w) => { w.state.ownerPilotLedger.ownerId = "other"; },
      /The anchor binding is not the pinned site/],
    [(w) => { w.state.ownerPilotLedger.chatId = "oc_elsewhere"; },
      /The anchor binding is not the pinned site/],
    [(w) => {
      w.state.messages.find((m) => m.id === w.message.id).source.messageId = "om_other";
    }, /The pinned authorization message source changed/],
    [(w) => {
      w.state.managedRuntimeRoutes.activations.at(-1).activationId = randomUUID();
    }, /The settled tail activation is not the pinned one/],
  ];
  for (const [mutate, pattern] of cases) refusedPredecessor(t, mutate, pattern);
});

test("S3c a physical ledger that is not the pinned one refuses", t => {
  const world = settledWorld(t);
  const copy = join(world.dir, "copy.sqlite");
  copyFileSync(world.ledgerFile, copy);
  assert.throws(() => evidenceOf(world, copy), /The physical ledger is not the pinned one/);
});

test("S3d the P1 stage records must match the live writer", t => {
  const world = settledWorld(t);
  // A writer whose package directory is not a staged candidate.
  const rollbackPs = world.psOutput.replace(
    `${world.candidate}/context-worker.mjs`,
    `${join(world.stage, "rollback")}/context-worker.mjs`,
  );
  assert.throws(
    () => liveSettledCandidate({ psOutput: rollbackPs, workerPid: 500 }),
    /Live writer is not a staged candidate package/,
  );
  // No unique Context child: none, or two.
  assert.throws(
    () => liveSettledCandidate({
      psOutput: world.psOutput.replace(/  501   500 .*/, ""),
      workerPid: 500,
    }),
    /Cannot identify a unique live Context child/,
  );
  assert.throws(
    () => liveSettledCandidate({
      psOutput: world.psOutput + `\n  502   500 /electron ${world.candidate}/context-worker.mjs`,
      workerPid: 500,
    }),
    /Cannot identify a unique live Context child/,
  );
  // The stage's own site record must name the live candidate and carry the pin.
  const noPin = settledWorld(t);
  writeFileSync(join(noPin.stage, "site.json"), JSON.stringify({
    ...noPin.p1Spec, ownerPilotSettlementSite: undefined,
  }));
  assert.throws(
    () => liveSettledCandidate({ psOutput: noPin.psOutput, workerPid: 500 }),
    /P1 site record carries no settlement pin/,
  );
  const foreign = settledWorld(t);
  writeFileSync(join(foreign.stage, "site.json"), JSON.stringify({
    ...foreign.p1Spec, candidate: join(foreign.stage, "other"),
  }));
  assert.throws(
    () => liveSettledCandidate({ psOutput: foreign.psOutput, workerPid: 500 }),
    /Live writer is not the staged predecessor candidate/,
  );
  const noSite = settledWorld(t);
  rmSync(join(noSite.stage, "site.json"), { force: true });
  assert.throws(
    () => liveSettledCandidate({ psOutput: noSite.psOutput, workerPid: 500 }),
    /The live candidate's stage has no site record/,
  );
});

test("S3e the P1 package and the recorded writer generation must be current", t => {
  // Manifest drift: a file added to the candidate after the artifacts record.
  const drifted = settledWorld(t);
  writeFileSync(join(drifted.candidate, "extra.mjs"), "drift\n");
  assert.throws(
    () => evidenceOf(drifted),
    /Settled predecessor package drifted from its release manifest/,
  );
  // The recorded candidate-complete generation is the one P1's record-candidate
  // took; a different one is not this live writer.
  const stale = settledWorld(t);
  writeFileSync(
    join(stale.stage, "candidate-complete.json"),
    JSON.stringify({ generation: { ...stale.generation, pid: 999 }, recordedAt: 2 }),
  );
  assert.throws(
    () => evidenceOf(stale),
    /Settled predecessor is not the recorded candidate writer/,
  );
});

test("S3f a consistent swap of the package and its manifest after P1's record-candidate refuses, zero-write", t => {
  // The trust face candidate-complete.json pins: it is what P1's REAL
  // record-candidate wrote while the true package was live, and its recorded
  // generation is checked against the live process pair. Swapping the package
  // bytes and regenerating artifacts.json together re-arms every path- and
  // manifest-bound check (the live writer still runs from the same path, the
  // manifest matches the swapped inventory) — the recorded inventory receipt
  // is what catches the swap.
  const swapped = settledWorld(t);
  writeFileSync(join(swapped.candidate, "main.mjs"), "swapped main\n");
  writeFileSync(join(swapped.candidate, "context-worker.mjs"), "swapped context\n");
  writeFileSync(join(swapped.candidate, "cli.mjs"), "swapped cli\n");
  writeFileSync(
    join(swapped.stage, "artifacts.json"),
    JSON.stringify({ candidate: manifest(swapped.candidate), rollback: {} }),
  );
  const digestBefore = ledgerDigest(swapped.ledgerFile);
  assert.throws(
    () => evidenceOf(swapped),
    /Settled predecessor inventory receipt changed/,
  );
  assert.equal(ledgerDigest(swapped.ledgerFile), digestBefore, "the refusal wrote nothing");
});

// =====================================================================
// S4. CLI reds. The stage script is run from a clean detached worktree of
//     HEAD so the git-clean gate never depends on the working tree; the
//     stage directory lives under that worktree's release archive, so the
//     real archive is never touched. Refusals are zero-write.
// =====================================================================

function cleanWorktree(t) {
  const base = tempHome(t, "cingcing-pas-worktree-");
  const wt = join(base, "wt");
  const git = (args, env = {}) => {
    const r = spawnSync("git", args, {
      cwd: root(), encoding: "utf8", env: { ...process.env, ...env },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  // Snapshot the working tree as it stands into a dangling temp commit (via
  // a temporary index — no branch, ref or working-file changes here) and
  // check it out detached: the CLI under test then sees the exact code under
  // test while its own `git diff --quiet HEAD` gate stays true. The temp
  // commit object is left unreachable; harmless.
  const idxEnv = { GIT_INDEX_FILE: join(base, "index") };
  git(["add", "--all"], idxEnv);
  const temp = git(
    [
      "commit-tree",
      git(["write-tree"], idxEnv).trim(),
      "-p",
      git(["rev-parse", "HEAD"]).trim(),
      "-m",
      "prepare-after-settlement CLI harness",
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
  // The tool derives the release archive from `git worktree list`'s first
  // line — the shared main worktree — so the r13 action reads the reviewed
  // records there. Skip when this machine's main worktree carries none.
  const mainRepo = git(["worktree", "list", "--porcelain"])
    .split("\n")[0]
    .slice("worktree ".length);
  // node_modules is gitignored, so a symlink keeps the worktree's git-clean
  // gate true while the stage script's transitive src imports resolve. A
  // repo checkout whose own node_modules is a symlink sweeps that symlink
  // through the temp commit — the trailing-slash ignore pattern only matches
  // directories — so the detached worktree may already carry it (an absolute
  // symlink back at this tree's node_modules, which is exactly what the
  // stage script needs); link only when the checkout has none.
  if (!existsSync(join(wt, "node_modules")))
    symlinkSync(join(root(), "node_modules"), join(wt, "node_modules"), "dir");
  return {
    wt,
    hasR13: existsSync(
      join(mainRepo, ".superpowers", "releases", "r13-diagnostics-280", "release-site.json"),
    ),
  };
}

const runStage = (wt, args, env = {}) =>
  spawnSync(process.execPath, [join(wt, "scripts", "stage-owner-pilot.mjs"), ...args], {
    cwd: wt,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

test("S4a prepare-after-settlement refuses the settlement flag before any read, zero-write", t => {
  const home = tempHome(t, "cingcing-pas-flaghome-");
  const stage = join(home, "p2-stage");
  const run = spawnSync(
    process.execPath,
    [join(root(), "scripts", "stage-owner-pilot.mjs"),
      "prepare-after-settlement", stage, "--owner-settlement-message-id", "x"],
    { cwd: root(), encoding: "utf8", env: { ...process.env, HOME: home } },
  );
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /prepare-after-settlement derives no settlement pin/);
  assert.equal(existsSync(stage), false, "no stage directory was created");
});

// A synthetic live-writer home: a worker.lock held by a real process whose
// command line ends with the installed loader path (the shape stage's writer
// identity check requires) and whose unique Context child lives in a plain
// (non-candidate) root — mechanically what an ordinary in-place writer looks
// like to prepare-after-settlement, without ever reading the machine's real
// HOME. Both children are killed in t.after and waited out: the Context
// child's pid is captured from the file the worker writes at spawn time
// BEFORE the temp HOME can be removed (the HOME's rm hook is registered
// first), and the shared killWriterPair teardown identity-checks and reaps
// the grandchild that launchd would otherwise leak.
function liveWriterHome(t, { loaderTail }) {
  const home = tempHome(t, "cingcing-pas-livehome-");
  const stateDir = join(home, ".local", "share", "cingcing");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(home, "Library", "Application Support", "orca"), {
    recursive: true,
  });
  const ordinary = join(home, "writer", "ordinary");
  mkdirSync(ordinary, { recursive: true });
  const contextPath = join(ordinary, "context-worker.mjs");
  writeFileSync(contextPath, "setInterval(() => {}, 1000);\n");
  const pidfile = join(ordinary, "context.pid");
  const workerScript = `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn(process.execPath, [process.env.PAS_CONTEXT], { stdio: "ignore" });
fs.writeFileSync(process.env.PAS_PIDFILE, String(child.pid));
setInterval(() => {}, 1000);
`;
  const loaderTailPath = loaderTail ? loader : join(home, "not-the-installed-loader");
  const worker = spawn(
    process.execPath,
    [
      "-e",
      workerScript,
      loaderTailPath,
    ],
    {
      env: { ...process.env, PAS_CONTEXT: contextPath, PAS_PIDFILE: pidfile },
      stdio: "ignore",
    },
  );
  // The Context child's pid is captured into `pair` at fixture time, not at
  // teardown: the pidfile lives in the temp HOME whose rm hook is registered
  // FIRST (node:test runs t.after hooks in registration order), so by the
  // time the kill hook runs the pidfile is already deleted. killWriterPair
  // kills the exact captured pair, identity-checks both pids against /bin/ps
  // before every SIGKILL, and waits until both are reaped.
  const pair = { leader: worker, leaderArgvTail: loaderTailPath, contextPid: null, contextPath };
  t.after(() => killWriterPair(pair));
  // The Context child must exist before the stage script scans /bin/ps.
  for (let i = 0; i < 100 && !existsSync(pidfile); i++)
    spawnSync("/bin/sleep", ["0.02"]);
  if (!existsSync(pidfile)) throw new Error("the synthetic Context child never started");
  pair.contextPid = Number(readFileSync(pidfile, "utf8"));
  writeFileSync(join(stateDir, "worker.lock"), String(worker.pid));
  return { home, workerPid: worker.pid };
}

test("S4b the live r13 writer is not a staged candidate: the new action refuses it read-only", t => {
  const { wt } = cleanWorktree(t);
  const { home, workerPid } = liveWriterHome(t, { loaderTail: true });
  const stage = join(wt, ".superpowers", "releases", "pas-live-red");
  const before = manifest(home);
  const run = runStage(wt, ["prepare-after-settlement", stage], { HOME: home });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Live writer is not a staged candidate package/);
  assert.equal(existsSync(stage), false, "no stage directory was created");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
  assert.notEqual(Number(readFileSync(join(home, ".local", "share", "cingcing", "worker.lock"), "utf8")), process.pid);
  void workerPid;
});

test("S4b-control a plain writer with no loader suffix is refused earlier, as no plugin child at all", t => {
  const { wt } = cleanWorktree(t);
  const { home } = liveWriterHome(t, { loaderTail: false });
  const stage = join(wt, ".superpowers", "releases", "pas-live-red-control");
  const before = manifest(home);
  const run = runStage(wt, ["prepare-after-settlement", stage], { HOME: home });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Legacy writer is not the installed Orca plugin child/);
  assert.equal(existsSync(stage), false, "no stage directory was created");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
});

test("S4c the r13 action still refuses a foreign writer's home, zero-write", t => {
  const { wt, hasR13 } = cleanWorktree(t);
  if (!hasR13)
    t.skip("the shared main worktree carries no reviewed r13 release record");
  // A post-P1-shaped home: a stateDir with a writer lock held by a live
  // process that is not the installed loader. The r13 prepare reads its way
  // down to the writer identity check and refuses without writing.
  const home = tempHome(t, "cingcing-pas-r13home-");
  const stateDir = join(home, ".local", "share", "cingcing");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(home, "Library", "Application Support", "orca"), { recursive: true });
  writeFileSync(join(stateDir, "worker.lock"), String(process.pid));
  const stage = join(wt, ".superpowers", "releases", "pas-r13-red");
  const before = manifest(home);
  const run = runStage(wt, ["prepare-after-r13-diagnostics", stage], { HOME: home });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Legacy writer is not the installed Orca plugin child/);
  assert.equal(existsSync(stage), false, "no stage directory was created");
  assert.deepEqual(manifest(home), before, "the refusal wrote nothing");
});

test("S4d the r13 action's predecessor binding is the archive path — renamed away, it cannot run", () => {
  // The mechanical red control for the P1→P2 deadlock, pinned structurally:
  // oldRoot is derived from the r13 archive record, the Context child must
  // end with that exact path, and the package shas are the r13 files — so
  // once P1 archives the r13 ordinary into its stage (the documented §4.6
  // step), every one of these refuses (realpath ENOENT first).
  const stage = read("scripts/stage-owner-pilot.mjs");
  assert.match(stage, /ordinaryR13 \? join\(ordinaryR13Record\.root, "ordinary"\)/);
  assert.match(stage, /m\[3\]\.endsWith\(" " \+ join\(oldRoot, "context-worker\.mjs"\)\)/);
  assert.match(stage, /"r13-diagnostics-280 predecessor package drifted: " \+ name/);
});
