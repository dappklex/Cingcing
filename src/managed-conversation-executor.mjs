// Trusted service-only controller. No IPC, journal polling, sender or live auth.
import { randomUUID } from "node:crypto";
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
  } = options;
  id(runtimeOwner);
  const admin = store.managedExecutorState({ runtimeOwner }),
    ledger = store.ownedSessions({ runtimeOwner });
  const sessions = new Map(),
    queues = new Map(),
    touched = new Set();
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
  const authorize = (e, d) => {
    if (closed) throw error("enrollment_disabled");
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
          ? { actorId: d.actorId, references: d.references, target: d.target }
          : {}),
      });
      if (result?.then) {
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
      s.token = null;
      try {
        contextService.revoke(token);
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
  const cleanup = (s) =>
    (s.cleanup ??= (async () => {
      s.fenced = true;
      clearTimeout(s.timer);
      try {
        s.context?.unsubscribe?.();
      } catch {
        /* The callback fence is already closed. */
      }
      s.halt.resolve();
      try {
        revoke(s);
        if (s.opening && !s.handle) s.handle = await s.opening;
        if (s.handle) await s.handle.close();
        const receipt = s.registry.assertStopped();
        if (s.proof)
          db(() =>
            ledger.confirmStopped(s.scope, s.proof, {
              providerSessionId: s.threadId,
              ...receipt,
            }),
          );
        db(() =>
          admin.releaseLaunch({
            launchId: s.launchId,
            receiptId: receipt.receiptId,
          }),
        );
        sessions.delete(s.enrollmentId);
        return { state: "stopped" };
      } catch {
        try {
          admin.markOrphan({ launchId: s.launchId, code: "close_unconfirmed" });
        } catch {}
        return { state: "orphaned", code: "close_unconfirmed" };
      }
    })());
  const status = ({ dispatchId }) => {
    const d = db(() => admin.getDispatch({ dispatchId: id(dispatchId) }));
    if (!d.session || !d.turnId)
      return {
        state: d.code ? "blocked" : "admitted",
        ...(d.code ? { code: d.code } : {}),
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
          revoke(s);
        }
        const common = {
          turnId: ctx.turnId,
          providerTurnId: state.turnId,
          receiptId: "terminal:" + ctx.submissionId,
        };
        if (
          state.status === "completed" &&
          typeof state.text === "string" &&
          state.text.trim()
        )
          ledger.completeTurn(ctx.d.scope, s.proof, {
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
        return;
      }
      uncertain(s);
    } catch (e) {
      uncertain(s, "controller_callback_failed");
      throw error("controller_callback_failed", "outcome_unknown");
    }
  };
  const run = async (dispatchId) => {
    let s, ctx;
    try {
      const d = db(() => admin.getDispatch({ dispatchId })),
        e = enrollment(d.enrollmentId);
      authorize(e, d);
      const config = providerConfig.resolve({
        providerProfileId: e.providerProfileId,
        workspacePath: e.workspacePath,
      });
      if (config.mode !== "fixture" || config.auth !== "fixture")
        throw error("waiting_credentials");
      // Preflight canonical input before granting a token or launching anything.
      const canonical = db(() => store.message(d.scope, d.messageId));
      providerConfig.buildInput({
        current: {
          messageId: canonical.id,
          seq: canonical.seq,
          body: canonical.body,
        },
        references: d.references,
      });
      s = sessions.get(e.enrollmentId);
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
        s.token = contextService.grant(
          { ...d.scope, canReadPeers: false },
          { ttlMs: 900000 },
        );
        s.expires = clock() + 900000;
        s.opening = Promise.resolve().then(() => {
          authorize(e, d);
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
        });
        s.handle = await s.opening;
        authorize(e, d);
        if (s.fenced || s.blocked) throw error("session_conflict");
        providerConfig.assertCapabilities(s.handle.capabilities, {
          origin: "new-owned",
          accessMode: "read-only",
        });
        const ready = s.handle.readTurn();
        if (ready.status !== "ready") throw error("capability_unavailable");
        s.threadId = id(ready.threadId);
        const created = db(() =>
          ledger.createSession(d.scope, {
            provider: "codex",
            providerSessionId: s.threadId,
            capabilityVersion: "codex-0.167.0-context-v1",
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
        s.timer = setTimeout(() => {
          void stop({ enrollmentId: e.enrollmentId, reason: "revoked" }).catch(
            () => {},
          );
        }, 900000);
        s.timer.unref?.();
      }
      authorize(e, d);
      providerConfig.assertCapabilities(s.handle.capabilities, {
        origin: "new-owned",
        accessMode: "read-only",
      });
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
      const items = providerConfig.buildInput(turn.input);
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
          if (s.fenced || s.blocked) throw error("session_conflict");
          ctx.invoked = true;
          return s.handle.submit(items);
        }),
        s.halt.promise,
      ]);
      if (!s.fenced && !ctx.terminal) uncertain(s);
    } catch (e) {
      const code = safe(
        e,
        s?.handle ? "provider_unavailable" : "store_unavailable",
        ctx?.permitted ? "outcome_unknown" : "not_submitted",
      ).code;
      try {
        admin.blockDispatch({ dispatchId, code });
      } catch {}
      if (ctx?.permitted) uncertain(s, code);
      else if (s) await cleanup(s);
    } finally {
      ctx?.unsubscribe?.();
    }
  };
  const stop = async (input) => {
    shape(input, ["enrollmentId", "reason"]);
    id(input.enrollmentId);
    db(() => admin.disableEnrollment(input)); // Commit before any async cleanup.
    touched.add(input.enrollmentId);
    const s = sessions.get(input.enrollmentId);
    if (!s) return { state: "stopped" };
    if (s.context?.permitted && !s.context.terminal) uncertain(s);
    return cleanup(s);
  };
  return Object.freeze({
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
      ]);
      const e = enrollment(input.enrollmentId);
      authorize(e, input);
      const a = db(() => admin.admit(input));
      touched.add(e.enrollmentId);
      if (!a.duplicate) {
        const job = (queues.get(e.enrollmentId) ?? Promise.resolve()).then(() =>
          run(a.dispatchId),
        );
        queues.set(
          e.enrollmentId,
          job.catch(() => {}),
        );
      }
      return {
        dispatchId: a.dispatchId,
        messageId: a.messageId,
        taskId: a.taskId,
        state: a.duplicate ? "duplicate" : "admitted",
      };
    },
    status(input) {
      shape(input, ["dispatchId"]);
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
    stop,
    close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        const results = [];
        for (const enrollmentId of touched)
          results.push(await stop({ enrollmentId, reason: "shutdown" }));
        await Promise.all([...queues.values()]);
        return {
          state: results.some((r) => r.state === "orphaned")
            ? "orphaned"
            : "stopped",
        };
      })();
      return closing;
    },
  });
}
