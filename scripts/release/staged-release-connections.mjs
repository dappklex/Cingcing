import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { observeConnections, projectConnection } from "./cutover-connections.mjs";
import { assertProjectRoster, need, sha } from "./owner-pilot-site.mjs";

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
  return ids.map((id) => {
    const p = projects.find((project) => project.id === id);
    return [id, p.appId, p.ownerId, p.bindingRevision ?? 0,
      p.worktreeId ?? null, p.workspacePath ?? null, p.terminalHandle ?? null];
  });
}

export function assertStagedBindings(site, state) {
  need(isDeepStrictEqual(site.admissionGate.bindings, activeBindings(site, state)),
    "Protected project binding changed");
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
    need(running.appId === saved.appId && running.ownerId === saved.ownerId &&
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

export function bindPredecessorFault(site, state, live, projectId) {
  need(projectId === null || site.activeProjects.includes(projectId),
    "Declared predecessor fault is outside the protected roster: " + projectId);
  const gate = {
    fault: projectId === null ? null : {
      id: projectId,
      generation: live.projects.find((p) => p.id === projectId)?.componentHealth?.transport?.generation,
    },
    bindings: activeBindings(site, state),
  };
  checkStagedConnections({ ...site, admissionGate: gate }, state, live, gate.fault);
  return gate;
}

export function checkStagedFallback(site, sealedState, state, live) {
  const activeProjects = sealedState.projects.filter((p) => p.status === "active").map((p) => p.id);
  need(site.activeProjects.every((id) => activeProjects.includes(id)),
    "Original protected project roster changed in the rollback seal");
  const rollback = { ...site, activeProjects };
  rollback.admissionGate = { bindings: activeBindings(rollback, sealedState) };
  assertProjectRoster(live, rollback);
  assertProjectRoster(state, rollback);
  assertStagedBindings(rollback, state);
  const observed = observeConnections({ state, snapshot: live }, activeProjects);
  const fault = site.admissionGate.fault?.id;
  for (const id of activeProjects) {
    const saved = state.projects.find((p) => p.id === id);
    const running = live.projects.find((p) => p.id === id);
    need(running.appId === saved.appId && running.ownerId === saved.ownerId,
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
