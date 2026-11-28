// Connection protection for one cutover: ordinary service → paired candidate.
// Pure; the publisher decides when to call it. The target is the project whose
// private chat this round switches: it must hold a same-generation real
// connection whenever the switch is judged. Every other protected project is one
// that was actually ready in either trusted observation (prepare, and the last
// one before the stop). The complete active roster is checked ID by ID; a
// project already offline before the start is listed apart, with its status,
// and is not promised by this round's recovery. A Core "connected" label alone
// (legacyReady) never stands in for a connection.
const downLabels = ["reconnecting", "connecting", "offline", "error"];
const transportDown = ["reconnecting", "connecting", "closed", "blocked"];

// The same determination the publisher's live observation makes, with the
// proven-offline projects told apart from the unproven ones.
export function projectConnection(core, live) {
  const transport = live?.componentHealth?.transport;
  const sameGeneration =
    (transport?.generation ?? 0) ===
    (core?.componentHealth?.transport?.generation ?? 0);
  if (transport?.capability === "available" && sameGeneration) {
    if (
      transport.state === "connected" &&
      live.connectionStatus === "connected" &&
      core.connectionStatus === "connected"
    )
      return "connected";
    if (
      transportDown.includes(transport.state) &&
      downLabels.includes(core.connectionStatus) &&
      downLabels.includes(live.connectionStatus)
    )
      return "offline";
  }
  return "unknown";
}

const activeIds = (state) =>
  (state?.projects ?? []).filter((p) => p.status === "active").map((p) => p.id);
const sameSet = (a, b) =>
  a.length === b.length && [...a].sort().every((id, i) => id === [...b].sort()[i]);
const refusal = (code, message) => ({ code, message });

// One trusted observation: Core's state on disk and the writer's own snapshot.
export function observeConnections(observation, roster) {
  const status = {};
  const sets = { connected: [], offline: [], unknown: [] };
  for (const id of roster) {
    const core = observation.state.projects.find((p) => p.id === id);
    const live = observation.snapshot.projects.find((p) => p.id === id);
    const value = projectConnection(core, live);
    status[id] = value;
    sets[value].push(id);
  }
  return { status, ...sets };
}

/**
 * The connection decision for one cutover. `roster` is the complete active
 * roster the stage recorded; `prepare` and `preStop` the two trusted
 * observations; `now` the candidate's current state and snapshot (the same
 * inputs record-candidate reads). Returns the protected set, the projects
 * offline before the start with their current status, and `refusal` (null
 * when the cutover may go on).
 */
export function cutoverConnections({ roster, target, prepare, preStop, now }) {
  if (
    !Array.isArray(roster) ||
    !roster.length ||
    new Set(roster).size !== roster.length ||
    typeof target !== "string"
  )
    return { refusal: refusal("cutover_roster_invalid", "The recorded active roster is invalid") };
  const ids = [...roster];
  if (!ids.includes(target))
    return { refusal: refusal("cutover_target_missing", "The switch target is not in the active roster") };
  for (const [name, observation] of [["prepare", prepare], ["preStop", preStop]]) {
    if (!observation?.state || !observation?.snapshot)
      return { refusal: refusal("cutover_observation_missing", "Missing trusted " + name + " connection observation") };
    if (!sameSet(activeIds(observation.state), ids))
      return {
        refusal: refusal(
          "cutover_roster_changed",
          "The active roster changed since the stage was recorded (" + name + ")",
        ),
      };
  }
  if (!now?.state || !now?.snapshot)
    return { refusal: refusal("cutover_observation_missing", "Missing current connection observation") };
  if (!sameSet(activeIds(now.state), ids))
    return { refusal: refusal("cutover_roster_changed", "The active roster changed since the stage was recorded (now)") };
  const a = observeConnections(prepare, ids);
  const b = observeConnections(preStop, ids);
  const n = observeConnections(now, ids);
  // The target is protected by definition; anything else protected was
  // actually ready in at least one trusted observation.
  const protectedIds = ids.filter(
    (id) => id === target || a.status[id] === "connected" || b.status[id] === "connected",
  );
  // Offline before the start: proven offline at the last observation before
  // the stop and never actually ready earlier. Not promised; still reported.
  const offlineAtStart = ids
    .filter((id) => !protectedIds.includes(id) && b.status[id] === "offline")
    .map((id) => ({ id, status: n.status[id] }));
  const unknownAtStart = ids
    .filter((id) => !protectedIds.includes(id) && b.status[id] === "unknown")
    .map((id) => ({ id, status: n.status[id] }));
  const result = {
    roster: ids,
    target,
    protected: protectedIds,
    allProtected: protectedIds.length === ids.length,
    prepare: a,
    preStop: b,
    now: n,
    offlineAtStart,
    unknownAtStart,
    refusal: null,
  };
  const worker = now.state.worker;
  if (!(worker?.lifecycle === "running" && worker?.startup === "complete"))
    return { ...result, refusal: refusal("cutover_worker_not_recovered", "The candidate worker has not completed recovery") };
  // The switch is about the target: without its own real connection nothing
  // is switched, whatever the other projects do.
  if (n.status[target] !== "connected")
    return {
      ...result,
      refusal: refusal(
        "cutover_target_unavailable",
        "The switch target has no same-generation real connection: " + target,
      ),
    };
  const missing = protectedIds.filter((id) => n.status[id] !== "connected");
  if (missing.length)
    return {
      ...result,
      refusal: refusal(
        "cutover_connections_unrecovered",
        "Protected connections have not all recovered: " + missing.join(", "),
      ),
    };
  return result;
}
