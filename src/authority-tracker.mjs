// Process-local proofs: no persistence, credentials, message bodies, or logging.
// Every committed authority transition replaces the epoch, including A -> B -> A.
import { types } from "node:util";
// INTERNAL passive provenance for trusted dispatch/publication boundaries.
const trackers = new WeakMap();
const wellFormed = String.prototype.isWellFormed,
  byteLength = Buffer.byteLength;
const fields = [
  "id",
  "status",
  "ownerId",
  "appId",
  "brand",
  "tenantId",
  "botId",
  "apiEndpoint",
  "channel",
  "allowedChatIds",
  "ownerChatId",
  "workspacePath",
  "worktreeId",
  "terminalHandle",
  "bindingRevision",
  "harness",
  "targets",
  "chatTargets",
  "defaultTarget",
];
// INTERNAL Core/relay projection. One field table, including the effective
// per-project deny bit, rather than the whole global tombstone collection.
export const managedProjectBlocked = (state, projectId) =>
  state.managedAuthorityFence?.allBlocked === true ||
  state.managedAuthorityFence?.blockedProjectIds.includes(projectId) === true;
const signature = (p, state) =>
  JSON.stringify([
    fields.map((key) => [key, p[key] ?? null]),
    managedProjectBlocked(state, p.id),
  ]);
export function managedAuthorityChanges(before, after) {
  const a = new Map(before.projects.map((p) => [p.id, signature(p, before)]));
  const b = new Map(after.projects.map((p) => [p.id, signature(p, after)]));
  return [...new Set([...a.keys(), ...b.keys()])].filter(
    (id) => a.get(id) !== b.get(id),
  );
}
const changed = () =>
  Object.assign(new Error("授权或来源已变化，请重新检查。"), {
    code: "AUTHORITY_CHANGED",
  });

export function createAuthorityTracker(store) {
  const current = new Map(),
    proofs = new WeakMap();
  const state = { store, current, proofs, closed: false, broken: false };
  const observe = () => {
    try {
      const snapshot = store.snapshot(),
        projects = snapshot.projects;
      const ids = new Set(projects.map((p) => p.id));
      for (const id of current.keys()) if (!ids.has(id)) current.delete(id);
      for (const p of projects) {
        const next = signature(p, snapshot);
        if (current.get(p.id)?.signature !== next)
          current.set(p.id, {
            signature: next,
            epoch: Symbol(),
            active:
              p.status === "active" && !managedProjectBlocked(snapshot, p.id),
          });
      }
    } catch {
      state.broken = true;
      current.clear();
    }
  };
  observe();
  const unsubscribe = store.subscribeCommitted(observe);
  const tracker = {
    capture(projectId) {
      if (
        state.closed ||
        state.broken ||
        !current.get(projectId)?.active ||
        store.snapshot().projects.find((p) => p.id === projectId)?.status !==
          "active"
      )
        throw changed();
      const proof = Object.freeze({});
      proofs.set(proof, { projectId, epoch: current.get(projectId).epoch });
      return proof;
    },
    assertCurrent(proof) {
      const saved =
        proof && typeof proof === "object" ? proofs.get(proof) : null;
      const snapshot = store.snapshot();
      const p =
        saved && snapshot.projects.find((p) => p.id === saved.projectId);
      if (
        state.closed ||
        state.broken ||
        !p ||
        p.status !== "active" ||
        managedProjectBlocked(snapshot, p.id) ||
        current.get(saved.projectId)?.epoch !== saved.epoch ||
        current.get(saved.projectId)?.signature !== signature(p, snapshot)
      )
        throw changed();
      return p;
    },
    close() {
      if (state.closed) return;
      state.closed = true;
      unsubscribe();
      current.clear();
    },
  };
  trackers.set(tracker, state);
  return tracker;
}

// INTERNAL identity/current-COMMITTED-projection only, never an I/O permit.
// No callbacks, Store reads, signature/toJSON, promise observation or I/O here.
export function assertAuthorityTrackerProofCurrent(input) {
  if (
    !input ||
    types.isProxy(input) ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== 3
  )
    throw changed();
  const fields = ["tracker", "proof", "projectId"];
  for (const key of fields) {
    const d = Object.getOwnPropertyDescriptor(input, key);
    if (!d || !Object.hasOwn(d, "value")) throw changed();
  }
  const { tracker, proof, projectId } = input;
  if (
    typeof projectId !== "string" ||
    projectId.length === 0 ||
    projectId.length > 512 ||
    !Reflect.apply(wellFormed, projectId, []) ||
    byteLength(projectId, "utf8") > 512
  )
    throw changed();
  const state = trackers.get(tracker),
    saved = state?.proofs.get(proof),
    current = state?.current.get(projectId);
  if (
    !state ||
    state.closed ||
    state.broken ||
    !saved ||
    saved.projectId !== projectId ||
    !current ||
    current.active !== true ||
    current.epoch !== saved.epoch
  )
    throw changed();
}

// Internal passive association check; a different Store may have identical rows.
export function assertAuthorityTrackerStore(tracker, store) {
  const state = trackers.get(tracker);
  if (!state || state.closed || state.broken || state.store !== store)
    throw changed();
}

// INTERNAL health of this exact issued tracker only, not project authority or
// dispatch permission. Ordinary proof revocation does not imply observer failure.
export function assertAuthorityTrackerHealthy(input) {
  const unavailable = () => {
    throw Object.assign(new Error("Authority tracker unavailable"), {
      code: "AUTHORITY_TRACKER_UNAVAILABLE",
    });
  };
  if (
    !input ||
    types.isProxy(input) ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== 1
  )
    return unavailable();
  const field = Object.getOwnPropertyDescriptor(input, "tracker");
  if (!field || !Object.hasOwn(field, "value")) return unavailable();
  const state = trackers.get(field.value);
  if (!state || state.closed || state.broken) return unavailable();
}
