// Evidence-bound predecessor identity for prepare-after-settlement: the P2
// prepare accepts only the settled P1 candidate as its predecessor, proven
// against P1's own records — never against archive paths. The live writer
// (worker.lock holder's unique Context child) must be a staged candidate
// package whose site record names it, the recorded candidateGeneration must
// be this very process pair, the package must match P1's own release
// manifest, and Core's settlement must match the P1 site record's seven-field
// pin field by field on the pinned physical ledger. Read-only: every refusal
// throws before the caller creates anything.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { absent, candidateGeneration, need, sha } from "./owner-pilot-site.mjs";
import { pilotLedgerFileId, pilotSettlement } from "./pilot-settlement.mjs";

// The same manifest the stage script records at prepare time: every file of
// the package, relative name → sha256 of the bytes.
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

// The predecessor is whoever is actually writing, not a recorded path: the
// worker.lock holder's unique Context child names the live candidate root.
// The root is unknown here, so the child is matched by its last argument's
// basename — the stage's own re-scan (now that the root is known) still uses
// the full-path suffix and must find exactly this child.
export function liveSettledCandidate({ psOutput, workerPid }) {
  const contexts = psOutput
    .split("\n")
    .map((s) => s.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
    .map((m) => m && { pid: m[1], ppid: Number(m[2]), args: m[3].split(" ") })
    .filter(
      (m) => m && m.ppid === workerPid && m.args.at(-1).endsWith("/context-worker.mjs"),
    );
  need(contexts.length === 1, "Cannot identify a unique live Context child");
  const candidateRoot = dirname(contexts[0].args.at(-1));
  need(
    basename(candidateRoot) === "candidate",
    "Live writer is not a staged candidate package",
  );
  const p1Stage = dirname(candidateRoot);
  const siteRecord = join(p1Stage, "site.json");
  need(!absent(siteRecord), "The live candidate's stage has no site record");
  const p1Spec = JSON.parse(readFileSync(siteRecord, "utf8"));
  need(
    p1Spec.stage === p1Stage && p1Spec.candidate === candidateRoot,
    "Live writer is not the staged predecessor candidate",
  );
  need(
    p1Spec.ownerPilotSettlementSite,
    "P1 site record carries no settlement pin",
  );
  return {
    workerPid,
    contextPid: Number(contexts[0].pid),
    candidateRoot,
    p1Stage,
    p1Spec,
  };
}

// The whole evidence chain, read-only. `candidateGeneration` is injectable
// only for tests: the default is the real candidateGeneration, whose process
// and receipt checks the CLI path relies on.
export function assertSettledPredecessor({
  state,
  ledgerFile,
  predecessor,
  candidateGeneration: deriveGeneration = candidateGeneration,
}) {
  const { workerPid, contextPid, candidateRoot, p1Stage, p1Spec } = predecessor;
  const pin = p1Spec.ownerPilotSettlementSite;
  // The package on disk is still the one P1's own prepare recorded.
  const inventory = join(p1Stage, "artifacts.json");
  assert.deepEqual(
    manifest(candidateRoot),
    JSON.parse(readFileSync(inventory, "utf8")).candidate,
    "Settled predecessor package drifted from its release manifest",
  );
  // The recorded candidate writer generation — P1's record-candidate output —
  // is this very process pair, with P1's receipts and seal unchanged; and the
  // manifest record is bound to what that run actually saw: a consistent
  // package+manifest swap after P1 re-arms every path-bound check but not
  // this receipt.
  const generation = deriveGeneration(p1Spec, workerPid, contextPid);
  const complete = JSON.parse(
    readFileSync(join(p1Stage, "candidate-complete.json"), "utf8"),
  );
  assert.deepEqual(
    generation,
    complete.generation,
    "Settled predecessor is not the recorded candidate writer",
  );
  need(
    complete.artifactsSha256 === sha(readFileSync(inventory)),
    "Settled predecessor inventory receipt changed",
  );
  // Core was settled by this P1: the settlement record, the anchor binding,
  // the received authorization source, and the closed tail all match the
  // P1 site record's pin field by field, on the pinned physical ledger.
  const settlement = state.ownerPilotSettlement;
  need(settlement, "Core carries no settlement record");
  need(
    settlement.activationId === pin.activationId,
    "Settlement activation is not the pinned one",
  );
  need(
    settlement.authorizationMessageId === pin.messageId,
    "Settlement message is not the pinned one",
  );
  need(
    settlement.ledgerFileId === pin.ledgerFileId,
    "Settlement ledger is not the pinned one",
  );
  const anchor = state.ownerPilotLedger;
  need(
    anchor &&
      anchor.projectId === pin.projectId &&
      anchor.ownerId === pin.ownerId &&
      anchor.chatId === pin.chatId &&
      anchor.ledgerFileId === pin.ledgerFileId,
    "The anchor binding is not the pinned site",
  );
  const message = state.messages.find((m) => m.id === pin.messageId);
  need(
    message?.source?.messageId === pin.feishuMessageId,
    "The pinned authorization message source changed",
  );
  need(
    pilotLedgerFileId(ledgerFile) === pin.ledgerFileId,
    "The physical ledger is not the pinned one",
  );
  // The real release determination, not the record's word alone.
  need(
    pilotSettlement({ ledgerFile, state, projectId: pin.projectId }).settled,
    "The P1 settlement is not current in Core",
  );
  const tail = state.managedRuntimeRoutes?.activations?.at(-1);
  need(
    tail?.activationId === pin.activationId &&
      tail?.state === "blocked" &&
      tail?.code === "closed",
    "The settled tail activation is not the pinned one",
  );
  return {
    pin,
    generation,
    artifactsSha: sha(readFileSync(inventory)),
    contextPid,
  };
}
