// Unmounted default-owner intake. The installed public plugin API has no chat
// writer. Only offline tests supply fixturePost. Never use CLI mail as a sender.
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sameSessionAnchor, createOwnerChatReadPort } from "./native.mjs";
import {
  assertAuthorityTrackerStore,
  assertAuthorityTrackerProofCurrent,
} from "./authority-tracker.mjs";
import { isCanonicalFeishuInbound } from "./feishu-inbound.mjs";

const refuse = (code) => {
  throw Object.assign(new Error("Owner chat unavailable"), { code });
};
const need = (ok, code = "owner_chat_unverified") => {
  if (!ok) refuse(code);
};
const sha = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function textBody(text) {
  // Sorted own keys for the pinned text-only fingerprint contract. No send options.
  return {
    blocks: [{ text, type: "text" }],
    kind: "message",
    role: "user",
  };
}
function fingerprint(sessionId, body) {
  return sha({
    fields: { body },
    method: "agentSession.send",
    sessionId,
  });
}
function packetFor(sessionId, fence, text) {
  const body = textBody(text);
  const payloadFingerprint = fingerprint(sessionId, body);
  const clientOperationId = Date.now() + "-" + randomUUID().replaceAll("-", "");
  return {
    envelope: {
      sessionId,
      clientOperationId,
      expectedRuntimeFence: fence,
      payloadFingerprint,
    },
    body,
  };
}
function receipt(rows, envelope) {
  if (!Array.isArray(rows)) return "uncertain";
  const matches = rows.filter(
    (row) => row?.clientMessageId === envelope.clientOperationId,
  );
  if (matches.length !== 1) return "uncertain";
  const [r] = matches;
  if (
    r.fence !== envelope.expectedRuntimeFence ||
    r.payloadFingerprint !== envelope.payloadFingerprint
  )
    return "uncertain";
  if (
    r.dispatchState === "pending" &&
    r.handoverRecorded === true &&
    r.handedOverAt === undefined &&
    r.providerItemId === null
  )
    return { phase: "host_queued" };
  if (
    r.dispatchState === "accepted" &&
    r.handoverRecorded === true &&
    Number.isFinite(r.handedOverAt) &&
    Number.isFinite(r.resolvedAt) &&
    typeof r.providerItemId === "string" &&
    r.providerItemId.trim()
  )
    return {
      phase: "input_accepted",
      providerItemId: r.providerItemId,
      handedOverAt: r.handedOverAt,
      resolvedAt: r.resolvedAt,
    };
  return "uncertain";
}
export async function createOwnerChatIntake({
  store,
  tracker,
  projectId,
  sessionId,
  read = createOwnerChatReadPort(),
  fixturePost,
}) {
  need(
    typeof sessionId === "string" &&
      sessionId.length > 0 &&
      sessionId.length <= 128 &&
      typeof read === "function",
  );
  assertAuthorityTrackerStore(tracker, store);
  const proof = tracker.capture(projectId);
  const readProject = tracker.assertCurrent.bind(tracker, proof);
  const validateProof = () =>
    assertAuthorityTrackerProofCurrent({ tracker, projectId, proof });
  validateProof();
  const project = readProject(),
    saved = project.nativeSessions?.owner,
    anchor = saved?.anchor;
  need(
    saved?.terminalHandle === project.terminalHandle &&
      sameSessionAnchor(anchor, anchor) &&
      anchor.harness === "codex" &&
      project.harness === "codex" &&
      anchor.worktreeId === project.worktreeId &&
      anchor.workspacePath === project.workspacePath,
  );
  const tickets = new WeakMap();
  let closed = false,
    runtimeId,
    binding;
  function current() {
    const p = readProject();
    need(
      !store
        .snapshot()
        .managedRuntimeRoutes?.activations.some(
          (a) => a.scope.projectId === projectId,
        ),
    );
    need(
      !closed &&
        p.nativeSessions?.owner?.terminalHandle === project.terminalHandle &&
        sameSessionAnchor(p.nativeSessions.owner.anchor, anchor),
    );
    validateProof();
    return p;
  }
  async function query(method, params) {
    current();
    const reply = await read(method, params);
    current();
    need(
      reply?.ok === true &&
        typeof reply._meta?.runtimeId === "string" &&
        reply._meta.runtimeId,
    );
    runtimeId ??= reply._meta.runtimeId;
    need(runtimeId === reply._meta.runtimeId);
    return reply.result;
  }
  async function observe() {
    const { terminal: old } = await query("terminal.show", {
      terminal: project.terminalHandle,
    });
    need(
      old?.handle === project.terminalHandle &&
        old.worktreeId === anchor.worktreeId &&
        old.worktreePath === anchor.workspacePath &&
        old.executionHostId === "local" &&
        typeof old.incarnationId === "string" &&
        old.incarnationId &&
        old.orphaned === true &&
        old.writable === false &&
        old.connected === false,
    );
    const tabs = await query("session.tabs.list", {
      worktree: "id:" + anchor.worktreeId,
    });
    need(
      tabs.worktree === anchor.worktreeId &&
        Array.isArray(tabs.tabs) &&
        tabs.retiredTerminalSurfaces?.some(
          (t) =>
            t.terminal === old.handle &&
            t.incarnationId === old.incarnationId &&
            t.parentTabId === old.tabId &&
            t.leafId === old.leafId,
        ),
    );
    // First slice accepts a single Codex chat and no competing terminal.
    const peers = tabs.tabs.filter(
      (t) =>
        t.type === "terminal" ||
        (t.type === "agent-session" && t.agent === "codex"),
    );
    need(
      peers.length === 1 &&
        peers[0].type === "agent-session" &&
        peers[0].sessionId === sessionId,
    );
    const agent = await query("agent.show", {
      id: "orca_session_id:" + sessionId,
    });
    const place = agent.places?.[0];
    need(
      agent.kind === "chat" &&
        agent.orcaSessionId === sessionId &&
        agent.places?.length === 1 &&
        place.kind === "chat" &&
        place.agent === "codex" &&
        place.orcaSessionId === sessionId &&
        place.worktreeId === anchor.worktreeId &&
        place.hostId === "local" &&
        typeof place.paneKey === "string" &&
        place.paneKey,
    );
    const h = await query("agentSession.history", {
      sessionId,
      direction: "tail",
      limit: 1,
    });
    need(
      h?.ok === true &&
        h.page?.sessionId === sessionId &&
        Number.isSafeInteger(h.page.fence) &&
        h.page.fence > 0 &&
        h.providerSession?.key === anchor.providerKey &&
        h.providerSession.id === anchor.providerId,
    );
    const candidate = {
      kind: "structured-owner",
      projectId,
      ownerId: project.ownerId,
      appId: project.appId,
      bindingRevision: project.bindingRevision ?? 0,
      originalTerminalHandle: project.terminalHandle,
      originalTerminalIncarnation: old.incarnationId,
      id: "owner",
      sessionId,
      paneKey: place.paneKey,
      worktreeId: anchor.worktreeId,
      workspacePath: anchor.workspacePath,
      harness: anchor.harness,
      providerKey: anchor.providerKey,
      providerId: anchor.providerId,
      fence: h.page.fence,
      runtimeId,
    };
    if (binding) need(isDeepStrictEqual(binding, candidate));
    else binding = Object.freeze(candidate);
    return h.page.submissions;
  }
  async function verify() {
    try {
      return await observe();
    } catch {
      closed = true;
      refuse("owner_chat_unverified");
    }
  }
  await verify();
  await verify();
  const rowFor = (s, j) =>
    s.deliveries.find((d) => d.id === j.id && d.projectId === projectId);
  function claimed(row, j) {
    return (
      row &&
      row.kind === "message" &&
      row.text === j.packet.body.blocks[0].text &&
      isDeepStrictEqual(row.target, binding) &&
      isDeepStrictEqual(row.structuredAttempt, j.packet.envelope) &&
      sameSessionAnchor(row.sessionAnchor, anchor) &&
      isDeepStrictEqual(row.source, j.source)
    );
  }
  async function update(j, result) {
    const status = typeof result === "string" ? result : result.phase;
    return store.transact((s) => {
      const row = rowFor(s, j);
      need(claimed(row, j), "owner_chat_claim_changed");
      if (row.status === "input_accepted") return row.status;
      if (row.status === "cancelled") return "blocked";
      need(["sending", "host_queued", "uncertain"].includes(row.status));
      if (typeof result === "object") {
        current();
        row.structuredReceipt = result;
      }
      // Existing explicit terminal rebind can requeue blocked deliveries.
      // A proven pre-submit refusal for this structured ticket is final.
      row.status = status === "blocked" ? "cancelled" : status;
      return status;
    });
  }
  async function inspect(j) {
    try {
      const rows = await verify();
      current();
      return await update(j, receipt(rows, j.packet.envelope));
    } catch {
      return update(j, "uncertain");
    }
  }
  return Object.freeze({
    target: binding,
    close() {
      closed = true;
    },
    // Trusted original intake transaction, immediately before inserting its new
    // delivery. Caller must finish the transaction before submitting the ticket.
    stageNew(draft, delivery) {
      need(typeof fixturePost === "function", "owner_chat_writer_unavailable");
      const p = current(),
        d = structuredClone(delivery),
        source = d.source;
      need(
        d.projectId === projectId &&
          typeof d.id === "string" &&
          d.id.length > 0 &&
          d.id.length <= 128 &&
          d.kind === "message" &&
          d.status === "queued" &&
          d.target?.id === "owner" &&
          d.target.terminalHandle === p.terminalHandle &&
          d.target.worktreeId === p.worktreeId &&
          d.target.workspacePath === p.workspacePath &&
          d.target.harness === p.harness &&
          sameSessionAnchor(d.sessionAnchor, anchor) &&
          typeof d.text === "string" &&
          d.text.length > 0 &&
          Buffer.byteLength(d.text) <= 64 * 1024 &&
          isCanonicalFeishuInbound(source) &&
          source.chatType === "p2p" &&
          source.messageType === "text" &&
          source.actorId === p.ownerId &&
          (!p.ownerChatId || p.ownerChatId === source.chatId) &&
          (p.chatTargets?.[source.chatId] ?? p.defaultTarget ?? "owner") ===
            "owner",
      );
      const duplicate = (ds) =>
        ds.some(
          (x) =>
            x.id === d.id ||
            (x.projectId === projectId &&
              (x.source?.eventId === source.eventId ||
                x.source?.messageId === source.messageId)),
        );
      const committed = store.snapshot();
      need(
        !duplicate(draft.deliveries) && !duplicate(committed.deliveries),
        "owner_chat_duplicate",
      );
      need(
        !committed.events.some(
          (e) => e.id === projectId + ":message:" + source.messageId,
        ) &&
          !committed.messages.some(
            (m) =>
              m.projectId === projectId &&
              m.direction === "inbound" &&
              (m.source?.eventId === source.eventId ||
                m.source?.messageId === source.messageId),
          ),
        "owner_chat_duplicate",
      );
      const packet = packetFor(sessionId, binding.fence, d.text),
        ticket = Object.freeze({});
      draft.deliveries.push({
        ...d,
        status: "sending",
        target: binding,
        structuredAttempt: structuredClone(packet.envelope),
      });
      tickets.set(ticket, {
        id: d.id,
        packet,
        source: structuredClone(source),
      });
      return ticket;
    },
    submit(ticket) {
      const j = tickets.get(ticket);
      need(j);
      return (j.once ??= Promise.resolve().then(async () => {
        const check = () => {
          current();
          const row = rowFor(store.snapshot(), j);
          need(claimed(row, j) && row.status === "sending" && !closed);
          validateProof();
        };
        let entered = false;
        try {
          await verify();
          await verify();
          const packet = structuredClone(j.packet);
          // A timer is a decision bound, never a cancellation/transport receipt.
          // The original operation ID remains consumed across timeout and crash.
          let timer;
          try {
            const cutoff = new Promise((_, reject) => {
              timer = setTimeout(() => reject(Error("receipt timeout")), 10000);
            });
            check();
            entered = true;
            await Promise.race([fixturePost(packet, check), cutoff]);
          } finally {
            clearTimeout(timer);
          }
        } catch {
          return update(j, entered ? "uncertain" : "blocked");
        }
        return inspect(j);
      }));
    },
    // Observational only, including after restart. This path never creates a
    // ticket, changes the delivery status, or posts input.
    async readReceipt(deliveryId) {
      const original = store
        .snapshot()
        .deliveries.find(
          (d) => d.id === deliveryId && d.projectId === projectId,
        );
      const op = original?.structuredAttempt;
      need(
        op &&
          original.kind === "message" &&
          isDeepStrictEqual(original.target, binding) &&
          sameSessionAnchor(original.sessionAnchor, anchor) &&
          op.sessionId === sessionId &&
          op.expectedRuntimeFence === binding.fence &&
          /^\d{13}-[a-f0-9]{32}$/.test(op.clientOperationId) &&
          op.payloadFingerprint ===
            fingerprint(sessionId, textBody(original.text)),
      );
      const rows = await verify();
      current();
      const latest = store
        .snapshot()
        .deliveries.find(
          (d) => d.id === deliveryId && d.projectId === projectId,
        );
      need(
        latest &&
          latest.text === original.text &&
          isDeepStrictEqual(latest.source, original.source) &&
          isDeepStrictEqual(latest.structuredAttempt, op) &&
          isDeepStrictEqual(latest.target, binding) &&
          sameSessionAnchor(latest.sessionAnchor, anchor),
      );
      const result = receipt(rows, op);
      return typeof result === "string" ? { phase: result } : result;
    },
    async reconcile(ticket) {
      const j = tickets.get(ticket);
      need(j?.once);
      await j.once;
      return inspect(j);
    },
  });
}
