import { independentLoginRenewal } from "./managed-owner-pilot-contract.mjs";
// Trusted service-only controller. No IPC, journal polling, sender or live auth.
import { randomUUID } from "node:crypto";
import { types, isDeepStrictEqual } from "node:util";
import { ConversationStore } from "./conversation-store.mjs";
import { ManagedOutboundStore } from "./managed-outbound-store.mjs";
import { pilotShape } from "./managed-pilot-profile.mjs";
import { validManagedRouteSourceKey } from "./context-protocol.mjs";
import {
  OUTBOUND_LIMITS,
  outboundOperationDigest,
} from "./managed-outbound-protocol.mjs";

import { claimContextInteractiveProvider } from "./context-control.mjs";
import { chargedCodexOpenFailure } from "./codex-interactive-auth.mjs";
import { claimGroupInteractiveProvider } from "./managed-group-provider.mjs";
const pilotControllers = new WeakMap();
const outboundControllers = new WeakMap();
const canonicalAdmin = ConversationStore.prototype.managedExecutorState;
const canonicalLedger = ConversationStore.prototype.ownedSessions;
const canonicalOutbound = ConversationStore.prototype.managedOutboundState;
const readCanonicalOutbound = ManagedOutboundStore.prototype.readStatus;
const beginCanonicalOutbound = ManagedOutboundStore.prototype.beginAttempt;
const completeCanonicalOutbound = ManagedOutboundStore.prototype.settleForkReceipt;
const markCanonicalOutboundUncertain =
  ManagedOutboundStore.prototype.markUncertain;

// Internal proof of this controller's original canonical source only.
export function claimManagedPilotOutboundSource(input) {
  if (
    !pilotShape(input, ["controller", "association", "sourceKey"]) ||
    !validManagedRouteSourceKey(input.sourceKey)
  )
    throw error("activation_unconfirmed");
  const port = outboundControllers.get(input.controller);
  if (!port) throw error("capability_unavailable");
  return port.claim(input.association, input.sourceKey);
}
export function readManagedPilotOutboundSource(input) {
  if (!pilotShape(input, ["controller", "source"]))
    throw error("activation_unconfirmed");
  const port = outboundControllers.get(input.controller);
  if (!port) throw error("capability_unavailable");
  return port.read(input.source);
}

// Trusted child-only kernel. The control layer must bind the actual entry and
// fork before passing any frame. The returned port carries no transport or SDK.
export function claimManagedPilotOutboundKernel(input) {
  if (!pilotShape(input, ["controller", "source"]))
    throw error("activation_unconfirmed");
  const port = outboundControllers.get(input.controller);
  if (!port) throw error("capability_unavailable");
  return port.kernel(input.source);
}

const capturedThen = Promise.prototype.then;
// INTERNAL identity/access only. No auth, source or submission proof is minted.
export function claimManagedPilotController(controller) {
  const port = pilotControllers.get(controller);
  if (!port) throw error("capability_unavailable");
  return port;
}
function consumeNativeRejection(value) {
  if (types.isPromise(value)) {
    try {
      Reflect.apply(capturedThen, value, [() => {}, () => {}]);
    } catch {}
  }
}
// Descriptor-only copying before any trusted callback. No source/auth meaning.
function capturePilotData(input) {
  let nodes = 0,
    bytes = 0;
  const active = new WeakSet();
  const visit = (v, depth = 0) => {
    if (++nodes > 512 || depth > 8) throw error("invalid_arguments");
    if (typeof v === "string") {
      bytes += Buffer.byteLength(v);
      if (bytes > 512 * 1024) throw error("invalid_arguments");
      return v;
    }
    if (
      v === null ||
      typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v))
    )
      return v;
    if (!v || typeof v !== "object" || types.isProxy(v) || active.has(v))
      throw error("invalid_arguments");
    const array = Array.isArray(v),
      keys = Reflect.ownKeys(v);
    if (
      array
        ? Object.getPrototypeOf(v) !== Array.prototype ||
          v.length > 32 ||
          keys.length !== v.length + 1
        : Object.getPrototypeOf(v) !== Object.prototype || keys.length > 64
    )
      throw error("invalid_arguments");
    active.add(v);
    const out = array ? [] : {};
    let index = 0;
    for (const k of keys) {
      if (array && k === "length") continue;
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (
        typeof k !== "string" ||
        !d ||
        !Object.hasOwn(d, "value") ||
        !d.enumerable ||
        (array && k !== String(index++))
      )
        throw error("invalid_arguments");
      Object.defineProperty(out, k, {
        value: visit(d.value, depth + 1),
        enumerable: true,
      });
    }
    active.delete(v);
    return Object.freeze(out);
  };
  const result = visit(input);
  if (Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024)
    throw error("invalid_arguments");
  return result;
}
// Only fixed local causes may enter the ledger. Wire strings are never retained.
const acceptedFailure = new Map([
  ["stream_ended", "accepted_transport_lost"], ["process_exit", "accepted_transport_lost"],
  ["process_error", "accepted_transport_lost"], ["write_failed", "accepted_transport_lost"],
  ["partial_frame", "accepted_protocol_invalid"], ["invalid_protocol", "accepted_protocol_invalid"],
  ["unsupported_event", "accepted_notification_unsupported"],
  ["turn_timeout", "accepted_deadline"], ["request_timeout", "accepted_deadline"],
  ["controller_callback_failed", "controller_callback_failed"],
]);
const codes = new Set([
  "input_budget",
  "invalid_input",
  "invalid_arguments",
  "invalid_options",
  "capability_unavailable",
  "waiting_credentials",
  "model_unconfigured",
  "profile_unknown",
  "workspace_denied",
  "policy_unavailable",
  "authorization_revoked",
  "authorization_changed",
  "target_denied",
  "existing_journal_task",
  "existing_conversation",
  "workspace_busy",
  "session_conflict",
  "store_unavailable",
  "controller_callback_failed",
  "close_unconfirmed",
  "enrollment_disabled",
  "enrollment_unknown",
  "owner_conflict",
  "admission_conflict",
  "enrollment_conflict",
  "provider_unavailable",
  "empty_result",
  "activation_claimed",
  "activation_unconfirmed",
  "activation_nonfresh",
  "dispatch_budget",
]);
const error = (code, outcome = "not_submitted") =>
  Object.assign(new Error(`Managed controller: ${code}`), { code, outcome });
const safe = (e, fallback = "store_unavailable", outcome = "not_submitted") =>
  error(codes.has(e?.code) ? e.code : fallback, outcome);
const shape = (o, keys) => {
  if (
    !o ||
    Object.getPrototypeOf(o) !== Object.prototype ||
    Reflect.ownKeys(o).some(
      (k) =>
        !keys.includes(k) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(o, k), "value"),
    )
  )
    throw error("invalid_arguments");
};
const id = (v) => {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    v.includes("\0") ||
    !v.isWellFormed() ||
    Buffer.byteLength(v) > 512
  )
    throw error("invalid_arguments");
  return v;
};
const defer = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
export function createManagedConversationExecutor(options) {
  shape(options, [
    "store",
    "contextService",
    "providerFactory",
    "providerConfig",
    "policy",
    "processRegistry",
    "runtimeOwner",
    "clock",
    "idFactory",
    "interactiveProvider",
    "groupInteractiveProvider",
    "retainGenericEnrollments",
  ]);
  const {
    store,
    contextService,
    providerFactory,
    providerConfig,
    policy,
    processRegistry,
    runtimeOwner,
    clock = Date.now,
    idFactory = randomUUID,
    retainGenericEnrollments = false,
  } = options;
  const groupInteractive = options.groupInteractiveProvider !== undefined;
  if (groupInteractive && options.interactiveProvider !== undefined)
    throw error("invalid_options");
  const interactive = groupInteractive
    ? claimGroupInteractiveProvider(options.groupInteractiveProvider)
    : options.interactiveProvider === undefined
      ? null
      : claimContextInteractiveProvider(options.interactiveProvider);
  id(runtimeOwner);
  if (
    typeof retainGenericEnrollments !== "boolean" ||
    (retainGenericEnrollments && interactive && !groupInteractive) ||
    (groupInteractive && !retainGenericEnrollments)
  )
    throw error("invalid_options");
  const hasCanonicalStore =
    !types.isProxy(store) &&
    Object.getPrototypeOf(store) === ConversationStore.prototype &&
    [
      ["managedExecutorState", canonicalAdmin],
      ["ownedSessions", canonicalLedger],
    ].every(
      ([key, method]) =>
        !Object.hasOwn(store, key) &&
        Object.getOwnPropertyDescriptor(ConversationStore.prototype, key)
          ?.value === method,
    );
  const admin = hasCanonicalStore
    ? Reflect.apply(canonicalAdmin, store, [{ runtimeOwner }])
    : store.managedExecutorState({ runtimeOwner });
  const ledger = hasCanonicalStore
    ? Reflect.apply(canonicalLedger, store, [{ runtimeOwner }])
    : store.ownedSessions({ runtimeOwner });
  const outbound = hasCanonicalStore
    ? Reflect.apply(canonicalOutbound, store, [{ runtimeOwner }])
    : null;
  const inspectFresh = admin.inspectManagedAudienceFreshness?.bind(admin),
    enrollFresh = admin.enrollFresh?.bind(admin),
    admitPilot = admin.admitPilot?.bind(admin),
    lookupPilotDispatch = admin.lookupPilotDispatch?.bind(admin);
  const pilotAssociations = new WeakMap(),
    pilotRecords = new Set(),
    commitNotices = new Map();
  const sessions = new Map(),
    queues = new Map(),
    running = new Map(),
    touched = new Set(),
    locallyDisabled = new Set();
  let closed = false,
    closing;
  const db = (fn) => {
    try {
      return fn();
    } catch (e) {
      throw safe(e);
    }
  };
  const enrollment = (enrollmentId) =>
    db(() => admin.getEnrollment({ enrollmentId }));
  const authorize = (e, d, strict = false) => {
    if (closed || locallyDisabled.has(e.enrollmentId))
      throw error("enrollment_disabled");
    const current = e.enrollmentId
      ? enrollment(e.enrollmentId)
      : { state: "enabled" };
    if (current.state !== "enabled")
      throw error(
        current.state === "revoked"
          ? "authorization_revoked"
          : "enrollment_disabled",
      );
    if (!policy || typeof policy.check !== "function")
      throw error("policy_unavailable");
    try {
      const result = policy.check({
        scope: e.scope,
        approvalId: e.approvalId,
        authorizationVersion: d?.authorizationVersion ?? e.authorizationVersion,
        ...(d
          ? {
              actorId: d.actorId,
              references: d.references,
              target: d.target,
              sourceKey: d.sourceKey,
            }
          : {}),
      });
      if (strict && result !== undefined) {
        consumeNativeRejection(result);
        throw error("policy_unavailable");
      } else if (!strict && result?.then) {
        Promise.resolve(result).catch(() => {});
        throw error("policy_unavailable");
      }
    } catch (e) {
      throw safe(e, "policy_unavailable");
    }
  };
  const revoke = (s) => {
    if (s.token) {
      const token = s.token;
      try {
        contextService.revoke(token);
        s.token = null;
      } catch {
        throw error("provider_unavailable", "outcome_unknown");
      }
    }
  };
  const uncertain = (s, code = "provider_unavailable") => {
    s.blocked = true;
    try {
      revoke(s);
    } catch {}
    const ctx = s.context;
    if (ctx?.permitted) {
      try {
        const turn = ledger.turn(ctx.d.scope, s.proof, ctx.turnId);
        if (["submitting", "accepted", "uncertain"].includes(turn.status))
          ledger.markUncertain(ctx.d.scope, s.proof, {
            turnId: ctx.turnId,
            reason: "submission_unknown",
          });
      } catch {
        code = "store_unavailable";
      }
    }
    if (ctx)
      try {
        admin.blockDispatch({ dispatchId: ctx.d.dispatchId, code });
      } catch {}
  };
  const fence = (s) => {
    s.fenced = true;
    if (s.interactiveRun && !s.interactiveClosing) {
      try {
        s.interactiveClosing = interactive.stop(s.interactiveRun);
        consumeNativeRejection(s.interactiveClosing);
      } catch {
        s.interactiveFailure = true;
      }
    }
    clearTimeout(s.timer);
    try {
      s.context?.unsubscribe?.();
    } catch {
      /* The local gate is closed. */
    }
    s.halt.resolve();
  };
  const cleanup = (s) => {
    if (s.cleanup) return s.cleanup;
    fence(s);
    s.cleanup = (async () => {
      let failure;
      if (s.interactiveClosing) {
        try {
          await s.interactiveClosing;
          // This genuine engine receipt requires its original open to have
          // settled and physical/FD/timer cleanup. Join only that known terminal
          // continuation; a rejected/unknown close never waits on the model.
          if (s.opening) await s.opening.catch(() => {});
        } catch {
          failure = "close_unconfirmed";
        }
      }
      if (s.interactiveFailure) failure = "close_unconfirmed";
      try {
        revoke(s);
      } catch {
        failure = "provider_unavailable";
      }
      // An unresolved open may still spawn/return a handle later. Fence it now,
      // but retain ownership instead of waiting forever or asserting final exit.
      const pendingOpen = s.opening && !s.openSettled;
      if (s.handle) {
        try {
          await s.handle.close();
        } catch {
          /* Registry remains authoritative. */
        }
      }
      let receipt;
      if (pendingOpen) failure ??= "close_unconfirmed";
      else {
        try {
          // A launch whose provider refused before starting anything is released
          // on two proofs together: the provider's own neverStarted mark and the
          // registry's having tracked no child at all. Either missing keeps the
          // orphan path: a failure after a real spawn is never releasable.
          receipt = s.neverStarted
            ? s.registry.assertNeverStarted()
            : s.registry.assertStopped();
        } catch {
          failure ??= "close_unconfirmed";
        }
      }
      // Even confirmed exit cannot release ownership without a durable stop gate.
      if (s.persistenceBlocked) failure = "store_unavailable";
      if (!failure) {
        try {
          if (s.proof && !s.sessionStopped) {
            db(() =>
              ledger.confirmStopped(s.scope, s.proof, {
                providerSessionId: s.threadId,
                ...receipt,
              }),
            );
            s.sessionStopped = true;
          }
          db(() =>
            admin.releaseLaunch({
              launchId: s.launchId,
              receiptId: receipt.receiptId,
            }),
          );
          sessions.delete(s.enrollmentId);
          return { state: "stopped" };
        } catch {
          failure = "store_unavailable";
        }
      }
      try {
        admin.markOrphan({ launchId: s.launchId, code: failure });
      } catch {}
      return { state: "orphaned", code: failure };
    })().finally(() => {
      s.cleanup = undefined;
    });
    return s.cleanup;
  };
  const status = ({ dispatchId }) => {
    const d = db(() => admin.getDispatch({ dispatchId: id(dispatchId) }));
    if (!d.session || !d.turnId)
      return {
        state: d.code ? "blocked" : "admitted",
        ...(d.code ? { code: d.code } : {}),
        ...(d.code === "unsupported_version" && !d.launchId && !d.session && !d.turnId
          ? { outcome: "not_submitted" }
          : {}),
      };
    const current = db(() => ledger.sessions(d.scope)).find(
      (s) => s.id === d.session.sessionId,
    );
    if (!current) throw error("store_unavailable", "outcome_unknown");
    const proof = {
        sessionId: current.id,
        generation: current.generation,
        ownershipEpoch: current.ownershipEpoch,
      },
      turn = db(() => ledger.turn(d.scope, proof, d.turnId)),
      box = db(() => ledger.outbox(d.scope, proof, d.turnId));
    return {
      state:
        d.code &&
        !turn.providerTurnId &&
        ["prepared", "interrupted"].includes(turn.status)
          ? "blocked"
          : turn.status,
      turnId: turn.id,
      ...(turn.providerTurnId ? { providerTurnId: turn.providerTurnId } : {}),
      ...(box ? { outboxId: box.id } : {}),
      ...(d.code ? { code: d.code } : {}),
    };
  };
  const reducer = (s, ctx, state) => {
    if (s.fenced || s.context !== ctx) return;
    try {
      if (state.threadId !== s.threadId)
        throw error("controller_callback_failed", "outcome_unknown");
      if (["ready", "submitting", "running"].includes(state.status)) return;
      if (state.status === "accepted") {
        if (!ctx.permitted || !ctx.invoked)
          throw error("controller_callback_failed", "outcome_unknown");
        ledger.acceptTurn(ctx.d.scope, s.proof, {
          turnId: ctx.turnId,
          submissionId: ctx.submissionId,
          providerTurnId: id(state.turnId),
          receiptId: "accepted:" + ctx.submissionId,
        });
        ctx.acceptedProviderTurn = state.turnId;
        return;
      }
      if (["completed", "failed", "interrupted"].includes(state.status)) {
        const turn = ledger.turn(ctx.d.scope, s.proof, ctx.turnId);
        if (!turn.providerTurnId || state.turnId !== turn.providerTurnId)
          throw error("controller_callback_failed", "outcome_unknown");
        try {
          authorize(enrollment(ctx.d.enrollmentId), ctx.d);
        } catch (e) {
          admin.blockDispatch({
            dispatchId: ctx.d.dispatchId,
            code: safe(e, "policy_unavailable").code,
          });
          s.blocked = true;
          try {
            revoke(s);
          } catch {
            /* Retain the token for cleanup, not a reason to erase a terminal fact. */
          }
        }
        const common = {
          turnId: ctx.turnId,
          providerTurnId: state.turnId,
          receiptId: "terminal:" + ctx.submissionId,
        };
        const notice = commitNotices.get(ctx.d.dispatchId);
        commitNotices.delete(ctx.d.dispatchId);
        let completed;
        if (
          state.status === "completed" &&
          typeof state.text === "string" &&
          state.text.trim()
        )
          completed = ledger.completeTurn(ctx.d.scope, s.proof, {
            ...common,
            result: { text: state.text },
          });
        else {
          ledger.endTurn(ctx.d.scope, s.proof, {
            ...common,
            status: state.status === "completed" ? "failed" : state.status,
          });
          if (state.status === "completed")
            admin.blockDispatch({
              dispatchId: ctx.d.dispatchId,
              code: "empty_result",
            });
        }
        ctx.terminal = true;
        // completeTurn returned after the canonical SQLite commit. A notice
        // failure cannot change that terminal fact or trigger another post.
        if (
          notice &&
          completed?.outbox &&
          completed.duplicate === false &&
          !s.blocked &&
          !s.fenced
        ) {
          try {
            current(notice.record.check, notice.record);
            notice.post(ctx.d.dispatchId);
          } catch {}
        }
        return;
      }
      const cause = s.chargedLogin && state.status === "outcome_unknown" &&
        ctx.acceptedProviderTurn && state.turnId === ctx.acceptedProviderTurn
        ? acceptedFailure.get(state.code) : undefined;
      uncertain(s, cause);
    } catch (e) {
      uncertain(s, "controller_callback_failed");
      throw error("controller_callback_failed", "outcome_unknown");
    }
  };
  const expireLease = s => {
    if (s.chargedLogin && !s.handle) s.openingDeadlineReached = true;
    void stop({ enrollmentId: s.enrollmentId, reason: "revoked" }, retainGenericEnrollments).catch(() => {});
  };
  const checkLease = (s) => {
    if (s.expires <= clock()) {
      expireLease(s);
      throw error("session_conflict");
    }
    if (s.fenced || s.blocked) throw error("session_conflict");
  };
  const run = async (dispatchId) => {
    let s, ctx;
    try {
      const d = db(() => admin.getDispatch({ dispatchId })),
        e = enrollment(d.enrollmentId);
      authorize(e, d);
      const config = interactive
        ? interactive.resolve({
            scope: e.scope,
            approvalId: e.approvalId,
            authorizationVersion: d.authorizationVersion,
            providerProfileId: e.providerProfileId,
            workspacePath: e.workspacePath,
          })
        : providerConfig.resolve({
            providerProfileId: e.providerProfileId,
            workspacePath: e.workspacePath,
          });
      // The fixture service is the qualified default. The one live exception
      // is a Claude profile the provider config resolved with auth:"credential"
      // under a live service: its project-bound credential is read by the CLI
      // adapter at open, never here; nothing else live is ever launched.
      const liveClaude =
        config.provider === "claude" &&
        config.mode === "live" &&
        config.auth === "credential";
      if (
        !interactive &&
        !liveClaude &&
        (config.mode !== "fixture" || config.auth !== "fixture")
      )
        throw error("waiting_credentials");
      // Preflight canonical input before granting a token or launching anything.
      const canonical = db(() => store.message(d.scope, d.messageId));
      providerConfig.buildInput(
        {
          current: {
            messageId: canonical.id,
            seq: canonical.seq,
            body: canonical.body,
          },
          references: d.references,
        },
        config,
      );
      s = sessions.get(e.enrollmentId);
      if (s) checkLease(s);
      if (
        s &&
        (s.blocked ||
          s.fenced ||
          s.expires <= clock() ||
          s.contractVersion !== config.contractVersion)
      )
        throw error("session_conflict");
      if (!s) {
        authorize(e, d);
        const launchId = id(idFactory());
        const registry = processRegistry({
          store: admin,
          enrollmentId: e.enrollmentId,
          launchId,
        }); // Sole reservation owner.
        s = {
          enrollmentId: e.enrollmentId,
          openDispatchId: dispatchId,
          launchId,
          registry,
          scope: d.scope,
          halt: defer(),
          fenced: false,
          contractVersion: config.contractVersion,
        };
        sessions.set(e.enrollmentId, s);
        // Capture/arm the original grant deadline before asynchronous opening.
        s.expires = clock() + 900000;
        s.token = contextService.grant(
          { ...d.scope, canReadPeers: false },
          { ttlMs: 900000 },
        );
        s.timer = setTimeout(
          () => expireLease(s),
          Math.max(0, s.expires - clock()),
        );
        s.timer.unref?.();
        if (interactive)
          s.interactiveRun = interactive.prepare(config, {
            runId: launchId,
            reserveLogin: witness => {
              checkLease(s);
              admin.reserveRestrictedLogin({ enrollmentId: e.enrollmentId, launchId }, witness);
              s.chargedLogin = true;
            },
            grantDeadline: s.expires,
            clock,
            ...(groupInteractive ? { assertCurrent: () => {
              checkLease(s);
              authorize(e, s.handle ? undefined : d);
            } } : {}),
            contextMcp: {
              endpoint: contextService.endpoint + "/mcp",
              token: s.token,
            },
            processRegistry: registry,
          });
        s.opening = Promise.resolve()
          .then(() => {
            checkLease(s);
            authorize(e, d);
            checkLease(s);
            if (interactive) return interactive.open(s.interactiveRun);
            return providerFactory({
              executable: config.executable,
              cwd: config.cwd,
              model: config.model,
              contract: config.contract,
              contextMcp: {
                endpoint: contextService.endpoint + "/mcp",
                token: s.token,
              },
              processRegistry: registry,
            });
          })
          .then(
            (handle) => {
              s.openSettled = true;
              s.handle = handle;
              // A late handle belongs to the expired/stopped launch, never a new turn.
              if (s.fenced)
                void Promise.resolve()
                  .then(() => handle.close())
                  .catch(() => {});
              return handle;
            },
            (failure) => {
              s.openSettled = true;
              // The provider's own refusal before it started anything (its
              // mark is set before any spawn, never after): remembered for the
              // release in cleanup, which still needs the registry's proof.
              if (failure?.neverStarted === true) s.neverStarted = true;
              throw failure;
            },
          );
        s.handle = await Promise.race([
          s.opening,
          s.halt.promise.then(() => {
            throw error("session_conflict");
          }),
        ]);
        authorize(e, d);
        checkLease(s);
        s.wire = interactive?.sessionWire(s.interactiveRun, s.handle);
        providerConfig.assertCapabilities(
          s.handle.capabilities,
          {
            origin: "new-owned",
            accessMode: "read-only",
          },
          s.wire,
          config,
        );
        const ready = s.handle.readTurn();
        if (ready.status !== "ready") throw error("capability_unavailable");
        s.threadId = id(ready.threadId);
        const created = db(() =>
          ledger.createSession(d.scope, {
            ...providerConfig.sessionIdentity(config, s.wire),
            providerSessionId: s.threadId,
            contractVersion: config.contractVersion,
            creationReceiptId: id(idFactory()),
            origin: "new-owned",
            accessMode: "read-only",
          }),
        );
        s.proof = {
          sessionId: created.id,
          generation: created.generation,
          ownershipEpoch: created.ownershipEpoch,
        };
        db(() =>
          ledger.confirmContract(d.scope, s.proof, {
            contractVersion: config.contractVersion,
            receiptId: id(idFactory()),
          }),
        );
      }
      authorize(e, d);
      providerConfig.assertCapabilities(
        s.handle.capabilities,
        {
          origin: "new-owned",
          accessMode: "read-only",
        },
        s.wire,
        config,
      );
      if (e.approvalId === independentLoginRenewal) {
        await interactive.verifyTurnSelection(s.interactiveRun, s.handle);
        authorize(e,d);
        checkLease(s);
      }
      const observed = s.handle.readTurn();
      if (
        observed.threadId !== s.threadId ||
        !["ready", "completed", "failed", "interrupted"].includes(
          observed.status,
        )
      )
        throw error("session_conflict");
      db(() =>
        admin.bindSession({ dispatchId, launchId: s.launchId, ...s.proof }),
      );
      const { turn } = db(() =>
        ledger.prepareTurn(d.scope, s.proof, {
          taskId: d.taskId,
          messageId: d.messageId,
          references: d.references,
        }),
      );
      const items = providerConfig.buildInput(turn.input, config);
      ctx = {
        d,
        turnId: turn.id,
        submissionId: id(idFactory()),
        permitted: false,
        terminal: false,
      };
      s.context = ctx;
      ctx.unsubscribe = s.handle.subscribe((state) => reducer(s, ctx, state));
      if (typeof ctx.unsubscribe !== "function")
        throw error("controller_callback_failed");
      authorize(e, d);
      ctx.permissionAttempted = true;
      const permitted = db(() =>
        ledger.markSubmitting(d.scope, s.proof, {
          turnId: turn.id,
          submissionId: ctx.submissionId,
        }),
      );
      if (!permitted.shouldSubmit) return;
      ctx.permitted = true;
      // Permission is durable; a later refusal never grants a second submission.
      authorize(e, d);
      await Promise.race([
        Promise.resolve().then(() => {
          authorize(e, d);
          checkLease(s);
          ctx.invoked = true;
          return s.handle.submit(items);
        }),
        s.halt.promise,
      ]);
      if (!s.fenced && !ctx.terminal) uncertain(s);
    } catch (e) {
      const fallback = e?.code === "AUTH_THREAD_CONFLICT" ? "session_conflict" :
        s?.handle ? "provider_unavailable" : "store_unavailable";
      // Only the typed refusal from a never-started open proves the version
      // check blocked submission. A failure after permission remains unknown.
      const refusedVersion = s?.neverStarted && !s.handle &&
        e?.code === "unsupported_version" && e.outcome === "not_submitted";
      const code = chargedCodexOpenFailure(e) ?? (s?.openingDeadlineReached
        ? "auth_grant_deadline"
        : refusedVersion ? "unsupported_version"
          : safe(e, fallback, ctx?.permitted ? "outcome_unknown" : "not_submitted").code);
      try {
        admin.blockDispatch({ dispatchId, code });
      } catch {}
      if (ctx?.permitted || ctx?.permissionAttempted) uncertain(s, code);
      else if (s) await cleanup(s);
    } finally {
      ctx?.unsubscribe?.();
    }
  };
  const stop = async (input, retain = false) => {
    shape(input, ["enrollmentId", "reason"]);
    id(input.enrollmentId);
    if (!["disabled", "revoked", "shutdown"].includes(input.reason))
      throw error("invalid_arguments");
    const s = sessions.get(input.enrollmentId);
    let persistenceError;
    try {
      if (!retain) db(() => admin.disableEnrollment(input));
    } catch (e) {
      if (!s && !touched.has(input.enrollmentId))
        throw safe(
          e,
          "store_unavailable",
          e.code === "store_unavailable" ? "outcome_unknown" : "not_submitted",
        );
      persistenceError = error("store_unavailable", "outcome_unknown");
    }
    touched.add(input.enrollmentId);
    if (!retain) locallyDisabled.add(input.enrollmentId);
    if (!s) {
      if (persistenceError) throw persistenceError;
      const prior = enrollment(input.enrollmentId).launch;
      if (prior) {
        db(() =>
          admin.markOrphan({
            launchId: prior.launchId,
            code: "close_unconfirmed",
          }),
        );
        return { state: "orphaned", code: "close_unconfirmed" };
      }
      return { state: "stopped" };
    }
    s.persistenceBlocked = !!persistenceError;
    fence(s);
    if (s.context?.permitted && !s.context.terminal)
      uncertain(
        s,
        persistenceError ? "store_unavailable" : "provider_unavailable",
      );
    const result = await cleanup(s);
    if (persistenceError) throw persistenceError;
    return result;
  };
  const queueAdmission = (enrollmentId, a) => {
    touched.add(enrollmentId);
    if (!a.duplicate) {
      const job = (queues.get(enrollmentId) ?? Promise.resolve()).then(() =>
        run(a.dispatchId),
      );
      const settled = job.catch(() => {});
      queues.set(enrollmentId, settled);
      running.set(a.dispatchId, settled);
      void settled.then(() => {
        running.delete(a.dispatchId);
        if (queues.get(enrollmentId) === settled) queues.delete(enrollmentId);
      });
    }
    return {
      dispatchId: a.dispatchId,
      messageId: a.messageId,
      taskId: a.taskId,
      state: a.duplicate ? "duplicate" : "admitted",
    };
  };
  const controller = Object.freeze({
    async enroll(input) {
      shape(input, [
        "scope",
        "approvalId",
        "authorizationVersion",
        "workspacePath",
        "providerProfileId",
        "origin",
        "accessMode",
        "audience",
      ]);
      if (
        input.origin !== "new-owned" ||
        input.accessMode !== "read-only" ||
        input.audience !== "new"
      )
        throw error("capability_unavailable");
      authorize(input);
      const { origin, accessMode, audience, ...request } = input;
      const result = db(() => admin.enroll(request));
      touched.add(result.enrollmentId);
      if (locallyDisabled.has(result.enrollmentId))
        throw error("enrollment_disabled");
      return {
        enrollmentId: result.enrollmentId,
        conversationId: result.conversationId,
        state: "enabled",
      };
    },
    async dispatch(input) {
      shape(input, [
        "enrollmentId",
        "authorizationVersion",
        "sourceKey",
        "actorId",
        "body",
        "references",
        "target",
        "sendTarget",
      ]);
      const e = enrollment(input.enrollmentId);
      authorize(e, input);
      const a = db(() => admin.admit(input));
      return queueAdmission(e.enrollmentId, a);
    },
    status(input) {
      shape(input, ["dispatchId"]);
      return status(input);
    },
    async wait(input) {
      shape(input, ["dispatchId"]);
      await running.get(id(input.dispatchId));
      return status(input);
    },
    async reconcile(input) {
      shape(input, ["dispatchId"]);
      const d = db(() => admin.getDispatch(input));
      const s = sessions.get(d.enrollmentId);
      if (s && !s.handle && s.openDispatchId === d.dispatchId && !s.fenced) {
        uncertain(s);
        db(() =>
          admin.blockDispatch({
            dispatchId: d.dispatchId,
            code: "provider_unavailable",
          }),
        );
      } else if (s?.context?.d.dispatchId === d.dispatchId && !s.fenced) {
        try {
          const observed = s.handle.readTurn();
          const prior = ledger.turn(d.scope, s.proof, s.context.turnId);
          if (
            observed.status === "running" &&
            prior.providerTurnId &&
            observed.threadId === s.threadId &&
            observed.turnId === prior.providerTurnId
          ) {
            // A correlated progress snapshot preserves the durable acceptance.
          } else if (
            prior.providerTurnId &&
            ["completed", "failed", "interrupted", "accepted"].includes(
              observed.status,
            )
          )
            reducer(s, s.context, observed);
          else uncertain(s);
        } catch {
          uncertain(s);
        }
      } else if (d.session && d.turnId) {
        try {
          ledger.markUncertain(d.scope, d.session, {
            turnId: d.turnId,
            reason: "restart_unreconciled",
          });
        } catch {}
      }
      return status(input);
    },
    // A stop that retains keeps the enrollment for a later composition of the
    // same conversation; only the session is stopped.
    stop(input, retain = false) {
      return stop(input, retain === true);
    },
    close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        // Start all fences/cleanup attempts before waiting for any one process.
        const results = await Promise.allSettled(
          [...touched].map((enrollmentId) =>
            stop(
              { enrollmentId, reason: "shutdown" },
              retainGenericEnrollments,
            ),
          ),
        );
        await Promise.all([...queues.values()]);
        if (results.some((r) => r.status === "rejected"))
          throw error("store_unavailable", "outcome_unknown");
        return {
          state: results.some((r) => r.value.state === "orphaned")
            ? "orphaned"
            : "stopped",
        };
      })().catch((e) => {
        // A storage outage must not permanently cache an incomplete close.
        closing = undefined;
        throw safe(e, "store_unavailable", "outcome_unknown");
      });
      return closing;
    },
  });
  const current = (check, record) => {
    const active = () => {
      if (
        closed ||
        (record?.enrollment &&
          locallyDisabled.has(record.enrollment.enrollmentId))
      )
        throw error("enrollment_disabled");
    };
    active();
    if (typeof check !== "function") throw error("activation_unconfirmed");
    let result;
    try {
      result = check();
    } catch (e) {
      throw safe(e, "activation_unconfirmed");
    }
    if (result !== undefined) {
      consumeNativeRejection(result);
      throw error("activation_unconfirmed");
    }
    active();
  };
  const associated = (association, state) => {
    const record = pilotAssociations.get(association);
    if (!record || record.state !== state)
      throw error("activation_unconfirmed");
    return record;
  };
  const authorizePilot = (record, input) => {
    current(record.check, record);
    const e = record.enrollment
      ? Object.freeze({
          ...record.request,
          enrollmentId: record.enrollment.enrollmentId,
        })
      : record.request;
    authorize(e, input, true);
    current(record.check, record);
  };
  const pilotPort = {
    inspect(input, check) {
      if (!inspectFresh || !enrollFresh || !admitPilot)
        throw error("capability_unavailable");
      if (pilotRecords.size >= 64) throw error("activation_unconfirmed");
      const request = capturePilotData(input);
      current(check);
      const observed = db(() => inspectFresh(request));
      const record = {
        request,
        check,
        state: "observed",
        enrollment: null,
        sources: new Map(),
        outboundSources: new Map(),
      };
      pilotRecords.add(record);
      pilotAssociations.set(observed.association, record);
      try {
        current(check, record);
      } catch (e) {
        record.state = "failed";
        throw e;
      }
      return observed;
    },
    enrollFresh(association) {
      const record = associated(association, "observed");
      record.state = "enrolling";
      try {
        const result = db(() =>
          enrollFresh(association, () => authorizePilot(record)),
        );
        record.enrollment = Object.freeze({ ...result });
        record.state = "enrolled";
        touched.add(result.enrollmentId);
        return {
          enrollmentId: result.enrollmentId,
          conversationId: result.conversationId,
          state: "enabled",
        };
      } catch (e) {
        record.state = "failed";
        throw safe(e);
      }
    },
    dispatchPilot(association, input, postCommit) {
      const record = associated(association, "enrolled"),
        captured = capturePilotData(input);
      const sourceKey = id(captured.sourceKey),
        old = record.sources.get(sourceKey);
      if (old && !isDeepStrictEqual(old, captured))
        throw error("admission_conflict");
      if (!old) {
        if (record.sources.size >= 2) throw error("dispatch_budget");
        record.sources.set(sourceKey, captured);
      }
      const original = !old && outbound ? { record, sourceKey } : null;
      if (original) record.outboundSources.set(sourceKey, original);
      try {
        const result = db(() =>
          admitPilot(captured, association, () =>
            authorizePilot(record, captured),
          ),
        );
        if (original && !result.duplicate && typeof postCommit === "function")
          commitNotices.set(result.dispatchId, { record, post: postCommit });
        const receipt = queueAdmission(record.enrollment.enrollmentId, result);
        if (original && !result.duplicate)
          original.admission = Object.freeze({ ...receipt });
        return receipt;
      } finally {
        // A lost admission response cannot be rebranded by a later duplicate.
        if (original) original.finished = true;
      }
    },
    lookupPilotDispatch(association, sourceKey) {
      const record = associated(association, "enrolled"),
        captured = record.sources.get(id(sourceKey));
      if (!captured) throw error("activation_unconfirmed");
      if (!lookupPilotDispatch) throw error("capability_unavailable");
      current(record.check, record);
      return db(() =>
        lookupPilotDispatch({ sourceKey }, association, () =>
          authorizePilot(record, captured),
        ),
      );
    },
  };
  for (const method of Object.values(pilotPort)) Object.freeze(method);
  if (!retainGenericEnrollments)
    pilotControllers.set(controller, Object.freeze(pilotPort));
  if (outbound) {
    const outboundSources = new WeakMap();
    function outboundRow(original, outboxId) {
      const { admission, record, sourceKey } = original;
      const row = db(() =>
        Reflect.apply(readCanonicalOutbound, outbound, [{ outboxId }]),
      );
      const target = row.target;
      const request = record.request;
      if (
        row.outboxId !== outboxId ||
        row.dispatchId !== admission.dispatchId ||
        row.sourceMessageId !== admission.messageId ||
        row.taskId !== admission.taskId ||
        row.enrollmentId !== record.enrollment.enrollmentId ||
        !target ||
        target.sourceKey !== sourceKey ||
        target.conversationId !== record.enrollment.conversationId ||
        target.actorId !== request.actorId ||
        target.authorizationVersion !== request.authorizationVersion ||
        [request.scope, request.target, request.sendTarget].some((part) =>
          Object.entries(part).some(([key, value]) => target[key] !== value),
        )
      )
        throw error("target_denied");
      return row;
    }
    function readOriginalOutbound(original) {
      const { state, outboxId } = status({
        dispatchId: original.admission.dispatchId,
      });
      return state === "completed" && outboxId
        ? outboundRow(original, outboxId)
        : null;
    }
    outboundControllers.set(
      controller,
      Object.freeze({
        claim(association, sourceKey) {
          const record = associated(association, "enrolled");
          const original = record.outboundSources.get(sourceKey);
          if (!original || original.claiming)
            throw error("activation_unconfirmed");
          if (!original.admission)
            throw error(
              "activation_unconfirmed",
              original.finished ? "outcome_unknown" : "not_submitted",
            );
          original.claiming = true;
          try {
            current(record.check, record);
            if (!original.token) {
              original.token = Object.freeze(Object.create(null));
              outboundSources.set(original.token, original);
            }
            return original.token;
          } finally {
            original.claiming = false;
          }
        },
        kernel(source) {
          const original = outboundSources.get(source);
          if (
            !original ||
            original.claiming ||
            original.kernelClaiming ||
            original.kernelRunning
          )
            throw error("activation_unconfirmed");
          const check = () => current(original.record.check, original.record);
          original.kernelClaiming = true;
          try {
            check();
            original.kernel ??= createCanonicalOutboundKernel({
              original,
              check,
              read: () => readOriginalOutbound(original),
              readPinned: (id) => outboundRow(original, id),
              begin: (args) =>
                outboundWrite(beginCanonicalOutbound, outbound, args),
              complete: (args) =>
                outboundWrite(completeCanonicalOutbound, outbound, args),
              uncertain: (args) =>
                outboundWrite(markCanonicalOutboundUncertain, outbound, args),
            });
            return original.kernel;
          } finally {
            original.kernelClaiming = false;
          }
        },
        read(source) {
          const original = outboundSources.get(source);
          if (!original) throw error("activation_unconfirmed");
          const { admission, sourceKey } = original;
          const row = readOriginalOutbound(original);
          return Object.freeze({
            sourceKey,
            admission,
            outbox: row && capturePilotData(row),
          });
        },
      }),
    );
  }
  return controller;
}

// Called only with the controller's actual captured class intrinsics.
function outboundWrite(method, receiver, args) {
  try {
    return Reflect.apply(method, receiver, [args]);
  } catch (e) {
    const code =
      e && typeof e === "object" && !types.isProxy(e)
        ? Object.getOwnPropertyDescriptor(e, "code")?.value
        : null;
    if (
      [
        "delivery_blocked",
        "capacity_exhausted",
        "target_conflict",
        "attempt_conflict",
        "receipt_conflict",
        "owner_conflict",
        "attempt_unknown",
      ].includes(code)
    )
      throw error(code, "outcome_unknown");
    throw error("store_unavailable", "outcome_unknown");
  }
}

const outboundBindingKeys = [
  "bootId",
  "attachmentId",
  "activationId",
  "claimId",
];
const outboundAttemptKeys = ["outboxId", "attemptId", "targetDigest"];
const sameOutboundFields = (left, right, keys) =>
  keys.every((key) => left[key] === right[key]);
const outboundMutation = (action) =>
  ["begin", "uncertain", "complete"].includes(action);

function createCanonicalOutboundKernel({
  original,
  check,
  read,
  readPinned,
  begin,
  complete,
  uncertain,
}) {
  let binding, prepared, attempt, receipt;
  const operations = new Map();
  const counts = Object.create(null);
  const require = (condition, code = "outbound_conflict") => {
    if (!condition) throw error(code);
  };

  function preparedView() {
    check();
    const row = read();
    check();
    if (!row) return { state: "not_ready" };
    const { state, outboxId, target, targetDigest, result, blockedCode } = row;
    if (state !== "pending" || blockedCode) {
      const status = ["sent", "uncertain"].includes(state)
        ? state
        : blockedCode
          ? "blocked"
          : "already_attempted";
      return { state: "terminal", status, outboxId };
    }
    if (prepared)
      require(sameOutboundFields(prepared, row, ["outboxId", "targetDigest"]));
    prepared = { outboxId, targetDigest };
    return {
      state: "prepared",
      outboxId,
      targetDigest,
      target,
      text: result.text,
    };
  }

  function acquireAttempt(input, mutate) {
    check();
    const initial = read();
    check();
    const row = readPinned(prepared.outboxId);
    require(
      initial &&
        sameOutboundFields(row, initial, ["outboxId", "targetDigest"]) &&
        row.state === "pending" &&
        !row.blockedCode &&
        sameOutboundFields(row, prepared, ["outboxId", "targetDigest"]),
    );

    const fact = mutate(begin, {
      outboxId: input.outboxId,
      targetDigest: input.targetDigest,
      attemptId: input.attemptId,
      approvalId: row.target.approvalId,
      approvalRevision: row.target.approvalRevision,
    });
    // The SQLite call returned. Retirement across it still defeats publication.
    check();
    require(fact.attemptId === input.attemptId);
    return fact.shouldSend;
  }

  function metadata(frame, mutate) {
    const input = frame.input;
    const row = readPinned(prepared.outboxId);
    require(
      sameOutboundFields(row, prepared, ["outboxId", "targetDigest"]) &&
        (row.attemptId === attempt.attemptId ||
          (frame.action === "lookup" && row.state === "pending")),
    );

    if (frame.action === "lookup") {
      if (row.state === "sent")
        require(receipt &&
          isDeepStrictEqual(row.receipt, receipt), "receipt_conflict");
      const fact = operations.get(input.operationNonce);
      const operation =
        fact && outboundMutation(fact.action)
          ? {
              nonce: input.operationNonce,
              payloadDigest: fact.payloadDigest,
              state: fact.result?.code === "INVALID_RESPONSE" ? "receipt_conflict" : fact.state,
            }
          : null;
      return {
        outboxId: row.outboxId,
        attemptId: row.attemptId,
        targetDigest: row.targetDigest,
        state: row.state,
        receipt: row.receipt,
        operation,
      };
    }

    if (frame.action === "complete") {
      require(input.receiptId === attempt.receiptId, "receipt_conflict");
      const candidate = {
        attemptId: input.attemptId,
        targetDigest: input.targetDigest,
        receiptId: input.receiptId,
        externalMessageId: input.externalMessageId,
      };
      require(!receipt ||
        isDeepStrictEqual(receipt, candidate), "receipt_conflict");
      if (row.state === "sent")
        require(isDeepStrictEqual(row.receipt, candidate), "receipt_conflict");
      receipt ??= Object.freeze(candidate);
      const disposition=mutate(complete, receipt);
      if (disposition?.receiptConflict) return {state:"uncertain",...attemptFields(input),code:"INVALID_RESPONSE"};
      return { state: "sent", outboxId: row.outboxId, ...receipt };
    }

    const updated = mutate(uncertain, {
      attemptId: input.attemptId,
      code: input.code,
    });
    if (updated.state === "sent") {
      require(receipt &&
        isDeepStrictEqual(updated.receipt, receipt), "receipt_conflict");
      return { state: "sent", outboxId: row.outboxId, ...receipt };
    }
    require(updated.state === "uncertain");
    return { state: "uncertain", ...attemptFields(input) };
  }

  function attemptFields(input) {
    return {
      outboxId: input.outboxId,
      attemptId: input.attemptId,
      targetDigest: input.targetDigest,
    };
  }

  return Object.freeze({
    handle(raw) {
      require(!original.kernelRunning && !original.kernelClaiming);
      // This digest also validates the fixed own-data request. Snapshot it
      // before invoking the original guard, which can synchronously reenter.
      const payloadDigest = outboundOperationDigest(raw);
      const frame = { ...raw, input: { ...raw.input } };
      const { action, nonce, input } = frame;
      require(frame.activationId === original.record.request.activationId);
      if (binding)
        require(sameOutboundFields(binding, frame, outboundBindingKeys));
      else require(action === "prepare");
      if (action === "prepare")
        require(
          input.sourceKey === original.sourceKey &&
            input.dispatchId === original.admission.dispatchId,
        );
      if (action === "begin")
        require(
          prepared &&
            sameOutboundFields(prepared, input, ["outboxId", "targetDigest"]),
        );
      if (action !== "prepare" && action !== "begin")
        require(
          attempt && sameOutboundFields(attempt, input, outboundAttemptKeys),
        );

      const previous = operations.get(nonce);
      if (previous) {
        require(previous.payloadDigest === payloadDigest);
        if (previous.state === "unknown")
          throw error("store_unavailable", "outcome_unknown");
        if (action === "begin" && previous.beginResponded)
          return Object.freeze({
            state: "already_begun",
            ...attemptFields(input),
          });
        // Complete is idempotent only for its exact original metadata.
        if (action === "complete" && previous.result) return previous.result;
        throw error("outbound_conflict");
      }
      if (action === "begin") require(!attempt);
      const allowance =
        action === "lookup" && input.operationNonce !== null
          ? "reconcile"
          : action;
      const count = counts[allowance] ?? 0;
      require(count < OUTBOUND_LIMITS.repeatsPerAction, "capacity_exhausted");
      binding ??= frame;
      counts[allowance] = count + 1;
      const fact = { action, payloadDigest, state: "unknown" };
      operations.set(nonce, fact);
      if (action === "begin") attempt = Object.freeze(input);

      let writeUnconfirmed = false;
      const mutate = (write, args) => {
        writeUnconfirmed = true;
        const result = write(args);
        writeUnconfirmed = false;
        return result;
      };
      original.kernelRunning = true;
      try {
        let result;
        if (action === "prepare") result = preparedView();
        else if (action === "begin") {
          const granted = acquireAttempt(input, mutate);
          result = granted
            ? { state: "sending", ...attemptFields(input), grant: "send_once" }
            : { state: "already_begun", ...attemptFields(input) };
        } else result = metadata(frame, mutate);
        const response = capturePilotData(result);
        if (action === "begin") fact.beginResponded = true;
        if (action === "complete") fact.result = response;
        return response;
      } finally {
        if (!writeUnconfirmed) fact.state = "completed";
        original.kernelRunning = false;
      }
    },
  });
}
