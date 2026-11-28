// The connection protection of one cutover, on paper sites shaped like the
// publisher's inputs (Core's state on disk and the writer's snapshot). The
// target is the project whose private chat is switched; everything else
// protected was actually ready at prepare or before the stop; a project offline
// before the start is listed, not promised. No host, model or Feishu.
import test from "node:test";
import assert from "node:assert/strict";
import {
  cutoverConnections,
  projectConnection,
} from "../scripts/release/cutover-connections.mjs";

// Nine active projects, as production's roster.
const roster = ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
const target = "p3";
const running = { lifecycle: "running", startup: "complete" };
// kind per project: connected | offline (transport reconnecting, labels down)
// | label (Core says connected, no live transport) | newgen (live transport of
// another generation) | none (no live entry at all)
function observation(spec = {}, { worker = running, drop = [], extra } = {}) {
  const core = [],
    live = [];
  for (const id of [...roster, ...(extra ? [extra] : [])]) {
    if (drop.includes(id)) continue;
    const kind = spec[id] ?? "connected";
    const c = { id, status: "active", connectionStatus: "connected", componentHealth: { transport: { generation: 3 } } };
    const l = { id, status: "active", connectionStatus: "connected" };
    if (kind === "offline") {
      c.connectionStatus = l.connectionStatus = "reconnecting";
      l.componentHealth = { transport: { capability: "available", state: "reconnecting", generation: 3 } };
    } else if (kind === "label") {
      l.componentHealth = { transport: { capability: "unavailable", state: "closed", generation: 3 } };
    } else if (kind === "newgen") {
      l.componentHealth = { transport: { capability: "available", state: "connected", generation: 4 } };
    } else if (kind === "connected") {
      l.componentHealth = { transport: { capability: "available", state: "connected", generation: 3 } };
    } else if (kind !== "none") throw new Error("unknown kind " + kind);
    core.push(c);
    if (kind !== "none") live.push(l);
  }
  return { state: { projects: core, worker }, snapshot: { projects: live } };
}
const decide = (now, prepare = observation(), preStop = observation(), more = {}) =>
  cutoverConnections({ roster, target, prepare, preStop, now, ...more });

test("projectConnection: only a same-generation live transport with both labels is a connection", () => {
  const full = observation();
  assert.equal(projectConnection(full.state.projects[0], full.snapshot.projects[0]), "connected");
  const mixed = observation({ p0: "offline", p1: "label", p2: "newgen", p4: "none" });
  assert.equal(projectConnection(mixed.state.projects[0], mixed.snapshot.projects[0]), "offline");
  assert.equal(projectConnection(mixed.state.projects[1], mixed.snapshot.projects[1]), "unknown");
  assert.equal(projectConnection(mixed.state.projects[2], mixed.snapshot.projects[2]), "unknown");
  assert.equal(projectConnection(mixed.state.projects[4], undefined), "unknown");
  assert.equal(projectConnection(undefined, mixed.snapshot.projects[5]), "unknown");
});

test("drill 1: the target disconnected first refuses the switch, whatever the other projects do", () => {
  const result = decide(observation({ [target]: "offline" }));
  assert.equal(result.refusal?.code, "cutover_target_unavailable");
  assert.match(result.refusal.message, new RegExp(target));
  // Nothing was switched or promised: the whole roster was protected.
  assert.equal(result.allProtected, true);
  assert.deepEqual(result.protected, roster);
  assert.deepEqual(result.offlineAtStart, []);
  // The same with the target's transport gone (label only) or of another generation.
  for (const kind of ["label", "newgen", "none"])
    assert.equal(decide(observation({ [target]: kind })).refusal?.code, "cutover_target_unavailable", kind);
});

test("drill 2: a protected project that did not recover refuses, naming it; ready once is protected for the whole round", () => {
  // Protected by both observations, offline in the candidate.
  const first = decide(observation({ p7: "offline" }));
  assert.equal(first.allProtected, true);
  assert.equal(first.refusal?.code, "cutover_connections_unrecovered");
  assert.match(first.refusal.message, /p7/);
  assert.doesNotMatch(first.refusal.message, /p0/);
  // Ready at prepare, already offline before the stop, still offline: it was
  // actually ready this round, so its recovery is required.
  const second = decide(observation({ p7: "offline" }), observation(), observation({ p7: "offline" }));
  assert.equal(second.refusal?.code, "cutover_connections_unrecovered");
  assert.match(second.refusal.message, /p7/);
  assert.ok(second.protected.includes("p7"));
  // Unknown in the candidate (no proof either way) is not a recovery.
  const third = decide(observation({ p7: "none" }));
  assert.equal(third.refusal?.code, "cutover_connections_unrecovered");
  assert.deepEqual(third.offlineAtStart, []);
});

test("drill 3: a project offline before the start is listed with its visible status and is not promised", () => {
  const before = observation({ p8: "offline" });
  // Still offline, or simply unproven, in the candidate: the round goes on.
  for (const kind of ["offline", "none", "label"]) {
    const result = decide(observation({ p8: kind }), before, before);
    assert.equal(result.refusal, null, kind);
    assert.equal(result.allProtected, false);
    assert.deepEqual(result.protected, roster.filter((id) => id !== "p8"));
    assert.deepEqual(result.offlineAtStart, [{ id: "p8", status: kind === "offline" ? "offline" : "unknown" }]);
  }
  // It came back by itself: reported connected, still not required.
  const back = decide(observation(), before, before);
  assert.equal(back.refusal, null);
  assert.deepEqual(back.offlineAtStart, [{ id: "p8", status: "connected" }]);
  // Unproven before the stop (never actually ready): listed apart as well.
  const unproven = observation({ p8: "label" });
  const listed = decide(unproven, unproven, unproven);
  assert.equal(listed.refusal, null);
  assert.deepEqual(listed.offlineAtStart, []);
  assert.deepEqual(listed.unknownAtStart, [{ id: "p8", status: "unknown" }]);
  // Once every project is protected, full recovery is required.
  const all = decide(observation({ p8: "offline" }), observation(), observation({ p8: "offline" }));
  assert.equal(all.allProtected, true);
  assert.equal(all.refusal?.code, "cutover_connections_unrecovered");
});

test("the complete roster is checked ID by ID: a dropped or added project refuses", () => {
  assert.equal(decide(observation({}, { drop: ["p5"] })).refusal?.code, "cutover_roster_changed");
  assert.equal(decide(observation(), observation({}, { extra: "p9" })).refusal?.code, "cutover_roster_changed");
  assert.match(decide(observation(), observation({}, { extra: "p9" })).refusal.message, /prepare/);
  assert.match(decide(observation(), observation(), observation({}, { extra: "p9" })).refusal.message, /preStop/);
  assert.equal(decide(observation(), observation(), observation({}, { drop: ["p1"] })).refusal?.code, "cutover_roster_changed");
  assert.equal(decide(undefined).refusal?.code, "cutover_observation_missing");
  assert.match(decide(undefined).refusal.message, /current/);
  assert.equal(
    cutoverConnections({ roster: ["p0", "p0"], target: "p0", prepare: observation(), preStop: observation(), now: observation() }).refusal?.code,
    "cutover_roster_invalid",
  );
  assert.equal(decide(observation(), observation(), observation(), { target: "px" }).refusal?.code, "cutover_target_missing");
});

test("a Core connected label without a live transport never stands in for a connection", () => {
  // Never actually ready: not protected, visible as unproven.
  const labelled = observation({ p2: "label" });
  const never = decide(labelled, labelled, labelled);
  assert.equal(never.refusal, null);
  assert.deepEqual(never.unknownAtStart, [{ id: "p2", status: "unknown" }]);
  // Actually ready at prepare, only the label left in the candidate: refused.
  const lost = decide(labelled, observation(), observation());
  assert.equal(lost.refusal?.code, "cutover_connections_unrecovered");
  assert.match(lost.refusal.message, /p2/);
  // The candidate worker must have completed recovery.
  const starting = observation({}, { worker: { lifecycle: "running", startup: "recovering" } });
  assert.equal(decide(starting).refusal?.code, "cutover_worker_not_recovered");
});
