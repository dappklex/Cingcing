// Private service construction only: dependencies are never accepted from IPC.
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { createManagedConversationExecutor } from "./managed-conversation-executor.mjs";
import { createManagedProcessRegistry } from "./managed-process-registry.mjs";
import { createManagedProviderConfig } from "./managed-provider-config.mjs";
import { buildCodexInput, openCodexSession } from "./codex-managed.mjs";
import {
  validateControl,
  controlError,
  AUTHORITY_CHANNEL,
  validateAuthorityFrame,
} from "./context-protocol.mjs";
export function createContextControl({
  store,
  service,
  managedOptions = {},
  authorityBoot,
}) {
  const attachments = new Map(),
    stops = new Set();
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
        sameScope(a.binding.scope, input.scope) &&
        a.binding.approvalId === input.approvalId &&
        a.binding.approvalRevision === input.authorizationVersion,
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
      const result = basePolicy.check(input);
      if (a.retired || closed) throw controlError("authorization_revoked");
      return result;
    },
  };
  const grants = new Map(),
    enrollments = new Map(),
    pendingEnrollments = new Set();
  const contextService = {
    endpoint: service.endpoint,
    grant(scope, options) {
      const attachment = authorityBoot
        ? [...attachments.values()].find(
            (a) => !a.retired && sameScope(a.binding.scope, scope),
          )
        : null;
      if (authorityBoot && (!attachment || closed))
        throw controlError("authorization_revoked");
      const token = service.grant(scope, options);
      grants.set(token, scope);
      if (authorityBoot && (attachment.retired || closed)) {
        contextService.revoke(token);
        throw controlError("authorization_revoked");
      }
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
    ...(authorityBoot ? { policy: gate } : {}),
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
        if (entry) ok = !entry.retired && entry.digest === digest;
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
          };
          attachments.set(frame.attachmentId, entry);
          ok = true;
        }
      } else if (entry && entry.digest === digest) {
        entry.retired = true;
        ok = true;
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
              const job = controller.stop({ enrollmentId, reason: "revoked" });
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
