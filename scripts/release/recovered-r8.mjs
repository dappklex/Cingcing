// Evidence from the independently recovered 1.4.278 ordinary release.
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import {
  need,
  sha,
  exited,
  retiredPluginRoot,
  assertAtomicPortOwner,
} from "./owner-pilot-site.mjs";

export const recoveredPackageHash =
  "12dfde8eb2ebde0d9e386cd2cd8d0fcd311beaf634fb28bdaaded91c7c3b8888";

export function readRecoveredR8(releaseParent) {
  const r8 = join(releaseParent, "owner-pilot-v5-r8");
  const recovery = join(releaseParent, "r8-restart-278");
  const pinned = (file, hash) => {
    const bytes = readFileSync(file);
    need(sha(bytes) === hash, "R8 recovery receipt changed");
    return JSON.parse(bytes);
  };
  const baseline = pinned(
    join(recovery, "verified-baseline.json"),
    "4623350ae1d2734b5c118f98557c3a4384c4f74fdd491ba22baee6d991292d4b",
  );
  const restart = pinned(
    join(recovery, "restart-site.json"),
    "6ad7a1c191c637b8a9b1a703757805e8ac3b3b483daaf9a078eec6dc6177c9d7",
  );
  const prior = pinned(
    join(r8, "candidate-writer.json"),
    "a12cb91995ade63e4720e8b4349072b02eaf9af209455bb6bc107109d755239c",
  );
  const seal = pinned(
    join(r8, "postpilot-backup", "handoff.json"),
    "4384e81f02d540a9fb5da811375f9a14469af6ab1fabb028d2531d86aea20875",
  );
  const established = pinned(
    join(r8, "fallback-established.json"),
    "10af0910bb782ab5b7bb92aaf50282b10c49bf61452a2f876ccdfd82a2ef4bd7",
  );
  for (const file of ["conversations.sqlite", "credential-intents.json"])
    need(
      sha(readFileSync(join(r8, "postpilot-backup", file))) ===
        seal.files[file],
      "R8 sealed ledger changed",
    );
  retiredPluginRoot(
    restart.candidate,
    restart.retiredCandidate,
    restart.candidateId,
    restart.cliHash,
  );
  const state = pinned(
    join(r8, "postpilot-backup", "state.json"),
    seal.files["state.json"],
  );
  need(
    seal.attempted &&
      seal.schema === 6 &&
      established.initialHash === seal.files["conversations.sqlite"] &&
      baseline.sqliteId === established.sqliteId &&
      restart.sqliteId === baseline.sqliteId &&
      prior.sqliteId === baseline.sqliteId &&
      baseline.root === restart.fallback &&
      baseline.hostPid === restart.hostPid &&
      baseline.runtimeId === restart.runtimeId &&
      baseline.loginIntents === 2 &&
      baseline.managedTurns === 0,
    "Recovered ordinary baseline unavailable",
  );
  return {
    baseline,
    restart,
    prior,
    operationId: state.ownerPilotRenewal.operationId,
  };
}

export function checkRecoveredBaseline(site, state, proof) {
  const { baseline, restart, prior, operationId } = proof;
  const receipt = state.messages.find((m) => m.id === baseline.testMessageId);
  need(
    site.oldRoot === baseline.root &&
      site.oldWorker === baseline.writerPid &&
      site.oldContext === baseline.contextPid &&
      site.hostPid === baseline.hostPid &&
      site.runtimeId === baseline.runtimeId &&
      site.sqliteId === baseline.sqliteId &&
      site.stateDirId === restart.stateDirId &&
      site.projectId === restart.projectId &&
      site.scopeDigest === restart.scopeDigest &&
      site.hostProcess === restart.hostProcess &&
      site.loaderHash === restart.loaderHash &&
      site.recoveredR8.operationId === operationId &&
      site.recoveredR8.port === baseline.port &&
      state.ownerPilotRenewal?.operationId === operationId &&
      receipt?.projectId === site.projectId &&
      receipt.direction === "outbound" &&
      receipt.status === "sent" &&
      sha(receipt.externalId) === baseline.externalReceiptSha256,
    "Original recovered writer, R8 trial or external receipt changed",
  );
  need(
    baseline.projects.connected === restart.activeProjects.length &&
      restart.activeProjects.length === site.activeProjects.length &&
      restart.activeProjects.every((id) => site.activeProjects.includes(id)),
    "Recovered project roster changed",
  );
  return { baseline, prior };
}

export function checkRecoveredWriter(site, state, proof) {
  const { baseline, prior } = checkRecoveredBaseline(site, state, proof);
  need(
    exited(prior.pid) && exited(prior.contextPid),
    "R8 writer exit unconfirmed",
  );
  need(
    lstatSync(join(site.stateDir, "worker.lock")).ino ===
      baseline.writerLockInode &&
      lstatSync(join(site.stateDir, "conversations.sqlite.owner.sqlite"))
        .ino === baseline.ownerSqliteInode,
    "Recovered writer lock or ownership database changed",
  );
  assertAtomicPortOwner([baseline.port], [site.oldWorker, site.oldContext]);
}
