import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { bindingFollowOptionId } from "../../src/binding-follow.mjs";
import { need, sha } from "./owner-pilot-site.mjs";
import { readCreationReview, verifyCreationSource, withCreationLedger } from "./staged-creation-review.mjs";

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

function registrationEvidence(project, site, state, authority, origin) {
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
  need(site.activeProjects.includes(origin.sourceProjectId), "Creation source is outside the predecessor scope: " + id);
  verifyCreationSource(state, origin, authority.readCreation);
  const original = { ...project, bindingRevision: 0, terminalHandle: row.terminalHandle, harness: row.harness };
  const rebind = rebindEvidence(original, project, state, row.createdAt);
  const initial = bootstraps[0];
  return [id, row.createdAt, registration.confirmedAt, row.provisionStatus ?? null,
    credentials, initial.id, initial.createdAt, initial.turnStartedObservedAt, initial.turnStartSource, origin, rebind];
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
  const added = activeIds.filter((id) => !originalIds.includes(id));
  const review = authority.creationReview ?? null;
  need(added.length > 0 ? review : review === null, "Missing or unused approved creation review");
  if (review)
    need(["predecessorStage", "predecessorCompleteSha256", "successorStage"]
      .every((field) => declared(authority.creationScope?.[field])),
      "Creation review scope is unavailable");
  const origins = review !== null ? readCreationReview(review, authority.creationScope) : new Map();
  need(isDeepStrictEqual(sorted(origins.keys()), added), "Creation review does not cover exactly the added projects");
  if ([...origins.values()].some((origin) => origin.kind === "claude-private"))
    need(typeof authority.readCreation === "function", "Creation source ledger is unavailable");
  const witnesses = [];
  const bindings = activeIds.map((id) => {
    const project = active.find((p) => p.id === id);
    const prior = previous.find((p) => p.id === id);
    assertBindingShape(project);
    witnesses.push(prior
      ? rebindEvidence(prior, project, state, authority.completedAt)
      : registrationEvidence(project, site, state, authority, origins.get(id)));
    return projectBinding(project, true);
  });
  return { bindings, rosterAuthority: sha(JSON.stringify([authority.baselineHash, review?.sha256 ?? null, witnesses])), creationReview: review };
}

// These are the predecessor's preserved bytes from its original seal. Its
// current working roster must never be written back to that stage.
export function withStagedRosterAuthority(stage, stateDir, state, approved, run, { successorStage, creationReview } = {}) {
  const read = (leaf) => {
    const bytes = readFileSync(join(stage, leaf));
    if (approved) need(sha(bytes) === approved[leaf], "Predecessor roster record changed: " + leaf);
    return { record: JSON.parse(bytes), hash: sha(bytes) };
  };
  const predecessor = read("site.json");
  if (!predecessor.record.admissionGate) {
    need(creationReview === undefined, "Creation review requires a staged predecessor");
    return run(predecessor.record, undefined);
  }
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
  return withCreationLedger({ stateDir, claudeLedgerId: predecessor.record.claudeLedgerId }, state, (readCreation) =>
    run(predecessor.record, {
      before: JSON.parse(bytes),
      completedAt: complete.record.recordedAt,
      baselineHash: sha(JSON.stringify([predecessor.hash, complete.hash, seal.hash])),
      journal: journal.keys,
      creationScope: { predecessorStage: stage, predecessorCompleteSha256: complete.hash, successorStage },
      creationReview,
      checkWorkspace(path) {
        need(realpathSync(path) === path && statSync(path).isDirectory(), "Added project workspace identity is unconfirmed");
      },
      readCreation,
    }));
}
