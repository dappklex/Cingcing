import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { bindPredecessorFault, checkStagedConnections, checkStagedFallback } from "../scripts/release/staged-release-connections.mjs";
import { qualifyStagedRoster } from "../scripts/release/staged-roster-evidence.mjs";
import { assertFrozenCreationSources } from "../scripts/release/staged-creation-review.mjs";

const project = (id) => ({
  id, status: "active", name: id, appId: "app-" + id, ownerId: "owner",
  workspacePath: "/isolated/" + id, worktreeId: "worktree-" + id,
  terminalHandle: "terminal-" + id, harness: "codex", bindingRevision: 0,
  connectionStatus: "connected",
  componentHealth: { transport: { generation: 2, capability: "available", state: "connected" } },
});
const baseline = Array.from({ length: 9 }, (_, i) => project("p" + i));
const binding = (p) => [p.id, p.appId, p.ownerId, p.bindingRevision, p.worktreeId, p.workspacePath, p.terminalHandle];
const site = {
  projectId: "p0", activeProjects: baseline.map((p) => p.id),
  admissionGate: { bindings: baseline.map(binding), fault: { id: "p8", generation: 35 } },
};
const newId = "registered-extra";
const scope = { predecessorStage: "/fixture/predecessor", predecessorCompleteSha256: "a".repeat(64),
  successorStage: "/fixture/successor" };
const creation = {
  projectId: newId, appId: "app-" + newId, ownerId: "owner", createdAt: 200,
  sourceProjectId: "p0", sourceAppId: "app-p0", sourceOwnerId: "owner",
  kind: "claude-private", messageId: "source-creation", eventId: "creation-event",
  channel: "dm:fixture", claimedAt: 200, fencedAt: 240,
};
const invitationOrigin = {
  projectId: newId, appId: "app-" + newId, ownerId: "owner", createdAt: 200,
  sourceProjectId: "p0", sourceAppId: "app-p0", sourceOwnerId: "owner",
  kind: "owner-invitation", invitationId: "invitation", externalId: "on-wire", revision: 1,
};
function approval(origin, boundScope = scope) {
  const json = JSON.stringify({ version: 1, ...boundScope, origins: [origin] });
  return { json, sha256: createHash("sha256").update(json).digest("hex") };
}
function withInvitation(state) {
  state.onboardings[0].authorizationRevision = 1;
  state.messages = [{ id: "invitation", externalId: "on-wire", kind: "onboarding-invitation",
    direction: "outbound", status: "sent", projectId: "p0", ownerId: "owner",
    onboardingInvitation: { intentId: newId, sourceProjectId: "p0", ownerId: "owner", appId: "app-p0", revision: 1 } }];
}

function fixture() {
  const added = project(newId);
  const state = {
    worker: { lifecycle: "running", startup: "complete" },
    projects: [...structuredClone(baseline), added],
    onboardings: [{
      id: newId, projectId: newId, sourceProjectId: "p0",
      sourceMessageId: "source-creation", sourceOwnerId: "owner", sourceAppId: "app-p0",
      createdAt: 200, status: "complete", phase: "verification", resourcesCreated: true,
      workspacePath: added.workspacePath, worktreeId: added.worktreeId,
      terminalHandle: added.terminalHandle, harness: "codex", provisionStatus: "confirmed",
      registrationStatus: "confirmed", registration: {
        brand: "feishu", appId: added.appId, ownerId: added.ownerId,
        credentialRef: "onboarding-app:" + newId, credentialStatus: "saved", confirmedAt: 210,
      },
      bindingObservation: { ...added },
    }],
    deliveries: [{ id: "started", kind: "bootstrap", projectId: newId, status: "turn_started",
      createdAt: 220, turnStartedObservedAt: 230, turnStartSource: "receipt" }],
    events: [],
    decisions: [],
  };
  const old = baseline[1];
  const p = state.projects[1];
  const token = { handle: "successor", agentIdentity: "codex", ptyId: "pty", incarnationId: "boot" };
  p.bindingRevision = 1;
  p.terminalHandle = token.handle;
  p.bindingChangedAt = 250;
  p.bindingFollow = { eventId: "rebind-event", token, trigger: "card", mode: "card", at: 250 };
  p.bindingLineage = [{ terminalHandle: old.terminalHandle, harness: old.harness,
    workspacePath: old.workspacePath, worktreeId: old.worktreeId, revision: 0, followedAt: 250 }];
  state.events.push({ id: "rebind-event", kind: "binding-followed", projectId: p.id, targetId: "owner",
    from: { terminalHandle: old.terminalHandle, harness: old.harness },
    to: { terminalHandle: token.handle, harness: token.agentIdentity, ptyId: token.ptyId, incarnationId: token.incarnationId },
    trigger: "card", mode: "card", automatic: false, changed: true, createdAt: 250 });
  state.decisions.push({ id: "card-decision", kind: "binding-follow", projectId: p.id,
    status: "resolved", resolvedBy: p.ownerId, resolvedAt: 250, chatType: "p2p",
    messageId: "sent-card", candidates: [token],
    choice: createHash("sha256").update("binding-follow:successor").digest("hex").slice(0, 32) });

  const authority = {
    before: { projects: baseline }, completedAt: 100, baselineHash: "test-baseline",
    creationScope: scope, creationReview: approval(creation),
    journal: Object.fromEntries(["app:", "token:", "onboarding-app:"].map((prefix) => [prefix + newId, { phase: "acknowledged" }])),
    readCreation: () => ({
      actor: "owner", channel: "dm:fixture", event: "creation-event", claimedAt: 200,
      fenceChannel: "dm:fixture", fenceEvent: "creation-event", fencedAt: 240, reason: "project_create",
    }),
  };
  return { state, authority };
}

test("trusted onboarding and owner rebind extend and freeze the old nine as ten", () => {
  const { state, authority } = fixture();
  const live = structuredClone(state);
  const old = structuredClone(site);
  const gate = bindPredecessorFault(site, state, live, null, authority);
  const next = { ...site, stage: scope.successorStage, ownerPilotHandoverPredecessor: { stage: scope.predecessorStage },
    activeProjects: gate.bindings.map(([id]) => id), admissionGate: gate };
  assert.equal(gate.fault, null);
  assert.equal(next.activeProjects.length, 10);
  assert.deepEqual(checkStagedConnections(next, state, live), next.activeProjects);
  assert.deepEqual(checkStagedFallback(next, state, state, live).connected, next.activeProjects);
  assert.deepEqual(site, old);
  live.projects[1].terminalHandle = "old-or-foreign";
  assert.throws(() => checkStagedConnections(next, state, live), /identity changed/);
  state.projects.push(project("unexpected"));
  assert.throws(() => checkStagedFallback(next, state, state, state), /roster changed/i);
});

test("automatic same-harness follow and ordinary owner invitation keep their original authority", () => {
  const { state, authority } = fixture();
  const row = state.onboardings[0];
  delete row.sourceMessageId;
  withInvitation(state);
  authority.creationReview = approval(invitationOrigin);
  Object.assign(state.projects[1].bindingFollow, { trigger: "auto", mode: "auto-same" });
  Object.assign(state.events[0], { automatic: true, trigger: "auto", mode: "auto-same" });
  state.decisions = [];
  assert.equal(bindPredecessorFault(site, state, state, null, authority).bindings.length, 10);
  state.projects.at(-1).connectionStatus = "reconnecting";
  assert.equal(qualifyStagedRoster(site, state, authority).bindings.length, 10);
  assert.throws(() => bindPredecessorFault(site, state, state, null, authority), /confirmed live connection/);
});

test("a reviewed Claude origin cannot downgrade to its same-transaction invitation", () => {
  for (const change of [
    (row) => delete row.sourceMessageId,
    (row) => { for (const key of ["sourceProjectId", "sourceOwnerId", "sourceAppId", "sourceMessageId"]) delete row[key]; },
    (row) => { row.sourceMessageId = "same-owner-other-creation"; },
  ]) {
    const { state, authority } = fixture();
    withInvitation(state);
    change(state.onboardings[0]);
    assert.throws(() => qualifyStagedRoster(site, state, authority), /creation source/i);
  }
});

test("creation approval is explicit, matches the predecessor and successor, and pins the actual invitation", () => {
  for (const edit of [
    (state, authority) => { authority.creationReview = undefined; },
    (state, authority) => { authority.creationReview = approval(invitationOrigin, { ...scope, successorStage: "/fixture/other" }); },
    (state, authority) => { authority.creationReview = approval(invitationOrigin, { ...scope, predecessorCompleteSha256: "b".repeat(64) }); },
    (state, authority) => { authority.creationReview.json = authority.creationReview.json.replace('"revision":1', '"revision":2'); },
    (state) => { state.messages[0].onboardingInvitation.intentId = "other-transaction"; },
    (state) => { state.messages[0].externalId = "other-wire-receipt"; },
  ]) {
    const { state, authority } = fixture();
    delete state.onboardings[0].sourceMessageId;
    withInvitation(state);
    authority.creationReview = approval(invitationOrigin);
    edit(state, authority);
    assert.throws(() => qualifyStagedRoster(site, state, authority), /creation (?:review|source)/i);
  }
});

test("candidate and rollback refuse creation drift while the project binding stays identical", () => {
  const { state, authority } = fixture();
  withInvitation(state);
  const gate = bindPredecessorFault(site, state, state, null, authority);
  const next = { ...site, stage: scope.successorStage, ownerPilotHandoverPredecessor: { stage: scope.predecessorStage },
    activeProjects: gate.bindings.map(([id]) => id), admissionGate: gate };
  const drift = structuredClone(state);
  delete drift.onboardings[0].sourceMessageId;
  assert.throws(() => checkStagedConnections(next, drift, state), /creation source/i);
  assert.throws(() => checkStagedFallback(next, state, drift, state), /creation source/i);
  assert.throws(() => checkStagedFallback(next, drift, state, state), /creation source/i);
  assert.throws(() => assertFrozenCreationSources(next, state, () => ({
    ...authority.readCreation(), fenceEvent: "other-fence",
  })), /creation source/i);
});

test("the issuer refuses missing, substituted, unproved and drifting projects", () => {
  for (const [change, reason] of [
    [({ state }) => state.projects.shift(), /roster changed/i],
    [({ state }) => { state.projects.at(-1).status = "active"; state.onboardings = []; }, /registration evidence/],
    [({ state }) => { state.projects[1].ownerId = "impostor"; }, /binding changed/],
    [({ state }) => { state.projects[1].appId = "impostor"; }, /binding changed/],
    [({ state }) => { state.projects[1].workspacePath = "/isolated/replacement"; }, /binding changed/],
    [({ state }) => { state.projects[1].terminalHandle = "impostor"; }, /rebind evidence/],
    [({ state }) => { state.decisions[0].resolvedBy = "impostor"; }, /rebind evidence/],
    [({ authority }) => { authority.before = { projects: baseline.slice(1) }; }, /roster changed/i],
    [({ authority }) => { authority.readCreation = () => undefined; }, /creation source/],
    [({ state }) => { state.deliveries[0].status = "input_accepted"; }, /initialization evidence/],
    [({ authority }) => { authority.journal["app:" + newId].phase = "unreconciled"; }, /credential evidence/],
  ]) {
    const evidence = fixture();
    change(evidence);
    const { state, authority } = evidence;
    assert.throws(() => bindPredecessorFault(site, state, state, null, authority), reason, String(change));
  }
});
