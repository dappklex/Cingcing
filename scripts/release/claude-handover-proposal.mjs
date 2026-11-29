// The candidate Claude proposal for the owner-pilot anchor project, derived
// read-only from the Core state on disk, the pilot ledger and an operator
// profile. Staging never appends the Core handover itself: the proposal records
// what the trusted writer decides at the explicit switch step, which verifies
// the physical settlement and the current binding again before it writes.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  handoverDigest,
  ownerPilotHandoverDecisionRefusal,
  ownerPilotHandoverInEffect,
  projectActivations,
} from "../../src/managed-owner-pilot-handover.mjs";
import { isClaudeIdentity } from "../../src/managed-claude-routing.mjs";
import { absent, identity, need } from "./owner-pilot-site.mjs";

export const claudeProposalKeys = ["version", "projectId", "profile"];
// The same keys the plugin's composition accepts for a Claude profile.
export const claudeProfileKeys = [
  "id", "provider", "mode", "executable", "model",
  "contractVersion", "contract", "endpoint",
];
export const switchedFile = "claude-handover-switched.json";
// The authorization the switch step writes once, before it asks the writer: the
// candidate start in front of it and the digests it is about to decide for.
export const intentFile = "claude-handover-intent.json";
export const readIntent = (stage) => {
  const file = join(stage, intentFile);
  return absent(file) ? null : JSON.parse(readFileSync(file, "utf8"));
};
const digestHex = /^[a-f0-9]{64}$/;
const epochMs = (v) => Number.isSafeInteger(v) && v >= 1;
const refusal = (code, message) => Object.assign(new Error(message), { code });
const plain = (v) =>
  v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const digest = (v) => typeof v === "string" && digestHex.test(v);
// The owner's private chat the anchor pinned: every owner decision received for
// the project came from that chat, and the project record still binds it.
function bindingRefusal(state, projectId, anchor) {
  const project = state.projects.find((p) => p.id === projectId);
  if (
    !project ||
    project.status !== "active" ||
    project.ownerId !== anchor.ownerId ||
    project.appId !== anchor.appId ||
    (project.brand ?? "feishu") !== "feishu" ||
    typeof project.workspacePath !== "string" ||
    !isAbsolute(project.workspacePath) ||
    !existsSync(project.workspacePath) ||
    !isClaudeIdentity(anchor.chatId)
  )
    return refusal("CLAUDE_PROPOSAL_BINDING", "Claude proposal binding differs from the current project or anchor");
  return null;
}

/**
 * The handover record for a settled pilot: the current anchor and activation
 * digests, the settlement facts, and — when the pilot route is formally closed
 * and a handover is in effect (`inEffect` = {decidedAt, notBefore}) — that
 * in-effect entry, verified against the same digests. Every refusal the switch
 * step would raise for the record raises here; nothing is written.
 */
export function claudeHandoverRecord({ state, projectId, settlement, inEffect }) {
  if (!settlement?.settled)
    throw refusal("CLAUDE_HANDOVER_UNSETTLED", settlement?.message ?? "Pilot settlement is missing");
  const anchor = state.ownerPilotLedger;
  const anchorDigest = handoverDigest(anchor);
  const activationsDigest = handoverDigest(projectActivations(state, projectId));
  if (inEffect) {
    const live = ownerPilotHandoverInEffect(state, projectId);
    if (live.anchorDigest !== anchorDigest || live.activationsDigest !== activationsDigest)
      throw refusal("CLAUDE_HANDOVER_BINDING", "The handover in effect differs from the formally closed pilot route");
  }
  if (
    settlement.facts.anchorDigest !== anchorDigest ||
    settlement.facts.activationsDigest !== activationsDigest ||
    settlement.facts.ledgerFileId !== anchor.ledgerFileId
  )
    throw refusal("CLAUDE_HANDOVER_SETTLEMENT_STALE", "Pilot settlement does not describe this Core state");
  return {
    version: 1,
    projectId,
    anchorDigest,
    activationsDigest,
    settlement: settlement.facts,
    ...(inEffect && { inEffect }),
  };
}

/**
 * Read the operator's proposal file ({version:1, projectId, profile}) and derive
 * the candidate for the anchor project. `state` is the Core state as read from
 * disk (never a copy from the writer) and `settlement` the physical settlement
 * of the same state and ledger. Every way the switch step would refuse later
 * refuses here, with a code; nothing is written.
 */
export function claudeHandoverProposal({ file, state, projectId, settlement }) {
  let input;
  try {
    input = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw refusal("CLAUDE_PROPOSAL_UNREADABLE", "Claude proposal cannot be read: " + error.message);
  }
  if (
    !plain(input) ||
    Reflect.ownKeys(input).some((k) => !claudeProposalKeys.includes(k)) ||
    !["version", "projectId", "profile"].every((k) => Object.hasOwn(input, k)) ||
    input.version !== 1 ||
    !isClaudeIdentity(input.projectId)
  )
    throw refusal("CLAUDE_PROPOSAL_INVALID", "Invalid Claude proposal");
  const anchor = state.ownerPilotLedger;
  if (!anchor || anchor.projectId !== projectId || input.projectId !== projectId)
    throw refusal("CLAUDE_PROPOSAL_PROJECT", "Claude proposal must name the owner pilot anchor project");
  // The Core-level decision the trusted writer will make at the switch step:
  // the pilot route formally closed, same anchor. A handover already in effect
  // is acceptable only when it carries exactly the digests derived here.
  const decided = ownerPilotHandoverDecisionRefusal(state, projectId);
  let inEffect;
  if (decided) {
    const live = decided.code === "owner_pilot_handover_in_effect" && ownerPilotHandoverInEffect(state, projectId);
    if (!live) throw decided;
    inEffect = { decidedAt: live.decidedAt, notBefore: live.notBefore };
  }
  const handover = claudeHandoverRecord({ state, projectId, settlement, inEffect });
  const { anchorDigest, activationsDigest } = handover;
  // The audience comes from the trusted anchor; the project record must still
  // carry the same owner and application as the anchor.
  const binding = bindingRefusal(state, projectId, anchor);
  if (binding) throw binding;
  const { profile } = input;
  if (
    !plain(profile) ||
    Reflect.ownKeys(profile).some((k) => !claudeProfileKeys.includes(k)) ||
    profile.provider !== "claude" ||
    !isClaudeIdentity(profile.id) ||
    typeof profile.executable !== "string" ||
    !existsSync(profile.executable)
  )
    throw refusal("CLAUDE_PROPOSAL_PROFILE", "A Claude provider profile with an existing executable is required");
  return {
    proposal: {
      projects: [
        {
          projectId,
          ownerId: anchor.ownerId,
          appId: anchor.appId,
          chatId: anchor.chatId,
          handoff: { version: 1, anchorDigest, activationsDigest },
        },
      ],
      profile,
    },
    handover,
  };
}

// The owner's private chat as Core recorded it: every owner decision callback
// for the project came from the anchor's chat, and the project record still
// binds the anchor's revision.
function chatBindingRefusal(state, projectId, anchor) {
  const project = state.projects.find((p) => p.id === projectId);
  // An unbound project record counts as revision 0, as the staging scope does.
  if (!project || (project.bindingRevision ?? 0) !== anchor.bindingRevision)
    return refusal("CLAUDE_HANDOVER_BINDING", "Project binding revision changed since the candidate was derived");
  const chats = (state.messages ?? []).filter(
    (m) =>
      m.projectId === projectId &&
      m.kind === "decision" &&
      m.direction === "inbound" &&
      m.source?.actorId === anchor.ownerId &&
      m.source?.chatId,
  );
  if (!chats.length || chats.some((m) => m.source.chatId !== anchor.chatId))
    return refusal("CLAUDE_HANDOVER_BINDING", "Owner private chat binding changed since the candidate was derived");
  return null;
}
// What the writer's own panel must report for a handed-over pilot.
const writerHandoverRefusal = (snapshot, expected, code) =>
  snapshot?.ownerPilotInspection === true &&
  snapshot.ownerPilotStartAvailable === false &&
  snapshot.ownerPilotClaudeHandover?.projectId === expected.projectId &&
  snapshot.ownerPilotClaudeHandover.decidedAt === expected.decidedAt &&
  snapshot.ownerPilotClaudeHandover.notBefore === expected.notBefore
    ? null
    : refusal(code, "The trusted writer does not report the handed-over pilot");

// The start of the candidate's Main process as /bin/ps printed it under
// LC_ALL=C (owner-pilot-site.mjs, originalProcess): ppid, lstart, command. The
// lstart is the system zone's clock; it is read in the publisher's own local
// time, so the step refuses a TZ set in the publisher's environment. Strict:
// the weekday, month, day and clock must round-trip. Null when the line is not
// that shape.
const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const psStart = new RegExp(
  `^\\s*\\d+ (${weekdays.join("|")}) (${months.join("|")}) ( \\d|\\d{2}) (\\d{2}):(\\d{2}):(\\d{2}) (\\d{4})(?: |$)`,
);
export function candidateStartedAt(generation) {
  const m = typeof generation?.main === "string" ? generation.main.match(psStart) : null;
  if (!m) return null;
  const [_, weekday, month, day, hour, minute, second, year] = m;
  const at = new Date(
    Number(year), months.indexOf(month), Number(day), Number(hour), Number(minute), Number(second),
  );
  const reads = [at.getFullYear(), at.getMonth(), at.getDate(), at.getDay(), at.getHours(), at.getMinutes(), at.getSeconds()];
  return isDeepStrictEqual(reads, [Number(year), months.indexOf(month), Number(day), weekdays.indexOf(weekday), Number(hour), Number(minute), Number(second)])
    ? at.getTime()
    : null;
}

// The proof that a handover Core holds is this stage's own decision for the
// candidate start at hand: the trusted record of that start (owner-pilot-site.mjs,
// candidateGeneration — the attempt, the recorded writer, the site and both
// process identities) and the authorization the step wrote before it asked the
// writer: the same start, this stage, these digests. A runtimeId or equal
// digests alone do not tell two starts of one runtime apart; without the proof
// the re-issue refuses and Core's record is left to controlled recovery.
function authorizationRefusal(handover, candidate) {
  const generation = plain(candidate?.generation) ? candidate.generation : null;
  const intent = plain(candidate?.intent) ? candidate.intent : null;
  if (
    candidateStartedAt(generation) === null ||
    !intent ||
    !isDeepStrictEqual(intent.generation, generation) ||
    intent.stage !== generation.stage ||
    intent.projectId !== handover.projectId ||
    intent.anchorDigest !== handover.anchorDigest ||
    intent.activationsDigest !== handover.activationsDigest ||
    !epochMs(intent.writtenAt)
  )
    return refusal("CLAUDE_HANDOVER_GENERATION", "The handover in effect is not proven to be this candidate start's own decision");
  return null;
}

/**
 * Whether the handover Core holds may be re-issued for the candidate start at
 * hand (`candidate`: the start's trusted record and the stage's authorization).
 * Pure, null when the decision is proven to come after both; a decision that
 * predates the start or the authorization is another stage's, under the same
 * digests.
 */
export function claudeHandoverReissueRefusal({ live, handover, candidate }) {
  const authorization = authorizationRefusal(handover, candidate);
  if (authorization) return authorization;
  const { generation, intent } = candidate;
  if (live.decidedAt < candidateStartedAt(generation) || live.decidedAt < intent.writtenAt)
    return refusal("CLAUDE_HANDOVER_OTHER_STAGE", "The handover in effect predates this candidate start or its authorization");
  return null;
}

/**
 * The explicit switch step, before the trusted writer is asked to decide.
 * Everything is verified again against the Core state on disk, the current
 * ledger and the writer's own snapshot; pure, null when the switch may go on.
 * A candidate derived while the handover was already in effect is only
 * verified, never decided again. So is a handover Core holds for a candidate
 * that carried none: this stage's own decision whose receipt never reached the
 * stage — Core's record must carry exactly the candidate's digests, the writer
 * must report it and `candidate` must prove it this start's (above); the step
 * then only re-issues the receipt. About to decide, an authorization already in
 * the stage must be this start's too.
 * `stage`, when given, makes a receipt of another stage refuse as foreign.
 */
export function claudeHandoverSwitchRefusal({ handover, state, settlement, snapshot, switched, stage, candidate }) {
  if (
    !plain(handover) ||
    handover.version !== 1 ||
    !isClaudeIdentity(handover.projectId) ||
    !digest(handover.anchorDigest) ||
    !digest(handover.activationsDigest)
  )
    return refusal("CLAUDE_HANDOVER_CANDIDATE", "Stage carries no valid Claude handover candidate");
  if (switched) {
    if (stage !== undefined && switched.stage !== stage)
      return refusal("CLAUDE_HANDOVER_FOREIGN_RECEIPT", "Foreign switch receipt");
    return refusal("CLAUDE_HANDOVER_ALREADY_SWITCHED", "Claude handover was already switched in this stage");
  }
  const projectId = handover.projectId;
  const anchor = state?.ownerPilotLedger;
  if (anchor?.projectId !== projectId || handoverDigest(anchor) !== handover.anchorDigest)
    return refusal("CLAUDE_HANDOVER_BINDING", "Owner pilot anchor changed since the candidate was derived");
  if (handoverDigest(projectActivations(state, projectId)) !== handover.activationsDigest)
    return refusal("CLAUDE_HANDOVER_BINDING", "Pilot activation history changed since the candidate was derived");
  const binding = bindingRefusal(state, projectId, anchor) ?? chatBindingRefusal(state, projectId, anchor);
  if (binding) return binding;
  const live = ownerPilotHandoverInEffect(state, projectId);
  if (handover.inEffect) {
    if (
      !live ||
      live.decidedAt !== handover.inEffect.decidedAt ||
      live.notBefore !== handover.inEffect.notBefore ||
      live.anchorDigest !== handover.anchorDigest ||
      live.activationsDigest !== handover.activationsDigest
    )
      return refusal("CLAUDE_HANDOVER_BINDING", "The handover in effect differs from the candidate's");
    return writerHandoverRefusal(snapshot, { projectId, ...handover.inEffect }, "CLAUDE_HANDOVER_WRITER_VIEW");
  }
  if (!settlement?.settled)
    return refusal("CLAUDE_HANDOVER_UNSETTLED", settlement?.message ?? "Pilot settlement is missing");
  if (
    settlement.facts.anchorDigest !== handover.anchorDigest ||
    settlement.facts.activationsDigest !== handover.activationsDigest ||
    settlement.facts.ledgerFileId !== anchor.ledgerFileId
  )
    return refusal("CLAUDE_HANDOVER_SETTLEMENT_STALE", "Pilot settlement does not describe this Core state");
  if (live) {
    if (live.anchorDigest !== handover.anchorDigest || live.activationsDigest !== handover.activationsDigest)
      return refusal("CLAUDE_HANDOVER_BINDING", "The handover in effect differs from the candidate's");
    return (
      writerHandoverRefusal(snapshot, { projectId, ...live }, "CLAUDE_HANDOVER_WRITER_VIEW") ??
      claudeHandoverReissueRefusal({ live, handover, candidate })
    );
  }
  if (
    snapshot?.ownerPilotInspection !== true ||
    snapshot.ownerPilotStartAvailable !== true ||
    snapshot.ownerPilotClaudeHandover !== undefined
  )
    return refusal("CLAUDE_HANDOVER_WRITER_VIEW", "The trusted writer does not report the unchanged pilot");
  return plain(candidate?.intent) ? authorizationRefusal(handover, candidate) : null;
}

/**
 * The entry the switch step records, once `claudeHandoverSwitchRefusal`
 * returned null: the trusted writer's decision, or — for a candidate derived
 * while the handover was already in effect, or for this stage's decision whose
 * receipt was lost (`live`) — the handover Core holds, with the writer asked
 * for nothing. `reissued` tells the two apart.
 */
export function claudeHandoverSwitchEntry({ handover, live, decide }) {
  if (handover.inEffect || live)
    return { entry: { projectId: handover.projectId, ...live }, decided: false, reissued: !handover.inEffect };
  return { entry: decide(), decided: true, reissued: false };
}

/** The entry the trusted writer returned, verified against Core and its snapshot. */
export function claudeHandoverSwitchReceiptRefusal({ handover, entry, state, snapshot }) {
  const projectId = handover.projectId;
  if (
    !plain(entry) ||
    entry.anchorDigest !== handover.anchorDigest ||
    entry.activationsDigest !== handover.activationsDigest ||
    !epochMs(entry.decidedAt) ||
    !epochMs(entry.notBefore) ||
    entry.notBefore > entry.decidedAt
  )
    return refusal("CLAUDE_HANDOVER_RECEIPT", "The trusted writer recorded a different handover");
  const live = ownerPilotHandoverInEffect(state, projectId);
  if (
    !live ||
    live.decidedAt !== entry.decidedAt ||
    live.notBefore !== entry.notBefore ||
    live.anchorDigest !== handover.anchorDigest ||
    live.activationsDigest !== handover.activationsDigest
  )
    return refusal("CLAUDE_HANDOVER_NOT_PERSISTED", "The trusted writer did not persist the handover");
  return writerHandoverRefusal(
    snapshot,
    { projectId, decidedAt: entry.decidedAt, notBefore: entry.notBefore },
    "CLAUDE_HANDOVER_WRITER_VIEW",
  );
}

/** The switch receipt this stage recorded, or null. */
export const readSwitched = (stage) => {
  const file = join(stage, switchedFile);
  return absent(file) ? null : JSON.parse(readFileSync(file, "utf8"));
};
/**
 * The switched receipt must bind the candidate start it was recorded for:
 * the same generation as the completion record, this stage, this runtime,
 * this ledger, and the settlement of the ledger as it is now. In dead mode
 * the generation cannot be re-derived from any live process, so the writer
 * record is bound too — its stage and ledger, the recorded process lines,
 * and the candidate package the site record names (by path and identity).
 * Any drift refuses before anything is written.
 */
export function assertSwitchedReceiptBindsCandidate({
  switched,
  complete,
  stage,
  site,
  settlement,
  dead = false,
  writerRecord,
}) {
  need(
    complete?.generation && isDeepStrictEqual(switched?.generation, complete.generation),
    "The switched receipt is not this candidate start's",
  );
  need(switched.stage === stage, "The switched receipt is not this stage's");
  need(switched.runtimeId === site.runtimeId, "The switched receipt is not this runtime's");
  need(switched.sqliteId === site.sqliteId, "The switched receipt is not this ledger's");
  need(
    isDeepStrictEqual(switched.settlement, settlement.facts),
    "The switched receipt's settlement is not this ledger's settlement",
  );
  // Provenance flags, not two different settlements: the switch step writes
  // exactly three shapes — the decided entry (decided:true, no reissued key),
  // the receipt-lost re-issue (decided:false, reissued:true), and the
  // verified-in-effect entry (decided:false, no reissued key). Any other
  // combination was not written by the writer.
  need(
    (switched.decided === true && switched.reissued === undefined) ||
      (switched.decided === false &&
        (switched.reissued === true || switched.reissued === undefined)),
    "The switched receipt's provenance flags are not a writer shape",
  );
  if (!dead) return;
  need(writerRecord.stage === stage, "The writer record is not this stage's");
  need(writerRecord.sqliteId === site.sqliteId, "The writer record is not this ledger's");
  need(
    complete.generation.main === writerRecord.mainProcess,
    "The recorded generation is not this writer's recorded process line",
  );
  need(
    complete.generation.context === writerRecord.contextProcess,
    "The recorded generation is not this writer's recorded Context line",
  );
  need(
    site.candidate === join(stage, "candidate"),
    "The predecessor candidate is not the staged package",
  );
  need(
    identity(site.candidate, true) === site.candidateId,
    "The candidate identity is not the staged package's",
  );
}
/**
 * Whether a panel snapshot's `ownerPilotStartAvailable === false` is the
 * handover this stage carries: the switched receipt (or the handover the
 * candidate was derived from) and the writer's view must agree. A site that is
 * unknown or reports another handover is not current. With `generation` — the
 * candidate start in front of the caller — a receipt of another start (the same
 * runtimeId, another attempt) is not current either.
 */
export function pilotStartCurrent(snapshot, { handover, switched, generation } = {}) {
  if (snapshot?.ownerPilotStartAvailable === true) return null;
  const receipt = plain(switched?.entry);
  const entry = receipt
    ? switched.entry
    : plain(handover?.inEffect)
      ? { projectId: handover.projectId, anchorDigest: handover.anchorDigest, activationsDigest: handover.activationsDigest, ...handover.inEffect }
      : null;
  if (
    !plain(entry) ||
    !plain(handover) ||
    handover.projectId !== entry.projectId ||
    handover.anchorDigest !== entry.anchorDigest ||
    handover.activationsDigest !== entry.activationsDigest
  )
    return refusal("PILOT_START_UNAVAILABLE", "The pilot start is unavailable without this stage's switched handover");
  if (receipt && generation !== undefined && !isDeepStrictEqual(switched.generation, generation))
    return refusal("PILOT_START_UNAVAILABLE", "The switched handover is not this candidate start's receipt");
  return writerHandoverRefusal(snapshot, entry, "PILOT_START_UNAVAILABLE");
}
