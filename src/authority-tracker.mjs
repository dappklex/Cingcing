// Process-local proofs: no persistence, credentials, message bodies, or logging.
// Every committed authority transition replaces the epoch, including A -> B -> A.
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
const signature = (p) =>
  JSON.stringify(fields.map((key) => [key, p[key] ?? null]));
const changed = () =>
  Object.assign(new Error("授权或来源已变化，请重新检查。"), {
    code: "AUTHORITY_CHANGED",
  });

export function createAuthorityTracker(store) {
  const current = new Map(),
    proofs = new WeakMap();
  let closed = false,
    broken = false;
  const observe = () => {
    try {
      const projects = store.snapshot().projects;
      const ids = new Set(projects.map((p) => p.id));
      for (const id of current.keys()) if (!ids.has(id)) current.delete(id);
      for (const p of projects) {
        const next = signature(p);
        if (current.get(p.id)?.signature !== next)
          current.set(p.id, { signature: next, epoch: Symbol() });
      }
    } catch {
      broken = true;
      current.clear();
    }
  };
  observe();
  const unsubscribe = store.subscribeCommitted(observe);
  return {
    capture(projectId) {
      if (
        closed ||
        broken ||
        !current.has(projectId) ||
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
      const p =
        saved &&
        store.snapshot().projects.find((p) => p.id === saved.projectId);
      if (
        closed ||
        broken ||
        !p ||
        p.status !== "active" ||
        current.get(saved.projectId)?.epoch !== saved.epoch ||
        current.get(saved.projectId)?.signature !== signature(p)
      )
        throw changed();
      return p;
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      current.clear();
    },
  };
}
