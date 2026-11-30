import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { claudeLedgerFileId, claudeLedgerPhase } from "../../src/managed-claude-ledger-identity.mjs";
import { identity, need, sha } from "./owner-pilot-site.mjs";

const declared = (value) => typeof value === "string" && value.trim().length > 0;
const time = (value) => Number.isSafeInteger(value) && value > 0;
const digest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const exact = (record, fields) => !!record &&
  isDeepStrictEqual(Object.keys(record).sort(), [...fields].sort());
const scopeFields = ["predecessorStage", "predecessorCompleteSha256", "successorStage"];
const common = ["projectId", "createdAt", "appId", "ownerId", "sourceProjectId", "sourceAppId", "sourceOwnerId"];
const variants = {
  "claude-private": ["messageId", "eventId", "channel", "claimedAt", "fencedAt"],
  "owner-invitation": ["invitationId", "externalId", "revision"],
};

// The supplied hash is the independently reviewed SHA-256 of the file bytes.
// Carry the bytes themselves so later stages verify the very same review.
export function readCreationReview(review, scope = {}) {
  const error = "Missing or changed approved creation review";
  need(exact(review, ["json", "sha256"]) && typeof review.json === "string" &&
    Buffer.byteLength(review.json) <= 131072 && digest(review.sha256) && sha(review.json) === review.sha256,
    error);
  let proof;
  try {
    proof = JSON.parse(review.json);
  } catch {
    throw Error(error);
  }
  need(exact(proof, ["version", ...scopeFields, "origins"]) && proof.version === 1 &&
    [proof.predecessorStage, proof.successorStage].every((path) =>
      typeof path === "string" && isAbsolute(path) && resolve(path) === path) &&
    digest(proof.predecessorCompleteSha256) &&
    scopeFields.every((key) => scope[key] === undefined || scope[key] === proof[key]) &&
    Array.isArray(proof.origins) && proof.origins.length > 0,
    "Creation review does not match this predecessor and successor");
  const origins = new Map();
  for (const entry of proof.origins) {
    const fields = Object.hasOwn(variants, entry?.kind) && variants[entry.kind];
    need(fields && exact(entry, ["kind", ...common, ...fields]) &&
      common.every((key) => key === "createdAt" ? time(entry[key]) : declared(entry[key])) &&
      fields.every((key) => ["claimedAt", "fencedAt", "revision"].includes(key)
        ? time(entry[key]) : declared(entry[key])) &&
      !origins.has(entry.projectId),
      "Invalid approved creation review entry");
    origins.set(entry.projectId, entry);
  }
  return origins;
}

export function verifyCreationSource(state, entry, readCreation) {
  const id = entry.projectId;
  const error = "Missing or changed creation source for added project: " + id;
  const rows = (state.onboardings ?? []).filter((row) => row.id === id || row.projectId === id);
  const row = rows[0];
  const project = state.projects.find((p) => p.id === id);
  const parent = state.projects.find((p) => p.id === entry.sourceProjectId);
  need(rows.length === 1 && row.id === id && row.projectId === id &&
    row.createdAt === entry.createdAt && project?.appId === entry.appId && project.ownerId === entry.ownerId &&
    row.sourceProjectId === entry.sourceProjectId && row.sourceOwnerId === entry.sourceOwnerId &&
    row.sourceAppId === entry.sourceAppId && parent?.status === "active" &&
    parent.appId === entry.sourceAppId && parent.ownerId === entry.sourceOwnerId,
    error);
  // Selection is by the approved class, never by the mutable row's shape.
  if (entry.kind === "claude-private") {
    const uses = (state.onboardings ?? []).filter((candidate) =>
      candidate.sourceProjectId === parent.id && candidate.sourceMessageId === entry.messageId);
    need(row.sourceMessageId === entry.messageId && uses.length === 1 &&
      entry.claimedAt <= row.createdAt && entry.fencedAt >= row.createdAt, error);
    if (readCreation) {
      const claim = readCreation(parent.id, entry.messageId);
      need(claim?.actor === parent.ownerId && claim.reason === "project_create" &&
        claim.channel === entry.channel && claim.fenceChannel === entry.channel &&
        claim.event === entry.eventId && claim.fenceEvent === entry.eventId &&
        claim.claimedAt === entry.claimedAt && claim.fencedAt === entry.fencedAt,
        error);
    }
    return;
  }
  const invitations = (state.messages ?? []).filter((message) => message.id === entry.invitationId);
  const invitation = invitations[0];
  const proof = invitation?.onboardingInvitation;
  need(!Object.hasOwn(row, "sourceMessageId") && row.authorizationRevision === entry.revision &&
    invitations.length === 1 && invitation.kind === "onboarding-invitation" &&
    invitation.direction === "outbound" && invitation.status === "sent" &&
    invitation.projectId === parent.id && invitation.ownerId === parent.ownerId &&
    invitation.externalId === entry.externalId && proof?.intentId === id &&
    proof.sourceProjectId === parent.id && proof.ownerId === parent.ownerId &&
    proof.appId === parent.appId && proof.revision === entry.revision,
    error);
}

export function assertFrozenCreationSources(site, state, readCreation) {
  const gate = site.admissionGate;
  if (!gate?.rosterAuthority) return;
  need(Object.hasOwn(gate, "creationReview"), "Missing frozen creation review");
  if (gate.creationReview === null) return;
  const origins = readCreationReview(gate.creationReview, {
    predecessorStage: site.ownerPilotHandoverPredecessor.stage,
    successorStage: site.stage,
  });
  for (const origin of origins.values()) {
    need(site.activeProjects.includes(origin.projectId), "Creation review is outside the frozen roster");
    verifyCreationSource(state, origin, readCreation);
  }
}

export function withCreationLedger(site, state, run) {
  const file = join(site.stateDir, "managed-claude.sqlite");
  let db;
  try {
    return run((projectId, messageId) => {
      const fileId = identity(file);
      need(claudeLedgerPhase(state) === "fixed" && claudeLedgerFileId(state) === sha(fileId) &&
        site.claudeLedgerId === fileId, "Creation source ledger identity changed");
      db ??= new DatabaseSync(file, { readOnly: true });
      const rows = db.prepare(`SELECT c.actor_id AS actor, c.channel, c.event_id AS event,
        c.claimed_at AS claimedAt, f.channel AS fenceChannel, f.event_id AS fenceEvent,
        f.fenced_at AS fencedAt, f.reason
        FROM claude_dm_sources c JOIN claude_fenced_sources f USING (project, message_id)
        WHERE c.project = ? AND c.message_id = ?`).all(projectId, messageId);
      return rows.length === 1 ? rows[0] : undefined;
    });
  } finally {
    db?.close();
  }
}

export function assertFrozenCreationLedger(site, state) {
  if (site.admissionGate?.rosterAuthority)
    withCreationLedger(site, state, (read) => assertFrozenCreationSources(site, state, read));
}
