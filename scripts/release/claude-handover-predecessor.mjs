// Evidence-bound predecessor identity for prepare-after-handover: the already
// handed-over P2 as the successor prepare's predecessor, in two modes. Live:
// the worker.lock holder IS the identity evidence — the host's plugin child
// whose unique Context child names the staged candidate, proven against P2's
// own records (the recorded candidate generation, the switched handover
// receipt) and against Core (the handover in effect, the fixed Claude ledger,
// the physical settlement). Dead: a whole-host restart killed P2 — only a new
// host incarnation is accepted, the old generation's processes must be gone
// (a reused pid with another command line is a new process, reported), the
// plugin registration must be unloaded, no writer may hold the ledgers, a
// residual worker.lock is recorded stale for seal to retire, and the recorded
// generation is validated field by field without re-deriving it from dead
// processes. Both modes return the same evidence object whose canonical
// digest is what `--confirm` must repeat verbatim. Read-only: every refusal
// here is zero-write.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  absent,
  candidateGeneration,
  exited,
  identity,
  loader,
  need,
  originalProcess,
  sha,
  writableHolders,
} from "./owner-pilot-site.mjs";
import { claudeLedgerAt, claudeLedgerName } from "./claude-ledger-retention.mjs";
import {
  assertSwitchedReceiptBindsCandidate,
  claudeHandoverRecord,
} from "./claude-handover-proposal.mjs";
import { pilotSettlement } from "./pilot-settlement.mjs";
import { ownerPilotHandoverInEffect } from "../../src/managed-owner-pilot-handover.mjs";

export const prepareAfterHandoverDomain = "cingcing/prepare-after-handover/v1";

// The stage files the evidence digest pins, in the predecessor stage.
const STAGE_FILES = [
  "site.json",
  "prepared.json",
  "candidate-attempt.json",
  "candidate-writer.json",
  "candidate-complete.json",
  "claude-handover-switched.json",
  "artifacts.json",
  "stopped-backup/handoff.json",
];
const RECORDS = [
  ["candidate-attempt.json", "no candidate attempt record"],
  ["candidate-writer.json", "no candidate writer record"],
  ["candidate-complete.json", "no candidate completion record"],
  ["claude-handover-switched.json", "no switched handover receipt"],
];
const CONTEXT_SUFFIX = "/context-worker.mjs";

// One read per evidence file: the digest's sha and the parsed records come
// from the same bytes, so a stage file swapped between two reads can never
// show one half from the old content and the other from the new. The
// existence refusals stay with the mode's own pre-checks; this refuses only
// the unreachable-through-them remainder (a file vanishing mid-inspect).
const stageReader = (stage) => {
  const cache = {};
  return (name) => {
    if (cache[name] === undefined) {
      const file = join(stage, name);
      need(!absent(file), `The predecessor's stage has no ${name}`);
      cache[name] = readFileSync(file);
    }
    return cache[name];
  };
};

// Canonical JSON: recursively key-sorted, no whitespace — the digest is a
// function of the evidence's values alone, never of key insertion order.
const stable = (value) =>
  Array.isArray(value)
    ? value.map(stable)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])]))
      : value;
const canonicalJson = (value) => JSON.stringify(stable(value));

// The digest over the evidence fields that identity the predecessor: exactly
// these sixteen, never the dead-mode annotations (staleLock, pid_reused) and
// never the digest itself.
export function predecessorEvidenceDigest(evidence) {
  const payload = {
    domain: evidence.domain,
    mode: evidence.mode,
    predecessorStage: evidence.predecessorStage,
    fileSha256: evidence.fileSha256,
    sqliteId: evidence.sqliteId,
    candidateId: evidence.candidateId,
    stateDirId: evidence.stateDirId,
    ownerSqliteId: evidence.ownerSqliteId,
    lockId: evidence.lockId,
    lockIdSource: evidence.lockIdSource,
    predecessor: evidence.predecessor,
    current: evidence.current,
    coreHandover: evidence.coreHandover,
    claudeLedgerGeneration: evidence.claudeLedgerGeneration,
    journalSha256: evidence.journalSha256,
    journalReRecordAfterLoad: evidence.journalReRecordAfterLoad,
  };
  return sha(canonicalJson(payload));
}

const freezeEvidence = (evidence) =>
  Object.freeze({ ...evidence, digest: predecessorEvidenceDigest(evidence) });

function psRows(table) {
  const rows = [];
  for (const line of table.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (row) rows.push({ pid: Number(row[1]), ppid: Number(row[2]), command: row[3] });
  }
  return rows;
}

const livePsTable = () =>
  execFileSync("/bin/ps", ["-ww", "-e", "-o", "pid=,ppid=,command="], {
    encoding: "utf8",
    maxBuffer: 16777216,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });

// A file manifest of everything under a folder (relative name → sha256).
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

// The journal of credential write intents at the state directory: refused on
// any writing intent (a release gate may never pass with a write in flight),
// counting the unreconciled ones (the terminal phase the offline settlement
// tool records — load must re-record those keys, replacement begins at
// epoch+1), with the file's sha256 for the evidence.
export function journalReport(stateDir) {
  const path = join(stateDir, "credential-intents.json");
  if (absent(path))
    return { total: 0, writing: 0, unreconciled: 0, reRecordAfterLoad: false, sha256: null };
  let journal;
  const bytes = readFileSync(path);
  try {
    journal = JSON.parse(bytes);
  } catch {
    throw Error("Malformed credential journal");
  }
  const keys = journal?.keys;
  if (
    journal?.version !== 1 ||
    !keys ||
    Array.isArray(keys) ||
    !Object.values(keys).every(
      (key) => key && ["acknowledged", "unreconciled", "writing"].includes(key.phase),
    )
  )
    throw Error("Malformed credential journal");
  const phases = Object.values(keys).map((key) => key.phase);
  const writing = phases.filter((phase) => phase === "writing").length;
  const unreconciled = phases.filter((phase) => phase === "unreconciled").length;
  if (writing)
    throw Error("Unresolved credential journal; a writing intent remains outstanding");
  return {
    total: phases.length,
    writing,
    unreconciled,
    reRecordAfterLoad: unreconciled > 0,
    sha256: sha(bytes),
  };
}

// The Core tail shared by both modes: the switched receipt's entry is the
// handover Core holds in effect, the Claude ledger is the file Core fixed,
// and the physical settlement of the pilot is current in Core.
function coreHandoverEvidence(stateDir, state, entry) {
  need(entry && entry.projectId !== undefined, "The switched receipt carries no handover entry");
  const inEffect = ownerPilotHandoverInEffect(state, entry.projectId);
  need(
    inEffect &&
      inEffect.decidedAt === entry.decidedAt &&
      inEffect.notBefore === entry.notBefore &&
      inEffect.anchorDigest === entry.anchorDigest &&
      inEffect.activationsDigest === entry.activationsDigest,
    "Core holds no handover matching the switched receipt",
  );
  need(claudeLedgerAt({ stateDir, core: state }), "Claude ledger is not the file Core fixed");
  need(
    pilotSettlement({
      ledgerFile: join(stateDir, "conversations.sqlite"),
      state,
      projectId: entry.projectId,
    }).settled === true,
    "The pilot settlement is not current in Core",
  );
  return { coreHandover: entry, claudeLedgerGeneration: state.claudeLedger.generation };
}

/**
 * The successor P3's handover record, re-derived from the CURRENT Core instead
 * of copied from the predecessor's site record: the P2 site record is the
 * pre-switch shape (no inEffect — the start gate needs the in-effect entry) and
 * comparison material only. Requires the handover to be in effect in Core now,
 * the physical settlement of this state directory and ledger, and the old
 * record to still describe the same Core and the same settlement — any drift
 * refuses (zero-write) rather than silently carrying a stale handover.
 */
export function rederiveSuccessorHandover({ stateDir, state, projectId, oldHandover }) {
  const live = ownerPilotHandoverInEffect(state, projectId);
  need(
    live,
    "The current Core holds no handover in effect for this project (handover_not_in_effect)",
  );
  const settlement = pilotSettlement({
    ledgerFile: join(stateDir, "conversations.sqlite"),
    state,
    projectId,
  });
  const handover = claudeHandoverRecord({
    state,
    projectId,
    settlement,
    inEffect: { decidedAt: live.decidedAt, notBefore: live.notBefore },
  });
  need(
    oldHandover &&
      oldHandover.projectId === handover.projectId &&
      oldHandover.anchorDigest === handover.anchorDigest &&
      oldHandover.activationsDigest === handover.activationsDigest,
    "The predecessor handover no longer describes the current Core state",
  );
  need(
    oldHandover.settlement &&
      oldHandover.settlement.schema === handover.settlement.schema &&
      oldHandover.settlement.ledgerFileId === handover.settlement.ledgerFileId &&
      oldHandover.settlement.enrollmentId === handover.settlement.enrollmentId &&
      oldHandover.settlement.lifecycle === handover.settlement.lifecycle &&
      oldHandover.settlement.anchorDigest === handover.settlement.anchorDigest &&
      oldHandover.settlement.activationsDigest ===
        handover.settlement.activationsDigest,
    "The predecessor handover settlement is not this ledger's",
  );
  return handover;
}

/**
 * The live predecessor: the running handed-over P2. The worker.lock holder
 * must be alive and the host's plugin child; its unique Context child must
 * run inside a staged `candidate` package of the predecessor stage; every
 * recorded generation piece must still be this writer's; Core must still
 * hold the handover, the fixed ledger and the settlement.
 */
export function liveHandoverPredecessor({
  stateDir,
  state,
  host,
  ps,
  candidateGeneration: deriveGeneration = candidateGeneration,
}) {
  const lockPath = join(stateDir, "worker.lock");
  need(!absent(lockPath), "No worker.lock names a live predecessor writer");
  const pid = Number(readFileSync(lockPath, "utf8").trim());
  need(Number.isSafeInteger(pid) && pid > 1, "No worker.lock names a live predecessor writer");
  need(!exited(pid), "The worker.lock holder is not alive");
  const rows = psRows(ps ?? livePsTable());
  const writer = rows.find((row) => row.pid === pid);
  need(
    writer && writer.ppid === host.hostPid && writer.command.endsWith(" " + loader),
    "The live writer is not the host's plugin child",
  );
  const children = rows.filter(
    (row) => row.ppid === pid && row.command.endsWith(CONTEXT_SUFFIX),
  );
  need(children.length === 1, "Cannot identify a unique live Context child");
  const candidateRoot = dirname(children[0].command.split(" ").at(-1));
  need(basename(candidateRoot) === "candidate", "Live writer is not a staged candidate package");
  const stage = dirname(candidateRoot);
  const contextPid = children[0].pid;

  need(!absent(join(stage, "site.json")), "The live predecessor's stage has no site record");
  const site = JSON.parse(readFileSync(join(stage, "site.json"), "utf8"));
  need(site.managedClaudeHandover, "Predecessor carries no Claude handover");
  need(
    !absent(join(stage, "artifacts.json")),
    "The live predecessor's stage has no inventory receipt",
  );
  need(
    !absent(join(stage, "stopped-backup", "handoff.json")),
    "The live predecessor's stage has no stop backup",
  );
  for (const [file, what] of RECORDS)
    need(!absent(join(stage, file)), `The live predecessor's stage has ${what}`);
  need(
    !absent(join(stage, "prepared.json")),
    "The live predecessor's stage has no prepared record",
  );
  need(
    site.hostPid === host.hostPid &&
      site.runtimeId === host.runtimeId &&
      site.hostProcess === host.hostProcess,
    "The predecessor site record is not the current host",
  );
  const bytes = stageReader(stage);
  const attempt = JSON.parse(bytes("candidate-attempt.json"));
  const writerRecord = JSON.parse(bytes("candidate-writer.json"));
  const complete = JSON.parse(bytes("candidate-complete.json"));
  const switched = JSON.parse(bytes("claude-handover-switched.json"));
  need(
    attempt.pid === pid && attempt.hostPid === site.hostPid,
    "The attempt record is not this writer",
  );
  need(
    writerRecord.pid === pid &&
      writerRecord.contextPid === contextPid &&
      writerRecord.stage === stage,
    "The writer record is not this writer",
  );
  const generation = deriveGeneration(site, pid, contextPid);
  need(
    isDeepStrictEqual(generation, complete.generation),
    "The recorded candidate generation is not this live writer",
  );
  const core = coreHandoverEvidence(stateDir, state, switched.entry);
  // The switched receipt binds this candidate start, this stage, this
  // runtime, this ledger and this ledger's current settlement — the receipt
  // of another start (same runtime, another attempt) or a stale settlement
  // is not current.
  assertSwitchedReceiptBindsCandidate({
    switched,
    complete,
    stage,
    site,
    settlement: pilotSettlement({
      ledgerFile: join(stateDir, "conversations.sqlite"),
      state,
      projectId: switched.entry.projectId,
    }),
  });
  const report = journalReport(stateDir);
  const fileSha256 = {};
  for (const name of STAGE_FILES) fileSha256[name] = sha(bytes(name));
  return freezeEvidence({
    domain: prepareAfterHandoverDomain,
    mode: "live",
    predecessorStage: stage,
    fileSha256,
    sqliteId: site.sqliteId,
    candidateId: site.candidateId,
    stateDirId: site.stateDirId,
    ownerSqliteId: generation.ownerSqliteId,
    lockId: identity(lockPath),
    lockIdSource: "file",
    predecessor: {
      hostPid: site.hostPid,
      runtimeId: site.runtimeId,
      hostProcess: site.hostProcess,
      pid,
      contextPid,
    },
    current: { hostPid: host.hostPid, runtimeId: host.runtimeId, hostProcess: host.hostProcess },
    coreHandover: core.coreHandover,
    claudeLedgerGeneration: core.claudeLedgerGeneration,
    journalSha256: report.sha256,
    journalReRecordAfterLoad: report.reRecordAfterLoad,
  });
}

/**
 * The dead predecessor: a whole-host restart killed the handed-over P2. The
 * failed stage's own site record must name another host incarnation than the
 * one in hand (the same hostPid or the same runtimeId means P2 never died
 * here), the old host process must not still be itself, the recorded writer
 * and Context processes must be gone (a live pid whose command line differs
 * from the recorded one is a new process: accepted and reported as
 * pid_reused; a live pid with no recorded line cannot prove it is new), the
 * plugin registration must be unloaded, no writer may hold a ledger, and a
 * residual worker.lock of the dead writer is recorded stale for seal to
 * retire into the new stage. The recorded generation is validated field by
 * field — never re-derived from dead processes.
 */
export function deadHandoverPredecessor({ failedStage, stateDir, state, host, pluginList }) {
  need(
    !absent(join(failedStage, "site.json")),
    "The failed predecessor's stage has no site record",
  );
  const site = JSON.parse(readFileSync(join(failedStage, "site.json"), "utf8"));
  const stage = realpathSync.native(failedStage);
  need(stage === site.stage, "The failed stage is not its site record's stage");
  need(site.managedClaudeHandover, "Predecessor carries no Claude handover");
  need(
    typeof site.hostProcess === "string" && site.hostProcess.length > 0,
    "The failed site record carries no predecessor host process line",
  );
  // The pid-reuse comparison: on a matching pid the CURRENT process line
  // decides — a live process with another line is a reused pid (a new
  // incarnation, proceed). Anything unprovable — the recorded line still
  // itself, or no line obtainable at all (the pid is gone, or ps cannot see
  // it) — is not proof of a new incarnation and refuses. The still-running
  // check below judges liveness of the recorded incarnation separately.
  let hostLine;
  if (!exited(site.hostPid)) {
    try {
      hostLine = originalProcess(site.hostPid);
    } catch {
      hostLine = undefined;
    }
  }
  need(
    site.runtimeId !== host.runtimeId &&
      (site.hostPid !== host.hostPid ||
        (hostLine !== undefined && hostLine !== site.hostProcess)),
    "predecessor died on this host (predecessor_died_on_current_host): the site record still names host " +
      site.hostPid +
      " / runtime " +
      site.runtimeId +
      ", which is the host in hand",
  );
  need(
    exited(site.hostPid) || originalProcess(site.hostPid) !== site.hostProcess,
    "The predecessor's host incarnation is still running",
  );
  need(
    !absent(join(stage, "artifacts.json")),
    "The failed predecessor's stage has no inventory receipt",
  );
  need(
    !absent(join(stage, "stopped-backup", "handoff.json")),
    "The failed predecessor's stage has no stop backup",
  );
  for (const [file, what] of RECORDS)
    need(!absent(join(stage, file)), `The failed predecessor's stage has ${what}`);
  need(
    !absent(join(stage, "prepared.json")),
    "The failed predecessor's stage has no prepared record",
  );
  const bytes = stageReader(stage);
  const attempt = JSON.parse(bytes("candidate-attempt.json"));
  const writerRecord = JSON.parse(bytes("candidate-writer.json"));
  const complete = JSON.parse(bytes("candidate-complete.json"));
  const switched = JSON.parse(bytes("claude-handover-switched.json"));
  // An empty recorded line is not a line: the trio-exit check would misread
  // a live pid against it as a reused pid instead of refusing the unprovable
  // case. (An ABSENT line is the trio's own undefined case — still refused
  // there as "still alive / unprovable".)
  need(writerRecord.mainProcess !== "", "The recorded writer process line is empty");
  need(writerRecord.contextProcess !== "", "The recorded Context process line is empty");

  // The recorded processes must be gone. A pid that is alive with the
  // recorded command line is the old generation; alive with no recorded
  // line is unprovable; alive with another line is a reused pid — a new
  // process, accepted and reported.
  const reused = [];
  const trioDead = (recordedPid, recordedLine, stillMessage) => {
    if (exited(recordedPid)) return;
    if (recordedLine === undefined || originalProcess(recordedPid) === recordedLine)
      need(false, stillMessage);
    reused.push(recordedPid);
  };
  trioDead(
    writerRecord.pid,
    writerRecord.mainProcess,
    "The predecessor writer process is still alive",
  );
  trioDead(
    writerRecord.contextPid,
    writerRecord.contextProcess,
    "The predecessor Context process is still alive",
  );
  need(
    attempt.pid === writerRecord.pid && attempt.hostPid === site.hostPid,
    "The attempt record is not this writer",
  );
  // The switched receipt binds this candidate start, stage, runtime, ledger
  // and settlement; the writer record and the candidate identity bind too —
  // in dead mode nothing may be re-derived from a live process, so every
  // identity is the one the records recorded.
  assertSwitchedReceiptBindsCandidate({
    switched,
    complete,
    stage,
    site,
    dead: true,
    writerRecord,
    settlement: pilotSettlement({
      ledgerFile: join(stateDir, "conversations.sqlite"),
      state,
      projectId: switched.entry.projectId,
    }),
  });

  // The residual writer interlock: recorded stale for seal to retire, never
  // deleted here; a lock naming another writer is not this failure's lock.
  const lockPath = join(stateDir, "worker.lock");
  let staleLock = null;
  let lockId;
  let lockIdSource;
  if (absent(lockPath)) {
    lockId = complete.generation.lockId;
    lockIdSource = "recorded";
  } else {
    const lockPid = Number(readFileSync(lockPath, "utf8").trim());
    need(
      Number.isSafeInteger(lockPid) && lockPid === writerRecord.pid,
      "The residual worker.lock is not the predecessor writer's",
    );
    staleLock = { pid: writerRecord.pid, willBeRetiredAt: "seal" };
    lockId = identity(lockPath);
    lockIdSource = "file";
    // The file on disk must be the lock the candidate start recorded the
    // identity of — same bytes under a different inode (a swapped-in copy)
    // is not that lock.
    need(
      lockId === complete.generation.lockId,
      "The residual worker.lock is not the candidate start's recorded lock",
    );
  }

  // The recorded generation, field by field against the site and writer
  // records and the current file hashes — never re-derived from dead
  // processes.
  const generation = complete.generation;
  need(generation && typeof generation === "object", "The recorded candidate generation is missing");
  need(
    generation.stage === stage &&
      generation.runtimeId === site.runtimeId &&
      generation.hostPid === site.hostPid,
    "The recorded generation is not this stage's",
  );
  need(generation.pid === writerRecord.pid, "The recorded generation is not the writer's process");
  need(
    generation.contextPid === writerRecord.contextPid,
    "The recorded generation is not the writer's Context process",
  );
  need(generation.sqliteId === site.sqliteId, "The recorded generation is not this ledger's");
  need(
    generation.candidateId === site.candidateId,
    "The recorded generation is not this candidate package's",
  );
  need(
    generation.stateDirId === site.stateDirId,
    "The recorded generation is not this state directory's",
  );
  need(
    sha(bytes("candidate-writer.json")) === generation.writerHash,
    "The recorded writer record changed",
  );
  need(
    sha(bytes("candidate-attempt.json")) === generation.attemptHash,
    "The recorded attempt record changed",
  );
  need(
    sha(bytes(join("stopped-backup", "handoff.json"))) === generation.sealHash,
    "The recorded stop backup changed",
  );
  need(
    sha(bytes("artifacts.json")) === complete.artifactsSha256,
    "The predecessor inventory receipt changed",
  );
  need(
    isDeepStrictEqual(
      JSON.parse(bytes("artifacts.json")).candidate,
      manifest(join(stage, "candidate")),
    ),
    "The predecessor package drifted from its release manifest",
  );

  // No writer may hold a ledger of the stopped site: the pilot ledger, the
  // owner ledger beside it, and the Claude ledger the handover created.
  for (const name of ["conversations.sqlite", "conversations.sqlite.owner.sqlite", claudeLedgerName]) {
    const file = join(stateDir, name);
    if (!absent(file)) need(!writableHolders(file).length, "A writer still holds the pilot ledger");
  }
  need(
    !pluginList?.some((p) => p.pluginKey === "local.cingcing"),
    "predecessor registration still present (predecessor_registration_present): unload the failed candidate's plugin dev registration first",
  );

  const core = coreHandoverEvidence(stateDir, state, switched.entry);
  const report = journalReport(stateDir);
  const fileSha256 = {};
  for (const name of STAGE_FILES) fileSha256[name] = sha(bytes(name));
  return freezeEvidence({
    domain: prepareAfterHandoverDomain,
    mode: "dead",
    predecessorStage: stage,
    fileSha256,
    sqliteId: site.sqliteId,
    candidateId: site.candidateId,
    stateDirId: site.stateDirId,
    ownerSqliteId: generation.ownerSqliteId,
    lockId,
    lockIdSource,
    staleLock,
    ...(reused.length ? { pid_reused: reused } : {}),
    predecessor: {
      hostPid: site.hostPid,
      runtimeId: site.runtimeId,
      hostProcess: site.hostProcess,
      pid: writerRecord.pid,
      contextPid: writerRecord.contextPid,
    },
    current: { hostPid: host.hostPid, runtimeId: host.runtimeId, hostProcess: host.hostProcess },
    coreHandover: core.coreHandover,
    claudeLedgerGeneration: core.claudeLedgerGeneration,
    journalSha256: report.sha256,
    journalReRecordAfterLoad: report.reRecordAfterLoad,
  });
}
