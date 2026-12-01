// prepare is read-only toward the installed plugin, original Core, and Orca.
// seal is an explicit operator operation AFTER the old plugin has been unloaded.
import assert from "node:assert/strict";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { ownerOperations, ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import { validateProjectWorkerWatches } from "../src/project-worker-watch.mjs";
import { readRecoveredR8, checkRecoveredBaseline, checkRecoveredWriter, recoveredPackageHash } from "./release/recovered-r8.mjs";
import { assertAtomicPilotStopped } from "./release/owner-pilot-predecessor.mjs";
import { managedExecutorRelease, pilotLedgerFileId, pilotSettlement } from "./release/pilot-settlement.mjs";
import {
  claudeHandoverProposal,
  claudeHandoverSwitchEntry,
  claudeHandoverSwitchReceiptRefusal,
  claudeHandoverSwitchRefusal,
  intentFile,
  pilotStartCurrent,
  readIntent,
  readSwitched,
  switchedFile,
} from "./release/claude-handover-proposal.mjs";
import { ownerPilotHandoverInEffect } from "../src/managed-owner-pilot-handover.mjs";
import { ownerPilotSettlementSite } from "./release/owner-pilot-settlement-site.mjs";
import {
  assertFrozenExecutableMigration,
  claudeExecutableMigration,
  readClaudeExecutableMigration,
  readFrozenExecutableReleasePin,
} from "./release/claude-executable-migration.mjs";
import {
  assertSettledPredecessor,
  liveSettledCandidate,
} from "./release/owner-pilot-settled-predecessor.mjs";
import { claudeLedgerFileId, claudeLedgerPhase } from "../src/managed-claude-ledger-identity.mjs";
import {
  claudeLedgerAt,
  claudeLedgerRetention,
  copyClaudeLedgerBackup,
  sealedClaudeLedger,
} from "./release/claude-ledger-retention.mjs";
import { verifyRestrictedArtifact } from "./release/verify-restricted-artifact.mjs";
import { checkWorkerOutboxFallback } from "./release/worker-outbox-preflight.mjs";
import {
  assertStagedBindings,
  bindPredecessorFault,
  checkStagedConnections,
  checkStagedFallback,
  stagedStopEvidence,
  stagedStopReceipt,
} from "./release/staged-release-connections.mjs";
import { qualifyStagedRoster, withStagedRosterAuthority } from "./release/staged-roster-evidence.mjs";
import { assertFrozenCreationLedger, readCreationReview } from "./release/staged-creation-review.mjs";
import {
  deadHandoverPredecessor,
  liveHandoverPredecessor,
  rederiveSuccessorHandover,
} from "./release/claude-handover-predecessor.mjs";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { bundleOwnerPair } from "./release/bundle-owner-pair.mjs";
import { assertBundleNeighbors } from "./release/bundle-neighbors.mjs";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import {
  absent,
  writableHolders,
  assertSettledJournal,
  auditBalances,
  writerExclusion,
  retiredPluginRoot,
  exited,
  assertHost,
  assertReleaseConnections,
  assertTargetConnections, assertProjectRoster, candidateGeneration,
  connectedProjects,
  assertAtomicPortOwner,
  assertAtomicHandoff,
  assertRetired,
  assertQuiescentHostReadonly,
  checkQuiescentHost,
  cli,
  hostArchive,
  hostQuery,
  identity,
  loader,
  need,
  originalProcess,
  reviewedHostHash,
  ordinary281HostHash,
  unprotectedOfflineIds,
  sha,
} from "./release/owner-pilot-site.mjs";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const base = "f1b361dfbd96d2d0d40990621e3be6cc9c98fd5a";
const liveListDigest =
  "aeaf7248b087f6225f5115458e37fcdae547b00fdf76babe9a6a112a819759ab";
const cleanEnv = {
  PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  LANG: "en_US.UTF-8",
  HOME: homedir(),
};
const [action, rawDir, ...flags] = process.argv.slice(2);
need(
  rawDir &&
    [
      "prepare",
      "prepare-after-r4",
      "prepare-after-r5",
      "prepare-after-r7",
      "prepare-after-r8",
      "prepare-after-r8-recovery",
      "prepare-after-r9",
      "prepare-after-r10",
      "prepare-after-r11-selection",
      "prepare-after-r13-diagnostics",
      "prepare-after-settlement",
      "inspect-handover-predecessor",
      "prepare-after-handover",
      "seal",
      "verify",
      "verify-packages",
      "verify-rollback-state",
      "record-candidate",
      "observe-before-rollback",
      "switch-claude-handover",
      "seal-rollback",
      "reconcile",
    ].includes(action),
  "Usage: stage-owner-pilot.mjs prepare|seal|verify|verify-rollback-state ABSOLUTE_RELEASE_DIR",
);
const stage = resolve(rawDir),
  specFile = join(stage, "site.json");
need(rawDir === stage, "Release directory must be absolute");
const jsonFile = (path, value) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
const stateAt = (site) => JSON.parse(readFileSync(join(site.stateDir, "state.json")));
function stagedPredecessorSnapshot(site, pid, path) {
  const original = originalProcess(pid);
  const snap = hostQuery(site, ["plugin", "dev", "request", path, "snapshot"]).result;
  const state = stateAt(site);
  need(Number(readFileSync(join(site.stateDir, "worker.lock"), "utf8")) === pid &&
    originalProcess(pid) === original, "Predecessor writer changed while observing connections");
  return { snap, state };
}
function recordStagedStop(site, ready) {
  const receipt = stagedStopReceipt(site);
  const temporary = receipt + "." + randomUUID();
  try {
    jsonFile(temporary, {
      stage: site.stage, runtimeId: site.runtimeId, pid: site.oldWorker, contextPid: site.oldContext,
      gateHash: sha(JSON.stringify(site.admissionGate)),
      artifactsSha256: sha(readFileSync(join(site.stage, "artifacts.json"))),
      ready, fault: site.admissionGate.fault, recordedAt: Date.now(),
    });
    renameSync(temporary, receipt);
  } finally {
    rmSync(temporary, { force: true });
  }
}
function assertLedgerExecutorsStopped(site) {
  for (const leaf of ["conversations.sqlite", "managed-claude.sqlite"]) {
    const ledger = new DatabaseSync(join(site.stateDir, leaf), { readOnly: true });
    try {
      need(!managedExecutorRelease(ledger), "Managed executor cleanup unconfirmed in " + leaf);
    } finally {
      ledger.close();
    }
  }
}
// The authorized Claude routing scope, exactly as the staged state's own
// selection file names it (the same shape readClaudeRoutingSelection checks):
// the project ids the release may later attribute on a rollback. An absent
// file records nothing — the rollback then attributes only its own target.
function claudeSelectionProjectIds(stateDir) {
  let raw;
  try {
    raw = readFileSync(join(stateDir, "claude-routing.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const selection = JSON.parse(raw);
  need(
    selection &&
      !Array.isArray(selection) &&
      Object.keys(selection).every((k) => ["projects", "profile"].includes(k)) &&
      Array.isArray(selection.projects),
    "Malformed claude-routing selection",
  );
  return selection.projects
    .map((p) => p?.projectId)
    .filter((id) => typeof id === "string");
}
// A peer may recover between prepare and verify, then disconnect while the
// old writer drains. Retain each successful pre-stop observation in the stage.
function verifiedConnections(site, fileName = "prestop-connections.jsonl") {
  const file = join(site.stage, fileName);
  if (absent(file)) return [];
  const ids = new Set();
  for (const line of readFileSync(file, "utf8").trimEnd().split("\n")) {
    const observed = JSON.parse(line);
    need(Array.isArray(observed) && observed.every(id => site.activeProjects.includes(id)),
      "Invalid pre-stop connection observation");
    for (const id of observed) ids.add(id);
  }
  return [...ids];
}
// The public connection label can be inherited from Core (legacyReady).
// Only the running transport and the matching Core observation can prove recovery.
function liveConnectionSets(snapshot, state, site) {
  assertProjectRoster(snapshot, site, {starting:true});
  assertProjectRoster(state, site, {starting:true});
  const connected = [], unknown = [];
  const downLabels = ["reconnecting", "connecting", "offline", "error"];
  for (const id of site.activeProjects) {
    const core = state.projects.find(project => project.id === id);
    const live = snapshot.projects.find(project => project.id === id);
    const transport = live.componentHealth?.transport;
    const sameGeneration = (transport?.generation ?? 0) === (core.componentHealth?.transport?.generation ?? 0);
    if (transport?.capability === "available" && sameGeneration) {
      if (transport.state === "connected" && live.connectionStatus === "connected" && core.connectionStatus === "connected") {
        connected.push(id);
        continue;
      }
      if (["reconnecting", "connecting", "closed", "blocked"].includes(transport.state) &&
          downLabels.includes(core.connectionStatus) && downLabels.includes(live.connectionStatus)) continue;
    }
    unknown.push(id);
  }
  return {connected, unknown};
}

function requireObservedConnections(connected, protectedIds, code) {
  const missing = [...new Set(protectedIds)].filter(id => !connected.includes(id)).sort();
  if (missing.length) throw Object.assign(
    Error(code + ": required connections have not all recovered: " + missing.join(", ")), {code, missing});
}

function rollbackConnections(site, attempted, before, post) {
  const completeFile = join(site.stage, "candidate-complete.json");
  const sampleFile = join(site.stage, "rollback-connections.jsonl");
  const sealBytes = readFileSync(join(site.backup, "handoff.json"));
  const seal = JSON.parse(sealBytes);
  const protectedIds = new Set([site.projectId, ...site.connectedAtPrepare, ...seal.connectedBeforeStop,
    ...verifiedConnections(site), ...connectedProjects(before), ...connectedProjects(post)]);
  const completed = !absent(completeFile), sampled = !absent(sampleFile);
  need(attempted || (!completed && !sampled), "Unstarted candidate has writer recovery evidence");
  let generation;
  function includeObservation(record) {
    const g = record.generation;
    if (!generation) {
      const writer = readFileSync(join(site.stage, "candidate-writer.json"));
      const attempt = readFileSync(join(site.stage, "candidate-attempt.json"));
      const w = JSON.parse(writer), a = JSON.parse(attempt);
      need(g?.stage === site.stage && g.runtimeId === site.runtimeId && g.hostPid === site.hostPid &&
        g.sqliteId === site.sqliteId && g.candidateId === site.candidateId && g.stateDirId === site.stateDirId &&
        w.pid === g.pid && w.contextPid === g.contextPid && w.stage === site.stage && w.sqliteId === site.sqliteId &&
        a.pid === w.pid && a.hostPid === site.hostPid && g.writerHash === sha(writer) &&
        g.attemptHash === sha(attempt) && g.sealHash === sha(sealBytes), "Wrong recovery writer generation");
      generation = g;
    } else assert.deepEqual(g, generation, "Different recovery writer generations");
    assert.deepEqual([...record.roster].sort(), [...site.activeProjects].sort(), "Changed observed project roster");
    need(Number.isSafeInteger(record.recordedAt), "Missing observation time");
    for (const id of [...record.connected, ...(record.unknown ?? [])]) {
      need(site.activeProjects.includes(id), "Unknown observed project ID");
      protectedIds.add(id);
    }
  }
  if (completed) includeObservation(JSON.parse(readFileSync(completeFile)));
  if (sampled) for (const line of readFileSync(sampleFile, "utf8").trimEnd().split("\n"))
    includeObservation(JSON.parse(line));
  // Without a pre-stop observation any peer might have recovered after the
  // last record. Ordinary service may open first, then prove the whole roster.
  if (attempted && !sampled) for (const id of site.activeProjects) protectedIds.add(id);
  return {attempted, completed, sampled, protectedIds:[...protectedIds].sort()};
}
function manifest(folder) {
  const names = execFileSync(
    "/usr/bin/find",
    [folder, "-type", "f", "!", "-path", "*/.orca/*"],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n");
  return Object.fromEntries(
    names
      .sort()
      .map((path) => [path.slice(folder.length + 1), sha(readFileSync(path))]),
  );
}
function verifyManifests(site) {
  const expected = JSON.parse(readFileSync(join(stage, "artifacts.json")));
  for (const name of ["candidate", "rollback"]) {
    const pkg =
      name === "candidate" && !absent(site.retiredCandidate)
        ? site.retiredCandidate
        : join(stage, name);
    assert.deepEqual(manifest(pkg), expected[name]);
  }
  return readFrozenExecutableReleasePin(site);
}
function verifyRollbackState(site, attempted) {
  const entry = attempted || site.initialSchema === 6
    ? join(site.fallback, "main.mjs")
    : join(site.fallback, "v5/main.mjs");
  return checkWorkerOutboxFallback(join(site.stateDir, "state.json"), entry);
}
function sqliteFacts(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    need(
      db.prepare("PRAGMA quick_check").get().quick_check === "ok",
      "Ledger integrity unavailable",
    );
    need(
      !db.prepare("PRAGMA foreign_key_check").get(),
      "Ledger has foreign key violations",
    );
    return db.prepare("PRAGMA user_version").get().user_version;
  } finally {
    db.close();
  }
}
function pilotProject(state, retainedLedgerId) {
  const wanted = [
    ["e9b86a3d-495f-4114-9b3e-8cc4eb794881", "current_subscription_readonly"],
    [
      "38c2f6b4-6d13-4289-836a-d664870e89be",
      "allow_same_account_ephemeral_login",
    ],
  ];
  const decisions = wanted.map(([id, choice]) => {
    const found = state.decisions.filter((d) => d.id === id);
    need(
      found.length === 1 &&
        found[0].status === "resolved" &&
        found[0].version === 1 &&
        found[0].choice === choice,
      "Original decision mismatch",
    );
    return found[0];
  });
  const p = state.projects.find((x) => x.id === decisions[0].projectId);
  need(
    p?.status === "active" &&
      decisions.every(
        (d) =>
          d.projectId === p.id &&
          d.resolvedBy === p.ownerId &&
          d.target?.terminalHandle === p.terminalHandle &&
          d.target?.workspacePath === p.workspacePath,
      ),
    "Original owner project mismatch",
  );
  const chats = decisions.map((d) => {
    const rows = state.messages.filter(
      (m) =>
        m.projectId === p.id &&
        m.kind === "decision" &&
        m.direction === "inbound" &&
        m.source?.messageId === d.messageId &&
        m.source?.actorId === p.ownerId &&
        m.source?.value?.decisionId === d.id,
    );
    need(
      rows.length === 1 && rows[0].source.chatId,
      "Original owner callback missing",
    );
    return rows[0].source.chatId;
  });
  need(
    chats[0] === chats[1] && !p.allowedChatIds.includes(chats[0]),
    "Different/private chat mismatch",
  );
  const anchor = state.ownerPilotLedger;
  if (anchor && retainedLedgerId) {
    need(anchor.approvalId === ownerPilotApprovalId && anchor.projectId === p.id &&
      anchor.appId === p.appId && anchor.ownerId === p.ownerId && anchor.chatId === chats[0] &&
      anchor.bindingRevision === p.bindingRevision && anchor.ledgerFileId === sha(retainedLedgerId),
      "Retained owner approval or physical ledger changed");
  } else {
    need(!anchor && !state.managedRuntimeRoutes?.activations?.length, "Existing reservation requires reconciliation");
  }
  return {
    projectId: p.id,
    scopeDigest: sha(
      JSON.stringify([
        p.id,
        p.appId,
        p.ownerId,
        chats[0],
        p.bindingRevision ?? 0,
      ]),
    ),
  };
}
const r4ArtifactsHash = "4b4272fb58790454d8b46f4cf92958b5b04ff0051b216c1df8c2e412579478a3";
// The ordinary r13-diagnostics-280 predecessor on Orca 1.4.281: its reviewed
// release records, the approved package bytes, and the physical ledger the
// approved writer owns. Any drift of any of these refuses the next prepare.
const ordinaryR13RecordHash = "c4e9fd57e2e965920f80a2a64b75ca964b817e25383a37cf355ff0c0f10d27e7";
const ordinaryR13BaselineHash = "5099ad54ea323de3ddb2076070d6195ddca1b077e55c25ac284df76852ac7ed2";
const ordinaryR13Files = {
  "main.mjs": "94ad92bafb9514b1bcc4f0ceb0ef8d8aa6eec2b14901b6baae661c12cab9e752",
  "cli.mjs": "5085f921b1d20c35684af121d6b92253358df43963b1331d9bc181e8611d95fa",
  "context-worker.mjs": "190d386b083136d91074f9c8f282520a30a13af4c4c27aceb65debd27036eebc",
  "feishu-ws-worker.mjs": "8702429294d56459fcf6f470b71115cdd6043f75e90d743bb1264564896f4374",
  "orca-plugin.json": "16a1ae1559066c8ab8c9d9aca42498d96b309ec611f5ee70174d3b9e79cb82d6",
};
const ordinaryR13Approval = {
  fingerprint: "ap1-4554c30a8f5f8885131218a8c2e292f7",
  contentIdentity: "dev:/Users/shuli/orca/projects/Cingcing/.superpowers/releases/r13-diagnostics-280/ordinary",
  consentFingerprint: "sha256-t8ojuUGJ0btWzlmsmMbArwntJsOx6LrzpLzMhZ+P8OU=",
};
const ordinaryR13Sqlite = {
  sqliteId: "16777234/20003217/1794560851365693092",
  ownerSqliteId: "16777234/20003215/1794560851365182925",
};
const ordinaryR13Commit = "772e40ff4f91552cea720e6feeba85532e088571";
function readOrdinaryR13(releaseParent) {
  const root = join(releaseParent, "r13-diagnostics-280");
  const recordFile = join(root, "release-site.json");
  const baselineFile = join(root, "verified-baseline.json");
  need(sha(readFileSync(recordFile)) === ordinaryR13RecordHash, "Unreviewed r13-diagnostics-280 release record");
  need(sha(readFileSync(baselineFile)) === ordinaryR13BaselineHash, "Unreviewed r13-diagnostics-280 verified baseline");
  const record = JSON.parse(readFileSync(recordFile, "utf8"));
  const baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
  need(record.approval.fingerprint === baseline.approval.fingerprint &&
    record.sqliteId === baseline.sqliteId && record.hostPid === baseline.hostPid &&
    record.loaderHash === baseline.loaderSha256 && record.asarSha256 === baseline.asarSha256,
    "r13-diagnostics-280 records disagree");
  return { root, record, baseline };
}
const r5ArtifactsHash = "d561b0d743a4ae931864659842acf704164777170533d09e80f3a2749c900573";
const atomicInventories = new Map([
  ["r5", r5ArtifactsHash],
  ["r11-selection","910a33cde3b47ef43e1d8b354069aa29c709102d6960b0b9aedc9b035dfa1617"],
  ["r10", "2870244233e8febeecc1eb9a85ad59d7386e2ad0244cb1686b00a9179527da03"],
  ["r9", "f6ad4ed6a662c47349f41298fbd7f8a50fe927126e192947b3f570eae6fca932"],
  ["r8", "5c590773feb9510d62a968c6e6602209771f0c4b2e806c6f0cc143d20074ed65"],
  ["r7", "a79409580944bbf269d83aabbea73c98bf31c1f275247866d7c859642f75581b"],
]);
function verifyLivePackage(releaseParent, oldRoot, schema, atomic, recovered, ordinaryR13 = false, settled = null, handover = null) {
  if (handover) {
    // The handover predecessor is verified against its own P2 stage records:
    // the recorded inventory is unchanged and the staged candidate package
    // matches it file by file. handover.stage IS the predecessor stage (not a
    // candidate dir like the settled branch's oldRoot, whose dirname is the
    // stage) — the inventory sits in the stage itself. The handover check is
    // the terminal predecessor check for this site: the settled pin carried
    // from the P2 site names the P1 stage's own inventory, which dirname(
    // oldRoot) (the P2 stage) can never point at — a P3 verify judges its
    // immediate P2 predecessor, never re-judges the P1 stage.
    const inventory = readFileSync(join(handover.stage, "artifacts.json"));
    need(sha(inventory) === handover.artifactsSha, "Handover predecessor inventory changed");
    assert.deepEqual(manifest(handover.candidate), JSON.parse(inventory).candidate);
    return;
  }
  if (settled) {
    // The settled predecessor is verified against its own P1 stage records:
    // the recorded inventory is unchanged and the live candidate package
    // matches it file by file.
    const inventory = readFileSync(join(dirname(oldRoot), "artifacts.json"));
    need(sha(inventory) === settled.artifactsSha, "Settled predecessor inventory changed");
    assert.deepEqual(manifest(oldRoot), JSON.parse(inventory).candidate);
    return;
  }
  if (ordinaryR13) {
    const { root, record } = readOrdinaryR13(releaseParent);
    need(oldRoot === join(root, "ordinary"), "Expected the r13-diagnostics-280 ordinary predecessor");
    need(record.approval.fingerprint === ordinaryR13Approval.fingerprint &&
      record.approval.contentIdentity === ordinaryR13Approval.contentIdentity &&
      record.approval.consentFingerprint === ordinaryR13Approval.consentFingerprint &&
      record.approval.approval === "approve-flag" && record.source.commit === ordinaryR13Commit,
      "r13-diagnostics-280 approval provenance changed");
    for (const [name, hash] of Object.entries(ordinaryR13Files))
      need(sha(readFileSync(join(oldRoot, name))) === hash, "r13-diagnostics-280 predecessor package drifted: " + name);
    return;
  }
  if (recovered) {
    need(oldRoot===join(releaseParent,"r8-restart-278","ordinary") &&
      sha(JSON.stringify(manifest(oldRoot)))===recoveredPackageHash, "Recovered ordinary package changed");
    return;
  }
  if (atomic) {
    const release = atomic.release ?? "r5";
    need(atomicInventories.has(release), "Unknown atomic predecessor");
    const predecessor = join(releaseParent, "owner-pilot-v5-" + release);
    need(oldRoot === join(predecessor, "candidate"), "Expected the recorded atomic candidate");
    const inventory = readFileSync(join(predecessor, "artifacts.json"));
    need(sha(inventory) === atomicInventories.get(release), "Atomic predecessor inventory mismatch");
    assert.deepEqual(manifest(oldRoot), JSON.parse(inventory).candidate);
    assert.deepEqual(manifest(join(predecessor, "rollback")), JSON.parse(inventory).rollback);
    return;
  }
  if (schema === 6) {
    const predecessor = join(releaseParent, "owner-pilot-v5-r4");
    need(oldRoot === join(predecessor, "rollback"), "Expected the R4 ordinary v6 writer");
    const inventory = readFileSync(join(predecessor, "artifacts.json"));
    need(sha(inventory) === r4ArtifactsHash, "Unreviewed R4 inventory");
    assert.deepEqual(manifest(oldRoot), JSON.parse(inventory).rollback);
    return;
  }
  const list = readFileSync(
    join(releaseParent, "egress-admission-hf926r1j/candidate.sha256"),
  );
  need(sha(list) === liveListDigest, "Unreviewed production artifact list");
  for (const row of list.toString().trim().split("\n")) {
    const [hash, name] = row.trim().split(/\s+/);
    need(
      sha(readFileSync(join(oldRoot, name))) === hash,
      "Production package drift: " + name,
    );
  }
}
function verifyStartingJournal(dir, schema) {
  const file = join(dir, "credential-intents.json");
  if (schema === 6) {
    need(!absent(file), "Established credential journal missing");
    assertSettledJournal(dir);
  } else {
    need(absent(file), "Unexpected pre-journal state");
  }
}
function assertLiveTarget(snapshot, site) {
  assertTargetConnections(snapshot, site);
  const target = snapshot.projects.find(p => p.id === site.projectId);
  need(target.componentHealth?.transport?.capability === "available" &&
    target.componentHealth.transport.state === "connected", "Original target transport is not ready");
}
function assertLiveAtomic(site) {
  const prior = site.atomicPredecessor;
  const original = JSON.parse(readFileSync(join(prior.stage, "site.json")));
  const attempt = JSON.parse(readFileSync(join(prior.stage, "candidate-attempt.json")));
  const writer = JSON.parse(readFileSync(join(prior.stage, "candidate-writer.json")));
  need(original.stage === prior.stage && original.candidate === site.oldRoot &&
    original.candidateId === site.oldRootId && original.stateDirId === site.stateDirId &&
    original.sqliteId === site.sqliteId && original.runtimeId === site.runtimeId &&
    original.hostPid === site.hostPid && original.projectId === site.projectId &&
    original.scopeDigest === site.scopeDigest &&
    attempt.pid === site.oldWorker && attempt.hostPid === site.hostPid &&
    writer.stage === prior.stage && writer.pid === site.oldWorker &&
    writer.contextPid === site.oldContext && writer.sqliteId === site.sqliteId &&
    absent(join(prior.stage, "postpilot-backup")) && absent(join(prior.stage, "fallback-established.json")),
    "Recorded atomic writer or scope changed");
  assertAtomicPortOwner(prior.ports, site.oldWorker);
  const snap = hostQuery(site, ["plugin", "dev", "request", site.oldRoot, "snapshot"]).result;
  // The start is unavailable only for the handover this stage's candidate was
  // derived from; any other report means the predecessor panel is not current.
  const start = pilotStartCurrent(snap, { handover: site.managedClaudeHandover });
  need(!start && snap.worker?.startup === "complete",
    start?.message ?? "Atomic predecessor panel is not current");
  if (prior.release === "r11-selection") {
    assert.deepEqual([...original.activeProjects].sort(), [...site.activeProjects].sort(), "Predecessor roster changed");
    need(original.independentR10Operation === site.independentR10Operation &&
      snap.ownerIndependentRenewalProjectId === site.projectId, "R11 selection is not unopened");
    assertLiveTarget(snap,site);
  }
  return snap;
}
// The successor of the already-handed-over P2: evidence-bound predecessor
// identity (live worker pair or a whole-host-restart dead mode), the inspect
// digest the operator repeats verbatim at prepare, and a new site that
// carries the P2 chain's own records forward. Split BEFORE the ordinary
// prepare's worker.lock read — in dead mode that lock is a stale residue
// (retired at seal) or absent. No deployment flags: the handover, settlement
// pin and routing scope all carry from the predecessor's own site record.
if (
  action === "inspect-handover-predecessor" ||
  action === "prepare-after-handover"
) {
  const handoverUsage =
    "Usage: stage-owner-pilot.mjs prepare-after-handover <new-release-dir> --confirm <digest> [--failed-stage <failed-release-dir> | --admission-gate <all-online|project-id> [--creation-review <file> --creation-review-sha256 <reviewed-sha256>]] [--claude-executable-migration <file> --claude-executable-migration-sha256 <reviewed-sha256>]";
  let confirm;
  let failedStage;
  let admissionMode;
  let creationReviewPath;
  let creationReviewHash;
  let migrationReviewPath;
  let migrationReviewHash;
  need(flags.length % 2 === 0, handoverUsage);
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i];
    if (flag === "--admission-gate") {
      need(admissionMode === undefined && flags[i + 1]?.trim(), handoverUsage);
      admissionMode = flags[i + 1];
      continue;
    }
    if (flag === "--creation-review") {
      need(creationReviewPath === undefined && resolve(flags[i + 1]) === flags[i + 1], handoverUsage);
      creationReviewPath = flags[i + 1];
      continue;
    }
    if (flag === "--creation-review-sha256") {
      need(creationReviewHash === undefined && /^[0-9a-f]{64}$/.test(flags[i + 1]), handoverUsage);
      creationReviewHash = flags[i + 1];
      continue;
    }
    if (flag === "--claude-executable-migration") {
      need(migrationReviewPath === undefined && resolve(flags[i + 1]) === flags[i + 1], handoverUsage);
      migrationReviewPath = flags[i + 1];
      continue;
    }
    if (flag === "--claude-executable-migration-sha256") {
      need(migrationReviewHash === undefined && /^[0-9a-f]{64}$/.test(flags[i + 1]), handoverUsage);
      migrationReviewHash = flags[i + 1];
      continue;
    }
    need(
      (flag === "--confirm" || flag === "--failed-stage") &&
        typeof flags[i + 1] === "string" &&
        (flag === "--confirm" || resolve(flags[i + 1]) === flags[i + 1]) &&
        (flag === "--failed-stage" || action === "prepare-after-handover") &&
        (flag === "--confirm" ? confirm === undefined : failedStage === undefined),
      handoverUsage,
    );
    if (flag === "--confirm") confirm = flags[i + 1];
    else failedStage = flags[i + 1];
  }
  need(
    action === "prepare-after-handover"
      ? /^[0-9a-fA-F]{64}$/.test(confirm ?? "")
      : true,
    handoverUsage,
  );
  // The reviewed executable migration stages only with the prepare: the
  // inspect digest never carries it.
  need(action === "prepare-after-handover" || migrationReviewPath === undefined, handoverUsage);
  need(admissionMode === undefined || failedStage === undefined, handoverUsage);
  need(Boolean(creationReviewPath) === Boolean(creationReviewHash) &&
    (!creationReviewPath || admissionMode !== undefined), handoverUsage);
  need(Boolean(migrationReviewPath) === Boolean(migrationReviewHash), handoverUsage);
  // The reviewed executable migration parses and scopes before anything is
  // written: a malformed or foreign-scoped review refuses zero-write.
  const migrationReviewFile = migrationReviewPath
    ? { json: readFileSync(migrationReviewPath, "utf8"), sha256: migrationReviewHash }
    : undefined;
  const migrationReview = migrationReviewFile
    ? readClaudeExecutableMigration(migrationReviewFile, { successorStage: stage })
    : undefined;
  const creationReview = creationReviewPath
    ? { json: readFileSync(creationReviewPath, "utf8"), sha256: creationReviewHash }
    : undefined;
  if (creationReview) readCreationReview(creationReview, { successorStage: stage });
  need(absent(stage), "Choose a new release directory");
  execFileSync("git", ["diff", "--quiet", "HEAD"], { cwd: root });
  const repo = execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: root, encoding: "utf8",
  }).split("\n")[0].slice("worktree ".length);
  const releaseParent = realpathSync(join(repo, ".superpowers/releases"));
  const stateDir = realpathSync(join(homedir(), ".local/share/cingcing"));
  const hostProfile = realpathSync(
    join(homedir(), "Library/Application Support/orca"),
  );
  const state = JSON.parse(readFileSync(join(stateDir, "state.json")));
  const siteLike = { stateDir, hostProfile, home: realpathSync(homedir()) };
  const hostStatus = hostQuery(siteLike, ["status"]);
  need(
    hostStatus.app?.pid && hostStatus.runtime.appVersion === "1.4.281",
    "Unexpected running publish host",
  );
  const host = {
    hostPid: hostStatus.app.pid,
    runtimeId: hostStatus.runtime.runtimeId,
    hostProcess: originalProcess(hostStatus.app.pid),
  };
  // Fetched once: the dead evidence refuses a residual registration with it,
  // the live prepare re-checks the same list for currency.
  const pluginList = hostQuery(siteLike, ["plugin", "list"]).plugins;
  const evidence = failedStage
    ? deadHandoverPredecessor({
        failedStage,
        stateDir,
        state,
        host,
        pluginList,
      })
    : liveHandoverPredecessor({ stateDir, state, host });
  if (admissionMode === undefined) {
    const bytes = readFileSync(join(evidence.predecessorStage, "site.json"));
    need(sha(bytes) === evidence.fileSha256["site.json"], "Predecessor roster record changed");
    const predecessor = JSON.parse(bytes);
    if (predecessor.admissionGate) {
      const active = state.projects.filter((p) => p.status === "active").map((p) => p.id).sort();
      need(JSON.stringify(active) === JSON.stringify([...predecessor.activeProjects].sort()),
        "A changed staged predecessor roster requires a live admission gate and approved creation review");
    }
  }
  let admissionGate;
  let digest = evidence.digest;
  if (admissionMode !== undefined) {
    const running = pluginList.filter((plugin) => plugin.pluginKey === "local.cingcing");
    need(running.length === 1 && running[0].isDev &&
      running[0].status === "running" && !running[0].needsReconsent,
      "Original plugin is not current");
    const path = join(evidence.predecessorStage, "candidate");
    const observed = stagedPredecessorSnapshot(siteLike, evidence.predecessor.pid, path);
    admissionGate = withStagedRosterAuthority(evidence.predecessorStage, stateDir, observed.state,
      evidence.fileSha256, (predecessor, authority) => {
        need(predecessor.candidate === path, "Predecessor candidate root changed");
        return bindPredecessorFault(predecessor, observed.state, observed.snap,
          admissionMode === "all-online" ? null : admissionMode, authority);
      }, { successorStage: stage, creationReview });
    digest = sha(JSON.stringify(["cingcing/staged-candidate/v1", stage, evidence.digest, admissionGate]));
  }
  if (action === "inspect-handover-predecessor") {
    console.log(
      JSON.stringify({
        mode: evidence.mode,
        predecessorStage: evidence.predecessorStage,
        digest,
        ...(admissionGate && { fault: admissionGate.fault, protectedProjects: admissionGate.bindings.map(([id]) => id) }),
        checks: {
          predecessorEvidence: "PASS",
          coreHandover: "PASS",
          credentialJournal: "PASS",
        },
      }),
    );
  } else {
    need(confirm === digest, "evidence changed since inspect");
    need(
      dirname(stage) === releaseParent,
      "Stage under the existing unwatched release archive",
    );
    const complete = JSON.parse(
      readFileSync(join(evidence.predecessorStage, "candidate-complete.json")),
    );
    const oldSpecBytes = readFileSync(join(evidence.predecessorStage, "site.json"));
    need(sha(oldSpecBytes) === evidence.fileSha256["site.json"], "Predecessor site changed before prepare");
    const oldSpec = JSON.parse(oldSpecBytes);
    readFrozenExecutableReleasePin(oldSpec);
    const oldPreparedFile = join(evidence.predecessorStage, "prepared.json");
    need(
      !absent(oldPreparedFile),
      "The predecessor stage has no prepared record",
    );
    const oldPrepared = JSON.parse(readFileSync(oldPreparedFile));
    const oldRoot = realpathSync(oldSpec.candidate);
    try {
      execFileSync(
        "git",
        ["merge-base", "--is-ancestor", oldPrepared.source, "HEAD"],
        { cwd: root, stdio: "ignore" },
      );
    } catch {
      need(false, "The predecessor source is not an ancestor of this HEAD");
    }
    const claudeLedgerPath = join(stateDir, "managed-claude.sqlite");
    const site = {
      initialSchema: 6,
      claudeLedgerId: identity(claudeLedgerPath),
      claudeRoutingSelection: oldSpec.claudeRoutingSelection,
      ownerPilotSettledCandidate: oldSpec.ownerPilotSettledCandidate,
      ownerPilotSettlementSite: oldSpec.ownerPilotSettlementSite,
      managedClaudeRouting: oldSpec.managedClaudeRouting,
      // The P3 handover is re-derived from the CURRENT Core (the in-effect
      // entry included); the old site's record is comparison material only —
      // a production-shaped P2 record carries no inEffect, and copying it
      // verbatim made the new stage's start gate refuse.
      managedClaudeHandover: rederiveSuccessorHandover({
        stateDir,
        state,
        projectId: oldSpec.projectId,
        oldHandover: oldSpec.managedClaudeHandover,
      }),
      projectId: oldSpec.projectId,
      scopeDigest: oldSpec.scopeDigest,
      activeProjects: admissionGate ? admissionGate.bindings.map(([id]) => id) : state.projects
        .filter((p) => p.status === "active")
        .map((p) => p.id),
      connectedAtPrepare: admissionGate
        ? admissionGate.bindings.map(([id]) => id).filter((id) => id !== admissionGate.fault?.id)
        : connectedProjects(state),
      ...(admissionGate && { admissionGate }),
      restrictedExecutable: launch.executableIdentity,
      stage,
      home: realpathSync(homedir()),
      hostProfile,
      oldRoot,
      oldWorker: evidence.predecessor.pid,
      oldContext: evidence.predecessor.contextPid,
      hostPid: host.hostPid,
      hostProcess: originalProcess(host.hostPid),
      runtimeId: host.runtimeId,
      loaderHash: sha(readFileSync(loader)),
      stateDir,
      stateDirId: identity(stateDir, true),
      sqliteId: identity(join(stateDir, "conversations.sqlite")),
      oldRootId: identity(oldRoot, true),
      manifestHash: sha(readFileSync(join(oldRoot, "orca-plugin.json"))),
      cliHash: sha(readFileSync(join(oldRoot, "cli.mjs"))),
      retiredCandidate: join(stage, "retired-pilot-root"),
      // The old P2 candidate archives into its own stage, never the new one.
      retiredRoot: join(evidence.predecessorStage, "retired-pilot-root"),
      candidate: join(stage, "candidate"),
      backup: join(stage, "stopped-backup"),
      fallback: join(stage, "rollback"),
      ownerPilotHandoverPredecessor: {
        stage: evidence.predecessorStage,
        candidate: oldRoot,
        artifactsSha: evidence.fileSha256["artifacts.json"],
        generation: complete.generation,
        mode: evidence.mode,
        hostPid: evidence.predecessor.hostPid,
        runtimeId: evidence.predecessor.runtimeId,
        hostProcess: evidence.predecessor.hostProcess,
      },
    };
    // The one reviewed exception to the verbatim proposal inheritance: the
    // operator's approved executable migration derives the successor's live
    // proposal here — single-field, predecessor-bound, store-pinned — and the
    // proof freezes into the site record for every later verify.
    if (migrationReview) {
      const { proposal: migratedProposal, migration } = claudeExecutableMigration({
        review: migrationReview,
        reviewFile: migrationReviewFile,
        predecessorSite: oldSpec,
        predecessorSiteSha256: evidence.fileSha256["site.json"],
        stage,
        state,
        claudeLedgerId: site.claudeLedgerId,
      });
      site.managedClaudeRouting = migratedProposal;
      site.managedClaudeMigration = migration;
    } else if (oldSpec.managedClaudeMigration) {
      site.managedClaudeMigration = oldSpec.managedClaudeMigration;
      assertFrozenExecutableMigration(site, { state });
    }
    assertHost(site);
    if (evidence.mode === "live") {
      const current = pluginList.filter(
        (p) => p.pluginKey === "local.cingcing",
      );
      need(
        current.length === 1 &&
          current[0].isDev &&
          current[0].status === "running" &&
          !current[0].needsReconsent,
        "Original plugin is not current",
      );
    }
    mkdirSync(stage, { mode: 0o700 });
    const buildDir = mkdtempSync(join(tmpdir(), "cingcing-pilot-build-"));
    try {
      execFileSync(process.execPath, ["scripts/build.mjs"], {
        cwd: root,
        env: { ...cleanEnv, CINGCING_BUILD_DIR: buildDir },
        stdio: "inherit",
      });
      cpSync(buildDir, site.fallback, { recursive: true });
    } finally {
      rmSync(buildDir, { recursive: true, force: true });
    }
    cpSync(site.fallback, site.candidate, { recursive: true });
    site.candidateId = identity(site.candidate, true);
    await bundleOwnerPair(root, site);
    assertBundleNeighbors(site.candidate, ["main.mjs"]);
    assertBundleNeighbors(site.fallback, ["main.mjs"], ["v5/main.mjs"]);
    need(
      readFileSync(join(site.candidate, "orca-plugin.json")).equals(
        readFileSync(join(oldRoot, "orca-plugin.json")),
      ),
      "The new candidate's orca-plugin.json is not byte-identical to the predecessor's",
    );
    jsonFile(specFile, site);
    const migrationPin = site.managedClaudeMigration && {
      siteSha256: sha(readFileSync(specFile)),
      reviewSha256: site.managedClaudeMigration.review.sha256,
    };
    jsonFile(join(stage, "artifacts.json"), {
      candidate: manifest(site.candidate),
      rollback: manifest(site.fallback),
      ...(migrationPin && { managedClaudeMigration: migrationPin }),
    });
    jsonFile(join(stage, "prepared.json"), {
      ...(migrationPin && { managedClaudeMigration: migrationPin }),
      source: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: root,
        encoding: "utf8",
      }).trim(),
      runtimeId: site.runtimeId,
      oldWorker: site.oldWorker,
      oldContext: site.oldContext,
      oldRoot,
      sqlite: 6,
    });
    console.log(
      JSON.stringify({
        stage,
        candidate: site.candidate,
        rollback: site.fallback,
        oldWorker: site.oldWorker,
        oldContext: site.oldContext,
        mode: evidence.mode,
        digest,
      }),
    );
  }
} else if (["prepare", "prepare-after-r4", "prepare-after-r5", "prepare-after-r7", "prepare-after-r8", "prepare-after-r8-recovery", "prepare-after-r9", "prepare-after-r10","prepare-after-r11-selection","prepare-after-r13-diagnostics","prepare-after-settlement"].includes(action)) {
  // Optional reviewed deployment inputs, each an absolute file path. The Claude
  // proposal is read-only toward Core: it derives a candidate handover, and the
  // trusted writer decides at the explicit switch step, never here.
  const proposals = {};
  need(flags.length % 2 === 0, "Choose a new release directory");
  for (let i = 0; i < flags.length; i += 2) {
    need(
      ["--managed-group-proposal", "--managed-claude-proposal", "--owner-settlement-message-id"].includes(flags[i]) &&
        typeof flags[i + 1] === "string" &&
        (flags[i] === "--owner-settlement-message-id" || resolve(flags[i + 1]) === flags[i + 1]) &&
        proposals[flags[i]] === undefined,
      "Choose a new release directory",
    );
    proposals[flags[i]] = flags[i + 1];
  }
  need(
    !(action === "prepare-after-settlement" && proposals["--owner-settlement-message-id"]),
    "prepare-after-settlement derives no settlement pin: carry the settled P1's site pin — the tail is closed and a new pin is not derivable",
  );
  need(absent(stage), "Choose a new release directory");
  execFileSync("git", ["diff", "--quiet", "HEAD"], { cwd: root });
  const repo = execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: root, encoding: "utf8",
  }).split("\n")[0].slice("worktree ".length);
  const releaseParent = realpathSync(join(repo, ".superpowers/releases"));
  const recovered = action === "prepare-after-r8-recovery" ? readRecoveredR8(releaseParent) : null;
  const ordinaryR13 = action === "prepare-after-r13-diagnostics";
  const ordinaryR13Record = ordinaryR13 ? readOrdinaryR13(releaseParent) : null;
  const atomicRelease = action.slice("prepare-after-".length);
  const atomic = atomicInventories.has(atomicRelease) && {release:atomicRelease};
  const initialSchema = action === "prepare" ? 5 : 6;
  // The live writer is read first for every prepare. For the settled
  // predecessor it IS the identity evidence — the worker.lock holder's
  // unique Context child names the staged P1 candidate and everything else
  // is proven against P1's own records; the archive-path actions check the
  // same writer against their derived predecessor instead.
  const stateDir = realpathSync(join(homedir(), ".local/share/cingcing"));
  const hostProfile = realpathSync(
    join(homedir(), "Library/Application Support/orca"),
  );
  const oldWorker = Number(readFileSync(join(stateDir, "worker.lock"), "utf8"));
  const oldProcess = originalProcess(oldWorker),
    hostPid = Number(oldProcess.split(/\s+/)[0]);
  need(
    oldProcess.endsWith(" " + loader),
    "Legacy writer is not the installed Orca plugin child",
  );
  const ps = execFileSync("/bin/ps", ["-ww", "-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  });
  const settledPredecessor =
    action === "prepare-after-settlement"
      ? liveSettledCandidate({ psOutput: ps, workerPid: oldWorker })
      : null;
  const oldRoot = realpathSync(settledPredecessor ? settledPredecessor.candidateRoot : recovered ? join(releaseParent,"r8-restart-278","ordinary") : ordinaryR13 ? join(ordinaryR13Record.root, "ordinary") : atomic ? join(releaseParent, "owner-pilot-v5-" + atomicRelease, "candidate")
    : initialSchema === 6 ? join(releaseParent, "owner-pilot-v5-r4/rollback") : join(repo, "dist/cingcing"));
  need(
    dirname(stage) === releaseParent,
    "Stage under the existing unwatched release archive",
  );
  if (!settledPredecessor) verifyLivePackage(releaseParent, oldRoot, initialSchema, atomic, recovered, ordinaryR13);
  const contexts = ps
    .split("\n")
    .map((s) => s.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
    .filter(
      (m) =>
        m &&
        Number(m[2]) === oldWorker &&
        m[3].endsWith(" " + join(oldRoot, "context-worker.mjs")),
    );
  need(contexts.length === 1, "Cannot identify a unique live Context child");
  for (const name of [
    "conversations.sqlite",
    "conversations.sqlite.owner.sqlite",
  ])
    assert.deepEqual(
      writableHolders(join(stateDir, name)),
      [Number(contexts[0][1])],
      "Unexpected production SQLite writer",
    );
  const state = JSON.parse(readFileSync(join(stateDir, "state.json")));
  // Optional reviewed deployment input. It names an existing group and account
  // scope. The candidate still needs a separate confirmation in the host panel.
  const managedGroupRouting = proposals["--managed-group-proposal"]
    ? JSON.parse(readFileSync(proposals["--managed-group-proposal"], "utf8"))
    : undefined;
  if (managedGroupRouting !== undefined) {
    need(managedGroupRouting && Array.isArray(managedGroupRouting.groups) && managedGroupRouting.groups.length > 0 &&
      managedGroupRouting.groups.every((g) => state.projects.some((p) =>
        p.id === g.projectId && p.status === "active" && p.appId === g.appId &&
        p.ownerId === g.ownerId && p.allowedChatIds.includes(g.chatId))),
      "Use an existing project, app, owner and approved Feishu group");
  }
  // The ordinary r13 predecessor owns the same physical ledger the R10-era
  // anchor bound, so its reservation is verified against the file — not
  // demanded pristine.
  const original = pilotProject(state, (atomic || recovered || ordinaryR13 || settledPredecessor) && identity(join(stateDir, "conversations.sqlite")));
  const dbFile = join(stateDir, "conversations.sqlite");
  // The settled predecessor's full evidence chain, read-only: P1's manifest
  // and recorded writer generation against the live writer, and Core's
  // settlement against the P1 site record's pin, field by field.
  const settledEvidence = settledPredecessor
    ? assertSettledPredecessor({
        state,
        ledgerFile: dbFile,
        predecessor: settledPredecessor,
      })
    : null;
  // Optional reviewed Claude proposal for the anchor project: read-only toward
  // Core and the ledger. It requires the pilot route formally closed in Core
  // and the pilot physically settled in its ledger; the handover record itself
  // is appended only by the trusted writer at the switch step.
  const managedClaude = proposals["--managed-claude-proposal"]
    ? claudeHandoverProposal({
        file: proposals["--managed-claude-proposal"],
        state,
        projectId: original.projectId,
        settlement: pilotSettlement({ ledgerFile: dbFile, state, projectId: original.projectId }),
      })
    : null;
  // Optional retired-tail settlement pin, derived read-only from the original
  // binding. The Core message id is the one verified on site — never chosen by
  // words or recency; the owner, chat, tail activation and physical ledger
  // come from the anchor's own records and are verified whole before the pin
  // exists.
  const ownerSettlementSitePin = settledPredecessor
    ? settledEvidence.pin
    : proposals["--owner-settlement-message-id"]
    ? ownerPilotSettlementSite({
        state,
        projectId: original.projectId,
        ledgerFile: dbFile,
        messageId: proposals["--owner-settlement-message-id"],
      })
    : undefined;
  verifyStartingJournal(stateDir, initialSchema);
  need(sqliteFacts(dbFile) === initialSchema, "Wrong predecessor schema");
  if (initialSchema === 6 && !atomic && !recovered && !ordinaryR13 && !settledPredecessor) {
    const prior = JSON.parse(readFileSync(join(dirname(oldRoot), "fallback-established.json")));
    need(prior.stage === dirname(oldRoot) && prior.sqliteId === identity(dbFile),
      "R4 established ledger mismatch");
  }
  if (ordinaryR13) {
    // Bind the ordinary predecessor to the physical ledger the approved r13
    // writer owns, before anything else trusts the live plugin.
    need(identity(dbFile) === ordinaryR13Record.record.sqliteId &&
      identity(join(stateDir, "conversations.sqlite.owner.sqlite")) === ordinaryR13Sqlite.ownerSqliteId,
      "r13-diagnostics-280 physical ledger changed");
  }
  need(
    state.contextService?.projectIds?.includes(original.projectId),
    "Pilot project is not enrolled in the original Context",
  );
  if (["r10","r11-selection"].includes(atomicRelease))
    need(state.ownerIndependentTrial?.operationId &&
      ownerOperations(state).at(-1) === state.ownerIndependentTrial && !state.ownerIndependentReplyClaims?.length,
      "Expected the original R10 independent operation with no reply claims");
  // The Claude ledger evidence the fallback later verifies: the physical
  // identity of the ledger Core had already fixed (null when none existed —
  // recorded explicitly, so a later file can qualify only through the seal
  // receipt, never by its presence), and the authorized selection scope.
  const claudeLedgerPath = join(stateDir, "managed-claude.sqlite");
  const claudeRoutingSelectionIds = claudeSelectionProjectIds(stateDir);
  const site = {
    initialSchema,
    claudeLedgerId: absent(claudeLedgerPath)
      ? null
      : identity(claudeLedgerPath),
    ...(claudeRoutingSelectionIds && {
      claudeRoutingSelection: claudeRoutingSelectionIds,
    }),
    ...(["r10","r11-selection"].includes(atomicRelease) && {independentR10Operation: state.ownerIndependentTrial?.operationId}),
    ...(atomicRelease === "r9" && {independentR9Operation: ownerOperations(state).at(-1)?.operationId}),
    ...(recovered && {recoveredR8:{operationId:recovered.operationId,port:recovered.baseline.port}}),
    ...(ordinaryR13 && {ordinaryR13:{release:"r13-diagnostics-280", commit:ordinaryR13Commit,
      approvalFingerprint:ordinaryR13Approval.fingerprint, asarSha256:ordinary281HostHash}}),
    ...(settledPredecessor && {ownerPilotSettledCandidate: {
      stage: settledPredecessor.p1Stage,
      candidate: settledPredecessor.candidateRoot,
      artifactsSha: settledEvidence.artifactsSha,
    }}),
    ...((recovered || ordinaryR13 || settledPredecessor || ["r7","r8","r9","r10","r11-selection"].includes(atomicRelease)) && {connectedAtPrepare:recovered ? recovered.restart.activeProjects : connectedProjects(state)}),
    activeProjects: state.projects.filter(p => p.status === "active").map(p => p.id),
    restrictedExecutable: launch.executableIdentity,
    stage,
    home: realpathSync(homedir()),
    hostProfile,
    oldRoot,
    oldWorker,
    oldContext: Number(contexts[0][1]),
    hostPid,
    hostProcess: originalProcess(hostPid),
    loaderHash: sha(readFileSync(loader)),
    stateDir,
    stateDirId: identity(stateDir, true),
    sqliteId: identity(dbFile),
    oldRootId: identity(oldRoot, true),
    manifestHash: sha(readFileSync(join(oldRoot, "orca-plugin.json"))),
    cliHash: sha(readFileSync(join(oldRoot, "cli.mjs"))),
    retiredCandidate: join(stage, "retired-pilot-root"),
    // The settled predecessor is a staged candidate: it archives into its own
    // P1 stage (as the atomic candidates do), never under the new stage where
    // retiredCandidate names this release's own candidate for re-verification.
    retiredRoot: (atomic || settledPredecessor) ? join(dirname(oldRoot), "retired-pilot-root") : join(stage, "retired-prepilot-root"),
    candidate: join(stage, "candidate"),
    backup: join(stage, "stopped-backup"),
    fallback: join(stage, "rollback"),
    ...(managedGroupRouting ? { managedGroupRouting } : {}),
    ...(managedClaude ? { managedClaudeRouting: managedClaude.proposal, managedClaudeHandover: managedClaude.handover } : {}),
    ...(ownerSettlementSitePin ? { ownerPilotSettlementSite: ownerSettlementSitePin } : {}),
    ...original,
  };
  assertHost(site);
  const host = hostQuery(site, ["status"]);
  need(
    host.app.pid === hostPid && host.runtime.appVersion === (ordinaryR13 || settledPredecessor ? "1.4.281" : recovered || ["r9","r10","r11-selection"].includes(atomicRelease) ? "1.4.278" : "1.4.267"),
    "Unexpected running publish host",
  );
  site.runtimeId = host.runtime.runtimeId;
  if (recovered) {
    checkRecoveredWriter(site,state,recovered);
    assertReleaseConnections(state,site);
  }
  if (atomic) {
    const { ports } = await createOwnerDomainResolver({}).resolveOwnerDomain({
      namespaceOwnerRoot: stateDir, stateDirectory: stateDir,
    });
    site.atomicPredecessor = { ...atomic, stage: dirname(oldRoot), ports };
    const live = assertLiveAtomic(site);
    if (atomicRelease === "r11-selection") {
      const observed = liveConnectionSets(live, state, site);
      site.connectedAtPrepare = [...new Set([...site.connectedAtPrepare, ...observed.connected, ...observed.unknown])];
      requireObservedConnections(observed.connected, site.connectedAtPrepare, "handoff_connections_unrecovered");
      assertReleaseConnections(live,site);
      assertReleaseConnections(state,site);
      assertTargetConnections(state,site);
      assertAtomicPilotStopped(site,state);
    }
  }
  const current = hostQuery(site, ["plugin", "list"]).plugins.filter(
    (p) => p.pluginKey === "local.cingcing",
  );
  need(
    current.length === 1 &&
      current[0].isDev &&
      current[0].status === "running" &&
      !current[0].needsReconsent,
    "Original plugin is not current",
  );
  for (const revision of [base, "71cc46a", "1339f80", ...(ordinaryR13 ? [ordinaryR13Commit] : []), ...(["r9","r10","r11-selection"].includes(atomicRelease) ? ["f228e94ed05c97b656441e2680b315319b0d86b2"] : []), ...(["r10","r11-selection"].includes(atomicRelease) ? ["c30283aab219159de65826f9497f18a8221a1b02"] : []), ...(atomicRelease === "r11-selection" ? ["52db3e0f30e3181ca8c81ce3c46805beadad6cdf"] : [])])
    execFileSync("git", ["merge-base", "--is-ancestor", revision, "HEAD"], {
      cwd: root,
    });
  mkdirSync(stage, { mode: 0o700 });
  const buildDir = mkdtempSync(join(tmpdir(), "cingcing-pilot-build-"));
  try {
    execFileSync(process.execPath, ["scripts/build.mjs"], {
      cwd: root,
      env: { ...cleanEnv, CINGCING_BUILD_DIR: buildDir },
      stdio: "inherit",
    });
    cpSync(buildDir, site.fallback, { recursive: true });
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
  cpSync(site.fallback, site.candidate, { recursive: true });
  site.candidateId = identity(site.candidate, true);
  await bundleOwnerPair(root, site);
  // Every URL-literal neighbor the paired entries name must exist beside
  // them before the site is recorded; the fallback's legacy `./v5/main.mjs`
  // is the recorded lineage exception (the old pair is copied into place
  // below, for pre-v6 sites only).
  assertBundleNeighbors(site.candidate, ["main.mjs"]);
  assertBundleNeighbors(site.fallback, ["main.mjs"], ["v5/main.mjs"]);
  // A never-activated trial must not force a schema migration to restore service.
  if (initialSchema === 5) {
    const oldPair = join(site.fallback, "v5");
    mkdirSync(oldPair, { mode: 0o700 });
    for (const name of [
      "main.mjs",
      "context-worker.mjs",
      "feishu-ws-worker.mjs",
      "cli.mjs",
    ])
      copyFileSync(
        join(oldRoot, name),
        join(oldPair, name),
        constants.COPYFILE_EXCL,
      );
  }
  jsonFile(specFile, site);
  jsonFile(join(stage, "artifacts.json"), {
    candidate: manifest(site.candidate),
    rollback: manifest(site.fallback),
  });
  jsonFile(join(stage, "prepared.json"), {
    base,
    source: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    runtimeId: site.runtimeId,
    oldWorker,
    oldContext: site.oldContext,
    oldRoot,
    oldManifestSha256: settledEvidence ? settledEvidence.artifactsSha : recovered ? recoveredPackageHash : ordinaryR13 ? ordinaryR13RecordHash : atomic ? atomicInventories.get(atomicRelease) : initialSchema === 6 ? r4ArtifactsHash : liveListDigest,
    audit: auditBalances(hostProfile),
    projects: state.projects.length,
    active: state.projects.filter((p) => p.status === "active").length,
    connected: state.projects.filter((p) => p.connectionStatus === "connected")
      .length,
    sqlite: initialSchema,
  });
  console.log(
    JSON.stringify({
      stage,
      candidate: site.candidate,
      rollback: site.fallback,
      oldWorker,
      oldContext: site.oldContext,
    }),
  );
} else if (["verify", "verify-packages", "verify-rollback-state"].includes(action)) {
  need(!flags.length, "Unexpected flags");
  const spec = JSON.parse(readFileSync(specFile));
  need(spec.stage === stage, "Wrong release root");
  const migrationPin = verifyManifests(spec);
  // Verify the executable-only migration before any host/writer observation:
  // a stage whose review, predecessor, package tree, workspace or session
  // identity drifted never reaches the stop decision.
  if (action === "verify" && migrationPin) {
    const state = JSON.parse(readFileSync(join(spec.stateDir, "state.json")));
    assertFrozenExecutableMigration(spec, { state });
  }
  if (action === "verify-rollback-state") {
    console.log(JSON.stringify(verifyRollbackState(spec, !absent(join(stage, "candidate-attempt.json")))));
  } else console.log("Both staged packages match the release manifest");
  if (action === "verify" && spec.ownerPilotHandoverPredecessor?.mode === "dead") {
    // The dead-predecessor verify: no live items — the whole-host restart
    // killed the recorded writer pair, so only the evidence chain itself is
    // re-run (records, incarnation, residual-lock identity, generation,
    // manifests, ledger holders, unloaded registration, Core's tail) and the
    // starting journal. assertRetired is seal's business, after the archive.
    assertHost(spec);
    deadHandoverPredecessor({
      failedStage: spec.ownerPilotHandoverPredecessor.stage,
      stateDir: spec.stateDir,
      state: JSON.parse(readFileSync(join(spec.stateDir, "state.json"))),
      host: {
        hostPid: spec.hostPid,
        runtimeId: spec.runtimeId,
        hostProcess: spec.hostProcess,
      },
      pluginList: hostQuery(spec, ["plugin", "list"]).plugins,
    });
    verifyStartingJournal(spec.stateDir, spec.initialSchema);
    console.log("Dead predecessor evidence re-verified");
  } else if (action === "verify") {
    if (spec.admissionGate) {
      need(absent(join(spec.backup, "handoff.json")), "The stopped observation is already sealed");
      rmSync(stagedStopReceipt(spec), { force: true });
    }
    assertHost(spec);
    const host = hostQuery(spec, ["status"]);
    need(
      host.app.pid === spec.hostPid &&
        host.runtime.runtimeId === spec.runtimeId,
      "STOP BLOCKED: host binding changed",
    );
    const plugin = hostQuery(spec, ["plugin", "list"]).plugins.filter(
      (p) => p.pluginKey === "local.cingcing",
    );
    need(
      plugin.length === 1 &&
        plugin[0].isDev &&
        plugin[0].status === "running" &&
        !plugin[0].needsReconsent,
      "STOP BLOCKED: original plugin not running",
    );
    need(
      identity(spec.oldRoot, true) === spec.oldRootId &&
        identity(spec.stateDir, true) === spec.stateDirId,
      "STOP BLOCKED: original directories changed",
    );
    verifyLivePackage(dirname(stage), spec.oldRoot, spec.initialSchema, spec.atomicPredecessor, spec.recoveredR8, Boolean(spec.ordinaryR13), spec.ownerPilotSettledCandidate, spec.ownerPilotHandoverPredecessor);
    const live = spec.atomicPredecessor ? assertLiveAtomic(spec) : undefined;
    verifyStartingJournal(spec.stateDir, spec.initialSchema);
    const worker = originalProcess(spec.oldWorker),
      child = originalProcess(spec.oldContext);
    need(
      Number(readFileSync(join(spec.stateDir, "worker.lock"), "utf8")) ===
        spec.oldWorker &&
        Number(worker.split(/\s+/)[0]) === spec.hostPid &&
        worker.endsWith(" " + loader) &&
        Number(child.split(/\s+/)[0]) === spec.oldWorker &&
        child.endsWith(" " + join(spec.oldRoot, "context-worker.mjs")),
      "STOP BLOCKED: original writer changed",
    );
    const sql = join(spec.stateDir, "conversations.sqlite");
    for (const path of [sql, sql + ".owner.sqlite"])
      assert.deepEqual(
        writableHolders(path),
        [spec.oldContext],
        "STOP BLOCKED: unexpected SQLite writer",
      );
    need(
      identity(sql) === spec.sqliteId &&
        ["-wal", "-shm", "-journal"].every((ext) => absent(sql + ext)) &&
        sqliteFacts(sql) === (spec.initialSchema ?? 5),
      "STOP BLOCKED: original ledger unavailable",
    );
    const state = JSON.parse(readFileSync(join(spec.stateDir, "state.json")));
    checkWorkerOutboxFallback(join(spec.stateDir, "state.json"), join(spec.candidate, "main.mjs"));
    verifyRollbackState(spec, false);
    need(
      pilotProject(state, (spec.atomicPredecessor || spec.recoveredR8 || spec.ordinaryR13 || spec.ownerPilotSettledCandidate) && spec.sqliteId).scopeDigest === spec.scopeDigest &&
        state.contextService?.projectIds?.includes(spec.projectId),
      "STOP BLOCKED: project or namespace changed",
    );
    auditBalances(spec.hostProfile);
    const active = state.projects.filter((p) => p.status === "active");
    console.log(
      JSON.stringify({
        hostPid: spec.hostPid,
        mainPid: spec.oldWorker,
        contextPid: spec.oldContext,
        active: active.length,
        [spec.admissionGate ? "persistedConnected" : "connected"]:
          active.filter((p) => p.connectionStatus === "connected").length,
        targetTransport: active.find((p) => p.id === spec.projectId)
          ?.connectionStatus,
        schema: spec.initialSchema ?? 5,
      }),
    );
    assert.deepEqual(spec.restrictedExecutable, launch.executableIdentity, "Release executable pin differs");
    verifyRestrictedArtifact();
    if (spec.recoveredR8) checkRecoveredWriter(spec,state,readRecoveredR8(dirname(stage)));
    if (spec.atomicPredecessor || spec.recoveredR8) assertAtomicPilotStopped(spec, state);
    if (spec.admissionGate) {
      const observed = stagedPredecessorSnapshot(spec, spec.oldWorker, spec.oldRoot);
      const evidence = liveHandoverPredecessor({
        stateDir: spec.stateDir, state: observed.state,
        host: { hostPid: spec.hostPid, runtimeId: spec.runtimeId, hostProcess: spec.hostProcess },
      });
      if (spec.admissionGate.rosterAuthority) {
        need(evidence.predecessorStage === spec.ownerPilotHandoverPredecessor.stage,
          "Staged predecessor changed");
        withStagedRosterAuthority(evidence.predecessorStage, spec.stateDir, observed.state,
          evidence.fileSha256, (predecessor, authority) => {
            const currentGate = bindPredecessorFault(predecessor, observed.state, observed.snap,
              spec.admissionGate.fault?.id ?? null, authority);
            assert.deepEqual(currentGate, spec.admissionGate, "Predecessor roster evidence changed");
          }, { successorStage: stage, creationReview: spec.admissionGate.creationReview });
      }
      const ready = checkStagedConnections(spec, observed.state, observed.snap, spec.admissionGate.fault);
      // Refresh only the observation of the exact fault bound at prepare.
      recordStagedStop(spec, ready);
      console.log(JSON.stringify({ liveConnected: ready.length, fault: spec.admissionGate.fault }));
    } else if (spec.recoveredR8 || spec.ordinaryR13 || spec.ownerPilotSettledCandidate || ["r7","r8","r9","r10","r11-selection"].includes(spec.atomicPredecessor?.release)) {
      const verified = verifiedConnections(spec);
      assertReleaseConnections(state, spec, verified);
      const online = connectedProjects(state);
      if (spec.atomicPredecessor?.release === "r11-selection") {
        const observed = liveConnectionSets(live, state, spec);
        for (const id of [...observed.connected, ...observed.unknown]) if (!online.includes(id)) online.push(id);
        requireObservedConnections(observed.connected, [...verified, ...online], "handoff_connections_unrecovered");
        assertReleaseConnections(live,spec,[...verified,...online]);
        assertReleaseConnections(state,spec,online);
      }
      if (online.some(id => !verified.includes(id)))
        appendFileSync(join(stage, "prestop-connections.jsonl"), JSON.stringify(online) + "\n", {mode:0o600});
      console.log(JSON.stringify({unprotectedOffline: unprotectedOfflineIds(state, spec, verified)}));
    } else if (spec.activeProjects) assertReleaseConnections(state, spec);
    console.log(
      "Read-only pre-stop checks passed; a current operator decision is still required",
    );
  }
} else if (action === "seal") {
  need(
    flags.join(" ") ===
      "--stable-administrator-inputs --no-independent-config-server",
    "The trusted host administrator must confirm the two restricted startup assumptions",
  );
  const spec = JSON.parse(readFileSync(specFile));
  need(spec.stage === stage, "Wrong release root");
  const migrationPin = verifyManifests(spec);
  if (migrationPin) {
    const state = JSON.parse(readFileSync(join(spec.stateDir, "state.json")));
    assertFrozenExecutableMigration(spec, { state });
  }
  // Dead-handover seal: the whole-host restart may leave the dead writer's
  // own worker.lock as a residue in the state directory. It is evidence of
  // the interrupted generation, so seal retires it into the new stage by
  // rename — content preserved verbatim, never deleted, and only the
  // recorded dead predecessor writer's own lock qualifies. A live writer's
  // lock, a foreign pid or any other residual refuses here unchanged.
  // Every read-only quiescence gate runs BEFORE the rename, so a quiescence
  // refusal can never leave the rename already written; the retirement
  // target must be free and the residue must be a plain unlinked file (a
  // symlink or hardlink refuses) before it moves.
  const stalePath = join(spec.stateDir, "worker.lock");
  if (spec.ownerPilotHandoverPredecessor?.mode === "dead" && !absent(stalePath)) {
    const lockPid = Number(readFileSync(stalePath, "utf8").trim());
    need(
      Number.isSafeInteger(lockPid) && lockPid === spec.oldWorker,
      "Residual worker.lock does not name the dead predecessor writer",
    );
    const pred = spec.ownerPilotHandoverPredecessor;
    const gone = (pid, recordedLine) =>
      exited(pid) ||
      (recordedLine !== undefined && originalProcess(pid) !== recordedLine);
    need(
      gone(spec.oldWorker, pred.generation?.main) &&
        gone(spec.oldContext, pred.generation?.context),
      "Residual worker.lock's writer generation is not all dead",
    );
    assertQuiescentHostReadonly(spec);
    need(
      absent(join(stage, "stale-worker-lock.json")),
      "Residual worker.lock's retirement target already exists",
    );
    const lockStat = lstatSync(stalePath);
    need(
      lockStat.isFile() && lockStat.nlink === 1,
      "Residual worker.lock is not a plain unlinked file",
    );
    renameSync(stalePath, join(stage, "stale-worker-lock.json"));
  }
  checkQuiescentHost(spec);
  const cutoverLock = writerExclusion(spec.stateDir);
  try {
    if (spec.atomicPredecessor || spec.recoveredR8) {
      if (spec.atomicPredecessor?.release === "r11-selection")
        need([spec.projectId,...spec.connectedAtPrepare].every(id=>verifiedConnections(spec).includes(id)),
          "Missing current maintenance pre-stop observation");
      if (spec.atomicPredecessor) assertAtomicHandoff(spec);
      const state = JSON.parse(readFileSync(join(spec.stateDir, "state.json")));
      if (spec.recoveredR8) checkRecoveredBaseline(spec,state,readRecoveredR8(dirname(stage)));
      assertAtomicPilotStopped(spec, state);
    }
    const currentAudit = auditBalances(spec.hostProfile);
    assert.deepEqual(spec.restrictedExecutable, launch.executableIdentity, "Release executable pin differs");
    verifyRestrictedArtifact();
    verifyStartingJournal(spec.stateDir, spec.initialSchema);
    const dbFile = join(spec.stateDir, "conversations.sqlite");
    for (const suffix of ["-wal", "-shm", "-journal"])
      need(absent(dbFile + suffix), "SQLite snapshot is not standalone");
    const lock = join(spec.stateDir, "conversations.sqlite.owner.sqlite");
    need(!absent(lock), "Expected existing Context ownership database");
    const ownerDb = new DatabaseSync(lock, { timeout: 0 });
    ownerDb.exec("BEGIN EXCLUSIVE");
    try {
      need(sqliteFacts(dbFile) === (spec.initialSchema ?? 5), "Unexpected predecessor schema");
      const state = JSON.parse(readFileSync(join(spec.stateDir, "state.json")));
      const stagedPredecessor = spec.admissionGate && stagedStopEvidence(spec);
      if (spec.admissionGate) {
        assertStagedBindings(spec, state);
        if (spec.admissionGate.rosterAuthority)
          withStagedRosterAuthority(spec.ownerPilotHandoverPredecessor.stage, spec.stateDir, state,
            undefined, (predecessor, authority) => {
              const expected = qualifyStagedRoster(predecessor, state, authority);
              need(expected.rosterAuthority === spec.admissionGate.rosterAuthority &&
                JSON.stringify(expected.bindings) === JSON.stringify(spec.admissionGate.bindings),
                "Predecessor roster evidence changed before sealing");
            }, { successorStage: stage, creationReview: spec.admissionGate.creationReview });
        assertLedgerExecutorsStopped(spec);
      }
      need(
        pilotProject(state, (spec.atomicPredecessor || spec.recoveredR8 || spec.ordinaryR13 || spec.ownerPilotSettledCandidate) && spec.sqliteId).scopeDigest === spec.scopeDigest,
        "Approved scope changed",
      );
      // The Claude ledger beside Core's: what prepare staged, Core's fixed
      // identity, read-only integrity and structure — before anything is copied.
      const claudeLedger = sealedClaudeLedger({ stateDir: spec.stateDir, claudeLedgerId: spec.claudeLedgerId, core: state });
      mkdirSync(spec.backup, { mode: 0o700 });
      const files = {};
      for (const name of ["state.json", "conversations.sqlite", ...(spec.initialSchema === 6 ? ["credential-intents.json"] : [])]) {
        const file = join(spec.stateDir, name),
          copy = join(spec.backup, name);
        copyFileSync(file, copy, constants.COPYFILE_EXCL);
        files[name] = sha(readFileSync(copy));
      }
      // The paired copy is evidence and controlled recovery input only; it is
      // recorded under the live file's identity, never its own.
      const claudeLedgerCopy = claudeLedger && copyClaudeLedgerBackup(spec.stateDir, spec.backup, claudeLedger);
      checkQuiescentHost(spec, cutoverLock);
      for (const [name, hash] of Object.entries(files))
        need(
          sha(readFileSync(join(spec.stateDir, name))) === hash,
          "State changed during backup",
        );
      for (const suffix of ["-wal", "-shm", "-journal"])
        need(absent(dbFile + suffix), "Snapshot changed during backup");
      jsonFile(join(spec.backup, "handoff.json"), {
        stage,
        ...(migrationPin && { managedClaudeMigration: migrationPin }),
        runtimeId: spec.runtimeId,
        oldWorker: spec.oldWorker,
        oldContext: spec.oldContext,
        ...(stagedPredecessor && {
          stagedPredecessorSha: stagedPredecessor.hash,
          connectedBeforeStop: stagedPredecessor.ready,
        }),
        ...((!stagedPredecessor && (spec.recoveredR8 || spec.ordinaryR13 || spec.ownerPilotSettledCandidate || ["r7","r8","r9","r10","r11-selection"].includes(spec.atomicPredecessor?.release))) && {
          connectedBeforeStop:[...new Set([...verifiedConnections(spec), ...connectedProjects(state)])],
        }),
        claudeLedger: claudeLedgerCopy ?? null,
        stableAdministratorInputs: true,
        independentConfigServer: "absent",
        files,
        audit: currentAudit,
        time: new Date().toISOString(),
      });
    } finally {
      ownerDb.exec("ROLLBACK");
      ownerDb.close();
    }
  } finally {
    cutoverLock.release();
  }
  console.log("Stopped-state handoff verified; original data remains in place");
}

if (action === "switch-claude-handover") {
  // The explicit switch step. Staging verifies the current settlement and the
  // current binding read-only first; only then is the sole trusted writer (the
  // running candidate's own handler) asked to append the Core handover.
  need(!flags.length, "Unexpected flags");
  const spec = JSON.parse(readFileSync(specFile));
  need(spec.stage === stage, "Wrong release root");
  verifyManifests(spec);
  assertHost(spec);
  assertRetired(spec);
  const handover = spec.managedClaudeHandover;
  need(handover, "Stage carries no Claude handover candidate");
  const switched = readSwitched(stage);
  need(!switched || switched.stage === stage, "Foreign switch receipt");
  const host = hostQuery(spec, ["status"]);
  need(
    host.app.pid === spec.hostPid && host.runtime.runtimeId === spec.runtimeId,
    "Wrong host",
  );
  const p = Number(readFileSync(join(spec.stateDir, "worker.lock"), "utf8"));
  need(
    Number(originalProcess(p).split(/\s+/)[0]) === spec.hostPid &&
      originalProcess(p).endsWith(" " + loader),
    "Wrong Main writer",
  );
  const ps = execFileSync("/bin/ps", ["-ww", "-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  });
  const children = ps
    .split("\n")
    .map((s) => s.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
    .filter(
      (m) =>
        m &&
        Number(m[2]) === p &&
        m[3].endsWith(" " + join(spec.candidate, "context-worker.mjs")),
    );
  const ledgerFile = join(spec.stateDir, "conversations.sqlite");
  need(
    children.length === 1 && identity(ledgerFile) === spec.sqliteId,
    "Candidate Context unavailable or ledger replaced since prepare",
  );
  // The candidate start in front of this step, from its trusted records (the
  // attempt and the recorded writer; owner-pilot-site.mjs candidateGeneration),
  // the one record-candidate took. Its start is read from ps's lstart, the
  // system zone's clock: a TZ set for the publisher would misdate it.
  need(!process.env.TZ, "The publisher's TZ would misdate the candidate's start");
  need(
    !absent(join(stage, "candidate-writer.json")) && !absent(join(stage, "candidate-attempt.json")),
    "Record the candidate writer before the switch",
  );
  const generation = candidateGeneration(spec, p, Number(children[0][1]));
  if (!absent(join(stage, "candidate-complete.json")))
    assert.deepEqual(
      JSON.parse(readFileSync(join(stage, "candidate-complete.json"))).generation,
      generation,
      "Completed writer identity changed",
    );
  const intent = readIntent(stage);
  // Read-only: the Core state on disk, the writer's own view, the ledger.
  const state = JSON.parse(readFileSync(join(spec.stateDir, "state.json")));
  const snapshot = hostQuery(spec, ["plugin", "dev", "request", spec.candidate, "snapshot"]).result;
  const settlement = pilotSettlement({ ledgerFile, state, projectId: handover.projectId });
  const refused = claudeHandoverSwitchRefusal({ handover, state, settlement, snapshot, switched, stage, candidate: { generation, intent } });
  need(!refused, refused?.message);
  // The authorization is written once, before the writer can be asked: this
  // start, these digests. Never for a candidate derived while the handover was
  // already in effect — that one is only verified; a lost receipt is re-issued
  // only against it.
  if (!handover.inEffect && !intent)
    jsonFile(join(stage, intentFile), {
      stage,
      generation,
      projectId: handover.projectId,
      anchorDigest: handover.anchorDigest,
      activationsDigest: handover.activationsDigest,
      writtenAt: Date.now(),
    });
  // Only the unchanged, settled site reaches the sole trusted writer. A
  // candidate derived while the handover was already in effect is verified;
  // a handover this stage decided before its receipt was lost is only
  // re-issued from Core's record and the writer's view — the writer is asked
  // for nothing, the receipt says so.
  const { entry, decided, reissued } = claudeHandoverSwitchEntry({
    handover,
    live: ownerPilotHandoverInEffect(state, handover.projectId),
    decide: () =>
      hostQuery(spec, [
        "plugin", "dev", "request", spec.candidate, "decide-owner-pilot-claude-handover",
        "--data", JSON.stringify({ projectId: handover.projectId }), "--timeout-ms", "60000",
      ]).result,
  });
  const after = JSON.parse(readFileSync(join(spec.stateDir, "state.json")));
  const snapshotAfter = hostQuery(spec, ["plugin", "dev", "request", spec.candidate, "snapshot"]).result;
  const receipt = claudeHandoverSwitchReceiptRefusal({ handover, entry, state: after, snapshot: snapshotAfter });
  need(!receipt, receipt?.message);
  // The receipt names the project the writer decided for, and the candidate
  // start it was decided or re-issued for.
  jsonFile(join(stage, switchedFile), {
    stage,
    runtimeId: spec.runtimeId,
    sqliteId: spec.sqliteId,
    generation,
    entry: { projectId: handover.projectId, ...entry },
    settlement: settlement.facts,
    decided,
    ...(reissued && { reissued: true }),
    time: new Date().toISOString(),
  });
  console.log(
    "Claude handover " +
      (decided
        ? "appended by the trusted writer"
        : reissued
          ? "already in effect from this stage; receipt re-issued from Core's record and the writer's view"
          : "verified in effect") +
      "; pilot entries refuse until a trusted withdrawal",
  );
}

if (action === "record-candidate" || action === "observe-before-rollback") {
  need(!flags.length, "Unexpected flags");
  const spec = JSON.parse(readFileSync(specFile));
  verifyManifests(spec);
  assertHost(spec);
  assertRetired(spec);
  const host = hostQuery(spec, ["status"]);
  need(
    host.app.pid === spec.hostPid && host.runtime.runtimeId === spec.runtimeId,
    "Wrong host",
  );
  const snapshot = hostQuery(spec, [
    "plugin",
    "dev",
    "request",
    spec.candidate,
    "snapshot",
  ]).result;
  // The start is unavailable only for the handover this stage switched (or the
  // one its candidate was derived from); unknown or other reports are not current.
  const start = pilotStartCurrent(snapshot, {
    handover: spec.managedClaudeHandover,
    switched: readSwitched(stage),
  });
  need(!start, start?.message ?? "Controlled Main is not current");
  const p = Number(readFileSync(join(spec.stateDir, "worker.lock"), "utf8"));
  need(
    Number(originalProcess(p).split(/\s+/)[0]) === spec.hostPid &&
      originalProcess(p).endsWith(" " + loader),
    "Wrong Main writer",
  );
  const ps = execFileSync("/bin/ps", ["-ww", "-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  });
  const children = ps
    .split("\n")
    .map((s) => s.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
    .filter(
      (m) =>
        m &&
        Number(m[2]) === p &&
        m[3].endsWith(" " + join(spec.candidate, "context-worker.mjs")),
    );
  need(
    children.length === 1 &&
      sqliteFacts(join(spec.stateDir, "conversations.sqlite")) === 6,
    "Original candidate Context unavailable",
  );
  const receipt = {
    stage,
    pid: p,
    contextPid: Number(children[0][1]),
    startup: snapshot.worker.startup,
    connections: snapshot.worker.connections,
    sqliteId: identity(join(spec.stateDir, "conversations.sqlite")),
  };
  need(receipt.sqliteId === spec.sqliteId, "Replaced ledger");
  const name = join(stage, "candidate-writer.json");
  if (absent(name)) {
    need(action === "record-candidate", "Record the original candidate writer first");
    jsonFile(name, {...receipt, mainProcess:originalProcess(p), contextProcess:originalProcess(receipt.contextPid),
      ownerSqliteId:identity(join(spec.stateDir,"conversations.sqlite.owner.sqlite")),
      lockId:identity(join(spec.stateDir,"worker.lock"))});
  }
  else {
    const saved = JSON.parse(readFileSync(name));
    need(
      saved.pid === p && saved.contextPid === receipt.contextPid,
      "Writer generation changed",
    );
  }
  // With the start in front of this step known, a switch receipt of another
  // start (the same runtimeId, another attempt) is not current.
  const generation = candidateGeneration(spec, p, receipt.contextPid);
  const startOf = pilotStartCurrent(snapshot, {
    handover: spec.managedClaudeHandover,
    switched: readSwitched(stage),
    generation,
  });
  need(!startOf, startOf?.message ?? "Controlled Main is not current");
  if (action === "record-candidate") need(receipt.startup === "complete",
    "Writer recorded. Wait for complete recovery before starting a trial");
  const current = JSON.parse(readFileSync(join(spec.stateDir,"state.json")));
  const seal = JSON.parse(readFileSync(join(spec.backup,"handoff.json")));
  if (spec.admissionGate && action === "record-candidate") {
    need(seal.stagedPredecessorSha === stagedStopEvidence(spec).hash, "Sealed predecessor observation changed");
    if (spec.admissionGate.rosterAuthority || snapshot.candidateAdmission?.state === "pending")
      checkStagedConnections(spec, current, snapshot);
    assertFrozenCreationLedger(spec, current);
    if (snapshot.candidateAdmission?.state === "pending") {
      hostQuery(spec, ["plugin", "dev", "request", spec.candidate, "admit-candidate"]);
    } else need(snapshot.candidateAdmission?.state === "open", "Missing candidate admission gate");
    const complete = JSON.parse(readFileSync(join(stage, "candidate-complete.json")));
    assert.deepEqual(complete.generation, generation, "Completed writer identity changed");
    if (spec.admissionGate.rosterAuthority)
      assert.deepEqual(complete.roster, spec.activeProjects, "Completed candidate roster changed");
    console.log(JSON.stringify({
      ...receipt, admission: "open", unservedIngress: snapshot.candidateAdmission.unserved,
    }));
  } else if (action === "observe-before-rollback") {
    if (spec.connectedAtPrepare)
      need(Array.isArray(seal.connectedBeforeStop), "Missing sealed connection observation");
    need(spec.atomicPredecessor?.release === "r11-selection", "Unsupported maintenance predecessor");
    const completeFile = join(stage,"candidate-complete.json");
    if (!absent(completeFile)) assert.deepEqual(JSON.parse(readFileSync(completeFile)).generation, generation,
      "Completed writer identity changed");
    const sample = {generation,roster:spec.activeProjects,...liveConnectionSets(snapshot,current,spec),recordedAt:Date.now()};
    appendFileSync(join(stage,"rollback-connections.jsonl"),JSON.stringify(sample)+"\n",{mode:0o600});
    console.log(JSON.stringify({connected:sample.connected.length,unknown:sample.unknown.length}));
  } else {
    if (spec.connectedAtPrepare)
      need(Array.isArray(seal.connectedBeforeStop), "Missing sealed connection observation");
    let connected;
    if (spec.atomicPredecessor?.release === "r11-selection" || spec.independentR10Operation) {
      assertTargetConnections(snapshot, spec);
      assertTargetConnections(current, spec);
      ({connected} = liveConnectionSets(snapshot, current, spec));
      requireObservedConnections(connected, [spec.projectId, ...spec.connectedAtPrepare, ...seal.connectedBeforeStop],
        "handoff_connections_unrecovered");
    } else {
      assertReleaseConnections(current, spec, seal.connectedBeforeStop);
      connected = connectedProjects(current);
    }
    const completeFile = join(stage,"candidate-complete.json");
    if (absent(completeFile))
      jsonFile(completeFile,{generation,roster:spec.activeProjects,connected,
        artifactsSha256:sha(readFileSync(join(stage,"artifacts.json"))),recordedAt:Date.now()});
    else
      assert.deepEqual(JSON.parse(readFileSync(completeFile)).generation,generation,"Completed writer identity changed");
    console.log(JSON.stringify(receipt));
  }
}
if (action === "seal-rollback") {
  need(!flags.length, "Unexpected flags");
  const spec = JSON.parse(readFileSync(specFile));
  verifyManifests(spec);
  checkQuiescentHost(spec);
  retiredPluginRoot(
    spec.candidate,
    spec.retiredCandidate,
    spec.candidateId,
    spec.cliHash,
  );
  const attempted = !absent(join(stage, "candidate-attempt.json"));
  if (attempted) {
    const w = JSON.parse(readFileSync(join(stage, "candidate-writer.json")));
    need(
      w.stage === stage &&
        w.sqliteId === spec.sqliteId &&
        exited(w.pid) &&
        exited(w.contextPid),
      "Candidate exit unconfirmed",
    );
  } else {
    need(
      absent(join(stage, "candidate-writer.json")),
      "Unexpected candidate state before first activation",
    );
    verifyStartingJournal(spec.stateDir, spec.initialSchema);
  }
  assertSettledJournal(spec.stateDir);
  const cutover = writerExclusion(spec.stateDir);
  try {
    const db = new DatabaseSync(
      join(spec.stateDir, "conversations.sqlite.owner.sqlite"),
      { timeout: 0 },
    );
    try {
      db.exec("BEGIN EXCLUSIVE");
      if (spec.admissionGate?.rosterAuthority) {
        const current = stateAt(spec);
        assertStagedBindings(spec, current);
        assertFrozenCreationLedger(spec, current);
        const seal = JSON.parse(readFileSync(join(spec.backup, "handoff.json")));
        need(seal.stagedPredecessorSha === stagedStopEvidence(spec).hash, "Sealed predecessor observation changed");
      }
      const dir = join(stage, "postpilot-backup");
      mkdirSync(dir, { mode: 0o700 });
      const sql = join(spec.stateDir, "conversations.sqlite");
      const schema = sqliteFacts(sql);
      need(
        schema === (attempted ? 6 : (spec.initialSchema ?? 5)) &&
          ["-wal", "-shm", "-journal"].every((s) => absent(sql + s)),
        "Unexpected rollback ledger",
      );
      verifyRollbackState(spec, attempted);
      if (!attempted && (spec.atomicPredecessor || spec.recoveredR8)) {
        if (spec.atomicPredecessor) assertAtomicHandoff(spec);
        const state = JSON.parse(readFileSync(join(spec.stateDir, "state.json")));
        if (spec.recoveredR8) checkRecoveredBaseline(spec,state,readRecoveredR8(dirname(stage)));
        assertAtomicPilotStopped(spec, state);
      } else if (!attempted && spec.admissionGate) {
        const seal = JSON.parse(readFileSync(join(spec.backup, "handoff.json")));
        need(seal.stagedPredecessorSha === stagedStopEvidence(spec).hash, "Sealed predecessor observation changed");
        assertStagedBindings(spec, stateAt(spec));
      } else if (!attempted)
        need(
          !JSON.parse(readFileSync(join(spec.stateDir, "state.json")))
            .ownerPilotLedger,
          "Unexpected owner enrollment",
        );
      if (spec.admissionGate) assertLedgerExecutorsStopped(spec);
      else if (schema === 6) {
        const ledger = new DatabaseSync(sql, { readOnly: true });
        try {
          // Stop receipts must come from the actual registry. An unresolved
          // model submission can remain charged, but no launch may still own it.
          // The same determination the Claude handover switch makes.
          const release = managedExecutorRelease(ledger);
          need(!release, "Managed process cleanup unconfirmed");
        } finally {
          ledger.close();
        }
      }
      // The Claude ledger the approved candidate may have created: qualified
      // only here, against the fileId Core itself fixed, with the candidate
      // writer provably retired — and only when prepare explicitly recorded
      // that no ledger existed before the release. An old ledger keeps its
      // prepare identity and is verified, never re-qualified; a file nobody
      // can attribute refuses the rollback. The receipt is unoverwritable.
      let claudeLedger = null;
      {
        const claudeLedgerPath = join(spec.stateDir, "managed-claude.sqlite");
        const claudeLedgerLive = absent(claudeLedgerPath)
          ? null
          : identity(claudeLedgerPath);
        const evidenceFile = join(stage, "claude-ledger-evidence.json");
        const core = JSON.parse(readFileSync(join(spec.stateDir, "state.json")));
        if (spec.claudeLedgerId === null) {
          if (claudeLedgerLive) {
            need(attempted, "Claude ledger appeared without a candidate");
            const writer = JSON.parse(readFileSync(join(stage, "candidate-writer.json")));
            need(
              claudeLedgerPhase(core) === "fixed" &&
                claudeLedgerFileId(core) === sha(claudeLedgerLive),
              "Rollback Claude ledger is not the file Core fixed",
            );
            jsonFile(evidenceFile, {
              stage,
              stateDirId: spec.stateDirId,
              sqliteId: spec.sqliteId,
              runtimeId: spec.runtimeId,
              ledgerFileId: sha(claudeLedgerLive),
              writer: { pid: writer.pid, contextPid: writer.contextPid },
              time: new Date().toISOString(),
            });
          } else need(absent(evidenceFile), "Stale Claude ledger evidence");
        } else if (typeof spec.claudeLedgerId === "string") {
          need(absent(evidenceFile), "Claude ledger evidence may not replace the staged identity");
          need(claudeLedgerLive === spec.claudeLedgerId, "Old Claude ledger replaced since prepare");
        } else
          need(!claudeLedgerLive && absent(evidenceFile), "Unstaged Claude ledger requires a re-staged release");
        // Then by what it physically is, read-only: Core's fixed identity, a
        // standalone snapshot, full integrity, this route's structure. No file
        // is a site without a ledger only when Core records none.
        claudeLedger = claudeLedgerAt({ stateDir: spec.stateDir, core });
      }
      const files = {};
      for (const name of ["state.json", "conversations.sqlite", ...(spec.initialSchema === 6 ? ["credential-intents.json"] : [])]) {
        const path = join(spec.stateDir, name),
          backup = join(dir, name);
        copyFileSync(path, backup, constants.COPYFILE_EXCL);
        files[name] = sha(readFileSync(backup));
        need(sha(readFileSync(path)) === files[name], "Backup mismatch");
      }
      // The paired copy: evidence and controlled recovery input only, recorded
      // under the live file's identity; the fallback entry keeps verifying the
      // actual file and nothing replaces it.
      const claudeLedgerCopy = claudeLedger && copyClaudeLedgerBackup(spec.stateDir, dir, claudeLedger);
      checkQuiescentHost(spec, cutover);
      assertSettledJournal(spec.stateDir);
      const recovery = spec.atomicPredecessor?.release === "r11-selection" ?
        rollbackConnections(spec,attempted,JSON.parse(readFileSync(join(spec.backup,"state.json"))),
          JSON.parse(readFileSync(join(dir,"state.json")))) : undefined;
      jsonFile(join(dir, "handoff.json"), {
        ...(recovery && {connectionRecovery:recovery}), stage,
        ...(spec.admissionGate?.rosterAuthority && {
          rosterAuthority: spec.admissionGate.rosterAuthority,
          creationReviewSha256: spec.admissionGate.creationReview?.sha256 ?? null,
        }),
        runtimeId: spec.runtimeId,
        files,
        claudeLedger: claudeLedgerCopy ?? null,
        attempted,
        schema,
        audit: auditBalances(spec.hostProfile),
        time: new Date().toISOString(),
      });
    } finally {
      db.close();
    }
  } finally {
    cutover.release();
  }
  console.log(
    "Fallback may open the retained original ledger at the distinct release root",
  );
}
if (action === "reconcile") {
  need(!flags.length, "Unexpected flags");
  const spec = JSON.parse(readFileSync(specFile));
  assertHost(spec);
  assertRetired(spec);
  const snap = hostQuery(spec, [
    "plugin",
    "dev",
    "request",
    spec.fallback,
    "snapshot",
  ]).result;
  need(
    !snap.ownerPilotInspection && snap.worker?.startup === "complete",
    "Ordinary fallback unavailable",
  );
  const current = JSON.parse(readFileSync(join(spec.stateDir, "state.json")));
  const post = JSON.parse(
    readFileSync(join(stage, "postpilot-backup", "state.json")),
  );
  const before = absent(join(spec.backup, "state.json"))
    ? post
    : JSON.parse(readFileSync(join(spec.backup, "state.json")));
  validateProjectWorkerWatches(current.workerWatches, post.workerWatches);
  assert.deepEqual(
    current.ownerPilotLedger,
    post.ownerPilotLedger,
    "Owner approval anchor changed",
  );
  assert.deepEqual(current.ownerIndependentReplyClaims,post.ownerIndependentReplyClaims,
    "Independent trial reply claims changed");
  assert.deepEqual(current.ownerIndependentLoginRenewal,post.ownerIndependentLoginRenewal,"Independent additional login association changed");
  if (post.ownerIndependentTrial) assert.deepEqual(current.ownerIndependentTrial,post.ownerIndependentTrial,
    "Independent trial card or source association changed");
  if (post.ownerPilotRenewals) assert.deepEqual(current.ownerPilotRenewals,post.ownerPilotRenewals,
    "Owner trial history changed");
  if (post.ownerPilotRenewal) assert.deepEqual(current.ownerPilotRenewal,post.ownerPilotRenewal,
    "Renewed login authority/source association changed");
  if (post.ownerPilotSuccessor) assert.deepEqual(current.ownerPilotSuccessor,post.ownerPilotSuccessor,
    "Successor authority/source association changed");
  for (const name of ["messages", "deliveries", "decisions", "events"]) {
    const map = new Map(current[name].map((x) => [x.id, x]));
    for (const row of post[name]) {
      const seen = map.get(row.id);
      need(seen, "Missing retained Core ID");
      if (row.kind === "candidate_ingress_unserved")
        assert.deepEqual(seen, row, "Candidate ingress disposition changed");
      for (const field of [
        "projectId",
        "source",
        "target",
        "externalId",
        "replyTo",
        ...(row.kind === "worker-fault-notice"
          ? ["workerDispatchId", "workerOccurrence", "text", "attemptedAt", "sentAt", "errorCode"]
          : []),
      ])
        if (row[field] !== undefined) assert.deepEqual(seen[field], row[field]);
      if (row.status === "uncertain" || row.status === "sent")
        need(
          seen.status === row.status,
          "Original disposition changed; reconcile before retry",
        );
      if (row.kind === "worker-fault-notice" && row.status === "sending")
        need(seen.status === "uncertain", "Interrupted worker notice must stay unknown");
    }
  }
  const file = join(spec.stateDir, "conversations.sqlite");
  const releaseSchema = JSON.parse(
    readFileSync(join(stage, "postpilot-backup/handoff.json")),
  ).schema;
  need(
    sqliteFacts(file) === releaseSchema && identity(file) === spec.sqliteId,
    "Fallback ledger mismatch",
  );
  const db = new DatabaseSync(file, { readOnly: true });
  const backup = new DatabaseSync(
    join(stage, "postpilot-backup", "conversations.sqlite"),
    { readOnly: true },
  );
  try {
    for (const [table, columns] of [
      ...(backup.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_owner_successor_operations'").get()
        ? [["managed_owner_successor_operations", "operation,predecessor,successor,evidence,original_approval,owner_source"]] : []),
      ["messages", "id,project,channel,source_key"],
      ["tasks", "id,message"],
      ["managed_dispatches", "id,enrollment,source_key,message"],
      ["managed_turns", "id,submission_id,provider_turn"],
      ["managed_receipts", "session,receipt,turn_id"],
      ...(backup.prepare("PRAGMA user_version").get().user_version === 6
        ? [
            ["managed_restricted_logins", "enrollment,launch"],
            ["managed_enrollments", "id,conversation,approval,owner,authorization_version"],
            ["managed_enrollment_lifecycle", "enrollment,state,reason"],
            ["managed_launches", "id,enrollment,state,stop_receipt"],
          ]
        : []),
      [
        "managed_deliveries",
        "outbox_id,attempt_id,receipt_id,external_message_id",
      ],
    ]) {
      const rows = backup.prepare("SELECT " + columns + " FROM " + table).all();
      const primary = columns.split(",")[0];
      // Receipts are unique within their owning session.
      const query = db.prepare(
        "SELECT " +
          columns +
          " FROM " +
          table +
          " WHERE " +
          primary +
          "=?" +
          (table === "managed_receipts" ? " AND receipt=?" : ""),
      );
      for (const row of rows) {
        const match =
          table === "managed_receipts"
            ? query.get(row[primary], row.receipt)
            : query.get(row[primary]);
        need(match, "Missing retained SQLite fact");
        for (const key of Object.keys(row))
          if (row[key] !== null) assert.deepEqual(match[key], row[key]);
      }
    }
  } finally {
    db.close();
    backup.close();
  }
  // The Claude ledger beside Core's, read-only: Core's record of it unchanged,
  // the handover record only grown, every sealed row still there unchanged.
  const claude = claudeLedgerRetention({ stateDir: spec.stateDir, stage, current, post });
  let connectionRecovery;
  if (spec.admissionGate) {
    if (spec.admissionGate.rosterAuthority) {
      const handoff = JSON.parse(readFileSync(join(stage, "postpilot-backup/handoff.json")));
      need(handoff.rosterAuthority === spec.admissionGate.rosterAuthority &&
        handoff.creationReviewSha256 === (spec.admissionGate.creationReview?.sha256 ?? null),
        "Rollback roster authority changed");
      assertFrozenCreationLedger(spec, current);
    }
    connectionRecovery = checkStagedFallback(spec, post, current, snap);
  } else if (spec.atomicPredecessor?.release === "r11-selection") {
    const handoff=JSON.parse(readFileSync(join(stage,"postpilot-backup/handoff.json")));
    const attempted=!absent(join(stage,"candidate-attempt.json"));
    if (handoff.attempted !== undefined) need(handoff.attempted===attempted,"Wrong candidate attempt evidence");
    connectionRecovery=rollbackConnections(spec,attempted,before,post);
    if (handoff.connectionRecovery) assert.deepEqual(connectionRecovery,handoff.connectionRecovery,"Rollback observations changed since seal");
    requireObservedConnections(liveConnectionSets(snap, current, spec).connected, connectionRecovery.protectedIds,
      "rollback_connections_unrecovered");
  } else if (spec.recoveredR8 || ["r7","r8","r9","r10"].includes(spec.atomicPredecessor?.release))
    assertReleaseConnections(current, spec, [...verifiedConnections(spec), ...connectedProjects(before), ...connectedProjects(post)]);
  console.log(
    JSON.stringify({
      ...(connectionRecovery && {connectionRecovery}), schema: releaseSchema,
      sameFile: true,
      sourceIdsPreserved: true,
      postCutoverCoreMessages: post.messages.filter(
        (m) => !before.messages.some((x) => x.id === m.id),
      ).length,
      handoffQueued: post.deliveries.filter((d) => d.status === "queued")
        .length,
      handoffUncertain: post.deliveries.filter((d) => d.status === "uncertain")
        .length,
      claudeLedger: claude.claudeLedger, claudeHandoversRetained: claude.claudeHandoversRetained,
    }),
  );

}
