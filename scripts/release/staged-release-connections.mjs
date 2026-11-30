import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { observeConnections, projectConnection } from "./cutover-connections.mjs";
import { assertProjectRoster, need, sha } from "./owner-pilot-site.mjs";
import { projectBinding, qualifyStagedRoster } from "./staged-roster-evidence.mjs";
import { assertFrozenCreationSources } from "./staged-creation-review.mjs";

export const stagedStopReceipt = (site) => join(site.stage, "prestop-admission.json");

export function stagedStopEvidence(site) {
  const bytes = readFileSync(stagedStopReceipt(site));
  const receipt = JSON.parse(bytes);
  const expected = site.activeProjects.filter((id) => id !== site.admissionGate.fault?.id);
  need(receipt.stage === site.stage && receipt.runtimeId === site.runtimeId &&
    receipt.pid === site.oldWorker && receipt.contextPid === site.oldContext &&
    receipt.gateHash === sha(JSON.stringify(site.admissionGate)) &&
    isDeepStrictEqual(receipt.fault, site.admissionGate.fault) &&
    isDeepStrictEqual(receipt.ready, expected) &&
    receipt.artifactsSha256 === sha(readFileSync(join(site.stage, "artifacts.json"))),
    "Missing current staged predecessor observation");
  return { hash: sha(bytes), artifactsSha256: receipt.artifactsSha256, ready: receipt.ready };
}

function activeBindings(site, state) {
  const projects = state.projects.filter((p) => p.status === "active");
  const ids = [...site.activeProjects].sort();
  need(ids.length && new Set(ids).size === ids.length &&
    isDeepStrictEqual(projects.map((p) => p.id).sort(), ids),
    "Protected project roster changed");
  return ids.map((id) => projectBinding(projects.find((p) => p.id === id), Boolean(site.admissionGate?.rosterAuthority)));
}

export function assertStagedBindings(site, state) {
  need(isDeepStrictEqual(site.admissionGate.bindings, activeBindings(site, state)),
    "Protected project binding changed");
  assertFrozenCreationSources(site, state);
}

function matchingLiveBinding(site, saved, running) {
  const keys = site.admissionGate.rosterAuthority
    ? ["appId", "ownerId", "workspacePath", "worktreeId", "terminalHandle", "harness"]
    : ["appId", "ownerId"];
  return keys.every((key) => saved[key] === running[key]);
}

export function checkStagedConnections(site, state, live, fault = null) {
  assertProjectRoster(state, site);
  assertProjectRoster(live, site);
  assertStagedBindings(site, state);
  return site.activeProjects.filter((id) => {
    const saved = state.projects.find((p) => p.id === id);
    const running = live.projects.find((p) => p.id === id);
    const transport = running.componentHealth?.transport;
    const generation = transport?.generation;
    need(matchingLiveBinding(site, saved, running) &&
      Number.isSafeInteger(generation) && generation > 0 &&
      saved.componentHealth?.transport?.generation === generation,
      "Protected project transport identity changed: " + id);
    if (fault?.id === id) {
      need(generation === fault.generation && transport.capability === "available" &&
        transport.state === "blocked" && running.connectionStatus === "error",
        "Declared predecessor fault changed: " + id);
      return false;
    }
    need(projectConnection(saved, running) === "connected" &&
      saved.componentHealth.transport.state === "connected",
      "Protected project lacks a confirmed live connection: " + id);
    return true;
  });
}

export function bindPredecessorFault(site, state, live, projectId, authority) {
  const roster = authority ? qualifyStagedRoster(site, state, authority) : { bindings: activeBindings(site, state) };
  const activeProjects = roster.bindings.map(([id]) => id);
  need(projectId === null || site.activeProjects.includes(projectId),
    "Declared predecessor fault is outside the protected roster: " + projectId);
  const gate = {
    fault: projectId === null ? null : {
      id: projectId,
      generation: live.projects.find((p) => p.id === projectId)?.componentHealth?.transport?.generation,
    },
    ...roster,
  };
  const successor = authority?.creationScope;
  checkStagedConnections({
    ...site, activeProjects, admissionGate: gate,
    ...(successor && {
      stage: successor.successorStage,
      ownerPilotHandoverPredecessor: { stage: successor.predecessorStage },
    }),
  }, state, live, gate.fault);
  return gate;
}

export function checkStagedFallback(site, sealedState, state, live) {
  const frozen = Boolean(site.admissionGate.rosterAuthority);
  if (frozen) assertStagedBindings(site, sealedState);
  const activeProjects = frozen ? site.activeProjects :
    sealedState.projects.filter((p) => p.status === "active").map((p) => p.id);
  need(site.activeProjects.every((id) => activeProjects.includes(id)),
    "Original protected project roster changed in the rollback seal");
  const rollback = { ...site, activeProjects };
  if (!frozen) rollback.admissionGate = { bindings: activeBindings(rollback, sealedState) };
  assertProjectRoster(live, rollback);
  assertProjectRoster(state, rollback);
  assertStagedBindings(rollback, state);
  const observed = observeConnections({ state, snapshot: live }, activeProjects);
  const fault = site.admissionGate.fault?.id;
  for (const id of activeProjects) {
    const saved = state.projects.find((p) => p.id === id);
    const running = live.projects.find((p) => p.id === id);
    need(matchingLiveBinding(rollback, saved, running),
      "Rollback project identity changed: " + id);
    need(id === fault || (observed.status[id] === "connected" &&
      saved.componentHealth?.transport?.state === "connected" &&
      saved.componentHealth.transport.generation > 0),
    "Rollback lacks a confirmed live connection: " + id);
  }
  const result = { connected: observed.connected };
  if (fault) {
    const saved = state.projects.find((p) => p.id === fault);
    const running = live.projects.find((p) => p.id === fault);
    result.originalFault = {
      id: fault,
      status: observed.status[fault],
      liveTransport: running.componentHealth?.transport?.state ?? "unknown",
      persisted: saved.connectionStatus,
    };
  }
  return result;
}
