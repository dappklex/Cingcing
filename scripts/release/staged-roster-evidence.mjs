import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { bindingFollowOptionId } from "../../src/binding-follow.mjs";
import { claudeLedgerFileId, claudeLedgerPhase } from "../../src/managed-claude-ledger-identity.mjs";
import { identity, need, sha } from "./owner-pilot-site.mjs";

const sorted = (ids) => [...ids].sort();
const declared = (value) => typeof value === "string" && value.trim().length > 0;
const time = (value) => Number.isSafeInteger(value) && value > 0;
const bindingFields = ["appId", "ownerId", "workspacePath", "worktreeId", "terminalHandle", "harness"];
const revision = (project) => project.bindingRevision ?? 0;

export const projectBinding = (p, includeHarness = false) => [
  p.id, p.appId, p.ownerId, revision(p), p.worktreeId ?? null,
  p.workspacePath ?? null, p.terminalHandle ?? null, ...(includeHarness ? [p.harness ?? null] : []),
];

function assertBindingShape(project) {
  need(declared(project.id) && bindingFields.every((field) => declared(project[field])) &&
    Number.isSafeInteger(revision(project)) && revision(project) >= 0 &&
    isAbsolute(project.workspacePath),
    "Invalid protected project binding: " + project.id);
}

function rebindEvidence(before, current, state, after) {
  const id = current.id;
  need(["ownerId", "appId", "workspacePath", "worktreeId"].every((key) => before[key] === current[key]),
    "Protected project binding changed: " + id);
  if (isDeepStrictEqual(projectBinding(before, true), projectBinding(current, true))) return null;
  const error = "Missing rebind evidence: " + id;
  const fromRevision = revision(before);
  const toRevision = revision(current);
  const lineage = (current.bindingLineage ?? []).filter((row) => row.revision >= fromRevision);
  need(lineage.length && toRevision - fromRevision === lineage.length &&
    lineage[0].terminalHandle === before.terminalHandle && lineage[0].harness === before.harness,
    error);
  const evidence = [];
  for (const [index, old] of lineage.entries()) {
    const next = lineage[index + 1] ?? current;
    const latest = index + 1 === lineage.length;
    const follow = current.bindingFollow;
    need(old.revision === fromRevision + index &&
      old.workspacePath === before.workspacePath && old.worktreeId === before.worktreeId &&
      time(old.followedAt) && old.followedAt >= after &&
      (index === 0 || old.followedAt > lineage[index - 1].followedAt) &&
      declared(old.terminalHandle) && declared(old.harness),
      error);
    if (latest)
      need(follow?.at === old.followedAt && follow.token?.handle === current.terminalHandle &&
        follow.token?.agentIdentity === current.harness && current.bindingChangedAt === old.followedAt,
        error);
    if (latest && follow.trigger === "panel" && follow.mode === "panel" && follow.eventId === undefined) {
      evidence.push([old, "panel", follow]);
      continue;
    }
    const events = (state.events ?? []).filter((e) => e.kind === "binding-followed" &&
      e.projectId === id && e.targetId === "owner" && e.createdAt === old.followedAt &&
      e.from?.terminalHandle === old.terminalHandle && e.from?.harness === old.harness &&
      e.to?.terminalHandle === next.terminalHandle && e.to?.harness === next.harness &&
      declared(e.to?.incarnationId) && declared(e.to?.ptyId) && e.changed === true);
    const event = events[0];
    need(events.length === 1 && declared(event.id) && ["auto", "card", "command"].includes(event.trigger) &&
      (!latest || (follow.eventId === event.id && follow.trigger === event.trigger && follow.mode === event.mode &&
        follow.token.incarnationId === event.to.incarnationId && follow.token.ptyId === event.to.ptyId)),
      error);
    if (event.trigger === "auto")
      need(event.automatic === true && event.from.harness === event.to.harness &&
        ["auto-inplace", "auto-same"].includes(event.mode), error);
    else need(event.automatic === false, error);
    let decision = null;
    if (event.trigger === "card") {
      const choice = bindingFollowOptionId(next.terminalHandle);
      const matches = (state.decisions ?? []).filter((d) => d.kind === "binding-follow" &&
        d.projectId === id && d.status === "resolved" && d.resolvedBy === current.ownerId &&
        d.resolvedAt === event.createdAt && d.chatType === "p2p" && d.choice === choice &&
        declared(d.messageId) && d.candidates?.some((token) =>
          token.handle === next.terminalHandle && token.agentIdentity === next.harness &&
          token.incarnationId === event.to.incarnationId && token.ptyId === event.to.ptyId));
      need(matches.length === 1 && declared(matches[0].id), error);
      decision = matches[0].id;
    }
    evidence.push([old, event.id, event.trigger, event.mode, event.to.incarnationId, event.to.ptyId, decision]);
  }
  return evidence;
}

function registrationEvidence(project, site, state, authority) {
  const id = project.id;
  const rows = (state.onboardings ?? []).filter((o) => o.id === id || o.projectId === id);
  const row = rows[0];
  const registration = row?.registration;
  const credentialRef = "onboarding-app:" + id;
  need(rows.length === 1 && row.id === id && row.projectId === id && row.status === "complete" &&
    row.phase === "verification" && row.resourcesCreated === true &&
    row.registrationStatus === "confirmed" && registration?.brand === "feishu" &&
    registration.credentialStatus === "saved" && registration.credentialRef === credentialRef &&
    registration.appId === project.appId && registration.ownerId === project.ownerId &&
    time(row.createdAt) && row.createdAt >= authority.completedAt &&
    time(registration.confirmedAt) && registration.confirmedAt >= row.createdAt &&
    ["confirmed", undefined].includes(row.provisionStatus) &&
    bindingFields.every((field) => row.bindingObservation?.[field] === project[field]) &&
    row.workspacePath === project.workspacePath && row.worktreeId === project.worktreeId &&
    declared(row.terminalHandle) && declared(row.harness),
    "Missing registration evidence for added project: " + id);
  const credentials = [credentialRef, "app:" + id, "token:" + id].map((key) => authority.journal[key]);
  need(credentials.every((entry) => entry?.phase === "acknowledged"),
    "Missing credential evidence for added project: " + id);
  authority.checkWorkspace?.(project.workspacePath);
  const bootstraps = (state.deliveries ?? []).filter((row) =>
    row.kind === "bootstrap" && row.projectId === id && row.status === "turn_started" &&
    declared(row.id) && time(row.createdAt) && row.createdAt >= registration.confirmedAt &&
    time(row.turnStartedObservedAt) && row.turnStartedObservedAt >= row.createdAt &&
    ["receipt", "read"].includes(row.turnStartSource));
  need(bootstraps.length, "Missing initialization evidence for added project: " + id);
  let source = null;
  if (["sourceProjectId", "sourceMessageId", "sourceOwnerId", "sourceAppId"].some((key) => row[key] !== undefined)) {
    const parent = state.projects.find((p) => p.id === row.sourceProjectId);
    const error = "Missing creation source for added project: " + id;
    need(parent?.status === "active" && site.activeProjects.includes(parent.id) &&
      row.sourceOwnerId === parent.ownerId && row.sourceAppId === parent.appId, error);
    if (row.sourceMessageId !== undefined) {
      const uses = (state.onboardings ?? []).filter((o) =>
        o.sourceProjectId === row.sourceProjectId && o.sourceMessageId === row.sourceMessageId);
      need(declared(row.sourceMessageId) && uses.length === 1, error);
      const proof = authority.readCreation(parent.id, row.sourceMessageId);
      need(proof?.actor === parent.ownerId && proof.reason === "project_create" &&
        declared(proof.channel) && declared(proof.event) &&
        proof.channel === proof.fenceChannel && proof.event === proof.fenceEvent &&
        time(proof.claimedAt) && proof.claimedAt <= row.createdAt &&
        time(proof.fencedAt) && proof.fencedAt >= row.createdAt, error);
      source = [parent.id, parent.appId, row.sourceMessageId, proof];
    } else {
      // An ordinary owner-terminal creation carries no inbound message key.
      // Its own invitation is sent under the source project's owner proof.
      const invitations = (state.messages ?? []).filter((m) => {
        const proof = m.onboardingInvitation;
        return m.kind === "onboarding-invitation" && m.direction === "outbound" &&
          m.status === "sent" && m.projectId === parent.id && m.ownerId === parent.ownerId &&
          declared(m.id) && declared(m.externalId) && proof?.intentId === id &&
          proof.sourceProjectId === parent.id && proof.ownerId === parent.ownerId &&
          proof.appId === parent.appId && Number.isSafeInteger(proof.revision) &&
          proof.revision > 0 && proof.revision === row.authorizationRevision;
      });
      need(invitations.length === 1, error);
      source = [parent.id, parent.appId, invitations[0].id, invitations[0].externalId];
    }
  }
  const original = { ...project, bindingRevision: 0, terminalHandle: row.terminalHandle, harness: row.harness };
  const rebind = rebindEvidence(original, project, state, row.createdAt);
  const initial = bootstraps[0];
  return [id, row.createdAt, registration.confirmedAt, row.provisionStatus ?? null,
    credentials, initial.id, initial.createdAt, initial.turnStartedObservedAt, initial.turnStartSource, source, rebind];
}

export function qualifyStagedRoster(site, state, authority) {
  const previous = authority.before.projects.filter((p) => p.status === "active");
  const active = state.projects.filter((p) => p.status === "active");
  const originalIds = sorted(site.activeProjects);
  const activeIds = sorted(active.map((p) => p.id));
  need(time(authority.completedAt) && originalIds.length &&
    new Set(activeIds).size === activeIds.length &&
    isDeepStrictEqual(sorted(previous.map((p) => p.id)), originalIds) &&
    originalIds.every((id) => activeIds.includes(id)) &&
    isDeepStrictEqual(site.admissionGate.bindings, originalIds.map((id) =>
      projectBinding(previous.find((p) => p.id === id), Boolean(site.admissionGate.rosterAuthority)))),
    "Protected project roster changed or predecessor bindings do not match its seal");
  for (const field of ["appId", "worktreeId", "workspacePath", "terminalHandle"])
    need(new Set(active.map((p) => p[field])).size === active.length,
      "Duplicate protected project " + field);
  const witnesses = [];
  const bindings = activeIds.map((id) => {
    const project = active.find((p) => p.id === id);
    const prior = previous.find((p) => p.id === id);
    assertBindingShape(project);
    witnesses.push(prior
      ? rebindEvidence(prior, project, state, authority.completedAt)
      : registrationEvidence(project, site, state, authority));
    return projectBinding(project, true);
  });
  return { bindings, rosterAuthority: sha(JSON.stringify([authority.baselineHash, witnesses])) };
}

// These are the predecessor's preserved bytes from its original seal. Its
// current working roster must never be written back to that stage.
export function withStagedRosterAuthority(stage, stateDir, state, approved, run) {
  const read = (leaf) => {
    const bytes = readFileSync(join(stage, leaf));
    if (approved) need(sha(bytes) === approved[leaf], "Predecessor roster record changed: " + leaf);
    return { record: JSON.parse(bytes), hash: sha(bytes) };
  };
  const predecessor = read("site.json");
  if (!predecessor.record.admissionGate) return run(predecessor.record, undefined);
  const complete = read("candidate-complete.json");
  const seal = read("stopped-backup/handoff.json");
  const bytes = readFileSync(join(stage, "stopped-backup/state.json"));
  const ids = sorted(predecessor.record.activeProjects);
  need(complete.record.generation?.sealHash === seal.hash &&
    complete.record.generation?.stage === stage &&
    Array.isArray(complete.record.roster) && Array.isArray(complete.record.connected) &&
    isDeepStrictEqual(sorted(complete.record.roster), ids) &&
    isDeepStrictEqual(sorted(complete.record.connected), ids) &&
    sha(bytes) === seal.record.files?.["state.json"],
    "Predecessor completed roster or sealed state is unconfirmed");
  const journal = JSON.parse(readFileSync(join(stateDir, "credential-intents.json")));
  need(journal.version === 1 && journal.keys && !Array.isArray(journal.keys), "Malformed credential journal");
  const file = join(stateDir, "managed-claude.sqlite");
  let db;
  try {
    return run(predecessor.record, {
      before: JSON.parse(bytes),
      completedAt: complete.record.recordedAt,
      baselineHash: sha(JSON.stringify([predecessor.hash, complete.hash, seal.hash])),
      journal: journal.keys,
      checkWorkspace(path) {
        need(realpathSync(path) === path && statSync(path).isDirectory(),
          "Added project workspace identity is unconfirmed");
      },
      readCreation(projectId, messageId) {
        const fileId = identity(file);
        need(claudeLedgerPhase(state) === "fixed" &&
          claudeLedgerFileId(state) === sha(fileId) &&
          predecessor.record.claudeLedgerId === fileId,
          "Creation source ledger identity changed");
        db ??= new DatabaseSync(file, { readOnly: true });
        const rows = db.prepare(`SELECT c.actor_id AS actor, c.channel, c.event_id AS event,
          c.claimed_at AS claimedAt, f.channel AS fenceChannel, f.event_id AS fenceEvent,
          f.fenced_at AS fencedAt, f.reason
          FROM claude_dm_sources c JOIN claude_fenced_sources f USING (project, message_id)
          WHERE c.project = ? AND c.message_id = ?`).all(projectId, messageId);
        return rows.length === 1 ? rows[0] : undefined;
      },
    });
  } finally {
    db?.close();
  }
}
