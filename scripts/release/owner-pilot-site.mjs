// Local deployment checks shared by the publisher and the two generated entries.
// No ORCA_* environment selector, operator DTO or secrets value is accepted.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
export const loader =
  "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js";
export const cli = "/Applications/Orca.app/Contents/Resources/bin/orca";
export const hostArchive = "/Applications/Orca.app/Contents/Resources/app.asar";
export const reviewedHostHash =
  "0a779c1cb7dbd17fd231f84b575521dd4b56edd3fb24f9494967534ab7a35a9d";
// Orca 1.4.281 host generation of the ordinary r13-diagnostics-280 line
// (2026-11-29 restart/upgrade; the 1.4.280 generation d3176585… is retired
// and refused on this path).
export const ordinary281HostHash =
  "dd75b675e6f360d87d87f3ffcc9732b85e01bd85305f114581fbd2eab79d4a77";
export const sha = (value) => createHash("sha256").update(value).digest("hex");
export function need(value, message) {
  if (!value) throw Error(message);
}
export function identity(path, directory = false) {
  const s = lstatSync(path, { bigint: true });
  need(
    (directory ? s.isDirectory() : s.isFile()) &&
      s.uid === BigInt(process.getuid()) &&
      realpathSync.native(path) === path,
    "Release path identity unavailable",
  );
  return [s.dev, s.ino, s.birthtimeNs].join("/");
}
export function originalProcess(pid) {
  need(
    Number.isSafeInteger(pid) && pid > 1,
    "Invalid publisher process identity",
  );
  return execFileSync(
    "/bin/ps",
    ["-ww", "-p", String(pid), "-o", "ppid=,lstart=,command="],
    { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } },
  ).trim();
}
export function exited(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return true;
    // EPERM proves the process exists but is not ours to signal: it has not
    // exited. Refusing is the caller's job; crashing here is not.
    if (error.code === "EPERM") return false;
    throw error;
  }
  return false;
}
export const absent = (path) => !lstatSync(path, { throwIfNoEntry: false });
// The original folder may be absent, or reduced to an inert CLI bridge
// in a new directory. An existing owner can still invoke the same cli.mjs.
export function retiredPluginRoot(path, archive, directoryId, cliHash) {
  need(
    identity(archive, true) === directoryId,
    "Wrong archived plugin directory",
  );
  if (absent(path)) return;
  need(
    identity(path, true) !== directoryId &&
      absent(join(path, "orca-plugin.json")) &&
      absent(join(path, "main.mjs")) &&
      sha(readFileSync(join(path, "cli.mjs"))) === cliHash,
    "Original approved path can still be a plugin",
  );
}
export function writerExclusion(stateDir) {
  const path = join(stateDir, "worker.lock");
  const fd = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  writeFileSync(fd, String(process.pid));
  const check = () => {
    const a = fstatSync(fd),
      b = lstatSync(path);
    need(
      a.isFile() &&
        b.isFile() &&
        a.dev === b.dev &&
        a.ino === b.ino &&
        b.nlink === 1 &&
        readFileSync(path, "utf8") === String(process.pid),
      "Legacy writer interlock lost",
    );
  };
  return {
    check,
    release() {
      check();
      unlinkSync(path);
      closeSync(fd);
    },
  };
}
export function auditBalances(profile) {
  const balance = new Map();
  let attempts = 0,
    ok = 0,
    errors = 0;
  for (const name of ["audit.log.1", "audit.log"]) {
    const path = join(profile, "plugins-data", name);
    if (absent(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
      const r = JSON.parse(line);
      if (
        r.actor !== "plugin:local.cingcing" ||
        !["secrets.set", "secrets.delete"].includes(r.method)
      )
        continue;
      const key = r.method + " " + r.summary;
      if (r.outcome === "attempt") {
        attempts++;
        balance.set(key, (balance.get(key) ?? 0) + 1);
      } else if (["ok", "error"].includes(r.outcome)) {
        need(
          (balance.get(key) ?? 0) > 0,
          "Uncorrelated credential audit outcome",
        );
        if (r.outcome === "ok") ok++;
        else errors++;
        balance.set(key, balance.get(key) - 1);
      } else throw Error("Unknown credential audit disposition");
    }
  }
  need(
    attempts > 0 && [...balance.values()].every((v) => v === 0),
    "Credential writes require reconciliation",
  );
  return { attempts, ok, errors };
}
export function assertRetired(spec) {
  retiredPluginRoot(
    spec.oldRoot,
    spec.retiredRoot,
    spec.oldRootId,
    spec.cliHash,
  );
  need(
    identity(spec.stateDir, true) === spec.stateDirId &&
      identity(join(spec.stateDir, "conversations.sqlite")) === spec.sqliteId,
    "Original Core/Context directory changed",
  );
}
export function assertAtomicPortOwner(ports, requiredPid) {
  need(Array.isArray(ports) && ports.length > 0, "Missing R5 owner ports");
  for (const port of ports) {
    need(Number.isInteger(port) && port >= 49152 && port <= 65535, "Invalid R5 owner port");
    let result;
    try {
      result = execFileSync("/usr/sbin/lsof", ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-Fpn"], {
        encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch (error) {
      if (error.status !== 1 || String(error.stdout ?? "").trim() || String(error.stderr ?? "").trim())
        throw Error("Cannot verify R5 owner listener");
      result = "";
    }
    const rows = result.split("\n");
    if (requiredPid)
      need((Array.isArray(requiredPid) ? requiredPid : [requiredPid]).some(pid=>rows.filter(r => r.startsWith("p")).join() === "p" + pid) &&
        rows.includes("n127.0.0.1:" + port), "R5 atomic owner listener changed");
    else need(!result, "Atomic owner listener still occupied");
  }
}
export function assertAtomicHandoff(spec) {
  const prior = spec.atomicPredecessor;
  const writer = JSON.parse(readFileSync(join(prior.stage, "candidate-writer.json")));
  const attempt = JSON.parse(readFileSync(join(prior.stage, "candidate-attempt.json")));
  need(writer.stage === prior.stage && writer.pid === spec.oldWorker &&
    writer.contextPid === spec.oldContext && writer.sqliteId === spec.sqliteId &&
    attempt.pid === writer.pid && attempt.hostPid === spec.hostPid, "R5 writer handoff changed");
  const receipt = assertBackup(spec.stateDir, join(prior.stage, "postpilot-backup"), 6);
  need(receipt.stage === prior.stage && receipt.runtimeId === spec.runtimeId &&
    receipt.attempted === true && receipt.schema === 6 &&
    absent(join(prior.stage, "fallback-established.json")), "R5 handoff no longer current");
}
export function assertPredecessorsExited(
  spec,
  dead = {},
  { originalProcess: lineOf = originalProcess } = {},
) {
  // Legacy sites prove exit by pid alone. The dead-handover mode carries the
  // recorded process lines: a pid that is alive with another command line is
  // a reused pid — a new process, accepted; alive with no recorded line, or
  // with the recorded line still itself, or with a line that cannot be
  // obtained at all, cannot prove the old generation is gone and refuses.
  const gone = (pid, recordedLine) => {
    if (exited(pid)) return;
    if (!recordedLine) need(false, "Original Main/Context exit unconfirmed");
    let line;
    try {
      line = lineOf(pid);
    } catch {
      need(false, "Original Main/Context exit unconfirmed");
    }
    need(line !== recordedLine, "Original Main/Context exit unconfirmed");
  };
  gone(spec.oldWorker, dead.mainLine);
  gone(spec.oldContext, dead.contextLine);
  if (spec.atomicPredecessor) assertAtomicPortOwner(spec.atomicPredecessor.ports);
  if (spec.recoveredR8) assertAtomicPortOwner([spec.recoveredR8.port]);
}
export function assertHost(spec) {
  // Electron virtualizes app.asar as a directory. Hash its physical bytes.
  const fs = process.versions.electron
    ? createRequire(import.meta.url)("original-fs")
    : { readFileSync };
  need(
    originalProcess(spec.hostPid) === spec.hostProcess &&
      sha(fs.readFileSync(hostArchive)) === (spec.ordinaryR13 || spec.ownerPilotSettledCandidate || spec.ownerPilotHandoverPredecessor ? ordinary281HostHash : spec.recoveredR8 || spec.independentR9Operation || spec.independentR10Operation ? "a151f9da7aa65b0cce434e2bf605c9b3fedfed677aceca039fc40a912d616a44" : reviewedHostHash) &&
      sha(readFileSync(loader)) === spec.loaderHash,
    "Orca host/build changed since staging",
  );
}
export function hostQuery(spec, args) {
  let stdout;
  try {
    stdout = execFileSync(cli, [...args, "--environment", "local", "--json"], {
      cwd: dirname(spec.stateDir),
      timeout: 15000,
      maxBuffer: 4194304,
      env: {
        HOME: spec.home,
        ORCA_USER_DATA_PATH: spec.hostProfile,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        LANG: "en_US.UTF-8",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    // A nonzero child exit used to surface as a bare execFileSync throw whose
    // first line carried no refusal code. Parse the receipt out of the child's
    // stdout: raise the code and exit status in the first line, keep the
    // receipt verbatim in the message (no forensic loss), and the original
    // error as cause. What counts as a receipt here is any non-null JSON
    // object — arrays and {} included (typeof "object") — so those wrap with
    // requestCode ?? error?.code, falling back to "unknown"; null, numbers,
    // JSON strings and unparseable stdout are not ours to interpret and
    // rethrow untouched (the receipt test pins both paths).
    const raw = String(error.stdout ?? "");
    let receipt;
    try {
      receipt = JSON.parse(raw);
    } catch {}
    if (receipt && typeof receipt === "object")
      throw Error(
        "Original host receipt unavailable: " +
          (receipt.requestCode ?? receipt.error?.code ?? "unknown") +
          " (exit " +
          error.status +
          ")\n" +
          raw,
        { cause: error },
      );
    throw error;
  }
  const data = JSON.parse(stdout);
  need(data.ok === true,
    "Original host receipt unavailable" + (data.requestCode ? ": " + data.requestCode : ""));
  return data.result;
}
export function writableHolders(file) {
  let output;
  try {
    output = execFileSync("/usr/sbin/lsof", ["-nP", "-Fpa", file], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (
      error.status === 1 &&
      !String(error.stdout ?? "").trim() &&
      !String(error.stderr ?? "").trim()
    )
      return [];
    throw Error("Cannot account for SQLite open files");
  }
  const result = new Set();
  let pid;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line === "au" || line === "aw") result.add(pid);
  }
  return [...result];
}
// The read-only half of the host-quiescence check: everything that only
// observes the host, the retired roots and the ledger writers — no write of
// any kind. Callers that must gate a write behind it (the dead-mode seal's
// residual-lock recovery) run this first so a refusal can never leave the
// write already done, then call checkQuiescentHost for the lock verdict.
export function assertQuiescentHostReadonly(spec, checkLedgerWriters = true) {
  assertHost(spec);
  const status = hostQuery(spec, ["status"]);
  need(
    status.app.pid === spec.hostPid &&
      status.runtime.runtimeId === spec.runtimeId,
    "Wrong runtime/profile",
  );
  const { plugins } = hostQuery(spec, ["plugin", "list"]);
  need(
    !plugins.some((p) => p.pluginKey === "local.cingcing"),
    "Old plugin root is still registered",
  );
  const pred = spec.ownerPilotHandoverPredecessor;
  assertPredecessorsExited(
    spec,
    pred?.mode === "dead"
      ? { mainLine: pred.generation?.main, contextLine: pred.generation?.context }
      : {},
  );
  assertRetired(spec);
  if (checkLedgerWriters)
    for (const name of [
      "conversations.sqlite",
      "conversations.sqlite.owner.sqlite",
    ])
      need(
        !writableHolders(join(spec.stateDir, name)).length,
        "A previous SQLite writer is still open",
      );
}
export function checkQuiescentHost(spec, interlock) {
  assertQuiescentHostReadonly(spec, !interlock);
  if (interlock) interlock.check();
  else
    need(
      absent(join(spec.stateDir, "worker.lock")),
      "Legacy writer lock still present",
    );
}
export function assertBackup(stateDir, backup, initialSchema) {
  const record = JSON.parse(readFileSync(join(backup, "handoff.json"), "utf8"));
  for (const name of ["state.json", "conversations.sqlite", ...(initialSchema === 6 ? ["credential-intents.json"] : [])]) {
    const actual = sha(readFileSync(join(backup, name)));
    need(
      record.files?.[name] === actual &&
        sha(readFileSync(join(stateDir, name))) === actual,
      "Handoff backup no longer matches the stopped-state originals",
    );
  }
  return record;
}
// Single implementation shared by every release gate (prepare/verify/seal/
// close/seal-rollback in stage-owner-pilot.mjs and the formal fallback
// entry). A "writing" intent anywhere refuses: an in-flight host write may
// still be pending (a plugin exit cancels response delivery, not the pending
// host effect), so no release gate may pass. A reviewed "unreconciled" entry
// passes: it is the terminal phase recorded by the offline settlement tool
// after a whole-host restart and quiescence proof — no write is in flight by
// construction, transport reads of that key refuse, and the replacement
// record begins at epoch+1.
export function assertSettledJournal(dir) {
  const path = join(dir, "credential-intents.json");
  if (absent(path)) return;
  const journal = JSON.parse(readFileSync(path));
  need(
    journal.version === 1 &&
      journal.keys &&
      !Array.isArray(journal.keys) &&
      Object.values(journal.keys).every(
        (key) => key.phase === "acknowledged" || key.phase === "unreconciled",
      ),
    "Unresolved credential journal; a writing intent remains outstanding",
  );
}

export function connectedProjects(state) {
  return state.projects.filter(p => p.status === "active" && p.connectionStatus === "connected").map(p => p.id);
}

export function assertReleaseConnections(state, site, connectedBeforeStop = []) {
  // The ordinary r13-diagnostics-280 generation keeps the full active roster
  // and the target project protected, and verifies per id the union of what
  // was already connected at prepare and before the stop; unprotected offline
  // peers are listed by the caller instead of blocking the release.
  if (!site.recoveredR8 && !site.ordinaryR13 && !site.ownerPilotSettledCandidate && !["r7","r8","r9","r10","r11-selection"].includes(site.atomicPredecessor?.release)) return assertPilotConnections(state, site.activeProjects);
  need(Array.isArray(site.connectedAtPrepare) && site.activeProjects?.includes(site.projectId),
    "Missing R7 connection baseline");
  checkProjectRecovery(state, site.activeProjects,
    [site.projectId, ...site.connectedAtPrepare, ...connectedBeforeStop]);
}
export function unprotectedOfflineIds(state, site, connectedBeforeStop = []) {
  const protectedIds = new Set([site.projectId, ...site.connectedAtPrepare, ...connectedBeforeStop]);
  return state.projects
    .filter((p) => p.status === "active" && p.connectionStatus !== "connected" && !protectedIds.has(p.id))
    .map((p) => p.id);
}

// Daily operations use the recorded release generation and the target project's
// current transport. Main separately proves the actual WS slot and REST lease.
export function assertProjectRoster(state, site, {starting = false} = {}) {
  const active = state.projects.filter(p => p.status === "active");
  const roster = new Set(site.activeProjects);
  if (!roster.has(site.projectId) || roster.size !== site.activeProjects.length ||
      active.length !== roster.size || !active.every(p => roster.delete(p.id)) ||
      state.worker?.lifecycle !== "running" || !(state.worker?.startup === "complete" || (starting && state.worker?.startup === "recovering")))
    throw Object.assign(Error("pilot_site_roster_changed"), {code:"pilot_site_roster_changed"});
}
export function assertTargetConnections(state, site) {
  assertProjectRoster(state,site);
  if (!state.projects.some(p => p.id === site.projectId && p.status === "active" && p.connectionStatus === "connected"))
    throw Object.assign(Error("pilot_feishu_unavailable"), {code:"pilot_feishu_unavailable"});
}

export function candidateGeneration(site, pid, contextPid) {
  const read = file => readFileSync(join(site.stage, file));
  const writer = JSON.parse(read("candidate-writer.json"));
  const attempt = JSON.parse(read("candidate-attempt.json"));
  need(writer.stage === site.stage && writer.pid === pid && writer.contextPid === contextPid &&
    writer.sqliteId === site.sqliteId && attempt.hostPid === site.hostPid && attempt.pid === pid &&
    originalProcess(site.hostPid) === site.hostProcess &&
    identity(site.stateDir,true) === site.stateDirId && identity(site.candidate,true) === site.candidateId &&
    identity(join(site.stateDir,"conversations.sqlite")) === site.sqliteId &&
    Number(readFileSync(join(site.stateDir,"worker.lock"),"utf8")) === pid,
    "Candidate writer, host or ledger identity changed");
  const main = originalProcess(pid), context = originalProcess(contextPid);
  need(Number(main.split(/\s+/)[0]) === site.hostPid && main.endsWith(" " + loader) &&
    Number(context.split(/\s+/)[0]) === pid && context.endsWith(" " + join(site.candidate,"context-worker.mjs")),
    "Candidate process identity changed");
  for (const file of ["conversations.sqlite","conversations.sqlite.owner.sqlite"]) {
    const holders = writableHolders(join(site.stateDir,file));
    need(holders.length===1 && holders[0]===contextPid, "Unexpected candidate SQLite writer");
  }
  const ownerSqliteId = identity(join(site.stateDir,"conversations.sqlite.owner.sqlite"));
  const lockId = identity(join(site.stateDir,"worker.lock"));
  if (writer.mainProcess !== undefined) need(writer.mainProcess === main && writer.contextProcess === context &&
    writer.ownerSqliteId === ownerSqliteId && writer.lockId === lockId, "Recorded writer generation changed");
  return {stage:site.stage, runtimeId:site.runtimeId, hostPid:site.hostPid, pid, contextPid,
    sqliteId:site.sqliteId, candidateId:site.candidateId, stateDirId:site.stateDirId, main, context,
    ownerSqliteId, lockId,
    writerHash:sha(read("candidate-writer.json")), attemptHash:sha(read("candidate-attempt.json")),
    sealHash:sha(readFileSync(join(site.backup,"handoff.json")))};
}

export function assertRecordedCandidate(site, pid, state) {
  if (absent(join(site.stage,"candidate-complete.json")))
    throw Object.assign(Error("pilot_handoff_unconfirmed"),{code:"pilot_handoff_unconfirmed"});
  try {
    const receipt = JSON.parse(readFileSync(join(site.stage,"candidate-complete.json")));
    const generation = candidateGeneration(site,pid,receipt.generation.contextPid);
    const seal = JSON.parse(readFileSync(join(site.backup,"handoff.json")));
    const protectedIds = site.connectedAtPrepare ? [site.projectId,...site.connectedAtPrepare,...(seal.connectedBeforeStop ?? [])] : site.activeProjects;
    need(JSON.stringify(generation) === JSON.stringify(receipt.generation) &&
      Array.isArray(receipt.connected) && receipt.connected.every(id => site.activeProjects.includes(id)) &&
      protectedIds.every(id => receipt.connected.includes(id)) &&
      receipt.roster.length === site.activeProjects.length && site.activeProjects.every(id => receipt.roster.includes(id)),
      "Recorded handoff changed");
    const anchor = state.ownerPilotLedger;
    if (site.independentR10Operation) {
      const target = state.projects.find(p=>p.id===site.projectId);
      need(anchor?.ledgerFileId===sha(site.sqliteId) && anchor.projectId===site.projectId &&
        target?.appId===anchor.appId && target?.ownerId===anchor.ownerId &&
        target.bindingRevision===anchor.bindingRevision &&
        sha(JSON.stringify([anchor.projectId,anchor.appId,anchor.ownerId,anchor.chatId,anchor.bindingRevision]))===site.scopeDigest,
        "Original project scope changed");
    }
  } catch {
    throw Object.assign(Error("pilot_site_identity_changed"),{code:"pilot_site_identity_changed"});
  }
  assertTargetConnections(state,site);
}

export function assertPilotConnections(state, projectIds) {
  checkProjectRecovery(state, projectIds, projectIds);
}

function checkProjectRecovery(state, projectIds, requiredIds) {
  const active = state.projects.filter((p) => p.status === "active");
  const enabled = new Set(projectIds);
  need(
    enabled.size > 0 && enabled.size === projectIds.length &&
      active.length === enabled.size &&
      active.every((p) => enabled.delete(p.id)) &&
      state.worker?.lifecycle === "running" && state.worker?.startup === "complete",
    "Pilot start blocked: the original project roster or worker has not recovered",
  );
  const connected = new Set(connectedProjects(state));
  const missing = [...new Set(requiredIds)].filter(id => !connected.has(id));
  need(!missing.length, "Pilot start blocked: required connections have not all recovered: " + missing.join(", "));
}
