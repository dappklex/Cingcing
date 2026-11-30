// The evidence-bound predecessor of prepare-after-handover: the already
// handed-over P2 as the P3 (successor candidate) prepare's predecessor, in
// two modes. Live: the worker.lock holder IS the identity evidence — the
// host's plugin child whose unique Context child names the staged P2
// candidate, proven against P2's own records (the recorded candidate
// generation, the switched handover receipt) and against Core (the handover
// in effect, the fixed Claude ledger, the physical settlement). Dead: a
// whole-host restart killed P2 — only a new host incarnation is accepted,
// the old generation's processes must be gone (a reused pid with another
// command line is a new process, reported), the plugin registration must be
// unloaded (errored registrations included), no writer may hold the ledgers,
// a residual worker.lock is recorded as stale for seal to retire, and the
// recorded generation is validated field by field without re-deriving it
// from dead processes. Both modes return the same canonical evidence object
// whose digest is what `--confirm` must repeat verbatim. Everything is
// read-only: every refusal here is asserted zero-write.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  randomUUID,
  realpathSync,
  reconcileRetiredOwnerTail,
  rmSync as rmTree,
  seedChain,
  sha,
} from "./fixtures/retired-tail-close-helpers.mjs";
import { ownerPilotSettlementSite } from "../scripts/release/owner-pilot-settlement-site.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../scripts/release/pilot-settlement.mjs";
import {
  exited,
  identity,
  loader,
  originalProcess,
} from "../scripts/release/owner-pilot-site.mjs";
import * as ownerPilotSite from "../scripts/release/owner-pilot-site.mjs";
import { handoverDigest, projectActivations } from "../src/managed-owner-pilot-handover.mjs";
import { claudeHandoverProposal } from "../scripts/release/claude-handover-proposal.mjs";
import {
  deadHandoverPredecessor,
  journalReport,
  liveHandoverPredecessor,
  predecessorEvidenceDigest,
} from "../scripts/release/claude-handover-predecessor.mjs";
import * as predecessorModule from "../scripts/release/claude-handover-predecessor.mjs";

const root = () => fileURLToPath(new URL("..", import.meta.url));
void root;

const tempHome = (t, prefix) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmTree(dir, { recursive: true, force: true }));
  return dir;
};

// A file manifest of everything under a folder (relative name → sha256),
// the same shape the stage script and the settled-predecessor module use.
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

const OLD_HOST_PID = 4300;
const NEW_HOST_PID = 5100;
const OLD_HOST_LINE = "    1 Sun Nov 29 09:00:00 2026 /Applications/Orca.app/Contents/MacOS/Orca";
const NEW_HOST_LINE = "    1 Sun Nov 29 12:00:00 2026 /Applications/Orca.app/Contents/MacOS/Orca";
const oldHost = { hostPid: OLD_HOST_PID, runtimeId: "rt-2", hostProcess: OLD_HOST_LINE };
const newHost = { hostPid: NEW_HOST_PID, runtimeId: "rt-3", hostProcess: NEW_HOST_LINE };

// The complete.json read/write helpers for the recorded-generation mutations.
function completeOf(world) {
  return JSON.parse(readFileSync(join(world.stage, "candidate-complete.json"), "utf8"));
}
function writeComplete(world, complete) {
  writeFileSync(join(world.stage, "candidate-complete.json"), JSON.stringify(complete));
}
function rewriteGeneration(world, generation) {
  writeComplete(world, { ...completeOf(world), generation });
  world.generation = generation;
  const switched = JSON.parse(
    readFileSync(join(world.stage, "claude-handover-switched.json"), "utf8"),
  );
  switched.generation = generation;
  writeFileSync(join(world.stage, "claude-handover-switched.json"), JSON.stringify(switched));
}
function rewriteWriter(world, writer) {
  // The writer record stays consistent with the recorded generation: lines
  // not supplied keep the recorded ones (the production record carries both).
  const complete = completeOf(world);
  const full = {
    mainProcess: complete.generation.main,
    contextProcess: complete.generation.context,
    ...writer,
  };
  writeFileSync(join(world.stage, "candidate-writer.json"), JSON.stringify(full));
  complete.generation.pid = writer.pid;
  complete.generation.contextPid = writer.contextPid;
  complete.generation.main = full.mainProcess;
  complete.generation.context = full.contextProcess;
  complete.generation.writerHash = sha(readFileSync(join(world.stage, "candidate-writer.json")));
  rewriteGeneration(world, complete.generation);
}
function rewriteAttempt(world, attempt) {
  writeFileSync(join(world.stage, "candidate-attempt.json"), JSON.stringify(attempt));
  const complete = completeOf(world);
  complete.generation.attemptHash = sha(readFileSync(join(world.stage, "candidate-attempt.json")));
  rewriteGeneration(world, complete.generation);
}

// A synthetic post-switch P2 world: a real settled v6 ledger with Core's
// handover record and a real fixed Claude ledger, the P2 stage as seal and
// record-candidate and the switch left it (site record, artifacts, stop
// backup, candidate writer/attempt/complete records, switched receipt), a
// worker.lock, and a forged ps table. `workerPid` is a real process for the
// live mode (the module probes its liveness) and a real killed one for the
// dead mode; the forged ps table describes the world the module must see.
function handoverWorld(
  t,
  {
    workerPid,
    contextPid = 54321,
    lock = true,
    lockPid = null,
    host = oldHost,
    journal = null,
    ps = null,
  } = {},
) {
  const dir = tempHome(t, "cingcing-chp-world-");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const ledgerFile = join(stateDir, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  const id = identities({ ledgerFileId: pilotLedgerFileId(ledgerFile) });
  db.exec("BEGIN");
  seedChain(db, id);
  db.exec("COMMIT");
  db.close();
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
  // Core's handover record, matching the switched receipt below.
  const anchorDigest = handoverDigest(state.ownerPilotLedger);
  const activationsDigest = handoverDigest(projectActivations(state, id.project));
  const decidedAt = 1764379200000;
  const notBefore = decidedAt + 60000;
  state.ownerPilotClaudeHandover = {
    version: 1,
    projectId: id.project,
    handovers: [{ decidedAt, notBefore, anchorDigest, activationsDigest }],
  };
  // The predecessor's own handover record, in the production shape: derived by
  // the real claudeHandoverProposal on the pre-switch Core (before the decision
  // above), so it carries NO inEffect — what a cutover-day P2 site record
  // carries. The handwritten inEffect fixtures hid the verbatim-copy defect
  // (the P3's start gate needs the in-effect entry) this line exists to fix.
  const preSwitch = JSON.parse(JSON.stringify(state));
  delete preSwitch.ownerPilotClaudeHandover;
  preSwitch.projects[0] = { ...preSwitch.projects[0], workspacePath: dir };
  const proposalFile = join(dir, "claude-proposal.json");
  writeFileSync(proposalFile, JSON.stringify({
    version: 1,
    projectId: id.project,
    profile: {
      id: "claude-fixture", provider: "claude", mode: "fixture",
      executable: process.execPath, model: "m",
      contractVersion: "claude-dm-v1", contract: "c",
      endpoint: "http://127.0.0.1:9",
    },
  }));
  const derivedHandover = claudeHandoverProposal({
    file: proposalFile,
    state: preSwitch,
    projectId: id.project,
    settlement: pilotSettlement({ ledgerFile, state: preSwitch, projectId: id.project }),
  }).handover;
  assert.ok(
    !Object.hasOwn(derivedHandover, "inEffect"),
    "the production-shape handover carries no inEffect",
  );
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
  const claudeGeneration = createHash("sha256")
    .update("claude-ledger-generation")
    .digest("hex");
  const claudeFileId = sha(identity(claudeLedger));
  state.claudeLedger = {
    version: 1,
    generation: claudeGeneration,
    fileId: claudeFileId,
    history: [
      {
        kind: "created",
        at: 1,
        handover: "h",
        generation: claudeGeneration,
        fileId: claudeFileId,
      },
    ],
  };
  if (journal)
    writeFileSync(join(stateDir, "credential-intents.json"), JSON.stringify(journal));
  // The P2 stage as its prepare, seal, record-candidate and switch left it.
  const stage = join(dir, "p2-stage");
  const candidate = join(stage, "candidate");
  mkdirSync(candidate, { recursive: true });
  mkdirSync(join(stage, "stopped-backup"), { recursive: true });
  writeFileSync(join(candidate, "main.mjs"), "candidate main\n");
  writeFileSync(join(candidate, "context-worker.mjs"), "candidate context\n");
  writeFileSync(join(candidate, "cli.mjs"), "candidate cli\n");
  writeFileSync(join(candidate, "orca-plugin.json"), '{\n  "name": "cingcing"\n}\n');
  const artifacts = { candidate: manifest(candidate), rollback: {} };
  writeFileSync(join(stage, "artifacts.json"), JSON.stringify(artifacts));
  const seal = { stage, connected: [id.project], files: {} };
  writeFileSync(join(stage, "stopped-backup", "handoff.json"), JSON.stringify(seal));
  // The prepare record the digest pins (R6): the predecessor's own prepare
  // wrote it, naming the source commit the stage was built from.
  writeFileSync(
    join(stage, "prepared.json"),
    JSON.stringify({ source: "fixture-ancestor-of-head" }),
  );
  // The real candidate identity, as record-candidate records it — the dead
  // mode binds site.candidateId to identity(site.candidate, true).
  const candidateId = identity(candidate, true);
  const site = {
    stage,
    candidate,
    runtimeId: host.runtimeId,
    hostPid: host.hostPid,
    hostProcess: host.hostProcess,
    sqliteId: "1/2/3",
    candidateId,
    stateDirId: "7/8/9",
    projectId: id.project,
    activeProjects: [id.project],
    backup: join(stage, "stopped-backup"),
    managedClaudeHandover: derivedHandover,
    ownerPilotSettlementSite: pin,
    ownerPilotSettledCandidate: {
      stage: join(dir, "p1-stage"),
      candidate: join(dir, "p1-stage", "candidate"),
      artifactsSha: "a".repeat(64),
    },
    managedClaudeRouting: { profile: { id: "claude-x" }, projects: [id.project] },
    claudeRoutingSelection: [id.project],
    connectedAtPrepare: [id.project],
  };
  writeFileSync(join(stage, "site.json"), JSON.stringify(site));
  const writerLine = `  ${workerPid}   ${host.hostPid} node ${loader}`;
  const contextLine = `  ${contextPid}  ${workerPid} node ${candidate}/context-worker.mjs`;
  const psTable =
    ps ??
    [
      "    1     0 /sbin/launchd",
      ` ${host.hostPid}     1 /Applications/Orca.app/Contents/MacOS/Orca`,
      writerLine,
      contextLine,
    ].join("\n");
  // The residual lock, as the candidate start left it: written BEFORE the
  // generation records its identity, so a lock-present world's recorded
  // lockId is the file's real identity (a swapped-in same-bytes copy at a
  // different inode fails the dead branch's binding).
  if (lock)
    writeFileSync(join(stateDir, "worker.lock"), String(lockPid ?? workerPid));
  const lockIdentity = lock ? identity(join(stateDir, "worker.lock")) : "13/14/15";
  writeFileSync(
    join(stage, "candidate-writer.json"),
    JSON.stringify({
      stage,
      pid: workerPid,
      contextPid,
      sqliteId: "1/2/3",
      mainProcess: writerLine.trim(),
      contextProcess: contextLine.trim(),
    }),
  );
  writeFileSync(
    join(stage, "candidate-attempt.json"),
    JSON.stringify({ pid: workerPid, hostPid: host.hostPid }),
  );
  const generation = {
    stage,
    runtimeId: host.runtimeId,
    hostPid: host.hostPid,
    pid: workerPid,
    contextPid,
    sqliteId: "1/2/3",
    candidateId,
    stateDirId: "7/8/9",
    main: writerLine.trim(),
    context: contextLine.trim(),
    ownerSqliteId: "10/11/12",
    lockId: lockIdentity,
    writerHash: sha(readFileSync(join(stage, "candidate-writer.json"))),
    attemptHash: sha(readFileSync(join(stage, "candidate-attempt.json"))),
    sealHash: sha(readFileSync(join(stage, "stopped-backup", "handoff.json"))),
  };
  writeFileSync(
    join(stage, "candidate-complete.json"),
    JSON.stringify({
      generation,
      roster: [id.project],
      connected: [id.project],
      artifactsSha256: sha(readFileSync(join(stage, "artifacts.json"))),
      recordedAt: 1,
    }),
  );
  // The receipt's settlement is the ledger's settlement as it is now — the
  // same facts the stage script recorded at the switch and the dead mode
  // re-derives.
  const settlement = pilotSettlement({ ledgerFile, state, projectId: id.project });
  const switched = {
    stage,
    runtimeId: host.runtimeId,
    sqliteId: "1/2/3",
    generation,
    entry: { projectId: id.project, decidedAt, notBefore, anchorDigest, activationsDigest },
    settlement: settlement.facts,
    decided: false,
    reissued: true,
    time: "2026-11-29T00:00:00.000Z",
  };
  writeFileSync(
    join(stage, "claude-handover-switched.json"),
    JSON.stringify(switched),
  );
  return {
    dir,
    stateDir,
    ledgerFile,
    claudeLedger,
    id,
    state,
    pin,
    stage,
    candidate,
    site,
    generation,
    switched,
    workerPid,
    contextPid,
    ps: psTable,
    derivedHandover,
  };
}

// A deriveGeneration fake that records what it was called with.
function recordingDerive(world) {
  const calls = [];
  const derive = (...args) => {
    calls.push(args);
    return world.generation;
  };
  return { derive, calls };
}

const liveEvidenceOf = (world, overrides = {}) =>
  liveHandoverPredecessor({
    stateDir: world.stateDir,
    state: world.state,
    host: oldHost,
    ps: world.ps,
    candidateGeneration: () => world.generation,
    ...overrides,
  });

const deadEvidenceOf = (world, overrides = {}) =>
  deadHandoverPredecessor({
    failedStage: world.stage,
    stateDir: world.stateDir,
    state: world.state,
    host: newHost,
    pluginList: [],
    ...overrides,
  });

const snapshot = (world) => [manifest(world.dir), ledgerDigest(world.ledgerFile)];
const assertUnwritten = (world, before) => {
  assert.deepEqual(manifest(world.dir), before[0], "the step wrote nothing");
  assert.equal(ledgerDigest(world.ledgerFile), before[1], "the step wrote nothing");
};

// =====================================================================
// L1. Live positive: the running P2 is the predecessor, the evidence is
//     complete, and nothing is written.
// =====================================================================

test("L1 the live handover predecessor binds writer, stage records and Core, and writes nothing", (t) => {
  const world = handoverWorld(t, { workerPid: livePid(t) });
  const { derive, calls } = recordingDerive(world);
  const before = snapshot(world);
  const evidence = liveEvidenceOf(world, { candidateGeneration: derive });
  assert.equal(evidence.mode, "live");
  assert.equal(evidence.domain, "cingcing/prepare-after-handover/v1");
  assert.equal(evidence.predecessorStage, world.stage);
  assert.deepEqual(Object.keys(evidence.fileSha256).sort(), [
    "artifacts.json",
    "candidate-attempt.json",
    "candidate-complete.json",
    "candidate-writer.json",
    "claude-handover-switched.json",
    "prepared.json",
    "site.json",
    "stopped-backup/handoff.json",
  ]);
  for (const [name, digest] of Object.entries(evidence.fileSha256))
    assert.equal(digest, sha(readFileSync(join(world.stage, name))), name);
  assert.equal(evidence.sqliteId, "1/2/3");
  assert.equal(evidence.candidateId, identity(world.candidate, true));
  assert.equal(evidence.stateDirId, "7/8/9");
  assert.equal(evidence.ownerSqliteId, "10/11/12");
  assert.equal(evidence.lockId, identity(join(world.stateDir, "worker.lock")));
  assert.equal(evidence.lockIdSource, "file");
  assert.deepEqual(evidence.predecessor, {
    hostPid: OLD_HOST_PID,
    runtimeId: "rt-2",
    hostProcess: OLD_HOST_LINE,
    pid: world.workerPid,
    contextPid: world.contextPid,
  });
  assert.deepEqual(evidence.current, oldHost);
  assert.deepEqual(evidence.coreHandover, world.switched.entry);
  assert.equal(evidence.claudeLedgerGeneration, world.state.claudeLedger.generation);
  assert.equal(evidence.journalSha256, null);
  assert.equal(evidence.journalReRecordAfterLoad, false);
  // The recorded generation derivation saw the site record and this pair.
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][0], world.site);
  assert.equal(calls[0][1], world.workerPid);
  assert.equal(calls[0][2], world.contextPid);
  // The attached digest is the recomputation.
  assert.equal(evidence.digest, predecessorEvidenceDigest(evidence));
  assertUnwritten(world, before);
});

// =====================================================================
// L2. Live refusals: every broken piece of evidence refuses, zero-write.
// =====================================================================

function refusedLive(t, mutate, pattern, overrides = {}, options = {}) {
  const world = handoverWorld(t, { workerPid: livePid(t), ...options });
  mutate?.(world);
  const before = snapshot(world);
  assert.throws(() => liveEvidenceOf(world, overrides), pattern);
  assertUnwritten(world, before);
}

test("L2a a missing worker.lock or a dead holder refuses", (t) => {
  refusedLive(t, (w) => rmSync(join(w.stateDir, "worker.lock")), /No worker.lock names a live predecessor writer/);
  refusedLive(
    t,
    null,
    /The worker.lock holder is not alive/,
    {},
    { workerPid: undefined, lockPid: 5999999 },
  );
});

test("L2b a writer that is not the host's plugin child refuses", (t) => {
  refusedLive(t, (w) => {
    w.ps = w.ps.replace(loader, "/somewhere/else/plugin-host-entry.js");
  }, /The live writer is not the host's plugin child/);
  refusedLive(
    t,
    null,
    /The live writer is not the host's plugin child/,
    { host: { hostPid: NEW_HOST_PID, runtimeId: "rt-2", hostProcess: NEW_HOST_LINE } },
  );
});

test("L2c no unique live Context child refuses", (t) => {
  refusedLive(t, (w) => {
    w.ps = w.ps
      .split("\n")
      .filter((line) => !line.includes("context-worker.mjs"))
      .join("\n");
  }, /Cannot identify a unique live Context child/);
  refusedLive(t, (w) => {
    w.ps += `\n  ${w.contextPid + 1}  ${w.workerPid} node ${w.candidate}/context-worker.mjs`;
  }, /Cannot identify a unique live Context child/);
});

test("L2d a Context child outside a staged candidate package refuses", (t) => {
  refusedLive(t, (w) => {
    w.ps = w.ps.replace(
      `${w.candidate}/context-worker.mjs`,
      `${join(w.stage, "rollback")}/context-worker.mjs`,
    );
  }, /Live writer is not a staged candidate package/);
});

test("L2e a predecessor stage without the site record or any of the four generation records refuses", (t) => {
  refusedLive(t, (w) => rmSync(join(w.stage, "site.json")), /The live predecessor's stage has no site record/);
  for (const [name, pattern] of [
    ["candidate-attempt.json", /no candidate attempt record/],
    ["candidate-writer.json", /no candidate writer record/],
    ["candidate-complete.json", /no candidate completion record/],
    ["claude-handover-switched.json", /no switched handover receipt/],
  ])
    refusedLive(t, (w) => rmSync(join(w.stage, name)), pattern);
});

test("L2f a P1-form predecessor (no managed Claude handover on the site record) refuses", (t) => {
  refusedLive(t, (w) => {
    writeFileSync(
      join(w.stage, "site.json"),
      JSON.stringify({ ...w.site, managedClaudeHandover: undefined }),
    );
  }, /Predecessor carries no Claude handover/);
});

test("L2g the attempt and writer records must name this writer", (t) => {
  refusedLive(t, (w) => {
    writeFileSync(
      join(w.stage, "candidate-attempt.json"),
      JSON.stringify({ pid: 999, hostPid: OLD_HOST_PID }),
    );
  }, /The attempt record is not this writer/);
  refusedLive(t, (w) => {
    writeFileSync(
      join(w.stage, "candidate-writer.json"),
      JSON.stringify({ stage: w.stage, pid: 999, contextPid: w.contextPid, sqliteId: "1/2/3" }),
    );
  }, /The writer record is not this writer/);
});

test("L2h a recomputed generation that is not the recorded one refuses", (t) => {
  refusedLive(
    t,
    (w) => {
      w.generation = { ...w.generation, pid: 999 };
    },
    /The recorded candidate generation is not this live writer/,
    { candidateGeneration: (w) => w.generation },
  );
});

test("L2i a switched receipt of another candidate start refuses", (t) => {
  refusedLive(t, (w) => {
    const switched = JSON.parse(readFileSync(join(w.stage, "claude-handover-switched.json"), "utf8"));
    switched.generation = { ...switched.generation, pid: 999 };
    writeFileSync(join(w.stage, "claude-handover-switched.json"), JSON.stringify(switched));
  }, /The switched receipt is not this candidate start's/);
});

test("L2j Core must hold the handover the switched receipt recorded", (t) => {
  refusedLive(t, (w) => {
    delete w.state.ownerPilotClaudeHandover;
  }, /Core holds no handover matching the switched receipt/);
  refusedLive(t, (w) => {
    w.state.ownerPilotClaudeHandover.projectId = "other";
  }, /Core holds no handover matching the switched receipt/);
  refusedLive(t, (w) => {
    w.state.ownerPilotClaudeHandover.handovers[0].decidedAt += 1;
  }, /Core holds no handover matching the switched receipt/);
  refusedLive(t, (w) => {
    w.state.ownerPilotClaudeHandover.handovers[0].anchorDigest = randomUUID();
  }, /Core holds no handover matching the switched receipt/);
});

test("L2k a Claude ledger Core has not fixed, or whose file changed, refuses", (t) => {
  refusedLive(t, (w) => {
    delete w.state.claudeLedger.fileId;
  }, /Claude ledger is not the file Core fixed/);
  refusedLive(t, (w) => {
    w.state.claudeLedger.fileId = sha("another ledger");
  }, /Claude ledger is not the file Core fixed/);
});

test("L2l a settlement that is not current refuses", (t) => {
  refusedLive(t, (w) => {
    w.state.managedRuntimeRoutes.activations.at(-1).state = "enabled";
  }, /The pilot settlement is not current in Core/);
  refusedLive(t, (w) => {
    w.state.ownerPilotLedger.projectId = "other";
  }, /The pilot settlement is not current in Core/);
});

test("L2m a predecessor whose site record is not the current host refuses", (t) => {
  refusedLive(
    t,
    null,
    /The predecessor site record is not the current host/,
    { host: { hostPid: OLD_HOST_PID, runtimeId: "rt-9", hostProcess: OLD_HOST_LINE } },
  );
});

test("L2n a journal with a writing intent refuses; the check is zero-write", (t) => {
  refusedLive(
    t,
    null,
    /Unresolved credential journal; a writing intent remains outstanding/,
    {},
    { journal: { version: 1, keys: { "seed:keeper": { phase: "writing", epoch: 1 } } } },
  );
});

// =====================================================================
// D1-D4. Dead positives: the restarted host, the dead generation, the
//        stale lock, a reused pid, an unreconciled journal.
// =====================================================================

test("D1 the dead handover predecessor accepts a restarted host with no residual lock", async (t) => {
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context, lock: false });
  const before = snapshot(world);
  const evidence = deadEvidenceOf(world);
  assert.equal(evidence.mode, "dead");
  assert.equal(evidence.predecessorStage, world.stage);
  assert.equal(evidence.lockId, world.generation.lockId);
  assert.equal(evidence.lockIdSource, "recorded");
  assert.equal(evidence.staleLock, null);
  assert.equal(evidence.pid_reused, undefined);
  assert.deepEqual(evidence.predecessor, {
    hostPid: OLD_HOST_PID,
    runtimeId: "rt-2",
    hostProcess: OLD_HOST_LINE,
    pid: worker,
    contextPid: context,
  });
  assert.deepEqual(evidence.current, newHost);
  assert.deepEqual(evidence.coreHandover, world.switched.entry);
  assert.equal(evidence.digest, predecessorEvidenceDigest(evidence));
  assertUnwritten(world, before);
});

test("D2 a residual worker.lock of the dead writer is recorded stale, not refused", async (t) => {
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context });
  const before = snapshot(world);
  const evidence = deadEvidenceOf(world);
  assert.deepEqual(evidence.staleLock, { pid: worker, willBeRetiredAt: "seal" });
  assert.equal(evidence.lockId, identity(join(world.stateDir, "worker.lock")));
  assert.equal(evidence.lockIdSource, "file");
  assertUnwritten(world, before);
});

test("D3 a reused writer pid with another command line is a new process: accepted and reported", async (t) => {
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const recycled = livePid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context, lock: false });
  // The writer record names the real live process's pid but a command line
  // that process never had — the recorded line is the dead generation's.
  rewriteWriter(world, {
    stage: world.stage,
    pid: recycled,
    contextPid: context,
    sqliteId: "1/2/3",
    mainProcess: "999 dead recorded line",
  });
  rewriteAttempt(world, { pid: recycled, hostPid: OLD_HOST_PID });
  const before = snapshot(world);
  const evidence = deadEvidenceOf(world);
  assert.deepEqual(evidence.pid_reused, [recycled]);
  assert.equal(evidence.digest, predecessorEvidenceDigest(evidence));
  assertUnwritten(world, before);
});

test("D4 an unreconciled journal passes with reRecordAfterLoad set", async (t) => {
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const world = handoverWorld(
    t,
    {
      workerPid: worker,
      contextPid: context,
      lock: false,
      journal: {
        version: 1,
        keys: { "seed:keeper": { phase: "unreconciled", epoch: 3, writeId: "w3" } },
      },
    },
  );
  const before = snapshot(world);
  const evidence = deadEvidenceOf(world);
  assert.equal(evidence.journalReRecordAfterLoad, true);
  assert.equal(
    evidence.journalSha256,
    sha(readFileSync(join(world.stateDir, "credential-intents.json"))),
  );
  assertUnwritten(world, before);
});

// =====================================================================
// D5. Dead refusals: every broken piece of evidence refuses, zero-write.
// =====================================================================

async function refusedDead(t, mutate, pattern, overrides = {}, options = {}) {
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context, ...options });
  mutate?.(world);
  const before = snapshot(world);
  assert.throws(() => deadEvidenceOf(world, overrides), pattern);
  assertUnwritten(world, before);
}

test("D5a the same host incarnation refuses the dead path", async (t) => {
  await refusedDead(
    t,
    null,
    /predecessor_died_on_current_host/,
    { host: { hostPid: OLD_HOST_PID, runtimeId: "rt-9", hostProcess: NEW_HOST_LINE } },
  );
  await refusedDead(
    t,
    null,
    /predecessor_died_on_current_host/,
    { host: { hostPid: NEW_HOST_PID, runtimeId: "rt-2", hostProcess: NEW_HOST_LINE } },
  );
});

test("D3a a same-bytes different-inode residual lock is not the candidate start's recorded lock", async (t) => {
  // The pid and the bytes match the predecessor writer, but the file was
  // swapped (unlink + rewrite): the identity the candidate start recorded is
  // the ORIGINAL lock's, so the copy under a new inode is not that lock.
  await refusedDead(
    t,
    (world) => {
      const lockPath = join(world.stateDir, "worker.lock");
      const bytes = readFileSync(lockPath);
      unlinkSync(lockPath);
      writeFileSync(lockPath, bytes);
    },
    /not the candidate start's recorded lock/,
  );
});

test("D5b a predecessor host process that is still itself refuses", async (t) => {
  // A real live process stands in for the old host: the recorded hostProcess
  // is exactly what /bin/ps prints for it now.
  const host = livePid(t);
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const world = handoverWorld(t, {
    workerPid: worker,
    contextPid: context,
    host: { hostPid: host, runtimeId: "rt-2", hostProcess: originalProcess(host) },
  });
  const before = snapshot(world);
  assert.throws(
    () => deadEvidenceOf(world, { host: newHost }),
    /The predecessor's host incarnation is still running/,
  );
  assertUnwritten(world, before);
});

test("D5c a candidate process that is still itself, with or without a residual lock, refuses", async (t) => {
  const worker = await deadPid(t);
  const context = await deadPid(t);
  // The writer process is alive as recorded (with the residual lock present —
  // the trio check refuses before the lock is ever consulted, by design).
  const recycled = livePid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context });
  rewriteWriter(world, {
    stage: world.stage,
    pid: recycled,
    contextPid: context,
    sqliteId: "1/2/3",
    mainProcess: originalProcess(recycled),
  });
  rewriteAttempt(world, { pid: recycled, hostPid: OLD_HOST_PID });
  const before = snapshot(world);
  assert.throws(() => deadEvidenceOf(world), /The predecessor writer process is still alive/);
  assertUnwritten(world, before);

  // The Context process alive as recorded refuses too.
  const ctxAlive = livePid(t);
  const world2 = handoverWorld(t, { workerPid: worker, contextPid: ctxAlive, lock: false });
  rewriteWriter(world2, {
    stage: world2.stage,
    pid: worker,
    contextPid: ctxAlive,
    sqliteId: "1/2/3",
    contextProcess: originalProcess(ctxAlive),
  });
  rewriteAttempt(world2, { pid: worker, hostPid: OLD_HOST_PID });
  const before2 = snapshot(world2);
  assert.throws(() => deadEvidenceOf(world2), /The predecessor Context process is still alive/);
  assertUnwritten(world2, before2);
});

test("D5d a live candidate process with no recorded line refuses (cannot prove it is new)", async (t) => {
  const recycled = livePid(t);
  await refusedDead(t, (w) => {
    // The pre-R2 production shape: a writer record with no process lines at
    // all — written directly, the hash re-pinned, so the live pid carries
    // no recorded line and liveness cannot be proven either way.
    writeFileSync(
      join(w.stage, "candidate-writer.json"),
      JSON.stringify({ stage: w.stage, pid: recycled, contextPid: w.contextPid, sqliteId: "1/2/3" }),
    );
    rewriteGeneration(w, {
      ...w.generation,
      pid: recycled,
      writerHash: sha(readFileSync(join(w.stage, "candidate-writer.json"))),
    });
    rewriteAttempt(w, { pid: recycled, hostPid: OLD_HOST_PID });
  }, /The predecessor writer process is still alive/);
});

test("D5e a present plugin registration, errored included, refuses", async (t) => {
  await refusedDead(t, null, /predecessor_registration_present/, {
    pluginList: [{ pluginKey: "local.cingcing", status: "errored" }],
  });
});

test("D5f a writer still holding a ledger refuses", async (t) => {
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context, lock: false });
  // A real open read-write handle on the pilot ledger: lsof must see it.
  const holder = new DatabaseSync(world.ledgerFile);
  t.after(() => {
    try {
      holder.close();
    } catch {}
  });
  const before = snapshot(world);
  assert.throws(() => deadEvidenceOf(world), /A writer still holds the pilot ledger/);
  assertUnwritten(world, before);
});

test("D5g a residual worker.lock naming another writer refuses", async (t) => {
  await refusedDead(t, null, /The residual worker.lock is not the predecessor writer's/, {}, { lockPid: 5999998 });
});

test("D5h the recorded generation must match the site and writer records field by field", async (t) => {
  const cases = [
    [(w) => rewriteGeneration(w, { ...w.generation, stage: join(w.dir, "elsewhere") }), /The recorded generation is not this stage's/],
    [(w) => rewriteGeneration(w, { ...w.generation, pid: 999 }), /The recorded generation is not the writer's process/],
    [(w) => rewriteGeneration(w, { ...w.generation, contextPid: 999 }), /The recorded generation is not the writer's Context process/],
    [(w) => rewriteGeneration(w, { ...w.generation, sqliteId: "9/9/9" }), /The recorded generation is not this ledger's/],
    [(w) => rewriteGeneration(w, { ...w.generation, candidateId: "9/9/9" }), /The recorded generation is not this candidate package's/],
    [(w) => rewriteGeneration(w, { ...w.generation, stateDirId: "9/9/9" }), /The recorded generation is not this state directory's/],
  ];
  for (const [mutate, pattern] of cases) await refusedDead(t, mutate, pattern);
});

test("D7 a recorded main or Context process line that is an empty string refuses, dead mode", async (t) => {
  // An empty line is not a line: the trio-exit check would classify any live
  // pid against it as a reused pid (accepted and reported) instead of
  // refusing the unprovable case. Both lines, then each alone — the records
  // stay internally consistent (the writer record and the generation carry
  // the same empty line).
  await refusedDead(
    t,
    (w) => rewriteWriter(w, { mainProcess: "", contextProcess: "" }),
    /The recorded writer process line is empty/,
  );
  await refusedDead(
    t,
    (w) => rewriteWriter(w, { mainProcess: w.generation.main, contextProcess: "" }),
    /The recorded Context process line is empty/,
  );
  // A MISSING line (undefined) stays the trio's own unprovable refusal (D5d).
});

test("D5i the recorded hashes must match the stage files as they are now", async (t) => {
  await refusedDead(t, (w) => {
    writeFileSync(
      join(w.stage, "candidate-writer.json"),
      JSON.stringify({
        stage: w.stage,
        pid: w.workerPid,
        contextPid: w.contextPid,
        sqliteId: "1/2/3",
        mainProcess: w.generation.main,
        contextProcess: w.generation.context,
        extra: true,
      }),
    );
  }, /The recorded writer record changed/);
  await refusedDead(t, (w) => {
    writeFileSync(
      join(w.stage, "candidate-attempt.json"),
      JSON.stringify({ pid: w.workerPid, hostPid: OLD_HOST_PID, extra: true }),
    );
  }, /The recorded attempt record changed/);
  await refusedDead(t, (w) => {
    writeFileSync(join(w.stage, "stopped-backup", "handoff.json"), JSON.stringify({ stage: w.stage, more: true }));
  }, /The recorded stop backup changed/);
  await refusedDead(t, (w) => {
    writeFileSync(
      join(w.stage, "candidate-attempt.json"),
      JSON.stringify({ pid: 999, hostPid: OLD_HOST_PID }),
    );
  }, /The attempt record is not this writer/);
});

test("D5j the inventory receipt and the package manifest must be current", async (t) => {
  await refusedDead(t, (w) => {
    writeFileSync(
      join(w.stage, "artifacts.json"),
      JSON.stringify({ candidate: manifest(w.candidate), rollback: {}, extra: true }),
    );
  }, /The predecessor inventory receipt changed/);
  await refusedDead(t, (w) => {
    const artifacts = JSON.parse(readFileSync(join(w.stage, "artifacts.json"), "utf8"));
    artifacts.candidate["main.mjs"] = sha("drifted bytes");
    writeFileSync(join(w.stage, "artifacts.json"), JSON.stringify(artifacts));
    const complete = completeOf(w);
    complete.artifactsSha256 = sha(readFileSync(join(w.stage, "artifacts.json")));
    writeComplete(w, complete);
  }, /The predecessor package drifted from its release manifest/);
});

// =====================================================================
// J. The journal report, and the digest's canonical form.
// =====================================================================

test("J1 journalReport reads phases, refuses a writing intent and marks unreconciled", async (t) => {
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context, lock: false });
  assert.deepEqual(journalReport(world.stateDir), {
    total: 0,
    writing: 0,
    unreconciled: 0,
    reRecordAfterLoad: false,
    sha256: null,
  });
  const path = join(world.stateDir, "credential-intents.json");
  writeFileSync(path, JSON.stringify({ version: 1, keys: { a: { phase: "acknowledged", epoch: 1 } } }));
  let report = journalReport(world.stateDir);
  assert.equal(report.total, 1);
  assert.equal(report.reRecordAfterLoad, false);
  assert.equal(report.sha256, sha(readFileSync(path)));
  writeFileSync(
    path,
    JSON.stringify({ version: 1, keys: { a: { phase: "acknowledged" }, b: { phase: "unreconciled", epoch: 2 } } }),
  );
  report = journalReport(world.stateDir);
  assert.equal(report.unreconciled, 1);
  assert.equal(report.reRecordAfterLoad, true);
  writeFileSync(path, JSON.stringify({ version: 1, keys: { a: { phase: "writing", epoch: 3 } } }));
  assert.throws(
    () => journalReport(world.stateDir),
    /Unresolved credential journal; a writing intent remains outstanding/,
  );
  writeFileSync(path, "{ not json");
  assert.throws(() => journalReport(world.stateDir), /Malformed credential journal/);
  writeFileSync(path, JSON.stringify({ version: 1, keys: [] }));
  assert.throws(() => journalReport(world.stateDir), /Malformed credential journal/);
});

test("J2 the evidence digest is sha256 over canonical JSON: key order never matters, any value change does", async (t) => {
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context, lock: false });
  const evidence = deadEvidenceOf(world);
  const canonical = (value) => {
    const stable = (v) =>
      Array.isArray(v) ? v.map(stable)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]))
        : v;
    return JSON.stringify(stable(value));
  };
  const payload = (e) => ({
    domain: e.domain,
    mode: e.mode,
    predecessorStage: e.predecessorStage,
    fileSha256: e.fileSha256,
    sqliteId: e.sqliteId,
    candidateId: e.candidateId,
    stateDirId: e.stateDirId,
    ownerSqliteId: e.ownerSqliteId,
    lockId: e.lockId,
    lockIdSource: e.lockIdSource,
    predecessor: e.predecessor,
    current: e.current,
    coreHandover: e.coreHandover,
    claudeLedgerGeneration: e.claudeLedgerGeneration,
    journalSha256: e.journalSha256,
    journalReRecordAfterLoad: e.journalReRecordAfterLoad,
  });
  assert.equal(
    evidence.digest,
    createHash("sha256").update(canonical(payload(evidence))).digest("hex"),
  );
  // Key insertion order of the input never changes the digest.
  const reordered = {
    journalReRecordAfterLoad: evidence.journalReRecordAfterLoad,
    journalSha256: evidence.journalSha256,
    claudeLedgerGeneration: evidence.claudeLedgerGeneration,
    coreHandover: {
      activationsDigest: evidence.coreHandover.activationsDigest,
      anchorDigest: evidence.coreHandover.anchorDigest,
      notBefore: evidence.coreHandover.notBefore,
      decidedAt: evidence.coreHandover.decidedAt,
      projectId: evidence.coreHandover.projectId,
    },
    current: {
      hostProcess: evidence.current.hostProcess,
      runtimeId: evidence.current.runtimeId,
      hostPid: evidence.current.hostPid,
    },
    predecessor: {
      contextPid: evidence.predecessor.contextPid,
      pid: evidence.predecessor.pid,
      hostProcess: evidence.predecessor.hostProcess,
      runtimeId: evidence.predecessor.runtimeId,
      hostPid: evidence.predecessor.hostPid,
    },
    lockIdSource: evidence.lockIdSource,
    lockId: evidence.lockId,
    ownerSqliteId: evidence.ownerSqliteId,
    stateDirId: evidence.stateDirId,
    candidateId: evidence.candidateId,
    sqliteId: evidence.sqliteId,
    fileSha256: {
      "artifacts.json": evidence.fileSha256["artifacts.json"],
      "prepared.json": evidence.fileSha256["prepared.json"],
      "site.json": evidence.fileSha256["site.json"],
      "stopped-backup/handoff.json": evidence.fileSha256["stopped-backup/handoff.json"],
      "claude-handover-switched.json": evidence.fileSha256["claude-handover-switched.json"],
      "candidate-complete.json": evidence.fileSha256["candidate-complete.json"],
      "candidate-writer.json": evidence.fileSha256["candidate-writer.json"],
      "candidate-attempt.json": evidence.fileSha256["candidate-attempt.json"],
    },
    predecessorStage: evidence.predecessorStage,
    mode: evidence.mode,
    domain: evidence.domain,
  };
  assert.equal(predecessorEvidenceDigest(reordered), evidence.digest);
  // Any single input change changes the digest.
  for (const mutate of [
    (e) => { e.sqliteId = "9/9/9"; },
    (e) => { e.lockId = "9/9/9"; },
    (e) => { e.coreHandover.decidedAt += 1; },
    (e) => { e.fileSha256["site.json"] = sha("drift"); },
    (e) => { e.fileSha256["prepared.json"] = sha("drift"); },
    (e) => { e.predecessor.pid = 1; },
    (e) => { e.journalSha256 = sha("journal"); },
    (e) => { e.journalReRecordAfterLoad = true; },
    (e) => { e.mode = "live"; },
  ]) {
    const changed = structuredClone(payload(evidence));
    mutate(changed);
    assert.notEqual(predecessorEvidenceDigest(changed), evidence.digest);
  }
});

// =====================================================================
// R6. The evidence digest pins the predecessor's prepared.json too (C4:
//     the prepare record naming the source commit is evidence), a missing
//     one refuses explicitly in both modes, and every evidence file — the
//     journal included — is read ONCE, its sha and its parsed records
//     coming from the same bytes.
// =====================================================================

test("R6a a predecessor stage without prepared.json refuses the inspect explicitly, both modes, zero-write", async (t) => {
  const worker = livePid(t);
  const live = handoverWorld(t, { workerPid: worker });
  rmSync(join(live.stage, "prepared.json"));
  const beforeLive = snapshot(live);
  assert.throws(
    () => liveEvidenceOf(live),
    /The live predecessor's stage has no prepared record/,
  );
  assertUnwritten(live, beforeLive);

  const deadWorker = await deadPid(t);
  const deadContext = await deadPid(t);
  const dead = handoverWorld(t, {
    workerPid: deadWorker, contextPid: deadContext, lock: false,
  });
  rmSync(join(dead.stage, "prepared.json"));
  const beforeDead = snapshot(dead);
  assert.throws(
    () => deadEvidenceOf(dead),
    /The failed predecessor's stage has no prepared record/,
  );
  assertUnwritten(dead, beforeDead);
});

test("R8 a failed predecessor stage without artifacts.json refuses the dead inspect explicitly, zero-write", async (t) => {
  const deadWorker = await deadPid(t);
  const deadContext = await deadPid(t);
  const dead = handoverWorld(t, {
    workerPid: deadWorker, contextPid: deadContext, lock: false,
  });
  rmSync(join(dead.stage, "artifacts.json"));
  const before = snapshot(dead);
  assert.throws(
    () => deadEvidenceOf(dead),
    /The failed predecessor's stage has no inventory receipt/,
  );
  assertUnwritten(dead, before);
});

test("R6b the evidence files and the journal are read once — sha and parse share the same bytes", () => {
  const source = readFileSync(
    join(root(), "scripts", "release", "claude-handover-predecessor.mjs"),
    "utf8",
  );
  // The journal: one read, parse and sha256 from the same bytes.
  assert.match(source, /let journal;\s*const bytes = readFileSync\(path\);\s*try \{\s*journal = JSON\.parse\(bytes\);/);
  assert.match(source, /reRecordAfterLoad: unreconciled > 0,\s*sha256: sha\(bytes\),/);
  assert.doesNotMatch(source, /sha256: sha\(readFileSync\(path\)\)/);
  // The stage evidence: the per-mode reader caches the bytes; the digest
  // loops and the parsed records all go through it.
  assert.match(source, /const stageReader = \(stage\) => \{\s*const cache = \{\};/);
  assert.match(source, /const bytes = stageReader\(stage\);/);
  assert.match(source, /for \(const name of STAGE_FILES\) fileSha256\[name\] = sha\(bytes\(name\)\);/);
  assert.match(source, /JSON\.parse\(bytes\("candidate-attempt\.json"\)\)/);
  assert.match(source, /JSON\.parse\(bytes\("artifacts\.json"\)\)\.candidate/);
  assert.match(source, /sha\(bytes\("artifacts\.json"\)\) === complete\.artifactsSha256/);
  // No second read of any evidence file remains.
  assert.doesNotMatch(source, /sha\(readFileSync\(join\(stage, name\)\)\)/);
  assert.doesNotMatch(source, /JSON\.parse\(readFileSync\(join\(stage, "candidate-attempt\.json"\)/);
  assert.doesNotMatch(source, /JSON\.parse\(readFileSync\(join\(stage, "artifacts\.json"\)/);
  assert.doesNotMatch(source, /sha\(readFileSync\(join\(stage, "artifacts\.json"\)\)\)/);
  assert.doesNotMatch(source, /sha\(readFileSync\(join\(stage, "candidate-writer\.json"\)\)\)/);
  assert.doesNotMatch(source, /sha\(readFileSync\(join\(stage, "candidate-attempt\.json"\)\)\)/);
  assert.doesNotMatch(source, /sha\(readFileSync\(join\(stage, "stopped-backup", "handoff\.json"\)\)\)/);
  // The digest pins prepared.json.
  assert.match(
    source,
    /const STAGE_FILES = \[\s*"site\.json",\s*"prepared\.json",/,
  );
});

test("R6c one dead evidence flow reads each staged evidence file exactly once — behaviorally", async (t) => {
  // The source pin (R6b) freezes the caching shape; this pin counts REAL
  // readFileSync calls during one deadHandoverPredecessor flow in a child
  // process whose CJS --require preload patches node:fs BEFORE the ESM
  // graph loads (then the module's named import binds to the patched
  // built-in). With the stageReader cache disabled (mutation M18) the
  // digest loop and the parsed records read several of these files twice
  // and this pin goes red.
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context });
  const stageFiles = [
    "site.json",
    "prepared.json",
    "candidate-attempt.json",
    "candidate-writer.json",
    "candidate-complete.json",
    "claude-handover-switched.json",
    "artifacts.json",
    "stopped-backup/handoff.json",
  ];
  const work = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-r6c-")));
  t.after(() => rmTree(work, { recursive: true, force: true }));
  const patchPath = join(work, "count-reads.cjs");
  writeFileSync(
    patchPath,
    `const fs = require("node:fs");
const orig = fs.readFileSync;
globalThis.__reads = [];
fs.readFileSync = (...a) => {
  try { globalThis.__reads.push(String(a[0])); } catch {}
  return orig(...a);
};
`,
  );
  const runnerPath = join(work, "runner.mjs");
  writeFileSync(
    runnerPath,
    `import { readFileSync, writeFileSync } from "node:fs";
const [inputPath, outPath] = process.argv.slice(2);
const input = JSON.parse(readFileSync(inputPath, "utf8"));
const mod = await import(input.moduleUrl);
const evidence = mod.deadHandoverPredecessor({
  failedStage: input.stage,
  stateDir: input.stateDir,
  state: input.state,
  host: input.host,
  pluginList: [],
});
const perFile = {};
for (const p of globalThis.__reads) {
  if (!p.startsWith(input.stage + "/")) continue;
  const rel = p.slice(input.stage.length + 1);
  if (input.stageFiles.includes(rel)) perFile[rel] = (perFile[rel] ?? 0) + 1;
}
writeFileSync(outPath, JSON.stringify({ perFile, digest: evidence.digest }), { mode: 0o600 });
`,
  );
  const inputPath = join(work, "input.json");
  const outPath = join(work, "out.json");
  writeFileSync(
    inputPath,
    JSON.stringify({
      moduleUrl: pathToFileURL(join(root(), "scripts", "release", "claude-handover-predecessor.mjs")).href,
      stage: world.stage,
      stateDir: world.stateDir,
      state: world.state,
      host: newHost,
      stageFiles,
    }),
  );
  const r = spawnSync(
    process.execPath,
    ["--require", patchPath, runnerPath, inputPath, outPath],
    { encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(r.status, 0, `the counted flow must complete: ${r.stderr}`);
  const { perFile, digest } = JSON.parse(readFileSync(outPath, "utf8"));
  assert.match(digest, /^[0-9a-f]{64}$/, "the flow produced the evidence digest");
  // The cached counts: every file the stageReader serves — digest sha AND
  // parsed record — comes from ONE read. The honest exception is site.json:
  // the dead branch parses it directly BEFORE the reader exists (its
  // host-incarnation checks run first), so it is read once directly plus
  // once for the digest (disclosed; a mutation that disables the cache
  // pushes the reader-served files to two-plus reads and dies here).
  const expected = Object.fromEntries(stageFiles.map((n) => [n, 1]));
  expected["site.json"] = 2;
  for (const name of stageFiles)
    assert.equal(
      perFile[name] ?? 0,
      expected[name],
      `${name} must be read exactly ${expected[name]} time(s), was read ${perFile[name] ?? 0}`,
    );
});

// =====================================================================
// R1. The successor prepare re-derives the P3 handover from the CURRENT
//     Core instead of copying the P2 site record verbatim: the record the
//     old site carries is production-shaped (no inEffect) and comparison
//     material only.
// =====================================================================

const rederiveSuccessorHandover = predecessorModule.rederiveSuccessorHandover;

test("R1a a Core without a handover in effect refuses the re-derivation, zero-write", async (t) => {
  assert.equal(typeof rederiveSuccessorHandover, "function", "rederiveSuccessorHandover is not exported");
  const world = handoverWorld(t, { workerPid: livePid(t) });
  const before = snapshot(world);
  assert.throws(
    () =>
      rederiveSuccessorHandover({
        stateDir: world.stateDir,
        state: { ...world.state, ownerPilotClaudeHandover: undefined },
        projectId: world.id.project,
        oldHandover: world.derivedHandover,
      }),
    /handover_not_in_effect/,
  );
  assertUnwritten(world, before);
});

test("R1b the re-derived record is the decided form: in-effect entry appended, current digests and this ledger's settlement facts", (t) => {
  const world = handoverWorld(t, { workerPid: livePid(t) });
  const handover = rederiveSuccessorHandover({
    stateDir: world.stateDir,
    state: world.state,
    projectId: world.id.project,
    oldHandover: world.derivedHandover,
  });
  const settlement = pilotSettlement({
    ledgerFile: world.ledgerFile,
    state: world.state,
    projectId: world.id.project,
  });
  // Key order is the committed literal: the five pre-switch keys, inEffect last.
  assert.deepEqual(
    Object.keys(handover),
    ["version", "projectId", "anchorDigest", "activationsDigest", "settlement", "inEffect"],
  );
  assert.equal(handover.version, 1);
  assert.equal(handover.projectId, world.id.project);
  assert.equal(handover.anchorDigest, handoverDigest(world.state.ownerPilotLedger));
  assert.equal(
    handover.activationsDigest,
    handoverDigest(projectActivations(world.state, world.id.project)),
  );
  assert.deepEqual(handover.settlement, settlement.facts);
  assert.deepEqual(handover.inEffect, { decidedAt: 1764379200000, notBefore: 1764379260000 });
});

test("R1c an old handover that no longer describes the current Core refuses the re-derivation, zero-write", async (t) => {
  const world = handoverWorld(t, { workerPid: livePid(t) });
  const before = snapshot(world);
  for (const mutate of [
    (h) => { h.projectId = "other-project"; },
    (h) => { h.anchorDigest = "b".repeat(64); },
    (h) => { h.activationsDigest = "c".repeat(64); },
    (h) => { delete h.anchorDigest; },
  ]) {
    const old = JSON.parse(JSON.stringify(world.derivedHandover));
    mutate(old);
    assert.throws(
      () =>
        rederiveSuccessorHandover({
          stateDir: world.stateDir,
          state: world.state,
          projectId: world.id.project,
          oldHandover: old,
        }),
      /no longer describes the current Core state/,
      "mutation " + Object.keys(old).join(",") + " was not refused",
    );
  }
  assertUnwritten(world, before);
});

test("R1d an old handover whose settlement is not this ledger's refuses the re-derivation, zero-write", async (t) => {
  const world = handoverWorld(t, { workerPid: livePid(t) });
  const before = snapshot(world);
  for (const mutate of [
    (s) => { s.ledgerFileId = "9".repeat(64); },
    (s) => { s.enrollmentId = "other-enrollment"; },
    (s) => { s.schema = 5; },
    (s) => { s.lifecycle = "active"; },
    // The settlement facts' digests bind too (D2/M05): the old record's
    // settlement must be the CURRENT facts' superset twin — a flipped anchor
    // or activations digest, or a missing key, is not this ledger's
    // settlement even when the record's top-level digests still match.
    (s) => { s.anchorDigest = "f".repeat(64); },
    (s) => { s.activationsDigest = "e".repeat(64); },
    (s) => { delete s.activationsDigest; },
  ]) {
    const old = JSON.parse(JSON.stringify(world.derivedHandover));
    mutate(old.settlement);
    assert.throws(
      () =>
        rederiveSuccessorHandover({
          stateDir: world.stateDir,
          state: world.state,
          projectId: world.id.project,
          oldHandover: old,
        }),
      /settlement is not this ledger's/,
      "settlement mutation was not refused",
    );
  }
  assertUnwritten(world, before);
});

// =====================================================================
// R2. The switched receipt binds the candidate start, the stage, the
//     runtime, the ledger and the ledger's settlement — in both modes;
//     dead mode additionally binds the writer record and the candidate
//     identity. The real production shape passes (L1/D1/D2 are the
//     upgraded controls); every probe refuses, zero-write.
// =====================================================================

function rewriteSwitched(world, patch) {
  const switched = JSON.parse(
    readFileSync(join(world.stage, "claude-handover-switched.json"), "utf8"),
  );
  writeFileSync(
    join(world.stage, "claude-handover-switched.json"),
    JSON.stringify({ ...switched, ...patch }),
  );
}
function rewriteSite(world, patch) {
  const site = JSON.parse(readFileSync(join(world.stage, "site.json"), "utf8"));
  writeFileSync(join(world.stage, "site.json"), JSON.stringify({ ...site, ...patch }));
}

test("R2a a switched receipt of another stage refuses, live and dead", async (t) => {
  const mutate = (w) => rewriteSwitched(w, { stage: join(w.dir, "elsewhere") });
  refusedLive(t, mutate, /The switched receipt is not this stage's/);
  await refusedDead(t, mutate, /The switched receipt is not this stage's/);
});

test("R2b a switched receipt of another runtime refuses, live and dead", async (t) => {
  const mutate = (w) => rewriteSwitched(w, { runtimeId: "rt-other" });
  refusedLive(t, mutate, /The switched receipt is not this runtime's/);
  await refusedDead(t, mutate, /The switched receipt is not this runtime's/);
});

test("R2c a switched receipt of another ledger refuses, live and dead", async (t) => {
  const mutate = (w) => rewriteSwitched(w, { sqliteId: "9/8/7" });
  refusedLive(t, mutate, /The switched receipt is not this ledger's/);
  await refusedDead(t, mutate, /The switched receipt is not this ledger's/);
});

test("R2d a switched receipt whose settlement is not this ledger's refuses, live and dead", async (t) => {
  const mutate = (w) =>
    rewriteSwitched(w, { settlement: { ...w.switched.settlement, lifecycle: "writing" } });
  refusedLive(t, mutate, /The switched receipt's settlement is not this ledger's settlement/);
  await refusedDead(t, mutate, /The switched receipt's settlement is not this ledger's settlement/);
});

test("R2e-prime the receipt's provenance flags must be a writer shape, live and dead", async (t) => {
  // The writer emits exactly three shapes: decided:true (no reissued key),
  // decided:false + reissued:true (the re-issue — this fixture's shape, and
  // the pass control for「reissued:true with decided not true」), and the
  // verified-in-effect decided:false (no reissued key). Anything else was
  // not written by the switch step.
  // A decided flag flipped onto the re-issue shape is the ruled refusal.
  const flipped = (w) => rewriteSwitched(w, { decided: true });
  refusedLive(t, flipped, /The switched receipt's provenance flags are not a writer shape/);
  await refusedDead(t, flipped, /The switched receipt's provenance flags are not a writer shape/);
  // decided absent, or an explicit reissued:false (the writer omits falsy
  // reissued), are equally not writer shapes.
  await refusedDead(
    t,
    (w) => rewriteSwitched(w, { decided: undefined }),
    /The switched receipt's provenance flags are not a writer shape/,
  );
  await refusedDead(
    t,
    (w) => rewriteSwitched(w, { reissued: false }),
    /The switched receipt's provenance flags are not a writer shape/,
  );
  // The verified-in-effect shape (decided:false, no reissued key) passes:
  // live evidence flows through, dead evidence too, zero-write.
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const deadWorld = handoverWorld(t, { workerPid: worker, contextPid: context });
  rewriteSwitched(deadWorld, { reissued: undefined });
  const deadBefore = snapshot(deadWorld);
  assert.ok(deadEvidenceOf(deadWorld).digest);
  assertUnwritten(deadWorld, deadBefore);
  const liveWorld = handoverWorld(t, { workerPid: livePid(t) });
  rewriteSwitched(liveWorld, { reissued: undefined });
  const liveBefore = snapshot(liveWorld);
  assert.ok(liveEvidenceOf(liveWorld).digest);
  assertUnwritten(liveWorld, liveBefore);
});

test("R2e a switched receipt of another candidate start refuses in dead mode too", async (t) => {
  // switched-only swap: the completion record is untouched, so the dead
  // mode's field-by-field checks pass — the receipt binding is what catches
  // it (live mode has caught it since the generation comparison existed).
  await refusedDead(t, (w) => {
    rewriteSwitched(w, { generation: { ...w.generation, pid: 999999 } });
  }, /The switched receipt is not this candidate start's/);
});

test("R2f a writer record of another stage or another ledger refuses", async (t) => {
  await refusedDead(t, (w) => {
    rewriteWriter(w, {
      pid: w.workerPid,
      contextPid: w.contextPid,
      stage: join(w.dir, "elsewhere"),
    });
  }, /The writer record is not this stage's/);
  await refusedDead(t, (w) => {
    rewriteWriter(w, {
      stage: w.stage,
      pid: w.workerPid,
      contextPid: w.contextPid,
      sqliteId: "9/8/7",
    });
  }, /The writer record is not this ledger's/);
});

test("R2g a recorded process line that is not the writer record's refuses", async (t) => {
  // The completion record's lines drift from the writer record's — the
  // generation stays internally consistent (both receipts updated), so only
  // the writer-record binding catches it.
  await refusedDead(t, (w) => {
    rewriteGeneration(w, { ...w.generation, main: "999 dead recorded line" });
  }, /The recorded generation is not this writer's recorded process line/);
  await refusedDead(t, (w) => {
    rewriteGeneration(w, { ...w.generation, context: "999 dead context line" });
  }, /The recorded generation is not this writer's recorded Context line/);
});

test("R2h a candidate package recorded outside the stage refuses", async (t) => {
  await refusedDead(t, (w) => {
    rewriteSite(w, { candidate: join(w.dir, "elsewhere-candidate") });
  }, /The predecessor candidate is not the staged package/);
});

test("R2i a candidate identity that is not the staged package's refuses", async (t) => {
  // Construction-consistent fakery: the site record and the recorded
  // generation name the same fake candidateId, so the field-by-field checks
  // pass — the identity binding is what catches it.
  await refusedDead(t, (w) => {
    const fake = "f".repeat(64);
    rewriteSite(w, { candidateId: fake });
    rewriteGeneration(w, { ...w.generation, candidateId: fake });
  }, /The candidate identity is not the staged package's/);
});

// =====================================================================
// R3. The dead-generation exit check: legacy sites keep bare exited; the
//     dead mode carries the recorded process lines — a reused pid whose
//     line differs is a new process (accepted), the recorded line still
//     itself refuses, an unobtainable line refuses, and exited() maps
//     EPERM to false instead of throwing.
// =====================================================================

test("R3a legacy sites keep the bare exited check", async (t) => {
  const alive = livePid(t);
  const dead1 = await deadPid(t);
  const dead2 = await deadPid(t);
  assert.throws(
    () => ownerPilotSite.assertPredecessorsExited({ oldWorker: alive, oldContext: dead1 }),
    /Original Main\/Context exit unconfirmed/,
  );
  assert.doesNotThrow(() =>
    ownerPilotSite.assertPredecessorsExited({ oldWorker: dead1, oldContext: dead2 }),
  );
});

test("R3b the dead mode accepts a reused pid whose command line differs", async (t) => {
  const recycled = livePid(t);
  const dead = await deadPid(t);
  const recorded = originalProcess(recycled).replace(/\S$/, "x");
  assert.notEqual(recorded, originalProcess(recycled), "fixture sanity: a different line");
  assert.doesNotThrow(() =>
    ownerPilotSite.assertPredecessorsExited(
      { oldWorker: recycled, oldContext: dead },
      { mainLine: recorded, contextLine: "" },
    ),
  );
});

test("R3c the dead mode refuses a pid that is still itself, and one with no recorded line", async (t) => {
  const alive = livePid(t);
  const dead = await deadPid(t);
  assert.throws(
    () =>
      ownerPilotSite.assertPredecessorsExited(
        { oldWorker: alive, oldContext: dead },
        { mainLine: originalProcess(alive), contextLine: "" },
      ),
    /Original Main\/Context exit unconfirmed/,
  );
  assert.throws(
    () =>
      ownerPilotSite.assertPredecessorsExited(
        { oldWorker: alive, oldContext: dead },
        { mainLine: "", contextLine: "" },
      ),
    /Original Main\/Context exit unconfirmed/,
  );
});

test("R3d the dead mode refuses when the process line is unobtainable", async (t) => {
  const alive = livePid(t);
  const dead = await deadPid(t);
  assert.throws(
    () =>
      ownerPilotSite.assertPredecessorsExited(
        { oldWorker: alive, oldContext: dead },
        { mainLine: "some recorded line", contextLine: "" },
        { originalProcess: () => { throw Error("ps unavailable"); } },
      ),
    /Original Main\/Context exit unconfirmed/,
  );
});

test("R3e exited() maps EPERM to false instead of throwing", (t) => {
  // Pid 1 (launchd) is not ours to signal: non-root gets EPERM, root gets
  // a live process — both prove "not exited", neither may throw.
  assert.doesNotThrow(() => assert.equal(exited(1), false));
});

// =====================================================================
// R4. The dead host criterion: a host generation change is proven by the
//     runtimeId together with a different host pid OR a different process
//     line on the same pid (pid reuse across incarnations) — never by the
//     pid alone. The site record must carry the predecessor's host process
//     line for that comparison to mean anything.
// =====================================================================

test("R4a a dead predecessor whose host pid was reused accepts", async (t) => {
  // Whole-host restart, the old host pid recycled by an unrelated live
  // process with another command line: the same pid is no longer the
  // predecessor's incarnation. The old criterion refused here.
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const recycled = livePid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context, lock: false });
  rewriteSite(world, { hostPid: recycled, hostProcess: OLD_HOST_LINE });
  rewriteGeneration(world, { ...world.generation, hostPid: recycled });
  rewriteAttempt(world, { pid: worker, hostPid: recycled });
  const before = snapshot(world);
  const host = { hostPid: recycled, runtimeId: "rt-new-host", hostProcess: NEW_HOST_LINE };
  const evidence = deadEvidenceOf(world, { host });
  assert.equal(evidence.mode, "dead");
  assert.equal(evidence.digest, predecessorEvidenceDigest(evidence));
  assertUnwritten(world, before);
});

test("R4b the old incarnation still itself on a new runtime refuses", async (t) => {
  // Same pid, same process line, different runtimeId: the old incarnation
  // genuinely still runs — no host generation change, refused unchanged.
  const worker = await deadPid(t);
  const context = await deadPid(t);
  const recycled = livePid(t);
  const world = handoverWorld(t, { workerPid: worker, contextPid: context, lock: false });
  const line = originalProcess(recycled);
  rewriteSite(world, { hostPid: recycled, hostProcess: line });
  rewriteGeneration(world, { ...world.generation, hostPid: recycled });
  rewriteAttempt(world, { pid: worker, hostPid: recycled });
  const before = snapshot(world);
  assert.throws(
    () =>
      deadEvidenceOf(world, {
        host: { hostPid: recycled, runtimeId: "rt-new-host", hostProcess: NEW_HOST_LINE },
      }),
    /predecessor died on this host/,
  );
  assertUnwritten(world, before);
});

test("R4c a site record without a host process line refuses", async (t) => {
  await refusedDead(t, (w) => {
    rewriteSite(w, { hostProcess: "" });
  }, /carries no predecessor host process line/);
  await refusedDead(t, (w) => {
    rewriteSite(w, { hostProcess: undefined });
  }, /carries no predecessor host process line/);
});
