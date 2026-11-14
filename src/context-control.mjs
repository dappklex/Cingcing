// Private service construction only: dependencies are never accepted from IPC.
import { randomUUID } from "node:crypto";
import { createManagedConversationExecutor } from "./managed-conversation-executor.mjs";
import { createManagedProcessRegistry } from "./managed-process-registry.mjs";
import { createManagedProviderConfig } from "./managed-provider-config.mjs";
import { buildCodexInput, openCodexSession } from "./codex-managed.mjs";
import { validateControl, controlError } from "./context-protocol.mjs";
export function createContextControl({ store, service, managedOptions = {} }) {
  const grants = new Map(),
    enrollments = new Map(),
    pendingEnrollments = new Set();
  const contextService = {
    endpoint: service.endpoint,
    grant(scope, options) {
      const token = service.grant(scope, options);
      grants.set(token, scope);
      return token;
    },
    revoke(token) {
      service.revoke(token);
      grants.delete(token);
    },
  };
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
  });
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
  return Object.freeze({
    close,
    async handle(action, args = {}) {
      validateControl(action, args);
      if (action === "close") return close();
      if (closed) throw controlError();
      if (action === "managedEnroll") {
        const admission = controller.enroll(args).then((result) => {
          enrollments.set(result.enrollmentId, { scope: { ...args.scope } });
          return result;
        });
        pendingEnrollments.add(admission);
        try {
          return await admission;
        } finally {
          pendingEnrollments.delete(admission);
        }
      }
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
      if (action === "grant") return service.grant(args.scope, args.options);
      if (action === "append") return store.append(args.scope, args.input);
      if (action === "registerAgent") return store.registerAgent(args);
      if (action === "registerChannel") return store.registerChannel(args);
      throw controlError();
    },
  });
}
