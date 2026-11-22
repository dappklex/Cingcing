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
    retainOwnerForCompletion(owner, port.physical);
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
      if (!e || closed) throw changed();
      if (e.durableRetirement) return e.durableRetirement;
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
          await apply(transact, store, [
            (s) => {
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
            },
          ]);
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
