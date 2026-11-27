// Private service construction only: dependencies are never accepted from IPC.
import { types, isDeepStrictEqual } from "node:util";
import { bindContextServiceScope } from "./context-service.mjs";
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import {
  createManagedConversationExecutor,
  claimManagedPilotController,
  claimManagedPilotOutboundSource,
  claimManagedPilotOutboundKernel,
} from "./managed-conversation-executor.mjs";
import { createManagedProcessRegistry } from "./managed-process-registry.mjs";
import { createManagedProviderConfig } from "./managed-provider-config.mjs";
import { buildCodexInput, openCodexSession } from "./codex-managed.mjs";
import { createWorkerCodexInteractiveSession } from "./codex-interactive-auth.mjs";
import { independentLoginRenewal, isOwnerChannel } from "./managed-owner-pilot-contract.mjs";
import { pilotShape } from "./managed-pilot-profile.mjs";
import { CODEX_RESTRICTED_170_LAUNCH } from "./codex-restricted-app-server-profile.mjs";
import { assertManagedInteractiveAccountSelection, managedInteractiveAuthDeadline } from "./managed-interactive-auth-source.mjs";
import {
  nextSelectionStage,
  interactiveAuthFrame,
  INTERACTIVE_AUTH_CHANNEL,
} from "./managed-interactive-auth-protocol.mjs";
import {
  OUTBOUND_LIMITS,
  validateOutboundRequest,
} from "./managed-outbound-protocol.mjs";
const interactiveProviders = new WeakMap(),
  interactiveRuns = new WeakMap();
export function claimContextInteractiveProvider(provider) {
  const p = interactiveProviders.get(provider);
  if (!p) throw controlError("policy_unavailable");
  return p;
}
export function claimContextInteractiveRun(input) {
  if (!pilotShape(input, ["run"])) throw controlError("policy_unavailable");
  const r = interactiveRuns.get(input.run);
  if (!r) throw controlError("policy_unavailable");
  r.assertCurrent();
  return r.view;
}
import {
  validateControl,
  controlError,
  AUTHORITY_CHANNEL,
  validateAuthorityFrame,
  validateManagedRouteFrame,
  MANAGED_OUTBOUND_READY_CHANNEL,
} from "./context-protocol.mjs";
export function createContextControl({
  store,
  service,
  managedOptions = {},
  authorityBoot,
  scopeGrantBinding = bindContextServiceScope,
  interactivePost,
  outboundReadyPost,
}) {
  const attachments = new Map(),
    stops = new Set(),
    routeActivations = new Map();
  const interactiveEnabled =
    authorityBoot &&
    typeof interactivePost === "function" &&
    Object.keys(managedOptions).length === 0;
  const interactiveConfigs = new WeakMap();
  const authDefer = () => {
    let resolve, reject;
    const promise = new Promise((a, b) => {
      resolve = a;
      reject = b;
    });
    Object.defineProperty(promise, "constructor", {
      value: Object.freeze({ [Symbol.species]: Promise }),
    });
    Reflect.apply(Promise.prototype.then, promise, [() => {}, () => {}]);
    return { promise, resolve, reject };
  };
  function authCurrent(a) {
    if (
      closed ||
      a.retired ||
      a.admitting ||
      attachments.get(a.auth?.declaration.attachmentId) !== a ||
      !a.auth ||
      a.auth.fenced
    )
      throw controlError("policy_unavailable");
  }
  function stopAuthRun(r) {
    if (r.closed) return;
    r.closed = true;
    r.scopeWait?.decision.reject(controlError("policy_unavailable"));
    for (const w of r.waits.values())
      w.decision.reject(controlError("policy_unavailable"));
    try {
      r.postRevoke?.();
    } catch {}
    r.control?.cancel();
  }
  function fenceAuth(a) {
    if (!a.auth || a.auth.fenced) return;
    a.auth.fenced = true;
    if (a.auth.run) stopAuthRun(a.auth.run);
  }
  const interactiveProvider = Object.freeze({});
  if (interactiveEnabled)
    interactiveProviders.set(
      interactiveProvider,
      Object.freeze({
        resolve(request) {
          const a = bound(request);
          authCurrent(a);
          const p = a.auth.profile;
          if (
            request.providerProfileId !== p.profileId ||
            request.workspacePath !== a.binding.workspaceRealpath
          )
            throw controlError("policy_unavailable");
          const config = Object.freeze({
            mode: "interactive",
            executable: p.executableIdentity.realpath,
            cwd: a.binding.workspaceRealpath,
            model: p.modelId,
            contract: p.contract,
            contractVersion: p.contractVersion,
          });
          interactiveConfigs.set(config, a);
          return config;
        },
        prepare(config, options) {
          const a = interactiveConfigs.get(config);
          if (!a) throw controlError("policy_unavailable");
          authCurrent(a);
          if (a.auth.run) throw controlError("policy_unavailable");
          const r = {
            closed: false,
            waits: new Map(),
            runId: options.runId,
            approvalId: a.binding.approvalId,
            profile: a.auth.profile,
            reserveLogin: options.reserveLogin,
            workspaceRealpath: config.cwd,
            processRegistry: options.processRegistry,
            contextMcp: Object.freeze({ ...options.contextMcp }),
            grantDeadline: options.grantDeadline,
            authDeadline: managedInteractiveAuthDeadline(a.auth.profile, options.grantDeadline),
            clock: Object.freeze({
              now: options.clock,
              setTimeout,
              clearTimeout,
            }),
            startupInputs: a.auth.declaration.startupInputs,
            excludedThreadHash: a.auth.declaration.excludedThreadHash,
            accountWitness:
              a.auth.profile.authMethodId ===
              CODEX_RESTRICTED_170_LAUNCH.authMethodId
                ? a.auth.declaration.accountPredicate
                : undefined,
          };
          a.auth.run = r;
          const cap = Object.freeze({});
          r.cap = cap;
          r.assertCurrent = () => {
            authCurrent(a);
            if (
              r.closed ||
              !sameScope(grants.get(r.contextMcp.token) ?? {}, a.binding.scope)
            )
              throw controlError("policy_unavailable");
          };
          r.cancel = () => stopAuthRun(r);
          r.parentFailure = () => r.parentStopReason;
          r.postRevoke = () =>
            interactivePost(
              {
                channel: INTERACTIVE_AUTH_CHANNEL,
                version: 1,
                bootId: authorityBoot,
                attachmentId: a.auth.declaration.attachmentId,
                sourceId: a.auth.declaration.sourceId,
                nonce: randomUUID(),
                action: "revoke",
              },
              () => {
                if (attachments.get(a.auth.declaration.attachmentId) !== a)
                  throw controlError("policy_unavailable");
              },
            );
          r.onChallenge = (challenge) => {
            r.assertCurrent();
            if (r.waits.size) throw controlError("policy_unavailable");
            const nonce = randomUUID(),
              w = {
                decision: authDefer(),
                original: authDefer(),
                loginId: challenge.loginId,
              };
            r.waits.set(nonce, w);
            const frame = interactiveAuthFrame({
              channel: INTERACTIVE_AUTH_CHANNEL,
              version: 1,
              bootId: authorityBoot,
              attachmentId: a.auth.declaration.attachmentId,
              sourceId: a.auth.declaration.sourceId,
              nonce,
              action: "challenge",
              runId: options.runId,
              grantDeadline: r.grantDeadline,
              ...challenge,
            });
            r.assertCurrent();
            if (interactivePost(frame, r.assertCurrent) !== undefined)
              throw controlError("policy_unavailable");
            r.assertCurrent();
          };
          r.checkAccount = (value) => {
            assertManagedInteractiveAccountSelection({
              predicate: a.auth.declaration.accountPredicate,
              account: value,
            });
            r.assertCurrent();
          };
          r.bindSession = (handle, wire) => {
            r.assertCurrent();
            if (r.handle || (r.accountWitness !== undefined && !wire))
              throw controlError("policy_unavailable");
            r.handle = handle;
            r.wire = wire;
          };
          if (a.binding.approvalId === independentLoginRenewal) {
            r.verifySelection = async stage => {
              r.assertCurrent();
              if (r.scopeWait || stage !== nextSelectionStage(r.scopeStage))
                throw controlError("policy_unavailable");
              const nonce = randomUUID(), decision = authDefer();
              r.scopeWait = {nonce,stage,decision};
              const frame = interactiveAuthFrame({
                channel:INTERACTIVE_AUTH_CHANNEL,version:1,bootId:authorityBoot,
                attachmentId:a.auth.declaration.attachmentId,sourceId:a.auth.declaration.sourceId,nonce,
                action:"scopeCheck",runId:r.runId,grantDeadline:r.grantDeadline,stage,
              });
              if (interactivePost(frame,r.assertCurrent) !== undefined) throw controlError("policy_unavailable");
              await decision.promise;
              r.assertCurrent();
              r.scopeWait = undefined;
              r.scopeStage = stage;
            };
          }
          r.beforeThread = async () => {
            r.assertCurrent();
            if (r.waits.size !== 1) throw controlError("policy_unavailable");
            await [...r.waits.values()][0].decision.promise;
            r.assertCurrent();
            await r.verifySelection?.("beforeThread");
            r.assertCurrent();
          };
          r.retain = (source) => {
            r.physicalCompletion = source;
          };
          r.view = Object.freeze(
            Object.fromEntries(
              [
                "profile",
                "approvalId",
                "workspaceRealpath",
                "processRegistry",
                "contextMcp",
                "grantDeadline",
                "authDeadline",
                "clock",
                "startupInputs",
                "accountWitness",
                "excludedThreadHash",
                "reserveLogin",
                "assertCurrent",
                "cancel",
                "onChallenge",
                "checkAccount",
                "beforeThread",
                "verifySelection",
                "parentFailure",
                "bindSession",
                "retain",
              ].map((k) => [k, r[k]]),
            ),
          );
          interactiveRuns.set(cap, r);
          r.control = createWorkerCodexInteractiveSession({ run: cap });
          return cap;
        },
        open(cap) {
          const r = interactiveRuns.get(cap);
          if (!r) throw controlError("policy_unavailable");
          return r.control.open();
        },
        async verifyTurnSelection(cap, handle) {
          const r = interactiveRuns.get(cap);
          if (!r || r.handle !== handle || !r.verifySelection) throw controlError("policy_unavailable");
          const stage = nextSelectionStage(r.scopeStage);
          if (stage !== "beforeFirstTurn" && stage !== "beforeSecondTurn") throw controlError("policy_unavailable");
          await r.verifySelection(stage);
          r.assertCurrent();
        },
        sessionWire(cap, handle) {
          const r = interactiveRuns.get(cap);
          if (!r || !handle || r.handle !== handle)
            throw controlError("policy_unavailable");
          r.assertCurrent();
          return r.wire;
        },
        stop(cap) {
          const r = interactiveRuns.get(cap);
          if (!r) throw controlError("policy_unavailable");
          stopAuthRun(r);
          return r.control.close();
        },
      }),
    );
  const sameScope = (a, b) =>
    a.projectId === b.projectId &&
    a.channelId === b.channelId &&
    a.agentId === b.agentId;
  const basePolicy = managedOptions.policy ?? {
    check() {
      throw controlError("policy_unavailable");
    },
  };
  function bound(input) {
    const a = [...attachments.values()].find(
      (a) =>
        !a.retired &&
        !a.admitting &&
        sameScope(a.binding.scope, input.scope) &&
        a.binding.approvalId === input.approvalId &&
        a.binding.authorizationVersion === input.authorizationVersion,
    );
    if (!a || closed) throw controlError("authorization_revoked");
    const b = a.binding;
    if (
      input.actorId !== undefined &&
      (input.actorId !== b.actorId ||
        input.target?.ownerId !== b.endpoint.ownerId ||
        input.target?.endpointId !== b.endpoint.endpointId)
    )
      throw controlError("target_denied");
    return a;
  }
  const gate = {
    check(input) {
      const a = bound(input);
      const result = a.auth ? authCurrent(a) : basePolicy.check(input);
      if (a.retired || closed) throw controlError("authorization_revoked");
      return result;
    },
  };
  const grants = new Map(),
    enrollments = new Map(),
    pendingEnrollments = new Set();
  // Controller mapping is only for managed-session token revocation. The
  // exact service producer owns ALL ordinary/raw/preexisting grant records.
  function issueGrant(scope, options, managed = false) {
    const attachment = authorityBoot
      ? [...attachments.values()].find((a) => sameScope(a.binding.scope, scope))
      : null;
    if (
      (managed && authorityBoot && !attachment) ||
      (attachment && (attachment.retired || attachment.admitting || closed))
    )
      throw controlError("authorization_revoked");
    const token = service.grant(scope, options);
    if (managed) grants.set(token, Object.freeze({ ...scope }));
    if (attachment && (attachment.retired || attachment.admitting || closed)) {
      service.revoke(token);
      grants.delete(token);
      throw controlError("authorization_revoked");
    }
    return token;
  }
  const contextService = {
    endpoint: service.endpoint,
    grant(scope, options) {
      return issueGrant(scope, options, true);
    },
    revoke(token) {
      service.revoke(token);
      grants.delete(token);
    },
  };
  function bindGrantProducer(entry) {
    const lease = scopeGrantBinding({ service, scope: entry.binding.scope });
    const own = (v, keys) =>
      v &&
      !types.isProxy(v) &&
      Object.getPrototypeOf(v) === Object.prototype &&
      Reflect.ownKeys(v).length === keys.length &&
      keys.every((k) => {
        const d = Object.getOwnPropertyDescriptor(v, k);
        return d && Object.hasOwn(d, "value") && d.enumerable;
      });
    if (
      !own(lease, ["inventory", "fence"]) ||
      typeof lease.fence !== "function"
    )
      throw controlError();
    entry.fenceGrants = lease.fence;
    const list = lease.inventory;
    if (
      !Array.isArray(list) ||
      types.isProxy(list) ||
      Object.getPrototypeOf(list) !== Array.prototype ||
      list.length > 512 ||
      Reflect.ownKeys(list).length !== list.length + 1
    )
      throw controlError();
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const d = Object.getOwnPropertyDescriptor(list, String(i));
      if (!d || !Object.hasOwn(d, "value") || !d.enumerable)
        throw controlError();
      const g = d.value;
      if (
        !own(g, ["token", "scope"]) ||
        typeof g.token !== "string" ||
        !g.token ||
        g.token.length > 512 ||
        seen.has(g.token)
      )
        throw controlError();
      seen.add(g.token);
      const s = g.scope;
      if (
        !s ||
        types.isProxy(s) ||
        Object.getPrototypeOf(s) !== Object.prototype ||
        Reflect.ownKeys(s).some(
          (k) =>
            !["projectId", "channelId", "agentId", "canReadPeers"].includes(
              k,
            ) || !Object.hasOwn(Object.getOwnPropertyDescriptor(s, k), "value"),
        ) ||
        !["projectId", "channelId", "agentId"].every((k) =>
          Object.hasOwn(s, k),
        ) ||
        (Object.hasOwn(s, "canReadPeers") &&
          typeof s.canReadPeers !== "boolean") ||
        !sameScope(s, entry.binding.scope)
      )
        throw controlError();
    }
  }
  function fenceGrants(entry) {
    if (!entry.fenceGrants) throw controlError();
    if (Reflect.apply(entry.fenceGrants, undefined, []) !== undefined)
      throw controlError();
  }
  const unavailable = () => {
    throw controlError("policy_unavailable");
  };
  const controller = createManagedConversationExecutor({
    store,
    contextService,
    runtimeOwner: randomUUID(),
    processRegistry: createManagedProcessRegistry,
    providerFactory: openCodexSession,
    providerConfig: createManagedProviderConfig({
      profiles: [],
      authorizedWorkspaces: [process.cwd()],
      buildCodexInput,
    }),
    policy: { check: unavailable },
    ...managedOptions,
    ...(interactiveEnabled ? { interactiveProvider } : {}),
    ...(authorityBoot ? { policy: gate } : {}),
  });
  const pilot = claimManagedPilotController(controller);
  // Keep adapter/config/MCP dependencies in the independently installable worker.
  // No live profile or authorization is synthesized here.

  let closing,
    closed = false;
  const stopScope = async (scope, channelWide = false) => {
    // Enrollment is a short admission operation, never a provider wait. Include
    // its receipt continuation when revoke races that same microtask.
    await Promise.allSettled([...pendingEnrollments]);
    const stops = [];
    for (const [enrollmentId, e] of enrollments)
      if (
        e.scope.projectId === scope.projectId &&
        e.scope.channelId === scope.channelId &&
        (channelWide || e.scope.agentId === scope.agentId)
      )
        stops.push(controller.stop({ enrollmentId, reason: "revoked" }));
    const results = await Promise.allSettled(stops);
    if (results.some((r) => r.status === "rejected"))
      throw controlError("store_unavailable", "outcome_unknown");
  };
  const close = () =>
    (closing ??= (async () => {
      closed = true;
      let result, failure;
      for (const entry of attachments.values()) {
        entry.retired = true;
        fenceAuth(entry);
        try {
          if (entry.fenceGrants) fenceGrants(entry);
        } catch {
          failure = controlError("store_unavailable", "outcome_unknown");
        }
      }
      try {
        result = await controller.close();
      } catch {
        failure = controlError("store_unavailable", "outcome_unknown");
      } finally {
        await service.close();
      }
      if (failure) throw failure;
      return result;
    })());
  const outboundClaims = new Map();
  const routeCheck = (record) => {
    if (
      closed ||
      attachments.get(record.attachmentId) !== record.entry ||
      record.entry.retired ||
      record.entry.admitting ||
      !isDeepStrictEqual(record.entry.binding, record.binding)
    )
      throw controlError("authorization_revoked");
    if (
      record.expired ||
      (!record.enrollment && performance.now() >= record.expires)
    ) {
      record.expired = true;
      throw controlError("activation_unconfirmed");
    }
  };
  // One source-owned native promise, installed BEFORE synchronous callbacks.
  // No provider/model await is part of this short canonical admission port.
  const routeOnce = (jobs, key, fn) => {
    if (jobs.has(key)) return jobs.get(key);
    let resolve, reject;
    const promise = new Promise((a, b) => {
      resolve = a;
      reject = b;
    });
    Object.defineProperty(promise, "constructor", {
      value: Object.freeze({ [Symbol.species]: Promise }),
    });
    void promise.then(
      () => {},
      () => {},
    );
    jobs.set(key, promise);
    try {
      resolve(fn());
    } catch (e) {
      reject(e);
    }
    return promise;
  };
  return Object.freeze({
    close,
    assertInteractiveReply(frame) {
      const a = attachments.get(frame.attachmentId);
      if (!a || a.auth?.declaration.sourceId !== frame.sourceId)
        throw controlError("policy_unavailable");
      authCurrent(a);
    },
    // Dedicated original-fork channel only; never a generic control action.
    interactiveFrame(input) {
      const frame = interactiveAuthFrame(input);
      if (!interactiveEnabled || frame.bootId !== authorityBoot || closed)
        throw controlError("policy_unavailable");
      const a = attachments.get(frame.attachmentId);
      if (!a || a.retired || a.admitting)
        throw controlError("policy_unavailable");
      if (frame.action === "declare") {
        const d = frame.declaration;
        if (!isDeepStrictEqual(d.binding, a.binding))
          throw controlError("policy_unavailable");
        if (a.auth) {
          if (JSON.stringify(a.auth.declaration) !== JSON.stringify(d)) {
            fenceAuth(a);
            throw controlError("policy_unavailable");
          }
        } else
          a.auth = {
            declaration: d,
            profile: d.profile,
            fenced: false,
            run: null,
          };
        authCurrent(a);
        return {
          channel: INTERACTIVE_AUTH_CHANNEL,
          version: 1,
          bootId: authorityBoot,
          attachmentId: frame.attachmentId,
          sourceId: frame.sourceId,
          nonce: frame.nonce,
          action: "declared",
          ok: true,
        };
      }
      if (!a.auth || a.auth.declaration.sourceId !== frame.sourceId)
        throw controlError("policy_unavailable");
      if (frame.action === "revoke") {
        if (a.auth.run) a.auth.run.parentStopReason ??= "auth_parent_source_revoked";
        fenceAuth(a);
        return;
      }
      if (frame.action === "scopeChecked") {
        const r = a.auth.run, w = r?.scopeWait;
        if (!w || frame.nonce !== w.nonce || frame.stage !== w.stage || frame.runId !== r.runId)
          throw controlError("policy_unavailable");
        r.assertCurrent();
        w.decision.resolve();
        return;
      }
      if (frame.action === "challengeReceipt") {
        const r = a.auth.run,
          w = r?.waits.get(frame.nonce);
        if (!r || !w || r.runId !== frame.runId || w.loginId !== frame.loginId)
          throw controlError("policy_unavailable");
        if (w.receipt) {
          if (w.receipt !== frame.outcome) fenceAuth(a);
          return;
        }
        w.receipt = frame.outcome;
        w.original.resolve();
        try {
          authCurrent(a);
          r.assertCurrent();
          if (frame.outcome !== "completed") {
            r.parentStopReason ??= "auth_parent_receipt_refused";
            throw 0;
          }
          w.decision.resolve();
        } catch {
          w.decision.reject(controlError("policy_unavailable"));
          stopAuthRun(r);
        }
        return;
      }
      throw controlError("policy_unavailable");
    },
    // Called only by the original worker fork channel. Metadata for an
    // already registered claim remains possible after entry retirement.
    managedOutboundFrame(frame) {
      validateOutboundRequest(frame);
      if (!authorityBoot || frame.bootId !== authorityBoot || closed)
        throw controlError("authorization_revoked");
      const route = routeActivations.get(frame.activationId);
      if (
        !route ||
        route.attachmentId !== frame.attachmentId ||
        attachments.get(frame.attachmentId) !== route.entry
      )
        throw controlError("authorization_revoked");
      const old = outboundClaims.get(frame.claimId);
      if (old) {
        if (old.route !== route) throw controlError("outbound_conflict");
        if (["prepare", "begin"].includes(frame.action)) routeCheck(route);
        return old.kernel.handle(frame);
      }
      if (frame.action !== "prepare") throw controlError("outbound_conflict");
      routeCheck(route);
      const original = route.sources.get(frame.input.sourceKey);
      if (
        !original?.admission ||
        original.admission.dispatchId !== frame.input.dispatchId ||
        original.outboundClaimId
      )
        throw controlError("outbound_conflict");
      if (outboundClaims.size >= OUTBOUND_LIMITS.claims)
        throw controlError("capacity_exhausted");
      const token = claimManagedPilotOutboundSource({
        controller,
        association: route.association,
        sourceKey: frame.input.sourceKey,
      });
      const kernel = claimManagedPilotOutboundKernel({
        controller,
        source: token,
      });
      routeCheck(route);
      if (original.outboundClaimId || outboundClaims.has(frame.claimId))
        throw controlError("outbound_conflict");
      if (outboundClaims.size >= OUTBOUND_LIMITS.claims)
        throw controlError("capacity_exhausted");
      original.outboundClaimId = frame.claimId;
      outboundClaims.set(frame.claimId, { route, kernel });
      return kernel.handle(frame);
    },
    // INTERNAL owned original fork only. No HTTP/MCP/generic action maps here.
    managedRouteFrame(input) {
      validateManagedRouteFrame(input);
      const frame = JSON.parse(JSON.stringify(input));
      if (!authorityBoot || frame.bootId !== authorityBoot || closed)
        throw controlError("authorization_revoked");
      const entry = attachments.get(frame.attachmentId);
      if (
        !entry ||
        entry.retired ||
        entry.admitting ||
        !isDeepStrictEqual(entry.binding, frame.binding)
      )
        throw controlError("authorization_revoked");
      let record = routeActivations.get(frame.activationId);
      if (!record) {
        if (frame.action !== "inspect" || routeActivations.size >= 64)
          throw controlError("activation_unconfirmed");
        record = {
          entry,
          attachmentId: frame.attachmentId,
          binding: frame.binding,
          jobs: new Map(),
          sources: new Map(),
          association: null,
          enrollment: null,
          expires: performance.now() + 5000,
          expired: false,
        };
        routeActivations.set(frame.activationId, record);
        record.check = Object.freeze(() => routeCheck(record));
      }
      if (
        record.entry !== entry ||
        record.attachmentId !== frame.attachmentId ||
        !isDeepStrictEqual(record.binding, frame.binding)
      )
        throw controlError("activation_unconfirmed");
      routeCheck(record);
      const b = record.binding;
      if (frame.action === "inspect")
        return routeOnce(record.jobs, "inspect", () => {
          const observed = pilot.inspect(
            {
              activationId: frame.activationId,
              scope: b.scope,
              workspacePath: b.workspaceRealpath,
              approvalId: b.approvalId,
              approvalRevision: b.approvalRevision,
              authorizationVersion: b.authorizationVersion,
              providerProfileId: b.profileId,
              actorId: b.actorId,
              target: {
                ownerId: b.endpoint.ownerId,
                endpointId: b.endpoint.endpointId,
              },
              sendTarget: {
                approvalId: b.approvalId,
                approvalRevision: b.approvalRevision,
                appId: b.endpoint.appId,
                brand: b.endpoint.brand,
                externalChatId: b.sourceAudience.externalChatId,
                chatType: b.sourceAudience.chatType,
                targetId: b.targetId,
                bindingRevision: b.bindingRevision,
              },
            },
            record.check,
          );
          record.association = observed.association;
          return { snapshot: observed.snapshot };
        });
      if (!record.association) throw controlError("activation_unconfirmed");
      if (frame.action === "enroll")
        return routeOnce(record.jobs, "enroll", () => {
          const result = pilot.enrollFresh(record.association);
          record.enrollment = result;
          // Commit receipt linkage is synchronous before observers/retire can
          // await. A later retired callback keeps this original fact, not a grant.
          enrollments.set(result.enrollmentId, { scope: { ...b.scope } });
          if (performance.now() >= record.expires) record.expired = true;
          return result;
        });
      if (!record.enrollment) throw controlError("activation_unconfirmed");
      const old = record.sources.get(frame.input.sourceKey);
      if (frame.action === "lookup") {
        if (!old) throw controlError("activation_unconfirmed");
        return routeOnce(record.jobs, "lookup:" + frame.input.sourceKey, () =>
          pilot.lookupPilotDispatch(record.association, frame.input.sourceKey),
        );
      }
      if (old) {
        if (!isDeepStrictEqual(old.input, frame.input))
          throw controlError("admission_conflict");
        return record.jobs.get("source:" + frame.input.sourceKey);
      }
      if (record.sources.size >= 2) throw controlError("dispatch_budget");
      const source = { input: frame.input };
      record.sources.set(frame.input.sourceKey, source);
      return routeOnce(record.jobs, "source:" + frame.input.sourceKey, () => {
        const postCommit = typeof outboundReadyPost === "function"
          ? (dispatchId) => {
              if (source.noticePosted ||
                  record.sources.get(frame.input.sourceKey) !== source ||
                  source.admission?.dispatchId !== dispatchId)
                return;
              source.noticePosted = true;
              routeCheck(record);
              outboundReadyPost({
                channel: MANAGED_OUTBOUND_READY_CHANNEL,
                version: 1,
                bootId: authorityBoot,
                attachmentId: record.attachmentId,
                activationId: frame.activationId,
                sourceKey: frame.input.sourceKey,
                dispatchId,
              });
            }
          : undefined;
        const result = pilot.dispatchPilot(record.association, {
          enrollmentId: record.enrollment.enrollmentId,
          authorizationVersion: b.authorizationVersion,
          sourceKey: frame.input.sourceKey,
          actorId: b.actorId,
          body: frame.input.body,
          references: frame.input.references,
          target: {
            ownerId: b.endpoint.ownerId,
            endpointId: b.endpoint.endpointId,
          },
          sendTarget: {
            approvalId: b.approvalId,
            approvalRevision: b.approvalRevision,
            appId: b.endpoint.appId,
            brand: b.endpoint.brand,
            externalChatId: b.sourceAudience.externalChatId,
            chatType: b.sourceAudience.chatType,
            targetId: b.targetId,
            bindingRevision: b.bindingRevision,
          },
        }, postCommit);
        if (result.state === "admitted")
          source.admission = Object.freeze({ ...result });
        return result;
      });
    },
    // Constructor-only fork handler, never a public control action. No model
    // or physical stop is awaited to establish the local deny/revoke ACK.
    authorityFrame(frame) {
      validateAuthorityFrame(frame);
      if (!authorityBoot || frame.bootId !== authorityBoot || closed)
        throw controlError();
      const digest = createHash("sha256")
        .update(JSON.stringify(frame.binding))
        .digest("hex");
      let entry = attachments.get(frame.attachmentId),
        ok = false;
      if (frame.action === "attach") {
        if (entry)
          ok = !entry.retired && !entry.admitting && entry.digest === digest;
        else if (
          attachments.size < 64 &&
          ![...attachments.values()].some(
            (a) =>
              sameScope(a.binding.scope, frame.binding.scope) ||
              a.binding.approvalId === frame.binding.approvalId,
          )
        ) {
          // Fixed IPC data has no caller alias in the worker. Still snapshot
          // here so same-process trusted tests cannot mutate policy later.
          entry = {
            binding: JSON.parse(JSON.stringify(frame.binding)),
            digest,
            retired: false,
            admitting: true,
          };
          attachments.set(frame.attachmentId, entry);
          try {
            bindGrantProducer(entry);
            if (
              closed ||
              entry.retired ||
              attachments.get(frame.attachmentId) !== entry
            )
              throw controlError();
            entry.admitting = false;
            ok = true;
          } catch {
            entry.retired = true;
            entry.admitting = false;
            try {
              fenceGrants(entry);
            } catch {}
          }
        }
      } else if (entry && entry.digest === digest) {
        entry.retired = true;
        fenceAuth(entry);
        entry.admitting = false;
        ok = true;
        try {
          fenceGrants(entry);
        } catch {
          ok = false;
        }
        for (const [token, scope] of grants)
          if (sameScope(scope, entry.binding.scope)) {
            try {
              service.revoke(token);
              grants.delete(token);
            } catch {
              ok = false;
            }
          }
        for (const [enrollmentId, e] of enrollments)
          if (sameScope(e.scope, entry.binding.scope)) {
            try {
              const job = e.ownerPilotStop ?? controller.stop({ enrollmentId, reason: "revoked" });
              if (isOwnerChannel(e.scope.channelId)) e.ownerPilotStop = job;
              stops.add(job);
              job.then(
                () => stops.delete(job),
                () => {},
              );
            } catch {
              ok = false;
            }
          }
        // An in-progress short enrollment cannot publish past the gate; stop
        // its eventual receipt too. This join is retained, not part of ACK.
        if (pendingEnrollments.size) {
          const rest = stopScope(entry.binding.scope);
          stops.add(rest);
          rest.then(
            () => stops.delete(rest),
            () => {},
          );
        }
      }
      return {
        channel: AUTHORITY_CHANNEL,
        bootId: authorityBoot,
        nonce: frame.nonce,
        action: frame.action,
        attachmentId: frame.attachmentId,
        digest,
        ok,
      };
    },
    async handle(action, args = {}) {
      validateControl(action, args);
      if (action === "close") return close();
      if (closed) throw controlError();
      if (action === "managedEnroll") {
        let attachment;
        if (authorityBoot) {
          attachment = bound(args);
          if (
            args.workspacePath !== attachment.binding.workspaceRealpath ||
            args.providerProfileId !== attachment.binding.profileId
          )
            throw controlError("target_denied");
        }
        const admission = controller.enroll(args).then((result) => {
          enrollments.set(result.enrollmentId, { scope: { ...args.scope } });
          if (attachment?.retired) {
            const job = controller.stop({
              enrollmentId: result.enrollmentId,
              reason: "revoked",
            });
            stops.add(job);
            job.then(
              () => stops.delete(job),
              () => {},
            );
            throw controlError("authorization_revoked");
          }
          return result;
        });
        pendingEnrollments.add(admission);
        try {
          return await admission;
        } finally {
          pendingEnrollments.delete(admission);
        }
      }
      if (action === "ownerPilotStopReceipt") {
        const original = enrollments.get(args.enrollmentId)?.ownerPilotStop;
        if (!original) throw controlError("close_unconfirmed", "outcome_unknown");
        return original;
      }
      if (action === "inspectOwnerSuccessorLedger") return store.inspectOwnerSuccessorLedger(args);
      if (action === "inspectIndependentPredecessor") return store.inspectOwnerSuccessorPredecessor(args,true);
      if (action === "inspectOwnerSuccessorPredecessor") return store.inspectOwnerSuccessorPredecessor(args);
      if (action === "inspectOwnerPilotLedger")
        return store.inspectOwnerPilotLedger(args);
      if (action === "inspectOwnerInputProgress") return store.inspectOwnerInputProgress(args);
      if (action === "managedDispatch") return controller.dispatch(args);
      if (action === "managedStatus") return controller.status(args);
      if (action === "managedReconcile") return controller.reconcile(args);
      if (action === "managedStop") return controller.stop(args);
      if (action === "revoke") {
        const scope = grants.get(args.token);
        service.revoke(args.token);
        grants.delete(args.token);
        if (scope) await stopScope(scope);
        return null;
      }
      if (action === "revokeChannel") {
        service.revokeChannel(args);
        await stopScope(args, true);
        return null;
      }
      if (action === "grant") return issueGrant(args.scope, args.options);
      if (action === "append") return store.append(args.scope, args.input);
      if (action === "registerAgent") return store.registerAgent(args);
      if (action === "registerChannel") return store.registerChannel(args);
      throw controlError();
    },
  });
}
