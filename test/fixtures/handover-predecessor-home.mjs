// The synthetic handed-over-P2 home shared by the prepare-after-handover
// suites: a real settled v6 ledger with Core's handover record and a real
// fixed Claude ledger, the P2 stage as seal and record-candidate and the
// switch left it, and a REAL writer pair — the worker's command line ends
// with the installed loader path (the shape the evidence module and
// candidateGeneration require) and its unique Context child runs the
// candidate's own context-worker.mjs while holding both ledgers open.
// The site's managedClaudeHandover is the PRODUCTION shape: derived by the
// real claudeHandoverProposal on the pre-switch Core, so it carries no
// inEffect — exactly what a cutover-day P2 site record carries (the
// handwritten inEffect fixtures hid the C1 defect this suite exists to
// catch). The host CLI is the caller's shim; nothing real is started.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  ConversationStore,
  DatabaseSync,
  authorizationMessage,
  captureWriterContext,
  chainHistory,
  coreState,
  identities,
  join,
  killWriterPair,
  ledgerDigest,
  mkdtempSync,
  realpathSync,
  reconcileRetiredOwnerTail,
  rmSync as rmTree,
  seedChain,
  sha,
  writerPair,
} from "./retired-tail-close-helpers.mjs";
import { ownerPilotSettlementSite } from "../../scripts/release/owner-pilot-settlement-site.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../../scripts/release/pilot-settlement.mjs";
import {
  identity,
  loader,
  originalProcess,
  writableHolders,
} from "../../scripts/release/owner-pilot-site.mjs";
import { candidateGeneration } from "../../scripts/release/owner-pilot-site.mjs";
import { claudeHandoverProposal } from "../../scripts/release/claude-handover-proposal.mjs";
import { handoverDigest, projectActivations } from "../../src/managed-owner-pilot-handover.mjs";

export const SHIM_STATE_NAME = ".orca-rehearsal-shim-state.json";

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

export function handoverHome(t, { withHandover = true } = {}) {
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
  // The predecessor's own handover record, in the production shape: derived
  // by the real claudeHandoverProposal on the pre-switch Core (before the
  // decision above), so it carries NO inEffect.
  const preSwitch = JSON.parse(JSON.stringify(state));
  delete preSwitch.ownerPilotClaudeHandover;
  preSwitch.projects[0] = { ...preSwitch.projects[0], workspacePath: home };
  const proposalFile = join(home, "claude-proposal.json");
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
  const derivedHandover = withHandover
    ? claudeHandoverProposal({
        file: proposalFile,
        state: preSwitch,
        projectId: id.project,
        settlement: pilotSettlement({ ledgerFile, state: preSwitch, projectId: id.project }),
      }).handover
    : null;
  assert.ok(
    !withHandover || !Object.hasOwn(derivedHandover, "inEffect"),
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
  // The real manifest bytes: prepare :714-719 demands byte-identity with the
  // build's copy of this file.
  writeFileSync(
    join(candidate, "orca-plugin.json"),
    readFileSync(fileURLToPath(new URL("../..", import.meta.url)) + "/orca-plugin.json"),
  );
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
      // Its own process group: the pair is a kernel-tracked set the teardown
      // owns (writerPair below verifies the group and refuses otherwise).
      detached: true,
    },
  );
  // The Context child's identity is captured into `pair` at fixture time,
  // not read back at teardown: the pidfile lives in the temp HOME whose rm
  // hook is registered FIRST (node:test runs t.after hooks in registration
  // order), so by the time the kill hook runs the pidfile is already deleted.
  // killWriterPair kills the leader through its handle, the Context child only
  // while it still carries the captured identity, and waits until both are reaped.
  const pair = writerPair(worker, join(candidate, "context-worker.mjs"));
  t.after(() => killWriterPair(pair));
  for (let i = 0; i < 200 && !existsSync(pidfile); i++)
    spawnSync("/bin/sleep", ["0.02"]);
  if (!existsSync(pidfile)) throw new Error("the synthetic Context child never started");
  captureWriterContext(pair, Number(readFileSync(pidfile, "utf8")));
  const contextPid = pair.contextPid;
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
  // The receipt shape the stage's switch action writes (sqliteId and the
  // ledger's settlement facts included) — the predecessor binding in both
  // modes reads exactly these. decided:true is the provenance flag of the
  // decided entry (no reissued key) — the shape the cutover switch wrote.
  writeFileSync(join(stage, "claude-handover-switched.json"), JSON.stringify({
    stage,
    runtimeId,
    sqliteId,
    generation,
    entry: { projectId: id.project, decidedAt, notBefore, anchorDigest, activationsDigest },
    settlement: pilotSettlement({ ledgerFile, state, projectId: id.project }).facts,
    decided: true,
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
    ...(withHandover && { managedClaudeHandover: derivedHandover }),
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
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    encoding: "utf8",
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
  return { home, stateDir, stage, workerPid: worker.pid, contextPid, id, digestBefore: ledgerDigest(ledgerFile), derivedHandover };
}
