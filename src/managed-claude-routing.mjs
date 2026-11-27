// Trusted, opt-in composition for the Claude private-chat route. The owner
// pilot, group routing, desktop sessions and ordinary plugin activation keep
// their own paths; only the listed projects' owner private chats are claimed.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ConversationStore } from "./conversation-store.mjs";
import { createContextService } from "./context-service.mjs";
import { isCanonicalFeishuInbound } from "./feishu-inbound.mjs";
import { createManagedConversationExecutor } from "./managed-conversation-executor.mjs";
import { createManagedProcessRegistry } from "./managed-process-registry.mjs";
import { createManagedProviderConfig } from "./managed-provider-config.mjs";
import { buildCodexInput } from "./codex-managed.mjs";
import { openClaudeSession } from "./claude-managed.mjs";
import { managedProjectBlocked } from "./authority-tracker.mjs";

export const claudeRuntimeOwner = "claude-dm-a";
export const claudeAgentId = "claude";
const key = (...parts) => JSON.stringify(parts);
// The identity shape every binding, profile and owner field must have.
export const isClaudeIdentity = (value) =>
  typeof value === "string" &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
const denied = () =>
  Object.assign(new Error("Claude private-chat authorization unavailable"), {
    code: "authorization_revoked",
  });
const profileKeys = [
  "id", "provider", "mode", "executable", "model",
  "contractVersion", "contract", "endpoint",
];

// Explicit selection: one private chat per project, bound to the project's
// owner and application. The workspace comes from the core project record.
function bindings(projects, profile, snapshot) {
  if (
    !profile || Reflect.ownKeys(profile).some((k) => !profileKeys.includes(k)) ||
    profile.provider !== "claude" ||
    !isClaudeIdentity(profile.id)
  )
    throw new Error("A Claude provider profile is required");
  if (!Array.isArray(projects) || !projects.length || projects.length > 8)
    throw new Error("Claude private-chat bindings required");
  const byProject = new Map(),
    workspaces = new Set();
  for (const input of structuredClone(projects)) {
    const { projectId, ownerId, appId, chatId } = input;
    if (
      Reflect.ownKeys(input).some((k) => !["projectId", "ownerId", "appId", "chatId"].includes(k)) ||
      ![projectId, ownerId, appId].every(isClaudeIdentity) ||
      (chatId !== undefined && !isClaudeIdentity(chatId)) ||
      byProject.has(projectId)
    )
      throw new Error("Invalid Claude private-chat binding");
    const project = snapshot.projects.find((p) => p.id === projectId);
    if (
      !project ||
      project.status !== "active" ||
      project.ownerId !== ownerId ||
      project.appId !== appId ||
      (project.brand ?? "feishu") !== "feishu" ||
      typeof project.workspacePath !== "string" ||
      !isAbsolute(project.workspacePath)
    )
      throw new Error("Claude private-chat binding does not match the project");
    let workspacePath;
    try {
      workspacePath = realpathSync(project.workspacePath);
      if (!statSync(workspacePath).isDirectory()) throw Error();
    } catch {
      throw new Error("Claude private-chat workspace unavailable");
    }
    if (workspaces.has(workspacePath))
      throw new Error("Each Claude private chat requires a distinct workspace");
    workspaces.add(workspacePath);
    const channelId = "dm:" + (chatId ?? ownerId);
    byProject.set(projectId, {
      projectId,
      channelId,
      chatId: chatId ?? null,
      ownerId,
      appId,
      workspacePath,
      approvalId:
        "claude-dm:" +
        createHash("sha256")
          .update(key(profile.id, projectId, channelId, ownerId, appId))
          .digest("hex"),
      enrollments: new Set(),
      jobs: new Map(),
      // Turns of one private chat are sequential: the next source is only
      // dispatched after the previous turn reached a terminal state and its
      // reply, if any, has a send receipt.
      chain: Promise.resolve(),
      authorized: false,
      retired: false,
      drained: false,
    });
  }
  return { byProject, workspaces };
}

/**
 * The only live-mode fact this slice qualifies is the isolated loopback model.
 * A live endpoint never reaches here: the provider config refuses it first.
 */
export async function startManagedClaudeRouting(options) {
  if (
    !options ||
    Reflect.ownKeys(options).some(
      (k) => !["file", "core", "projects", "profile", "observe", "turnTimeoutMs"].includes(k),
    ) ||
    (options.observe !== undefined && typeof options.observe !== "function")
  )
    throw new Error("Invalid Claude routing options");
  const { file, core, projects, profile, observe, turnTimeoutMs } = options;
  const { byProject, workspaces } = bindings(projects, profile, core.snapshot());
  const providerConfig = createManagedProviderConfig({
    mode: "fixture",
    profiles: [profile],
    authorizedWorkspaces: [...workspaces],
    buildCodexInput,
  });
  const store = new ConversationStore(file, { claudeRouting: true });
  let contextService, controller;
  try {
    for (const binding of byProject.values()) {
      providerConfig.resolve({
        providerProfileId: profile.id,
        workspacePath: binding.workspacePath,
      });
      store.registerAgent({ projectId: binding.projectId, agentId: claudeAgentId });
      store.registerChannel({
        projectId: binding.projectId,
        channelId: binding.channelId,
        kind: "private",
        mainAgentId: claudeAgentId,
      });
    }
    contextService = await createContextService({ store });
    controller = createManagedConversationExecutor({
      store,
      contextService,
      providerConfig,
      runtimeOwner: claudeRuntimeOwner,
      providerFactory: (options) =>
        openClaudeSession({
          ...options,
          endpoint: profile.endpoint,
          observe,
          turnTimeoutMs,
        }),
      processRegistry: createManagedProcessRegistry,
      retainGenericEnrollments: true,
      policy: {
        check({ scope, approvalId, sourceKey, actorId }) {
          const binding = byProject.get(scope.projectId);
          if (
            !binding ||
            scope.agentId !== claudeAgentId ||
            binding.approvalId !== approvalId
          )
            throw denied();
          if (sourceKey === undefined) return checkBinding(binding);
          const job = binding.jobs.get(sourceKey);
          if (!job || actorId !== binding.ownerId) throw denied();
          job.check();
        },
      },
    });
  } catch (error) {
    try {
      await contextService?.close();
    } finally {
      store.close();
    }
    throw error;
  }
  const outbox = store.managedOutboundState({ runtimeOwner: claudeRuntimeOwner });
  let closed = false,
    closing;
  const operations = new Set(),
    drainings = new Set();
  // A project stays claimed while active or draining; a claimed source stays
  // attributed to this route forever through its durable claim.
  // The core record may name the workspace through a symlinked temporary
  // path; the binding holds its real path, so compare canonical forms.
  const canonical = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  };
  const allowed = (binding, snapshot) =>
    !managedProjectBlocked(snapshot, binding.projectId) &&
    snapshot.ownerPilotLedger?.projectId !== binding.projectId &&
    !(snapshot.managedRuntimeRoutes?.activations ?? []).some(
      (b) => b.scope?.projectId === binding.projectId,
    ) &&
    snapshot.projects.some(
      (p) =>
        p.id === binding.projectId &&
        p.status === "active" &&
        p.appId === binding.appId &&
        p.ownerId === binding.ownerId &&
        (p.brand ?? "feishu") === "feishu" &&
        canonical(p.workspacePath) === binding.workspacePath,
    );
  const checkBinding = (binding) => {
    if (closed || binding.retired || !allowed(binding, core.snapshot()))
      throw denied();
  };
  // Stop new managed inbound, then drain or seal every in-flight session. Only
  // after that may a new source take the ordinary path; old claimed sources
  // never do.
  const retire = (binding) => {
    if (binding.retired) return;
    binding.retired = true;
    contextService.revokeChannel(binding);
    const draining = Promise.allSettled(
      [...binding.enrollments].map((enrollmentId) =>
        controller.stop({ enrollmentId, reason: "revoked" }),
      ),
    ).then(() => {
      binding.drained = true;
      drainings.delete(draining);
    });
    drainings.add(draining);
    void draining.catch(() => {});
  };
  const unsubscribe = core.subscribeCommitted(() => {
    const snapshot = core.snapshot();
    for (const binding of byProject.values()) {
      const authorized = allowed(binding, snapshot);
      if (binding.authorized && !authorized && !binding.retired) retire(binding);
      binding.authorized = authorized;
    }
  });
  const initial = core.snapshot();
  for (const binding of byProject.values()) binding.authorized = allowed(binding, initial);

  async function deliver(outboxId, binding, event, send, check) {
    check();
    const row = outbox.readStatus({ outboxId });
    const target = row.target;
    if (
      !target ||
      target.projectId !== binding.projectId ||
      target.channelId !== binding.channelId ||
      target.agentId !== claudeAgentId ||
      target.chatType !== "p2p" ||
      target.externalChatId !== event.chatId ||
      target.appId !== binding.appId ||
      target.endpointId !== binding.appId ||
      target.ownerId !== binding.ownerId ||
      target.bindingRevision !== 0 ||
      target.approvalId !== binding.approvalId ||
      target.actorId !== binding.ownerId ||
      // The outbound row names its canonical source key; sourceMessageId is
      // the ledger's own message identity, not the Feishu id.
      target.sourceKey !== event.messageId ||
      row.blockedCode
    )
      throw denied();
    const { targetDigest, approvalId, approvalRevision } = row;
    const attemptId = randomUUID();
    const attempt = outbox.beginAttempt({
      outboxId,
      approvalId,
      approvalRevision,
      targetDigest,
      attemptId,
    });
    if (!attempt.shouldSend) return row.state;
    try {
      check();
      const { messageId } = await send(row.result.text, attemptId);
      outbox.recordReceipt({
        attemptId,
        targetDigest,
        externalMessageId: messageId,
        receiptId: randomUUID(),
      });
      return "sent";
    } catch {
      outbox.markUncertain({ attemptId, code: "DURABILITY_UNKNOWN" });
      return "uncertain";
    }
  }

  async function route(binding, event, transport) {
    if (closed || binding.retired || !binding.authorized) return { status: "ignored" };
    if (
      !isCanonicalFeishuInbound(event) ||
      event.chatType !== "p2p" ||
      event.messageType !== "text" ||
      event.actorId !== binding.ownerId ||
      (binding.chatId !== null && event.chatId !== binding.chatId) ||
      transport.appId !== binding.appId
    )
      return { status: "ignored" };
    // The claim is durable and ordered ahead of the turn it authorizes, so a
    // redelivered source is a duplicate even while the first copy is queued.
    const sourceKey = event.messageId;
    if (binding.jobs.has(sourceKey) || store.hasClaudeSource(binding.projectId, sourceKey))
      return { status: "duplicate" };
    binding.jobs.set(sourceKey, { check: null });
    const previous = binding.chain;
    const run = previous.then(
      () => turn(binding, event, transport),
      () => turn(binding, event, transport),
    );
    // A rejected turn is this caller's result, never the next source's.
    binding.chain = run.catch(() => {});
    return run;
  }

  // One claimed source, executed in the binding's turn order.
  async function turn(binding, event, transport) {
    const check = () => {
      transport.check();
      checkBinding(binding);
    };
    const sourceKey = event.messageId;
    if (closed || binding.retired || !binding.authorized) return { status: "ignored" };
    check();
    if (
      !store.claimClaudeSource({
        projectId: binding.projectId,
        channelId: binding.channelId,
        messageId: sourceKey,
        eventId: event.eventId,
        actorId: event.actorId,
        claimedAt: Date.now(),
      })
    )
      return { status: "duplicate" };
    binding.chatId ??= event.chatId;
    const send = (text, uuid) =>
      transport.sendText({
        receiveId: event.chatId,
        receiveIdType: "chat_id",
        text,
        uuid,
      }, check);
    binding.jobs.set(sourceKey, { check });
    try {
      const { enrollmentId } = await controller.enroll({
        scope: { projectId: binding.projectId, channelId: binding.channelId, agentId: claudeAgentId },
        approvalId: binding.approvalId,
        authorizationVersion: 1,
        workspacePath: binding.workspacePath,
        providerProfileId: profile.id,
        origin: "new-owned",
        accessMode: "read-only",
        audience: "new",
      });
      binding.enrollments.add(enrollmentId);
      check();
      const admission = await controller.dispatch({
        enrollmentId,
        authorizationVersion: 1,
        sourceKey,
        actorId: binding.ownerId,
        body: event.text,
        references: [],
        target: { ownerId: binding.ownerId, endpointId: binding.appId },
        sendTarget: {
          approvalId: binding.approvalId,
          approvalRevision: 1,
          bindingRevision: 0,
          appId: binding.appId,
          brand: "feishu",
          externalChatId: event.chatId,
          chatType: "p2p",
          targetId: event.chatId,
        },
      });
      if (admission.state === "duplicate") return { status: "duplicate" };
      const settled = await controller.wait({ dispatchId: admission.dispatchId });
      if (settled.outboxId) {
        const delivery = await deliver(settled.outboxId, binding, event, send, check);
        return { status: "received", delivery, dispatchId: admission.dispatchId };
      }
      // No model reply to send: report the durable state, never invent text.
      return {
        status: "received",
        delivery: "none",
        state: settled.state,
        code: settled.code,
        dispatchId: admission.dispatchId,
      };
    } finally {
      binding.jobs.delete(sourceKey);
    }
  }

  const service = Object.freeze({
    // Synchronous audience test for the ordinary path's deny gate.
    claims(projectId, chatId, messageId) {
      if (closed) return false;
      if (store.hasClaudeSource(projectId, messageId)) return true;
      const binding = byProject.get(projectId);
      return Boolean(binding && !binding.drained);
    },
    receive(projectId, event, transport) {
      if (closed) return Promise.resolve({ status: "ignored" });
      const binding = byProject.get(projectId);
      if (!binding) return Promise.resolve({ status: "ignored" });
      const operation = route(binding, event, transport).catch((error) => {
        if (error?.code === "authorization_revoked") return { status: "ignored" };
        throw error;
      });
      operations.add(operation);
      void operation.finally(() => operations.delete(operation));
      // The ingress callback result is the protocol disposition only: the owned
      // Feishu callback admits exactly { status }. The settled turn is an
      // observation for the owner's measurements, never a business receipt.
      return operation.then((settled) => {
        if (observe) {
          try {
            observe(
              Object.freeze({
                kind: "settled",
                projectId,
                messageId: event.messageId,
                ...settled,
              }),
            );
          } catch {}
        }
        return { status: settled.status };
      });
    },
    status(projectId) {
      const binding = byProject.get(projectId);
      if (closed || !binding) return { status: "unavailable" };
      return {
        status: binding.retired ? (binding.drained ? "retired" : "draining") : binding.authorized ? "active" : "unauthorized",
        channelId: binding.channelId,
        pending: binding.jobs.size,
      };
    },
    close() {
      if (closing) return closing;
      closed = true;
      unsubscribe();
      closing = (async () => {
        try {
          const [stops] = await Promise.all([
            Promise.allSettled([controller.close(), ...drainings]),
            Promise.allSettled(operations),
          ]);
          if (stops.some((r) => r.status === "rejected" || r.value?.state === "orphaned"))
            throw new Error("Claude private-chat shutdown unconfirmed");
        } finally {
          try {
            await contextService.close();
          } finally {
            store.close();
          }
        }
      })();
      return closing;
    },
  });
  return service;
}

// Residual guard after the selection loses a project or the plugin restarts
// without one: previously claimed sources stay denied to the ordinary path.
export function openManagedClaudeClaims({ file }) {
  if (typeof file !== "string" || !isAbsolute(file) || !existsSync(file))
    return null;
  const store = new ConversationStore(file, { claudeRouting: true });
  return Object.freeze({
    claims(projectId, chatId, messageId) {
      return store.hasClaudeSource(projectId, messageId);
    },
    projects() {
      return store.claudeSourceProjects();
    },
    receive() {
      return Promise.resolve({ status: "ignored" });
    },
    status() {
      return { status: "residual" };
    },
    close() {
      store.close();
    },
  });
}
