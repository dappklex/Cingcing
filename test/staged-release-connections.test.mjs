import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindPredecessorFault,
  checkStagedConnections,
  checkStagedFallback,
} from "../scripts/release/staged-release-connections.mjs";
import { identity, retiredPluginRoot, sha } from "../scripts/release/owner-pilot-site.mjs";

const ids = Array.from({ length: 9 }, (_, i) => "project-" + i);
const worker = { lifecycle: "running", startup: "complete" };
const state = {
  worker,
  projects: ids.map((id) => ({
    id, status: "active", appId: id + "-app", ownerId: "owner",
    connectionStatus: "connected", bindingRevision: 1,
    componentHealth: { transport: { generation: 35, state: "connected", capability: "available" } },
  })),
};
const site = { projectId: ids[0], activeProjects: ids };
const withFault = (id) => {
  const live = structuredClone(state);
  const project = live.projects.find((p) => p.id === id);
  project.connectionStatus = "error";
  project.componentHealth.transport.state = "blocked";
  return live;
};

test("P3 binds one observed fault without reducing the protected roster", () => {
  const live = withFault(ids[8]);
  const gate = bindPredecessorFault(site, state, live, ids[8]);
  assert.deepEqual(gate.fault, { id: ids[8], generation: 35 });
  assert.deepEqual(checkStagedConnections({ ...site, admissionGate: gate }, state, live, gate.fault), ids.slice(0, 8));
  assert.throws(() => checkStagedConnections({ ...site, admissionGate: gate }, state, live), /project-8/);
  assert.throws(() => bindPredecessorFault(site, state, live, ids[7]), /project-7/);
  live.projects[8].componentHealth.transport.generation++;
  assert.throws(() => checkStagedConnections({ ...site, admissionGate: gate }, state, live, gate.fault), /project-8/);
});

test("candidate completion requires a genuine connection at every original project", () => {
  const spec = { ...site, admissionGate: bindPredecessorFault(site, state, state, null) };
  assert.deepEqual(checkStagedConnections(spec, state, state), ids);
  const live = withFault(ids[4]);
  assert.throws(() => checkStagedConnections(spec, state, live), /project-4/);
  assert.throws(() => checkStagedConnections(spec, state, { ...state, projects: state.projects.slice(1) }), /roster/);
  const changed = structuredClone(state);
  changed.projects[5].bindingRevision++;
  assert.throws(() => checkStagedConnections(spec, changed, changed), /binding changed/);
});

test("fallback retains the protected projects and records the original fault's actual outcome", () => {
  const spec = { ...site, admissionGate: bindPredecessorFault(site, state, withFault(ids[8]), ids[8]) };
  const live = withFault(ids[8]);
  assert.deepEqual(checkStagedFallback(spec, state, state, live), {
    connected: ids.slice(0, 8),
    originalFault: { id: ids[8], status: "unknown", liveTransport: "blocked", persisted: "connected" },
  });
  live.projects[7].connectionStatus = "reconnecting";
  assert.throws(() => checkStagedFallback(spec, state, state, live), /project-7/);
});

test("the same physical P3 archive supports the P4 bridge or its own rollback bridge", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "staged-release-bridge-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p3Cli = execFileSync("git", ["show", "e6abd17:src/cli.mjs"]);
  const p2Cli = execFileSync("git", ["show", "772e40f:src/cli.mjs"]);
  const p4Pin = "704a5125a52ad30d7867f05e9118e467b710c40707b6603259d940dd9d600eee";
  const p3Pin = "5085f921b1d20c35684af121d6b92253358df43963b1331d9bc181e8611d95fa";
  assert.equal(sha(p3Cli), p4Pin);
  assert.equal(sha(p2Cli), p3Pin);
  const p3 = join(dir, "candidate"), retired = join(dir, "retired-pilot-root");
  mkdirSync(p3);
  writeFileSync(join(p3, "cli.mjs"), p3Cli);
  const archivedIdentity = identity(p3, true);
  renameSync(p3, retired);
  mkdirSync(p3);
  const bridge = join(p3, "cli.mjs");
  writeFileSync(bridge, p3Cli);
  retiredPluginRoot(p3, retired, archivedIdentity, p4Pin);
  assert.throws(() => retiredPluginRoot(p3, retired, archivedIdentity, p3Pin));
  writeFileSync(bridge + ".next", p2Cli);
  renameSync(bridge + ".next", bridge);
  retiredPluginRoot(p3, retired, archivedIdentity, p3Pin);
  assert.throws(() => retiredPluginRoot(p3, retired, archivedIdentity, p4Pin));
});
