import { isDeepStrictEqual } from "node:util";
import { sameSessionAnchor } from "./native.mjs";
const need = (v) => {
  if (!v)
    throw Object.assign(Error("Invalid owner terminal handoff state"), {
      code: "owner_handoff_invalid",
    });
};
export const owner = (d) => !d.target?.id || d.target.id === "owner";
export const ownerHandoff = (state, id) =>
  state.projects.find((p) => p.id === id)?.ownerTerminalHandoff;
export function protectedOwnerDelivery(state, d) {
  const rec = ownerHandoff(state, d.projectId);
  return !!(
    rec &&
    owner(d) &&
    (rec.phase !== "active" || d.ownerTerminalAdmission !== rec.id)
  );
}
export function original(p, r) {
  return (
    p?.status === "active" &&
    p.ownerId === r.ownerId &&
    p.appId === r.appId &&
    (p.brand ?? "feishu") === r.brand &&
    p.workspacePath === r.anchor.workspacePath &&
    p.worktreeId === r.anchor.worktreeId &&
    p.harness === r.anchor.harness &&
    p.nativeSessions?.owner?.terminalHandle === p.terminalHandle &&
    sameSessionAnchor(p.nativeSessions.owner.anchor, r.anchor)
  );
}
export function validateOwnerHandoffs(state, before) {
  const prior = new Map(
    (before?.projects ?? [])
      .filter((p) => p.ownerTerminalHandoff)
      .map((p) => [p.id, p.ownerTerminalHandoff]),
  );
  if (
    !prior.size &&
    !state.projects.some((p) => Object.hasOwn(p, "ownerTerminalHandoff"))
  )
    return;
  const byId = new Map(state.deliveries.map((d) => [d.id, d]));
  const handoffs = new Map();
  for (const p of state.projects) {
    if (!Object.hasOwn(p, "ownerTerminalHandoff")) continue;
    const r = p.ownerTerminalHandoff,
      old = prior.get(p.id);
    const base = [
      "id",
      "phase",
      "from",
      "revision",
      "chatId",
      "chatFence",
      "chatPane",
      "hostRuntime",
      "oldIncarnation",
      "anchor",
      "ownerId",
      "appId",
      "brand",
    ];
    const extra = ["to", "incarnationId", "ptyId", "paneKey", "runtimeId"];
    need(r && ["prepared", "active"].includes(r.phase));
    const fields = r.phase === "active" ? base.concat(extra) : base;
    need(
      Object.keys(r).length === fields.length &&
        fields.every((k) => Object.hasOwn(r, k)) &&
        fields
          .filter((k) => !["revision", "anchor", "chatFence"].includes(k))
          .every(
            (k) =>
              typeof r[k] === "string" && r[k].trim() && r[k].length <= 1024,
          ) &&
        Number.isSafeInteger(r.chatFence) &&
        r.chatFence > 0 &&
        Number.isSafeInteger(r.revision) &&
        r.revision >= 0 &&
        r.revision < Number.MAX_SAFE_INTEGER &&
        sameSessionAnchor(r.anchor, r.anchor) &&
        r.anchor.harness === "codex" &&
        r.anchor.providerKey === "session_id" &&
        (r.phase !== "active" || r.from !== r.to),
    );
    if (before && !old)
      need(
        r.phase === "prepared" &&
          original(p, r) &&
          p.terminalHandle === r.from &&
          (p.bindingRevision ?? 0) === r.revision,
      );
    if (old && !isDeepStrictEqual(r, old)) {
      need(
        old.phase === "prepared" &&
          r.phase === "active" &&
          base
            .filter((k) => k !== "phase")
            .every((k) => isDeepStrictEqual(r[k], old[k])) &&
          original(p, r) &&
          p.terminalHandle === r.to &&
          p.bindingRevision === r.revision + 1,
      );
    }
    handoffs.set(p.id, r);
    prior.delete(p.id);
  }
  need(!prior.size);
  // Freeze existing unsent/unknown owner evidence even against a later manual
  // retry or a delayed transaction. New records carry the admission phase.
  for (const old of before?.deliveries ?? []) {
    const r = handoffs.get(old.projectId);
    if (!r || !owner(old)) continue;
    const current = byId.get(old.id);
    if (
      (r.phase !== "active" || old.ownerTerminalAdmission !== r.id) &&
      ["queued", "blocked", "uncertain"].includes(old.status)
    )
      need(isDeepStrictEqual(current, old));
    else if (current)
      need(
        current.ownerTerminalAdmission === old.ownerTerminalAdmission &&
          current.ownerTerminalWaiting === old.ownerTerminalWaiting &&
          current.ownerTerminalWriterEpoch === old.ownerTerminalWriterEpoch,
      );
  }
}
