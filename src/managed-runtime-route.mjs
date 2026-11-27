// INTERNAL unmounted constructor. A genuine attachment is association/currentness
// only; actual default worker policy/auth still refuses. No model/admin entry.
import { createHash, randomUUID } from "node:crypto";
import { closedOwnerPredecessor, ownerApproval, ownerPilotCommand, queueOwnerPilotAdmissionNotice } from "./managed-owner-pilot-contract.mjs";
import { types } from "node:util";
import { claimAtomicManagedComposition } from "./main.mjs";
import { claimRuntimeManagedRoute } from "./runtime.mjs";
import {
  claimManagedAuthorityAttachment,
  assertManagedAuthorityAttachmentStore,
  bindManagedAuthorityScopedStop,
  retireManagedAuthorityUnconfirmedReservation,
} from "./managed-authority-relay.mjs";
import { claimContextManagedRouteService } from "./context-process.mjs";
import { pilotShape } from "./managed-pilot-profile.mjs";
const then = Promise.prototype.then;
const acknowledgedReservations = new WeakMap();
const attemptedReservations = new WeakMap();
export const MANAGED_CURRENT_BODY_MAX_BYTES = 128 * 1024;
const failure = (code) =>
  Object.assign(new Error("Managed Runtime route unavailable"), { code });
const fail = (code) => {
  throw failure(code);
};
// INTERNAL relay verifier. Only this module's timely Store ACK can mint proof.
export function claimAcknowledgedRuntimeReservation(proof) {
  const saved = acknowledgedReservations.get(proof);
  if (!saved) fail("activation_unconfirmed");
  saved.assertStore();
  return saved;
}
// INTERNAL deny-only provenance. No ACK or activation permission is returned.
export function claimAttemptedRuntimeReservation(proof) {
  const saved = attemptedReservations.get(proof);
  if (!saved) fail("activation_unconfirmed");
  return saved;
}
export function canAppendManagedRuntimeReservation(rows, record) {
  return (
    rows.length < 64 &&
    !rows.some((r) =>
      r.activationId === record.activationId ||
      (!closedOwnerPredecessor(r, record) && r.scope.projectId === record.scope.projectId &&
        (r.scope.channelId === record.scope.channelId ||
          (r.sourceAudience.chatType === record.sourceAudience.chatType &&
           r.sourceAudience.externalChatId === record.sourceAudience.externalChatId))) ||
      (r.approvalId === record.approvalId &&
        r.approvalRevision === record.approvalRevision),
    )
  );
}
const immutableFields = [
  "approvalId",
  "approvalRevision",
  "scope",
  "sourceAudience",
  "actorId",
  "endpoint",
  "targetId",
  "bindingRevision",
  "workspaceRealpath",
  "profileId",
  "profileRevision",
  "contractVersion",
  "costApprovalId",
];
export function managedRuntimeSourceDigest(e) {
  const stable = (v) =>
    Array.isArray(v)
      ? v.map(stable)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, stable(v[k])]),
          )
        : v;
  return createHash("sha256")
    .update(JSON.stringify(stable(e)))
    .digest("hex");
}
function canonicalAudience(binding, id, event) {
  return (
    id === binding.scope.projectId &&
    event?.chatId === binding.sourceAudience.externalChatId &&
    (event.chatType ?? "p2p") === binding.sourceAudience.chatType
  );
}
export function isManagedRuntimeCoreFresh(state, projectId, chatId) {
  const project = state.projects.find((p) => p.id === projectId);
  if (!project || (project.history?.length ?? 0) > 0) return false;
  // Missing/ambiguous source attribution in this project is never emptiness.
  const relevant = (row) =>
    !row?.projectId ||
    (row.projectId === projectId &&
      (!row.source?.chatId ||
        !["p2p", "group"].includes(row.source.chatType) ||
        row.source.chatId === chatId));
  if (project.history !== undefined && !Array.isArray(project.history))
    return false;
  if (
    ["messages", "deliveries", "history", "decisions"].some((k) =>
      (state[k] ?? []).some(relevant),
    )
  )
    return false;
  for (const event of state.events ?? []) {
    if (!event?.projectId) return false;
    if (event.projectId !== projectId) continue;
    const linked = (state.messages ?? []).find(
      (m) =>
        m.projectId === event.projectId &&
        m.source &&
        event.id ===
          `${event.projectId}:message:${m.source.messageId ?? m.source.eventId}`,
    );
    if (!linked || relevant(linked)) return false;
  }
  return true;
}
export function hasLegacyOwnerInput(state, projectId, event) {
  const same = (r) => r.projectId === projectId &&
    (r.source?.messageId === event.messageId || r.source?.eventId === event.eventId);
  return state.events.some((r) => r.id === projectId + ":message:" + event.messageId) ||
    state.messages.some((r) => r.direction === "inbound" && same(r)) || state.deliveries.some(same);
}
function normalizeCode(error) {
  if (
    [
      "activation_nonfresh",
      "activation_unconfirmed",
      "target_denied",
      "store_unavailable",
      "capacity_exhausted",
      "closed",
    ].includes(error?.code)
  )
    return error.code;
  if (
    [
      "policy_unavailable",
      "credentials_unavailable",
      "provider_auth_unavailable",
      "auth_unqualified",
    ].includes(error?.code)
  )
    return "waiting_credentials";
  if (
    [
      "AUTHORITY_CHANGED",
      "authorization_changed",
      "authorization_revoked",
      "enrollment_disabled",
      "transport_attempt_unavailable",
    ].includes(error?.code)
  )
    return "authority_changed";
  return "activation_unconfirmed";
}
export function createManagedRuntimeRoute(options) {
  if (!pilotShape(options, ["runtime", "relay", "attachment", "service"]))
    fail("capability_unavailable");
  const { runtime, relay, attachment, service } = options;
  const originalStore = Object.getOwnPropertyDescriptor(runtime, "store");
  const main = originalStore && Object.hasOwn(originalStore, "value") &&
    types.isProxy(originalStore.value)
      ? claimAtomicManagedComposition({ runtime, store: originalStore.value, service })
          .claimRoute({ relay, attachment })
      : null;
  const claim = main?.claim ?? claimManagedAuthorityAttachment({ relay, attachment, service }),
    binding = claim.binding;
  // Reserving a whole-chat route would take ordinary owner traffic with it.
  const ownerInputs = main?.ownerInputs;
  if (ownerApproval(binding.approvalId) && !ownerInputs) fail("activation_unconfirmed");
  const fork = main?.fork ?? claimContextManagedRouteService(service);
  let host,
    barrier,
    record,
    association,
    reservation,
    reservationPublication,
    reservationAcknowledged = false,
    scopedStop,
    attemptedReservation,
    activation,
    activationWork,
    capacityBlock,
    knownEnrollment,
    closing,
    closed = false,
    broken = false,
    expired = false,
    expires = 0;
  const sources = new Map(),
    receipts = new Set();
  const assertStore = () => {
    // Runtime snapshot checks its original descriptor and owned raw Store.
    host.snapshot();
    if (main) main.assertStore();
    else assertManagedAuthorityAttachmentStore({
      relay,
      attachment,
      service,
      store: host.store,
    });
  };
  const row = (s) =>
    s.managedRuntimeRoutes?.activations.find(
      (r) => r.activationId === record?.activationId,
    );
  function current({ fresh = false } = {}) {
    if (closed || broken || expired || !barrier) fail("activation_unconfirmed");
    claim.assertCurrent();
    barrier.assertCurrent();
    if (closed || broken) fail("activation_unconfirmed");
    const persisted = row(host.snapshot());
    if (!persisted || !["activating", "enabled"].includes(persisted.state))
      fail("activation_unconfirmed");
    if (fresh) {
      if (performance.now() >= expires) fail("activation_unconfirmed");
      // The selected owner channel is private to this enrollment. The worker's
      // original SQLite inspection still requires a fresh channel on both checks.
      barrier.assertNoLegacyWork();
      if (!ownerInputs && !isManagedRuntimeCoreFresh(host.snapshot(), binding.scope.projectId,
        binding.sourceAudience.externalChatId)) fail("activation_nonfresh");
    }
  }
  async function write(fn) {
    let refusal;
    try {
      return await host.transact((s) => {
        try {
          return fn(s);
        } catch (e) {
          refusal = e;
          throw e;
        }
      });
    } catch (e) {
      if (refusal !== e) {
        broken = true;
        host.refuseWrites();
      }
      throw failure(normalizeCode(e));
    }
  }
  function retain(promise, fn) {
    // These are original native RPC receipt promises; do not assimilate unknowns.
    const owned = Reflect.apply(then, promise, [
      (value) =>
        Promise.resolve()
          .then(() => fn(value))
          .catch(() => {
            broken = true;
          }),
      () => {},
    ]);
    receipts.add(owned);
    void owned.then(
      () => receipts.delete(owned),
      () => {
        broken = true;
      },
    );
  }
  async function terminal(code, unknown = false) {
    if (!record) return;
    return write((s) => {
      const r = row(s);
      if (!r) return;
      if (["activating", "enabled"].includes(r.state)) {
        r.state = unknown ? "activation_unknown" : "blocked";
        r.code = unknown ? "activation_unconfirmed" : code;
      }
      if (knownEnrollment && !r.enrollmentId)
        r.enrollmentId = knownEnrollment.enrollmentId;
    });
  }
  function reserve() {
    if (reservation) return reservation;
    const decision = Promise.withResolvers();
    const publication = Promise.withResolvers();
    reservation = decision.promise;
    reservationPublication = publication.promise;
    void reservation.catch(() => {});
    // Both the bounded decision and the original publication have owners
    // before the first synchronous fence or Store callback can reenter.
    const deadline = performance.now() + 5000;
    const unknown = Object.assign(failure("activation_unconfirmed"), {
      outcome: "outcome_unknown",
    });
    const timer = setTimeout(() => decision.reject(unknown), 5000);
    void (async () => {
      try {
        if (closed || broken) fail("activation_unconfirmed");
        barrier = host.fence(binding);
        record = Object.freeze({
          activationId: ownerInputs?.successorActivationId ?? randomUUID(),
          ...Object.fromEntries(immutableFields.map((k) => [k, binding[k]])),
          state: "activating",
          code: "activation_pending",
          enrollmentId: null,
          sources: Object.freeze([]),
        });
        const committed = await write((s) => {
          claim.assertCurrent();
          assertStore();
          s.managedRuntimeRoutes ??= { version: 1, activations: [] };
          if (!canAppendManagedRuntimeReservation(
            s.managedRuntimeRoutes.activations, record,
          ))
            return undefined; // A known refusal has no publication ACK.
          s.managedRuntimeRoutes.activations.push(record);
          const proof = Object.freeze({});
          attemptedReservations.set(proof, Object.freeze({
            relay, attachment, claim, record, publication: reservationPublication,
          }));
          attemptedReservation = proof;
          // Store clones its transaction result after publishing. The private
          // activation ID survives that copy and binds the ACK to this row.
          return record.activationId;
        });
        // Only the actual return from this one Store transaction may advance
        // the reservation. A late ACK or a persisted row is deny-only.
        if (committed !== record.activationId || closed || broken)
          fail("activation_unconfirmed");
        if (performance.now() >= deadline) throw unknown;
        // Keep the original durable-denial fact even if the connection has
        // changed. Scoped stop still requires the checks below.
        reservationAcknowledged = true;
        claim.assertCurrent();
        barrier.assertCurrent();
        assertStore();
        if (closed || broken) fail("activation_unconfirmed");
        if (performance.now() >= deadline) throw unknown;
        const proof = Object.freeze({});
        acknowledgedReservations.set(proof, Object.freeze({
          relay, attachment, claim, activationId: committed, assertStore,
        }));
        scopedStop = bindManagedAuthorityScopedStop(proof);
        decision.resolve();
      } catch (error) {
        decision.reject(broken ? unknown : error);
      } finally {
        clearTimeout(timer);
        publication.resolve();
      }
    })();
    return reservation;
  }
  function activate() {
    if (activation) return activation;
    let resolveActivation, rejectActivation;
    activation = new Promise((resolve, reject) => {
      resolveActivation = resolve;
      rejectActivation = reject;
    });
    void activation.catch(() => {});
    try {
      if (closed || broken) fail("activation_unconfirmed");
      expires = performance.now() + 5000;
      const prepared = reserve();
      activationWork = (async () => {
        try {
          await prepared;
          current({ fresh: true });
          const check = Object.freeze(() =>
            current({ fresh: row(host.snapshot())?.state === "activating" }),
          );
          const packet = fork.inspect(
            { relay, attachment, activationId: record.activationId },
            check,
          );
          association = packet.association;
          await packet.decision;
          current({ fresh: true });
          const enrolled = fork.enrollFresh(association);
          retain(enrolled.completion, (e) => {
            knownEnrollment = e;
            if (row(host.snapshot())?.state !== "activating")
              return write((s) => {
                const r = row(s);
                if (r && !r.enrollmentId) r.enrollmentId = e.enrollmentId;
              });
          });
          const e = await enrolled.decision;
          current({ fresh: true });
          await write((s) => {
            current({ fresh: true });
            const r = row(s);
            if (r.state !== "activating") fail("activation_unconfirmed");
            r.enrollmentId = e.enrollmentId;
            r.state = "enabled";
            r.code = "enabled";
          });
          current();
          return Object.freeze({
            state: "enabled",
            activationId: record.activationId,
          });
        } catch (error) {
          const code = normalizeCode(error);
          if (!broken && reservationAcknowledged)
            await terminal(code, error?.outcome === "outcome_unknown");
          const saved = row(host.snapshot());
          return Object.freeze({
            state:
              saved && ["blocked", "activation_unknown"].includes(saved.state)
                ? saved.state
                : "activation_unknown",
            code,
          });
        }
      })();
      // Deadline ends only the DECISION, never releases the original Store/RPC job.
      const timer = setTimeout(
        () => {
          expired = true;
          if (reservationAcknowledged) {
            const pending = terminal("activation_unconfirmed", true);
            receipts.add(pending);
            void pending.then(
              () => receipts.delete(pending),
              () => {
                broken = true;
              },
            );
          }
          resolveActivation(
            Object.freeze({
              state: "activation_unknown",
              code: "activation_unconfirmed",
            }),
          );
        },
        Math.max(0, expires - performance.now()),
      );
      void activationWork.then(
        (value) => {
          clearTimeout(timer);
          resolveActivation(value);
        },
        (error) => {
          clearTimeout(timer);
          rejectActivation(error);
        },
      );
    } catch (error) {
      rejectActivation(error);
    }
    return activation;
  }
  async function sourceReceipt(source, receipt) {
    source.knownReceipt = receipt;
    return write((s) => {
      const r = row(s),
        item = r?.sources.find((i) => i.sourceKey === source.event.messageId);
      if (
        !item ||
        item.inputDigest !== source.digest ||
        !["pending", "unknown", "admitted"].includes(item.state)
      )
        return;
      if (item.dispatchId && item.dispatchId !== receipt.dispatchId)
        fail("source_conflict");
      const firstAdmission = item.state !== "admitted";
      item.state = "admitted";
      item.code = "managed_admitted";
      item.dispatchId = receipt.dispatchId;
      if (ownerInputs && firstAdmission) queueOwnerPilotAdmissionNotice(s, r, item);
    });
  }
  async function consume(proof, id, event) {
    if (!canonicalAudience(binding, id, event)) return null;
    if (ownerInputs && !ownerPilotCommand(event?.text) && !sources.has(event?.messageId))
      return null;
    // Ineligible DTO/recovery/retired callbacks never mint source permission.
    if (!barrier) return closed ? { status: "ignored" } : null;
    if (!activation || !proof || closed || broken) return { status: "ignored" };
    let original;
    try {
      original = barrier.readSource(proof);
    } catch {
      return { status: "ignored" };
    }
    const e = original.event;
    if (e.actorId !== binding.actorId || e.senderType !== "user")
      return { status: "ignored" };
    const sourceKey = e.messageId,
      inputDigest = managedRuntimeSourceDigest(e),
      old = sources.get(sourceKey);
    if (old) {
      if (old.digest !== inputDigest && (!ownerInputs ||
          old.digest !== managedRuntimeSourceDigest({ ...e, eventId: old.event.eventId }))) {
        if (ownerInputs) return { status: "ignored" };
        fail("source_conflict");
      }
      try {
        old.check();
      } catch {
        return { status: "ignored" };
      }
      return old.result.then(() => {
        try {
          old.check();
        } catch {
          return { status: "ignored" };
        }
        const item = row(host.snapshot())?.sources.find(
          (s) => s.sourceKey === sourceKey,
        );
        return { status: item?.state === "admitted" ? "duplicate" : "ignored" };
      });
    }
    const persisted = row(host.snapshot());
    if (!persisted) return { status: "ignored" };
    if (persisted.sources.some((s) => s.sourceKey === sourceKey || (ownerInputs && s.eventId === e.eventId)))
      return { status: "ignored" }; // restart facts grant no new permission
    if (sources.size >= 2 || persisted.sources.length >= 2) {
      if (ownerInputs) return { status: "ignored" };
      if (!capacityBlock) {
        let yes, no;
        capacityBlock = new Promise((a, b) => {
          yes = a;
          no = b;
        });
        void capacityBlock.catch(() => {});
        void terminal("capacity_exhausted").then(yes, no);
      }
      await capacityBlock;
      return { status: "ignored" };
    }
    const body = ownerInputs ? ownerInputs.nextBody(e.text,e) : e.text;
    const valid =
      e.source === "feishu" &&
      e.messageType === "text" &&
      typeof body === "string" &&
      body.trim() &&
      (Boolean(ownerInputs) || !/^\s*\//u.test(body)) &&
      !e.parentId &&
      !e.rootId &&
      !e.threadId;
    const code = !valid
      ? "unsupported_input"
      : Buffer.byteLength(body) > MANAGED_CURRENT_BODY_MAX_BYTES
        ? "input_limit"
        : persisted.state === "activating"
          ? "activation_pending"
          : persisted.state !== "enabled"
            ? persisted.state === "activation_unknown"
              ? "activation_unconfirmed"
              : persisted.code
            : null;
    if (ownerInputs) {
      if (code || hasLegacyOwnerInput(host.snapshot(), id, e))
        return { status: "ignored" };
      ownerInputs.select(proof);
    }
    let yes, no;
    const result = new Promise((a, b) => {
      yes = a;
      no = b;
    });
    void result.catch(() => {});
    const source = {
      event: e,
      digest: inputDigest,
      result,
      check: () => {
        current();
        original.assertCurrent();
        current();
        if (row(host.snapshot())?.state !== "enabled")
          fail("activation_unconfirmed");
      },
    };
    sources.set(sourceKey, source); // Own immutable source BEFORE trusted callback or await.
    const notice =
      main && code === "input_limit" && persisted.state === "enabled"
        ? {
            id: randomUUID(),
            activationId: record.activationId,
            sourceKey,
            inputDigest,
            state: "queued",
            externalMessageId: null,
          }
        : undefined;
    void (async () => {
      const committed = await write((s) => {
        const r = row(s);
        if (!r || r.sources.length >= 2) fail("capacity_exhausted");
        if (ownerInputs && hasLegacyOwnerInput(s, id, e))
          fail("source_conflict");
        if (notice) {
          try {
            source.check();
          } catch {
            return false;
          }
          if (r.state !== "enabled") return false;
        }
        if (!code) {
          source.check();
          if (r.state !== "enabled") fail("activation_unconfirmed");
        }
        r.sources.push({
          sourceKey,
          eventId: e.eventId ?? null,
          inputDigest,
          route: "managed",
          state: code ? "blocked" : "pending",
          code: code ?? "managed_pending",
          dispatchId: null,
        });
        if (notice) (s.managedInputLimitNotices ??= []).push(notice);
        return true;
      });
      if (notice && committed === true)
        main.registerInputLimitNotice({ proof, activationId: record.activationId });
      if (code) return { status: "ignored" };
      source.check();
      let packet;
      try {
        packet = fork.dispatchPilot(
          association,
          { sourceKey, body, references: [] },
          Object.freeze(source.check),
          // The original Runtime proof is parent-only. Main strips it before IPC.
          ...(main ? [proof] : []),
        );
        retain(packet.completion, (receipt) => sourceReceipt(source, receipt));
        const receipt = await packet.decision;
        await sourceReceipt(source, receipt);
        try {
          source.check();
        } catch {
          return { status: "ignored" };
        }
        if (main && receipt.state === "admitted") main.registerOutbound({ proof });
        return { status: "received" };
      } catch (error) {
        await write((s) => {
          const item = row(s)?.sources.find((i) => i.sourceKey === sourceKey);
          if (item?.state === "pending") {
            item.state = "unknown";
            item.code = "managed_unknown";
          }
        });
        // Read only SAME already-retained source. No re-dispatch or fallback.
        if (packet) {
          try {
            const query = fork.lookupPilotDispatch(association, sourceKey);
            retain(
              query.completion,
              (receipt) => receipt && sourceReceipt(source, receipt),
            );
            await query.decision;
          } catch {}
        }
        return { status: "ignored" };
      }
    })().then(yes, no);
    return result;
  }
  host = claimRuntimeManagedRoute({ runtime, consume });
  try {
    assertStore();
  } catch {
    closed = true;
    broken = true;
    host.refuseWrites();
    throw failure("capability_unavailable");
  }
  return Object.freeze({
    reserve,
    activate,
    close() {
      if (closing) return closing;
      closed = true;
      let yes, no;
      closing = new Promise((a, b) => {
        yes = a;
        no = b;
      });
      void closing.catch(() => {});
      try {
        const stopScoped = scopedStop && !broken;
        let source;
        if (stopScoped) source = scopedStop();
        else if (!scopedStop && attemptedReservation)
          source = retireManagedAuthorityUnconfirmedReservation(attemptedReservation);
        else source = relay.retire({ attachment, reason: "closed" });
        // The relay ACK only fences admission. An owner pilot additionally
        // joins the exact executor cleanup started by that retirement.
        if (ownerInputs && stopScoped) source = Reflect.apply(then, source, [async () => {
          if (!knownEnrollment) throw failure("activation_unconfirmed");
          const receipt = await service.control("ownerPilotStopReceipt", {
            enrollmentId: knownEnrollment.enrollmentId,
          });
          if (receipt?.state !== "stopped") throw failure("activation_unconfirmed");
        }]);
        Reflect.apply(then, source, [
          () => stopScoped ? yes() : no(failure("activation_unconfirmed")),
          () => no(failure("activation_unconfirmed")),
        ]);
      } catch {
        no(failure("activation_unconfirmed"));
      }
      return closing;
    },
    async drain() {
      await reservationPublication;
      if (activationWork) await activationWork;
      if (capacityBlock) await capacityBlock;
      await Promise.allSettled([...sources.values()].map((s) => s.result));
      await Promise.allSettled([...receipts]);
      if (closing) await closing;
      if (broken || receipts.size) fail("activation_unconfirmed");
    },
  });
}
