// UNMOUNTED. Local constructor association + exact owned fork retirement only.
// Not operator provenance, provider authentication, source or live eligibility.
import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Store, getStoreBeforeCommitHook } from "./core.mjs";
import {
  managedAuthorityChanges,
  managedProjectBlocked,
  assertAuthorityTrackerProofCurrent,
} from "./authority-tracker.mjs";
import {
  assertManagedPilotApprovalCurrent,
  assertManagedPilotAuthorityAssociation,
} from "./managed-pilot-authority.mjs";
import {
  pilotShape,
  copyPilotData,
  pilotFailure,
  pilotId,
} from "./managed-pilot-profile.mjs";
import {
  assertPluginOwnerDomainActive,
  retainOwnerForCompletion,
} from "./plugin-owner.mjs";
import { claimContextAuthorityService } from "./context-process.mjs";
import {
  canAppendManagedRuntimeReservation,
  claimAcknowledgedRuntimeReservation,
  claimAttemptedRuntimeReservation,
} from "./managed-runtime-route.mjs";
import {
  AUTHORITY_CHANNEL,
  validateAuthorityFrame,
  validControlId,
} from "./context-protocol.mjs";
const apply = Reflect.apply,
  then = Promise.prototype.then;
const snapshot = Store.prototype.snapshot,
  transact = Store.prototype.transact;
const changed = () => pilotFailure("AUTHORITY_CHANGED");
const bindingFields = [
  "approvalId",
  "approvalRevision",
  "scope",
  "actorId",
  "endpoint",
  "sourceAudience",
  "targetId",
  "bindingRevision",
  "workspaceRealpath",
  "profileId",
  "profileRevision",
  "contractVersion",
  "costApprovalId",
];
const hooks = new WeakMap();
const attachmentAssociations = new WeakMap();
// INTERNAL passive identity only. No Owner callbacks, reads, IO, permission or
// new proof. Consumers must ALSO invoke the captured assertCurrent method.
export function assertManagedAuthorityAttachmentAssociation(input) {
  if (!pilotShape(input, ['relay','attachment','owner','domain','profile','profileId','profileRevision','contractVersion','costApprovalId','workspaceRealpath'])) throw changed();
  const state = attachmentAssociations.get(input.relay);
  const e = state?.proofs.get(input.attachment);
  if (!state || !e || e.profile !== input.profile || state.owner !== input.owner || state.domain !== input.domain || !state.active() || e.retired ||
    ['profileId','profileRevision','contractVersion','costApprovalId','workspaceRealpath'].some(k => e.binding[k] !== input[k])) throw changed();
}
// INTERNAL passive exact-original Store identity only. No read, callback,
// permission, freshness or current-authority assertion is performed here.
export function assertManagedAuthorityAttachmentStore(input) {
  if (!pilotShape(input, ["relay", "attachment", "service", "store"]))
    throw changed();
  const state = attachmentAssociations.get(input.relay),
    entry = state?.proofs.get(input.attachment);
  if (!state || !entry || state.service !== input.service ||
      state.store !== input.store || !state.active() || entry.retired)
    throw changed();
}
// INTERNAL. An activation row on disk is deny evidence, never a reservation ACK.
export function bindManagedAuthorityScopedStop(reservationProof) {
  const { relay, attachment, claim, activationId } =
    claimAcknowledgedRuntimeReservation(reservationProof);
  const state = attachmentAssociations.get(relay),
    entry = state?.proofs.get(attachment);
  if (!entry || entry.pilotClaim !== claim) throw changed();
  return state.bindScopedStop(entry, reservationProof, activationId);
}
// INTERNAL deny-only fallback. The proof exists only after the original
// Runtime draft appended its activation to this attachment's original Store.
export function retireManagedAuthorityUnconfirmedReservation(proof) {
  const original = claimAttemptedRuntimeReservation(proof);
  const state = attachmentAssociations.get(original.relay),
    entry = state?.proofs.get(original.attachment);
  if (!entry || entry.pilotClaim !== original.claim) throw changed();
  return state.retireUnconfirmedReservation(entry, original);
}
// INTERNAL parent-realm capture only. This returns the actual immutable A1
// profile and existing fork claim, never an operator/auth/live-ready permit.
export function claimManagedAuthorityInteractiveProfile(input) {
  if (!pilotShape(input, ["relay", "attachment", "service", "owner", "domain"]))
    throw changed();
  const { relay, attachment: proof, service, owner, domain } = input;
  const state = attachmentAssociations.get(relay),
    e = state?.proofs.get(proof);
  const passive = () => {
    if (
      !state ||
      !e ||
      attachmentAssociations.get(relay) !== state ||
      state.proofs.get(proof) !== e ||
      state.service !== service ||
      state.owner !== owner ||
      state.domain !== domain ||
      !state.active() ||
      e.retired
    )
      throw changed();
  };
  passive();
  const profile = e.profile,
    attachment = claimManagedAuthorityAttachment({
      relay,
      attachment: proof,
      service,
    });
  passive();
  if (e.profile !== profile) throw changed();
  return Object.freeze({ profile, attachment });
}
// The parent controller and its delegated fork share one login reservation.
export function reserveRestrictedLoginAttachment(relay, proof, profile) {
  const state = attachmentAssociations.get(relay);
  const entry = state?.proofs.get(proof);
  if (!entry || !state.active() || entry.retired || entry.profile !== profile || entry.restrictedLoginReserved)
    throw changed();
  entry.restrictedLoginReserved = true;
}
// INTERNAL exact original association only, never auth/source/freshness or an
// I/O permit. Consumers must call the captured check at each actual boundary.
export function claimManagedAuthorityAttachment(input) {
  if (!pilotShape(input, ["relay", "attachment", "service"])) throw changed();
  const { relay, attachment, service } = input;
  const state = attachmentAssociations.get(relay),
    e = state?.proofs.get(attachment);
  if (!state || !e || state.service !== service) throw changed();
  const binding = e.binding,
    attachmentId = e.id,
    bootId = state.bootId;
  const passive = () => {
    if (
      attachmentAssociations.get(relay) !== state ||
      state.proofs.get(attachment) !== e ||
      state.service !== service ||
      !state.active() ||
      e.retired ||
      e.binding !== binding ||
      e.id !== attachmentId ||
      state.bootId !== bootId
    )
      throw changed();
  };
  const check = () => {
    try {
      passive();
      state.current(e);
      // Owner/approval/tracker callbacks may have synchronously retired/closed
      // this exact entry. A prior check never authorizes publishing past that.
      passive();
    } catch {
      throw changed();
    }
  };
  check();
  if (!e.pilotClaim)
    e.pilotClaim = Object.freeze({
      bootId,
      attachmentId,
      binding,
      assertCurrent: Object.freeze(check),
    });
  return e.pilotClaim;
}
// INTERNAL trusted construction only. No attach, permission or public DTO.
export function createManagedAuthorityRelayHook() {
  const state = { phase: "unbound", store: null, relay: null };
  const hook = (input) => {
    if (state.phase === "unbound") return { kind: "allow" }; // no relay can issue yet
    if (state.phase !== "bound") throw changed();
    const broken = () => {
      state.phase = "broken";
      // close fences synchronously; its existing owner retains stop/resources.
      void state.relay.close();
    };
    try {
      if (getStoreBeforeCommitHook({ store: state.store }) !== hook)
        throw changed();
      const original = state.relay.beforeCommit(input);
      // The source is this module's owned native promise, not a caller thenable.
      // Observe rejection too, so a failed hook never falls back to unbound.
      return apply(then, original, [
        (result) => result,
        () => {
          broken();
          throw changed();
        },
      ]);
    } catch {
      broken();
      throw changed();
    }
  };
  Object.freeze(hook);
  hooks.set(hook, state);
  return hook;
}
export function createManagedAuthorityRelay(options) {
  if (
    !pilotShape(options, [
      "store",
      "tracker",
      "owner",
      "domain",
      "approvals",
      "service",
    ])
  )
    throw changed();
  const { store, tracker, owner, domain, approvals, service } = options;
  // Store brand is checked by captured private-field method. Tracker/approval
  // identity is proved on attach through the original genuine A1 producer.
  assertManagedPilotAuthorityAssociation({
    producer: approvals,
    store,
    tracker,
    owner,
    domain,
  });
  const routeRetirementCompletions = new Set();
  let routeRetirementSealed = false;
  let hook, hookState, port;
  try {
    hook = getStoreBeforeCommitHook({ store });
    hookState = hooks.get(hook);
  } catch {
    throw changed();
  }
  if (!hookState || hookState.phase !== "unbound") throw changed();
  // Reserve BEFORE any Owner/domain callback can construct another relay.
  hookState.phase = "binding";
  hookState.store = store;
  try {
    apply(snapshot, store, []);
    port = claimContextAuthorityService(service);
    if (!validControlId(port.bootId)) throw changed();
    assertPluginOwnerDomainActive({ owner, domain });
    const physical = apply(then, port.physical, [
      async () => {
        // Context exit does not confirm a pending or failed route Core write.
        routeRetirementSealed = true;
        await Promise.all([...routeRetirementCompletions]);
      },
    ]);
    retainOwnerForCompletion(owner, physical);
  } catch {
    hookState.phase = "broken";
    throw changed();
  }
  const proofs = new WeakMap(),
    pendingProofs = new WeakMap(),
    pendingEntries = new Set(),
    records = new Map(),
    durableRetirements = new Set(),
    sources = new Set(),
    retiredApprovals = new Set();
  let allRetired = false;
  let closed = false,
    closing,
    stopJob;
  function own(source) {
    sources.add(source);
    try {
      apply(then, source, [
        () => {
          sources.delete(source);
        },
        () => {
          sources.delete(source);
        },
      ]);
    } catch {
      /* unknown remains owned */
    }
  }
  function stop() {
    routeRetirementSealed = true;
    if (hookState.phase === "bound") hookState.phase = "broken";
    if (!stopJob) {
      try {
        stopJob = port.stop();
        own(stopJob);
      } catch {
        stopJob = Promise.reject(pilotFailure("AUTHORITY_SYNC_UNCONFIRMED"));
        own(stopJob);
      }
    }
    return stopJob;
  }
  function current(e) {
    if (closed || e.retired || hookState.phase !== "bound" || !port.isCurrent())
      throw changed();
    try {
      if (getStoreBeforeCommitHook({ store }) !== hook) throw changed();
    } catch {
      void relay.close();
      throw changed();
    }
    assertPluginOwnerDomainActive({ owner, domain });
    const b = assertManagedPilotApprovalCurrent({
      producer: approvals,
      proof: e.approvalProof,
    });
    // The supplied tracker must be the original used by this local producer,
    // not an initially identical facade. Its proof is captured once per entry.
    assertAuthorityTrackerProofCurrent({
      tracker,
      proof: e.original,
      projectId: e.binding.scope.projectId,
    });
    if (
      managedProjectBlocked(
        apply(snapshot, store, []),
        e.binding.scope.projectId,
      ) ||
      closed ||
      e.retired ||
      allRetired ||
      retiredApprovals.has(e.binding.approvalId) ||
      !port.isCurrent()
    )
      throw changed();
    if (
      b.approvalId !== e.binding.approvalId ||
      b.approvalRevision !== e.binding.approvalRevision
    )
      throw changed();
    return e;
  }
  function frame(e, action, reason) {
    return copyPilotData(
      {
        channel: AUTHORITY_CHANNEL,
        bootId: port.bootId,
        nonce: randomUUID(),
        action,
        attachmentId: e.id,
        binding: e.binding,
        reason,
      },
      "AUTHORITY_CHANGED",
    );
  }
  function retireRecord(e, reason) {
    if (e.retirement) return e.retirement;
    const startedAt = performance.now();
    e.retired = true; // local fence BEFORE callbacks, promise observation or await.
    // Set a private owned decision before A1 notification can reenter retire.
    let finish;
    e.retirement = new Promise((resolve) => {
      finish = resolve;
    });
    own(e.retirement);
    try {
      own(approvals.retire(e.approvalProof, reason));
    } catch {
      /* local relay fence remains absorbing */
    }
    // If the actual attach-post guard has never passed, the worker cannot
    // hold this incarnation. Reentry must fence it locally without inventing
    // a pending remote request or allowing a later attach post.
    if (!e.requested) {
      finish(true);
      return e.retirement;
    }
    const request = frame(e, "retire", reason);
    const decision = port.request(
      request,
      e.digest,
      () => {
        if (!e.retired) throw changed();
      },
      startedAt,
    );
    own(decision);
    apply(then, decision, [
      (ok) => {
        if (!ok) void stop();
        finish(ok === true);
      },
      () => {
        void stop();
        finish(false);
      },
    ]);
    return e.retirement;
  }
  const sameBinding = (row, binding) =>
    bindingFields.every((k) => isDeepStrictEqual(row[k], binding[k]));
  function assertRouteRetirementAdmission() {
    // Unexpected child loss never confirms physical cleanup. The original
    // port still fences new retirement before its physical promise can settle.
    if (routeRetirementSealed || !port.isCurrent()) throw changed();
  }
  function ownRouteRetirement(operation) {
    durableRetirements.add(operation);
    routeRetirementCompletions.add(operation);
    own(operation);
  }
  function blockProject(e, preserveRoute) {
    return apply(transact, store, [
      (s) => {
        const preserved = preserveRoute?.(s);
        const f = s.managedAuthorityFence ?? {
          blockedProjectIds: [],
          allBlocked: false,
        };
        if (!f.blockedProjectIds.includes(e.binding.scope.projectId)) {
          if (f.blockedProjectIds.length < 64)
            f.blockedProjectIds.push(e.binding.scope.projectId);
          else f.allBlocked = true;
        }
        s.managedAuthorityFence = f;
        return preserved;
      },
    ]);
  }
  function retireUnconfirmedReservation(e, original) {
    if (e.reservationEmergency) return e.reservationEmergency;
    assertRouteRetirementAdmission();
    const { record, publication } = original;
    if (!sameBinding(record, e.binding)) throw changed();
    const owned = Promise.withResolvers();
    e.reservationEmergency = owned.promise;
    ownRouteRetirement(owned.promise);
    void (async () => {
      const childDecision = retireRecord(e, "closed");
      // The bounded reserve decision is irrelevant here. Observe actual
      // completion even when the original Store returned an error.
      await Promise.all([publication, childDecision]);
      let preserved;
      try {
        preserved = await blockProject(e, (s) => {
          const rows = s.managedRuntimeRoutes?.activations ?? [];
          const existing = rows.find(
            (r) => r.activationId === record.activationId,
          );
          if (existing) return sameBinding(existing, e.binding);
          if (!canAppendManagedRuntimeReservation(rows, record)) return false;
          s.managedRuntimeRoutes ??= { version: 1, activations: [] };
          s.managedRuntimeRoutes.activations.push(record);
          return true;
        });
      } catch {
        throw pilotFailure("DURABILITY_UNKNOWN");
      } finally {
        void stop();
      }
      // A confirmed emergency fence cannot settle the original uncertainty.
      throw pilotFailure(
        preserved === true ? "AUTHORITY_SYNC_UNCONFIRMED" : "DURABILITY_UNKNOWN",
      );
    })().then(owned.resolve, owned.reject);
    return owned.promise;
  }
  function bindScopedStop(e, proof, activationId) {
    const binding = e.binding;
    const findRow = (s) => {
      const row = s.managedRuntimeRoutes?.activations.find(
        (r) => r.activationId === activationId,
      );
      if (row && sameBinding(row, binding)) return row;
    };
    const terminal = (row) => {
      if (row.state === "activating" || row.state === "enabled") {
        row.state = "blocked";
        row.code = "closed";
      }
    };
    if (
      e.scopedStop || e.retired || closed || !port.isCurrent() ||
      getStoreBeforeCommitHook({ store }) !== hook ||
      !findRow(apply(snapshot, store, []))
    )
      throw changed();
    let operation;
    const scopedStop = () => {
      if (operation) return operation;
      assertRouteRetirementAdmission();
      const owned = Promise.withResolvers();
      operation = owned.promise;
      ownRouteRetirement(operation);
      void (async () => {
        let failureCode = "AUTHORITY_SYNC_UNCONFIRMED";
        try {
          const original = claimAcknowledgedRuntimeReservation(proof);
          if (
            original.claim !== e.pilotClaim ||
            proofs.get(original.attachment) !== e ||
            e.retired || closed || hookState.phase !== "bound" ||
            !port.isCurrent() || getStoreBeforeCommitHook({ store }) !== hook ||
            !findRow(apply(snapshot, store, []))
          )
            throw changed();
          // Passive checks before retireRecord fences the exact entry. A1's
          // original notification may synchronously reenter shutdown.
          assertAuthorityTrackerProofCurrent({
            tracker,
            proof: e.original,
            projectId: binding.scope.projectId,
          });
          if (await retireRecord(e, "closed") !== true)
            throw changed();
          failureCode = "DURABILITY_UNKNOWN";
          const committed = await apply(transact, store, [
            (s) => {
              assertAuthorityTrackerProofCurrent({
                tracker,
                proof: e.original,
                projectId: binding.scope.projectId,
              });
              const row = findRow(s);
              if (!row) throw changed();
              terminal(row);
              return row.activationId;
            },
          ]);
          if (committed !== activationId) throw changed();
          return;
        } catch {
          // Retain failure even if the emergency project publication succeeds.
          // Neither the child ACK nor ambiguous Core publication confirms stop.
          void retireRecord(e, "authority_changed");
          void stop();
          try {
            // If rename happened but its ACK was lost, the emergency write
            // must not put the old enabled row back on disk.
            await blockProject(e, (s) => {
              const row = findRow(s);
              if (row) terminal(row);
            });
          } catch {
            failureCode = "DURABILITY_UNKNOWN";
          }
          throw pilotFailure(failureCode);
        }
      })().then(owned.resolve, owned.reject);
      return operation;
    };
    e.scopedStop = Object.freeze(scopedStop);
    return e.scopedStop;
  }
  const relay = {
    attach(input) {
      let finish, reject;
      const opening = new Promise((yes, no) => {
        finish = yes;
        reject = no;
      });
      own(opening);
      if (!pilotShape(input, ["approvalProof", "authorizationVersion"])) {
        reject(changed());
        return opening;
      }
      // Snapshot caller fields once, before any A1/Owner verifier can reenter.
      // Neither pending lookup nor the wire binding may reread caller aliases.
      const approvalProof = input.approvalProof,
        authorizationVersion = input.authorizationVersion;
      if (
        !Number.isSafeInteger(authorizationVersion) ||
        authorizationVersion < 1
      ) {
        reject(changed());
        return opening;
      }
      const previous = pendingProofs.get(approvalProof);
      if (previous) {
        if (
          closed ||
          previous.retired ||
          previous.authorizationVersion !== authorizationVersion
        )
          reject(changed());
        else {
          own(previous.opening);
          apply(then, previous.opening, [finish, reject]);
        }
        return opening;
      }
      // Register the source and pending record BEFORE A1/Owner callbacks. A
      // reentrant close/retire cannot miss an attachment awaiting its first ACK.
      const e = {
        id: randomUUID(),
        approvalProof: approvalProof,
        authorizationVersion: authorizationVersion,
        opening,
        retired: false,
      };
      if (pendingEntries.size >= 64) {
        reject(changed());
        return opening;
      }
      pendingEntries.add(e);
      if (approvalProof && typeof approvalProof === "object")
        pendingProofs.set(approvalProof, e);
      try {
        const projection = assertManagedPilotApprovalCurrent({
          producer: approvals,
          proof: e.approvalProof,
        });
        e.profile = projection.profile;
        if (
          closed ||
          e.retired ||
          allRetired ||
          retiredApprovals.has(projection.approvalId) ||
          managedProjectBlocked(
            apply(snapshot, store, []),
            projection.scope.projectId,
          )
        )
          throw changed();
        if (records.has(projection.approvalId)) throw changed();
        e.binding = copyPilotData(
          {
            ...Object.fromEntries(bindingFields.map((k) => [k, projection[k]])),
            authorizationVersion: e.authorizationVersion,
          },
          "AUTHORITY_CHANGED",
        );
        e.digest = createHash("sha256")
          .update(JSON.stringify(e.binding))
          .digest("hex");
        records.set(e.binding.approvalId, e);
        e.original = tracker.capture(e.binding.scope.projectId);
        assertAuthorityTrackerProofCurrent({
          tracker,
          proof: e.original,
          projectId: e.binding.scope.projectId,
        });
        const request = frame(e, "attach", "attach");
        validateAuthorityFrame(request);
        current(e);
        const source = port.request(request, e.digest, () => {
          current(e);
          e.requested = true;
        });
        own(source);
        apply(then, source, [
          (ok) => {
            if (!ok) {
              void retireRecord(e, "authority_changed");
              reject(pilotFailure("AUTHORITY_SYNC_UNCONFIRMED"));
              return;
            }
            try {
              current(e);
            } catch {
              void retireRecord(e, "authority_changed");
              reject(changed());
              return;
            }
            const attachment = Object.freeze({});
            proofs.set(attachment, e);
            finish(attachment);
          },
          () => {
            void retireRecord(e, "authority_changed");
            reject(pilotFailure("AUTHORITY_SYNC_UNCONFIRMED"));
          },
        ]);
      } catch {
        e.retired = true;
        pendingEntries.delete(e);
        reject(changed());
      }
      return opening;
    },
    // INTERNAL trusted A1-constructor notification. Deny-only even before an
    // attachment exists. This is an ACK decision, not durability/physical stop.
    retireApproval(input) {
      if (
        !pilotShape(input, ["approvalId", "reason"]) ||
        !pilotId(input.approvalId) ||
        ![
          "operator_stop",
          "authority_changed",
          "profile_changed",
          "account_changed",
          "cost_changed",
          "closed",
          "disabled",
          "revoked",
        ].includes(input.reason)
      )
        throw changed();
      if (retiredApprovals.size < 64) retiredApprovals.add(input.approvalId);
      else if (!retiredApprovals.has(input.approvalId)) allRetired = true;
      const e = records.get(input.approvalId);
      const result = e
        ? retireRecord(
            e,
            ["disabled", "revoked"].includes(input.reason)
              ? "authority_changed"
              : input.reason,
          ).then(() => {})
        : Promise.resolve();
      own(result);
      return result;
    },
    assertCurrent(attachment) {
      const e = attachment && proofs.get(attachment);
      if (!e) throw changed();
      current(e);
      // No live eligibility is exported from a locally associated record.
      return Object.freeze({ liveEligibility: "unqualified" });
    },
    async retire(input) {
      if (
        !pilotShape(input, ["attachment", "reason"]) ||
        ![
          "operator_stop",
          "authority_changed",
          "profile_changed",
          "account_changed",
          "cost_changed",
          "closed",
        ].includes(input.reason)
      )
        throw changed();
      const e = input.attachment && proofs.get(input.attachment);
      if (!e) throw changed();
      if (e.durableRetirement) return e.durableRetirement;
      assertRouteRetirementAdmission();
      // Own the COMPLETE explicit operation before retirement callbacks or ACK
      // waits. The ACK alone cannot cover a Core write enqueued afterward.
      let finish, reject;
      const operation = new Promise((yes, no) => {
        finish = yes;
        reject = no;
      });
      e.durableRetirement = operation;
      durableRetirements.add(operation); // At most one per original entry.
      own(operation);
      void (async () => {
        await retireRecord(e, input.reason);
        // Outside the Core hook only: same-store transaction, never recursive.
        // Explicit retire is durable deny-only, regardless of physical cleanup.
        try {
          await blockProject(e);
        } catch {
          throw pilotFailure("DURABILITY_UNKNOWN");
        }
        return Object.freeze({ status: "blocked", physicalStop: "unconfirmed" });
      })().then(finish, reject);
      return operation;
    },
    beforeCommit(input) {
      // Core supplies recursively frozen descriptor-only private snapshots. Do
      // not apply the finite IPC envelope budget to the whole legacy Store.
      const data = input;
      if (
        !pilotShape(data, ["before", "draft"]) ||
        !Object.isFrozen(data) ||
        !Object.isFrozen(data.before) ||
        !Object.isFrozen(data.draft) ||
        !isDeepStrictEqual(data.before, apply(snapshot, store, []))
      )
        throw changed();
      const changes = new Set(managedAuthorityChanges(data.before, data.draft));
      const affected = [...records.values()].filter((e) =>
        changes.has(e.binding.scope.projectId),
      );
      // Calling retireRecord fences ALL affected records synchronously before
      // this method returns its first promise. No model/stop/cleanup queue join.
      const waits = affected.map((e) => retireRecord(e, "authority_changed"));
      return Promise.all(waits).then((results) => ({
        kind: results.every((x) => x === true) ? "allow" : "blocked",
        ...(results.every((x) => x === true)
          ? {}
          : {
              projectIds: [
                ...new Set(affected.map((e) => e.binding.scope.projectId)),
              ],
            }),
      }));
    },
    close() {
      if (closing) return closing;
      routeRetirementSealed = true;
      closed = true;
      let finish, reject;
      closing = new Promise((yes, no) => {
        finish = yes;
        reject = no;
      });
      own(closing); // Publish the join before synchronous retirement callbacks.
      if (hookState.phase === "bound") hookState.phase = "closed";
      for (const e of pendingEntries) if (!e.binding) e.retired = true;
      const decisions = [...records.values()].map((e) =>
        retireRecord(e, "closed"),
      );
      void (async () => {
        await Promise.all(decisions);
        // New explicit writes are fenced. Retain failed originals too, so a
        // previous persistence rejection cannot become successful cleanup.
        const writes = await Promise.allSettled([...durableRetirements]);
        await stop();
        await port.physical;
        if (writes.some((result) => result.status === "rejected"))
          throw pilotFailure("DURABILITY_UNKNOWN");
      })().then(finish, reject);
      return closing;
    },
  };
  const result = Object.freeze(relay);
  attachmentAssociations.set(
    result,
    Object.freeze({
      owner,
      domain,
      proofs,
      store,
      service,
      bootId: port.bootId,
      current,
      bindScopedStop,
      retireUnconfirmedReservation,
      active: () => !closed && !allRetired && hookState.phase === "bound",
    }),
  );
  // Final passive comparison + binding is one synchronous step. No callback or
  // await may intervene, and a constructor failure never unbinds/reopens it.
  try {
    if (
      hookState.phase !== "binding" ||
      getStoreBeforeCommitHook({ store }) !== hook
    )
      throw changed();
    hookState.relay = result;
    hookState.phase = "bound";
  } catch {
    hookState.phase = "broken";
    void result.close();
    throw changed();
  }
  return result;
}
