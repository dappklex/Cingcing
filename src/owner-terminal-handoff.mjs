import {
  ownerHandoff,
  owner,
  original,
  protectedOwnerDelivery,
} from "./owner-terminal-handoff-state.mjs";
// Internal two-phase operation. The owner of both writer incarnations supplies
// the exclusive lease. No plugin action/CLI can manufacture that producer.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sameSessionAnchor } from "./native.mjs";
import { createOwnerChatIntake } from "./owner-chat-intake.mjs";
import {
  assertAuthorityTrackerStore,
  assertAuthorityTrackerProofCurrent,
  managedProjectBlocked,
} from "./authority-tracker.mjs";

const leases = new WeakMap();
const fail = () => {
  throw Object.assign(Error("Owner terminal handoff unavailable"), {
    code: "owner_handoff_unavailable",
  });
};
const need = (v) => {
  if (!v) fail();
};
// Preserve the actual ingress boundary before any async routing or Store wait.
export function ownerArrivalEpoch(runtime, project) {
  const lease = leases.get(runtime)?.get(project.id);
  return project.ownerTerminalHandoff?.phase === "active" &&
    lease &&
    !lease.broken()
    ? lease.epoch
    : null;
}
export function stampOwnerDelivery(runtime, p, d, arrival) {
  const rec = p.ownerTerminalHandoff;
  if (rec && owner(d)) {
    const lease = leases.get(runtime)?.get(p.id);
    if (
      lease &&
      lease.epoch === arrival?.epoch &&
      !lease.broken() &&
      rec.phase === "active" &&
      d.kind === "message" &&
      d.source?.source === "feishu" &&
      d.source.messageType === "text" &&
      !["/clear", "/new"].includes(d.source.text?.trim())
    ) {
      d.ownerTerminalAdmission = rec.id;
      d.ownerTerminalWriterEpoch = lease.epoch;
    } else {
      d.ownerTerminalWaiting = rec.id;
      d.ownerTerminalWaitReason =
        rec.phase === "prepared" || arrival?.phase !== "active"
          ? "transfer_pending"
          : !lease || lease.broken()
            ? "writer_unverified"
            : "ineligible_input";
    } // reconciliable, never re-routed implicitly
  }
}
const staleManaged = (s, id) =>
  managedProjectBlocked(s, id) ||
  s.managedRuntimeRoutes?.activations.some((a) => a.scope.projectId === id);
export function ownerHandoffPermit(runtime, d) {
  const s = runtime.store.snapshot(),
    r = ownerHandoff(s, d.projectId);
  if (!r || !owner(d)) return undefined;
  const lease = leases.get(runtime)?.get(d.projectId);
  if (
    protectedOwnerDelivery(s, d) ||
    !lease ||
    lease.recId !== r.id ||
    lease.epoch !== d.ownerTerminalWriterEpoch
  )
    return null;
  return lease;
}
export function inspectOwnerTerminalHandoff(s, projectId) {
  const r = ownerHandoff(s, projectId);
  need(r);
  return {
    id: r.id,
    phase: r.phase,
    records: s.deliveries
      .filter((d) => d.projectId === projectId && owner(d))
      .map((d) => ({
        id: d.id,
        status: d.status,
        ...(d.requestId ? { requestId: d.requestId } : {}),
        ...(d.ownerTerminalWaitReason
          ? { reason: d.ownerTerminalWaitReason }
          : {}),
        admission:
          d.ownerTerminalAdmission === r.id
            ? "after"
            : d.ownerTerminalWaiting === r.id
              ? "during"
              : "prior",
      })),
  };
}
export function createOwnerTerminalHandoff({
  runtime,
  tracker,
  projectId,
  chatId,
  acquire,
  read,
}) {
  need(
    typeof acquire === "function" &&
      typeof chatId === "string" &&
      chatId.trim() &&
      chatId.length <= 128,
  );
  const store = runtime.store;
  assertAuthorityTrackerStore(tracker, store);
  const proof = tracker.capture(projectId);
  const current = () => {
    assertAuthorityTrackerProofCurrent({ tracker, proof, projectId });
    const p = tracker.assertCurrent(proof);
    need(!runtime.closed && !staleManaged(store.snapshot(), projectId));
    return p;
  };
  let prepared;
  function checkPrepared() {
    const p = current(),
      r = p.ownerTerminalHandoff;
    need(
      prepared &&
        isDeepStrictEqual(r, prepared) &&
        original(p, r) &&
        p.terminalHandle === r.from &&
        (p.bindingRevision ?? 0) === r.revision,
    );
    return p;
  }
  async function discover(p, r, expectedHandle) {
    const found = await runtime.native.locate(
      { ...p, terminalHandle: r.from },
      r.anchor,
      { exclusive: true },
    );
    need(
      found?.terminalHandle === expectedHandle &&
        sameSessionAnchor(found.sessionAnchor, r.anchor) &&
        found.incarnationId &&
        found.ptyId &&
        found.paneKey &&
        found.runtimeId,
    );
    const terminals = await runtime.orca.terminals(p);
    const candidates = terminals.filter((t) => t.handle === expectedHandle);
    const t = candidates[0];
    need(
      terminals.every(
        (t) =>
          t.handle === expectedHandle ||
          (t.orphaned === true &&
            t.connected === false &&
            t.writable === false),
      ) &&
        candidates.length === 1 &&
        t.worktreeId === p.worktreeId &&
        t.worktreePath === p.workspacePath &&
        t.executionHostId === "local" &&
        t.connected === true &&
        t.writable === true &&
        t.orphaned !== true &&
        t.agentIdentity === p.harness &&
        t.incarnationId === found.incarnationId &&
        t.ptyId === found.ptyId,
    );
    return found;
  }

  function leaseFor(p, r, successor) {
    const assertSingle = acquire(
      Object.freeze({
        projectId,
        worktreeId: p.worktreeId,
        providerId: r.anchor.providerId,
        chatId,
        chatFence: r.chatFence,
        chatPane: r.chatPane,
        hostRuntime: r.hostRuntime,
        oldIncarnation: r.oldIncarnation,
      }),
      Object.freeze(structuredClone(successor)),
    );
    need(typeof assertSingle === "function");
    return assertSingle;
  }
  function install(
    p,
    r,
    next,
    expectedHandle,
    nextProof,
    successor,
    assertSingle,
  ) {
    let broken = false;
    const check = () => {
      if (broken) fail();
      try {
        need(
          assertSingle() === undefined &&
            !runtime.closed &&
            !staleManaged(store.snapshot(), projectId),
        );
        const q = tracker.assertCurrent(nextProof);
        need(
          original(q, next) &&
            q.terminalHandle === expectedHandle &&
            q.bindingRevision === r.revision + 1 &&
            isDeepStrictEqual(q.ownerTerminalHandoff, next),
        );
        assertAuthorityTrackerProofCurrent({
          tracker,
          proof: nextProof,
          projectId,
        });
      } catch {
        broken = true;
        fail();
      }
    };
    check();
    const lease = {
      recId: r.id,
      epoch: randomUUID(),
      broken: () => broken,
      ptyId: successor.ptyId,
      incarnationId: successor.incarnationId,
      check,
      async verify() {
        try {
          check();
          const found = await discover(p, r, expectedHandle);
          check();
          need(isDeepStrictEqual(found, successor));
        } catch {
          broken = true;
          fail();
        }
      },
    };
    let map = leases.get(runtime);
    if (!map) {
      map = new Map();
      leases.set(runtime, map);
    }
    map.set(projectId, lease);
  }
  return Object.freeze({
    prepare() {
      return runtime.serial(async () => {
        const p = current(),
          a = runtime.sessionProof(p);
        need(
          !p.ownerTerminalHandoff &&
            a?.providerKey === "session_id" &&
            a.harness === "codex",
        );
        const chat = await createOwnerChatIntake({
          store,
          tracker,
          projectId,
          sessionId: chatId,
          read,
        });
        const target = chat.target;
        chat.close();
        current();
        const r = {
          id: randomUUID(),
          phase: "prepared",
          chatFence: target.fence,
          chatPane: target.paneKey,
          hostRuntime: target.runtimeId,
          oldIncarnation: target.originalTerminalIncarnation,
          from: p.terminalHandle,
          revision: p.bindingRevision ?? 0,
          chatId,
          anchor: structuredClone(a),
          ownerId: p.ownerId,
          appId: p.appId,
          brand: p.brand ?? "feishu",
        };
        await runtime.change((s) => {
          current();
          const q = s.projects.find((x) => x.id === projectId);
          need(
            !q.ownerTerminalHandoff &&
              original(q, r) &&
              q.terminalHandle === r.from &&
              !s.deliveries.some(
                (d) =>
                  d.projectId === projectId &&
                  owner(d) &&
                  d.status === "sending",
              ),
          );
          q.ownerTerminalHandoff = r;
        });
        prepared = r;
        return { id: r.id, phase: r.phase };
      });
    },
    inspect() {
      return inspectOwnerTerminalHandoff(store.snapshot(), projectId);
    },
    resumePrepared(expectedId) {
      const p = current(),
        r = p.ownerTerminalHandoff;
      need(
        !prepared &&
          r?.id === expectedId &&
          r.phase === "prepared" &&
          r.chatId === chatId,
      );
      prepared = structuredClone(r);
      checkPrepared();
      return { id: r.id, phase: r.phase };
    },
    requalifyActive(expectedId) {
      return runtime.serial(async () => {
        const p = current(),
          r = p.ownerTerminalHandoff;
        need(
          r?.phase === "active" &&
            r.id === expectedId &&
            original(p, r) &&
            r.chatId === chatId &&
            r.to === p.terminalHandle &&
            r.revision + 1 === p.bindingRevision &&
            (!leases.get(runtime)?.has(projectId) ||
              leases.get(runtime).get(projectId).broken()),
        );
        const found = await discover(p, r, r.to);
        current();
        need(
          found.runtimeId === r.runtimeId &&
            found.incarnationId === r.incarnationId &&
            found.ptyId === r.ptyId &&
            found.paneKey === r.paneKey,
        );
        const assertSingle = leaseFor(p, r, found);
        install(p, r, r, r.to, proof, found, assertSingle);
        return { id: r.id, phase: r.phase, terminalHandle: r.to };
      });
    },
    activate(expectedHandle) {
      return runtime.serial(async () => {
        const p = checkPrepared(),
          r = prepared;
        need(
          typeof expectedHandle === "string" &&
            expectedHandle.trim() &&
            expectedHandle !== r.from,
        );
        const successor = await discover(p, r, expectedHandle);
        checkPrepared();
        need(successor.runtimeId === r.hostRuntime);
        const assertSingle = leaseFor(p, r, successor);
        const guard = () => {
          need(assertSingle() === undefined);
          checkPrepared();
        };
        guard();
        const again = await discover(p, r, expectedHandle);
        guard();
        need(isDeepStrictEqual(successor, again));
        const next = {
          ...r,
          phase: "active",
          to: expectedHandle,
          incarnationId: successor.incarnationId,
          ptyId: successor.ptyId,
          paneKey: successor.paneKey,
          runtimeId: successor.runtimeId,
        };
        // Capture the new tracker epoch in the exact post-publication notification.
        // Returning from the asynchronous transaction is too late for that capture.
        let nextProof;
        const unsubscribe = store.subscribeCommitted(() => {
          if (
            !nextProof &&
            isDeepStrictEqual(ownerHandoff(store.snapshot(), projectId), next)
          )
            nextProof = tracker.capture(projectId);
        });
        try {
          await runtime.change((s) => {
            guard();
            const q = s.projects.find((x) => x.id === projectId);
            need(
              isDeepStrictEqual(q.ownerTerminalHandoff, r) &&
                original(q, r) &&
                !staleManaged(s, projectId),
            );
            q.ownerTerminalHandoff = next;
            q.bindingRevision = r.revision + 1;
            q.terminalHandle = expectedHandle;
            q.nativeSessions.owner.terminalHandle = expectedHandle;
          });
        } finally {
          unsubscribe();
        }
        install(p, r, next, expectedHandle, nextProof, successor, assertSingle);
        return { id: r.id, phase: "active", terminalHandle: expectedHandle };
      });
    },
  });
}
