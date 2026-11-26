// Trusted, opt-in composition for the managed group rehearsal. The owner
// pilot, desktop sessions and ordinary plugin activation use their own paths.
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ConversationStore } from "./conversation-store.mjs";
import { createContextService } from "./context-service.mjs";
import { routeGroupMessage } from "./group-routing.mjs";
import { isCanonicalFeishuInbound } from "./feishu-inbound.mjs";
import { createManagedConversationExecutor } from "./managed-conversation-executor.mjs";
import { createManagedProcessRegistry } from "./managed-process-registry.mjs";
import { createManagedProviderConfig } from "./managed-provider-config.mjs";
import { buildCodexInput, openCodexSession } from "./codex-managed.mjs";
import { managedProjectBlocked } from "./authority-tracker.mjs";
import { createFeishuEgressDiagnostic } from "./feishu-egress-diagnostics.mjs";

const key = (...parts) => JSON.stringify(parts);
const id = (value) =>
  typeof value === "string" &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
const denied = () =>
  Object.assign(new Error("Group authorization unavailable"), {
    code: "authorization_revoked",
  });
const reasons = {
  conflicting_targets: "指定对象和引用对象冲突",
  unknown_reply: "无法确认引用对象",
  ambiguous_reply: "引用关联不明确",
  unavailable_agent: "目标对象不可用",
  multiple_targets: "指定了多个对象",
  unknown_mention: "无法确认提及的对象",
  ambiguous_mention: "提及对象不明确",
  unavailable_endpoint: "群应用暂不可用",
};
const routeCommand = (text) => {
  const command = text.trimStart();
  if (!/^\/to(?:\s|$)/u.test(command)) return { body: text };
  const [, agentId, body] = /^\/to\s+(\S+)\s+([\s\S]+)$/u.exec(command) ?? [];
  return id(agentId) && body?.trim() ? { agentId, body } : {};
};

function groupEndpoints({
  projectId,
  channelId,
  tenantKey,
  appId,
  ownerId,
  botOpenId,
  requireMention,
  agents,
  endpoints,
}) {
  if (endpoints === undefined && tenantKey === undefined)
    return [
      {
        projectId,
        channelId,
        endpointId: appId,
        appId,
        ownerId,
        botOpenId,
        agentId: null,
        requireMention,
        bindingRevision: 0,
        mentionIds: [{ appId, openId: botOpenId }],
      },
    ];
  if (
    !id(tenantKey) ||
    !Array.isArray(endpoints) ||
    endpoints.length !== agents.size
  )
    throw new Error("Each group Agent requires a tenant-bound application");
  const applications = new Set(endpoints.map((endpoint) => endpoint.appId));
  if (
    applications.size !== endpoints.length ||
    applications.has(appId) ||
    new Set(endpoints.map((endpoint) => endpoint.agentId)).size !==
      endpoints.length
  )
    throw new Error("Group endpoints require distinct applications and Agents");
  const identities = new Set();
  return endpoints.map((endpoint) => {
    const {
      appId,
      ownerId,
      botOpenId,
      agentId,
      requireMention,
      bindingRevision = 1,
      mentionIds = [],
    } = endpoint;
    if (
      ![appId, ownerId, botOpenId].every(id) ||
      !agents.has(agentId) ||
      (requireMention !== undefined && typeof requireMention !== "boolean") ||
      !Number.isSafeInteger(bindingRevision) ||
      bindingRevision < 1 ||
      !Array.isArray(mentionIds) ||
      mentionIds.some(
        (m) =>
          !id(m?.openId) || m.appId === appId || !applications.has(m.appId),
      ) ||
      new Set(mentionIds.map((m) => m.appId)).size !== mentionIds.length
    )
      throw new Error("Invalid group application binding");
    const aliases = [{ appId, openId: botOpenId }, ...mentionIds];
    for (const alias of aliases) {
      const observer = endpoints.find((e) => e.appId === alias.appId);
      const identity = key(alias.appId, alias.openId);
      if (observer.ownerId === alias.openId || identities.has(identity))
        throw new Error("Conflicting group mention identity");
      identities.add(identity);
    }
    return {
      projectId,
      channelId,
      endpointId: appId,
      appId,
      ownerId,
      botOpenId,
      agentId,
      requireMention,
      bindingRevision,
      mentionIds: aliases,
    };
  });
}

function bindings(groups) {
  if (!Array.isArray(groups) || !groups.length)
    throw new Error("Group bindings required");
  const byChat = new Map(),
    byChannel = new Map(),
    workspaces = new Set(),
    applications = new Map();
  for (const input of structuredClone(groups)) {
    const {
      projectId,
      chatId,
      appId,
      ownerId,
      botOpenId,
      mainAgentId,
      requireMention,
      agents,
      tenantKey,
      endpoints,
    } = input;
    if (
      ![projectId, chatId, appId, ownerId, botOpenId, mainAgentId].every(id) ||
      ownerId === botOpenId ||
      (requireMention !== undefined && typeof requireMention !== "boolean") ||
      !Array.isArray(agents) ||
      byChat.has(key(projectId, chatId))
    )
      throw new Error("Invalid group binding");
    const channelId = "group:" + chatId,
      channelAgents = new Map();
    for (const agent of agents) {
      if (
        !id(agent.agentId) ||
        channelAgents.has(agent.agentId) ||
        typeof agent.label !== "string" ||
        !agent.label.trim() ||
        agent.label.length > 80 ||
        /[\x00-\x1f\x7f]/u.test(agent.label) ||
        typeof agent.workspacePath !== "string" ||
        !isAbsolute(agent.workspacePath)
      )
        throw new Error("Invalid group Agent binding");
      const workspacePath = realpathSync(agent.workspacePath);
      if (
        !statSync(workspacePath).isDirectory() ||
        workspaces.has(workspacePath)
      )
        throw new Error("Each group Agent requires a distinct workspace");
      workspaces.add(workspacePath);
      const approvalId =
        "group-a:" +
        createHash("sha256")
          .update(
            key(
              projectId,
              channelId,
              agent.agentId,
              appId,
              ownerId,
              botOpenId,
              requireMention !== false,
            ),
          )
          .digest("hex");
      channelAgents.set(agent.agentId, { ...agent, approvalId, workspacePath });
    }
    if (!channelAgents.has(mainAgentId))
      throw new Error("Group owner Agent is required");
    const boundEndpoints = groupEndpoints({
      projectId,
      channelId,
      tenantKey,
      appId,
      ownerId,
      botOpenId,
      requireMention,
      agents: channelAgents,
      endpoints,
    });
    for (const endpoint of boundEndpoints) {
      if (!tenantKey) continue;
      const binding = {
        projectId,
        tenantKey,
        appId: endpoint.appId,
        ownerId: endpoint.ownerId,
        botId: endpoint.botOpenId,
      };
      const prior = applications.get(endpoint.appId);
      if (prior && key(prior) !== key(binding))
        throw new Error("Group application binding conflict");
      applications.set(endpoint.appId, binding);
    }
    const group = {
      projectId,
      chatId,
      channelId,
      appId,
      ownerId,
      botOpenId,
      mainAgentId,
      tenantKey,
      endpoints: boundEndpoints,
      agents: channelAgents,
      retired: false,
      enrollments: new Set(),
      jobs: new Map(),
    };
    byChat.set(key(projectId, chatId), group);
    byChannel.set(key(projectId, channelId), group);
  }
  return { byChat, byChannel, workspaces, applications };
}

const selected = (group, reason) => {
  const agents = [...group.agents.values()]
    .map(({ agentId, label }) => `${label} (${agentId})`)
    .join("、");
  return `${reasons[reason] ?? "请确认群聊目标"}。请发送新消息 /to <对象 ID> <内容>。
可选对象：${agents}`;
};

export async function startManagedGroupRouting({
  file,
  core,
  groups,
  profile,
}) {
  const { byChat, byChannel, workspaces, applications } = bindings(groups);
  const profileId = profile.id;
  const providerConfig = createManagedProviderConfig({
    mode: "fixture",
    profiles: [profile],
    authorizedWorkspaces: [...workspaces],
    buildCodexInput,
  });
  const runtimeOwner = "group-routing-a";
  const store = new ConversationStore(file, { groupRouting: true });
  let contextService, controller;
  try {
    for (const group of byChat.values()) {
      const { projectId, channelId, mainAgentId } = group;
      for (const { agentId, workspacePath } of group.agents.values()) {
        providerConfig.resolve({
          providerProfileId: profileId,
          workspacePath,
        });
        store.registerAgent({ projectId, agentId });
      }
      store.registerChannel({
        projectId,
        channelId,
        mainAgentId,
        kind: "group",
      });
      if (group.tenantKey)
        store.bindGroupTenant({
          ...group,
          endpointIds: [
            group.appId,
            ...group.endpoints.map((endpoint) => endpoint.endpointId),
          ],
        });
    }
    contextService = await createContextService({ store });
    controller = createManagedConversationExecutor({
      store,
      contextService,
      providerConfig,
      runtimeOwner,
      providerFactory: openCodexSession,
      processRegistry: createManagedProcessRegistry,
      retainGenericEnrollments: true,
      policy: {
        check({ scope, approvalId, sourceKey, actorId }) {
          const group = byChannel.get(key(scope.projectId, scope.channelId));
          if (
            !group ||
            group.agents.get(scope.agentId)?.approvalId !== approvalId
          )
            throw denied();
          if (sourceKey === undefined) return checkGroup(group);
          const job = group.jobs.get(sourceKey);
          if (!job || actorId !== group.ownerId) throw denied();
          job.check();
        },
      },
    });
    await core.transact((state) => {
      const audiences = (state.managedGroupAudiences ??= []);
      for (const { projectId, chatId } of byChat.values())
        if (
          !audiences.some(
            (a) => a.projectId === projectId && a.chatId === chatId,
          )
        )
          audiences.push({ projectId, chatId });
    });
  } catch (error) {
    try {
      await contextService?.close();
    } finally {
      store.close();
    }
    throw error;
  }
  const outbox = store.managedOutboundState({ runtimeOwner });
  let closed = false,
    closing;
  const operations = new Set(),
    retirements = new Set(),
    connections = new Map();
  let endpointStartup;
  const applicationAvailable = (appId, snapshot) =>
    !snapshot.projects.some((project) => project.appId === appId);
  const allowed = (group, snapshot) =>
    !managedProjectBlocked(snapshot, group.projectId) &&
    (!group.tenantKey ||
      group.endpoints.every((endpoint) =>
        applicationAvailable(endpoint.appId, snapshot),
      )) &&
    snapshot.projects.some(
      (p) =>
        p.id === group.projectId &&
        p.status === "active" &&
        p.appId === group.appId &&
        p.ownerId === group.ownerId &&
        (p.brand ?? "feishu") === "feishu" &&
        p.allowedChatIds.includes(group.chatId),
    );
  const checkGroup = (group) => {
    if (closed || group.retired || !allowed(group, core.snapshot()))
      throw denied();
  };
  const unsubscribe = core.subscribeCommitted(() => {
    const snapshot = core.snapshot();
    for (const group of byChat.values()) {
      const authorized = allowed(group, snapshot);
      if (group.authorized && !authorized && !group.retired) {
        group.retired = true;
        contextService.revokeChannel(group);
        for (const enrollmentId of group.enrollments) {
          const stop = controller.stop({ enrollmentId, reason: "revoked" });
          retirements.add(stop);
          void stop.catch(() => {});
        }
      }
      group.authorized = authorized;
    }
  });
  const initial = core.snapshot();
  for (const group of byChat.values())
    group.authorized = allowed(group, initial);

  async function deliver(outboxId, group, endpoint, send, check) {
    check();
    const row = outbox.readStatus({ outboxId });
    const target = row.target;
    const agent = group.agents.get(target?.agentId);
    if (
      !agent ||
      target.projectId !== group.projectId ||
      target.channelId !== group.channelId ||
      target.chatType !== "group" ||
      target.externalChatId !== group.chatId ||
      target.appId !== endpoint.appId ||
      target.endpointId !== endpoint.endpointId ||
      target.ownerId !== endpoint.ownerId ||
      target.bindingRevision !== endpoint.bindingRevision ||
      (endpoint.agentId !== null && endpoint.agentId !== agent.agentId) ||
      target.approvalId !== agent.approvalId ||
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
      const { messageId } = await send(
        `【${agent.label}】\n${row.result.text}`,
        attemptId,
      );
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

  async function route(group, event, transport) {
    const observing = group.endpoints.find((e) => e.appId === transport.appId);
    if (
      closed ||
      group.retired ||
      !group.authorized ||
      !isCanonicalFeishuInbound(event) ||
      event.chatType !== "group" ||
      event.messageType !== "text" ||
      !observing ||
      group.tenantKey !== transport.tenantKey ||
      event.actorId !== observing.ownerId ||
      event.mentionedBot !==
        event.mentions.some((m) => m.openId === observing.botOpenId)
    )
      return { status: "ignored" };
    const check = () => {
      transport.check();
      checkGroup(group);
    };
    const sourceKey = event.messageId;
    const audience = {
      projectId: group.projectId,
      channelId: group.channelId,
      sourceKey,
    };
    check();
    if (group.tenantKey)
      store.recordGroupObservation({
        tenantKey: group.tenantKey,
        chatId: group.chatId,
        messageId: sourceKey,
        endpointId: observing.endpointId,
        eventId: event.eventId,
        actorId: event.actorId,
      });
    if (group.jobs.has(sourceKey) || store.hasGroupRoute(audience))
      return { status: "duplicate" };
    const send = (port, assertCurrent, text, uuid) => {
      assertCurrent();
      return port.sendText(
        { receiveId: group.chatId, receiveIdType: "chat_id", text, uuid },
        assertCurrent,
      );
    };
    const notice = async (reason, text) => {
      check();
      if (!store.recordGroupSelection({ ...audience, reason }))
        return { status: "duplicate" };
      await send(transport, check, text, randomUUID());
      return { status: "received", reason };
    };
    // Strip leading placeholders only for native bot mentions recognized
    // in the observing application.
    const botMentions = new Set(
      group.endpoints.flatMap(({ mentionIds }) =>
        mentionIds
          .filter((m) => m.appId === observing.appId)
          .map((m) => m.openId),
      ),
    );
    let text = event.text;
    if (group.tenantKey) {
      const mentionKeys = new Set(event.mentions.map((m) => m.key));
      const missingMention = [...text.matchAll(/@_user_[0-9]+\b/gu)].some(
        ([placeholder]) => !mentionKeys.has(placeholder),
      );
      const unresolvedTarget =
        !event.mentionedBot &&
        event.mentions.some(
          (m) => m.mentionedType !== "user" && !botMentions.has(m.openId),
        );
      // Copies observed by another app may have incomplete mention IDs.
      // Keep the observation without claiming the route or issuing a notice.
      if (missingMention || unresolvedTarget) return { status: "ignored" };
    }
    for (const mention of event.mentions)
      if (
        botMentions.has(mention.openId) &&
        mention.key &&
        text.trimStart().startsWith(mention.key + " ")
      )
        text = text.trimStart().slice(mention.key.length).trimStart();
    const { body, agentId } = routeCommand(text);
    const result = routeGroupMessage(
      {
        projectId: group.projectId,
        channel: {
          projectId: group.projectId,
          channelId: group.channelId,
          externalChatId: group.chatId,
          mainAgentId: group.mainAgentId,
          requireMention: observing.requireMention,
          kind: "group",
          status: "active",
        },
        agents: [...group.agents.keys()].map((agentId) => ({
          projectId: group.projectId,
          agentId,
          status: "active",
        })),
        endpointId: observing.endpointId,
        endpoints: group.endpoints.map((endpoint) => ({
          ...endpoint,
          status: "active",
        })),
        explicitAgentIds: agentId ? [agentId] : [],
        replySources: event.parentId
          ? store.groupReplySources({
              ...audience,
              externalChatId: group.chatId,
              endpointId: observing.endpointId,
              tenantKey: group.tenantKey,
              messageId: event.parentId,
            })
          : [],
      },
      event,
    );
    if (result.status === "rejected") return { status: "ignored" };
    if (result.status === "needs_selection")
      return notice(result.reason, selected(group, result.reason));
    if (!body?.trim())
      return notice(
        "invalid_target_command",
        selected(group, "invalid_target_command"),
      );
    if (
      /^\/(?:sessions|agents|owner|clear|new|stop|compact)(?:\s|$)/u.test(
        body.trimStart(),
      )
    )
      return notice(
        "unsupported_group_command",
        "当前群聊只支持 /to <对象 ID> <内容> 和引用路由。",
      );

    const agent = group.agents.get(result.target.agentId);
    const endpoint = group.tenantKey
      ? group.endpoints.find((e) => e.agentId === agent.agentId)
      : observing;
    const outbound = group.tenantKey
      ? endpointTransport(endpoint.appId)
      : transport;
    const checkJob = () => {
      check();
      outbound.check();
    };
    checkJob();
    group.jobs.set(sourceKey, { check: checkJob });
    try {
      const { enrollmentId } = await controller.enroll({
        scope: result.target,
        approvalId: agent.approvalId,
        authorizationVersion: 1,
        workspacePath: agent.workspacePath,
        providerProfileId: profileId,
        origin: "new-owned",
        accessMode: "read-only",
        audience: "new",
      });
      group.enrollments.add(enrollmentId);
      checkJob();
      const admission = await controller.dispatch({
        enrollmentId,
        authorizationVersion: 1,
        sourceKey,
        actorId: group.ownerId,
        body,
        references: [],
        target: { ownerId: endpoint.ownerId, endpointId: endpoint.endpointId },
        sendTarget: {
          approvalId: agent.approvalId,
          approvalRevision: 1,
          bindingRevision: endpoint.bindingRevision,
          appId: endpoint.appId,
          brand: "feishu",
          externalChatId: group.chatId,
          chatType: "group",
          targetId: group.chatId,
        },
      });
      if (admission.state === "duplicate") return { status: "duplicate" };
      const settled = await controller.wait({
        dispatchId: admission.dispatchId,
      });
      if (settled.outboxId) {
        const delivery = await deliver(
          settled.outboxId,
          group,
          endpoint,
          (text, uuid) => send(outbound, checkJob, text, uuid),
          checkJob,
        );
        return { status: "received", delivery };
      }
      return notice(
        settled.code ?? settled.state,
        "群聊对象暂未完成此请求，请检查会话状态。",
      );
    } finally {
      group.jobs.delete(sourceKey);
    }
  }

  function endpointTransport(appId) {
    const slot = connections.get(appId);
    if (!slot?.connected) throw denied();
    const epoch = slot.epoch;
    return {
      appId,
      check() {
        if (
          closed ||
          connections.get(appId) !== slot ||
          !slot.connected ||
          slot.epoch !== epoch
        )
          throw denied();
      },
      sendText: (input, assertCurrent) =>
        createFeishuEgressDiagnostic(input.uuid, () => {
          assertCurrent();
          return true;
        }).run(() => slot.connection.sendText(input)),
    };
  }

  const service = Object.freeze({
    startEndpoints(createConnection) {
      if (closed || !applications.size) return Promise.resolve();
      endpointStartup ??= Promise.allSettled(
        [...applications.values()].map(
          async ({ appId, projectId, tenantKey, botId }) => {
            if (!applicationAvailable(appId, core.snapshot())) throw denied();
            const slot = { epoch: 0, connected: false, connection: null };
            connections.set(appId, slot);
            slot.creation = createConnection({
              appId,
              groupIdentity: { appId, tenantKey, botId },
              onHealth({ status }) {
                const connected = status === "connected";
                if (slot.connected !== connected) slot.epoch++;
                slot.connected = connected;
              },
              onMessage(event, context) {
                if (
                  closed ||
                  !slot.connected ||
                  context?.tenantKey !== tenantKey
                )
                  return { status: "ignored" };
                const transport = endpointTransport(appId);
                return service.receive(projectId, event, {
                  ...transport,
                  tenantKey,
                  check() {
                    context.check();
                    transport.check();
                  },
                });
              },
            });
            const connection = await slot.creation;
            slot.connection = connection;
            if (!closed) await connection.connect();
          },
        ),
      ).then(async (results) => {
        if (results.some((r) => r.status === "rejected")) {
          await service.close();
          throw new Error("Group application startup failed");
        }
      });
      return endpointStartup;
    },
    receive(projectId, event, transport) {
      if (closed) return Promise.resolve({ status: "ignored" });
      const group = byChat.get(key(projectId, event.chatId));
      if (!group) return Promise.resolve({ status: "ignored" });
      const operation = route(group, event, transport).catch((error) => {
        if (error?.code === "authorization_revoked")
          return { status: "ignored" };
        throw error;
      });
      operations.add(operation);
      void operation.then(
        () => operations.delete(operation),
        () => operations.delete(operation),
      );
      return operation;
    },
    close() {
      if (closing) return closing;
      closed = true;
      unsubscribe();
      closing = (async () => {
        try {
          const [stops, , disconnects] = await Promise.all([
            Promise.allSettled([controller.close(), ...retirements]),
            Promise.allSettled(operations),
            Promise.allSettled(
              [...connections.values()].map(async (slot) => {
                const connection =
                  slot.connection ?? (await slot.creation.catch(() => null));
                await connection?.close();
              }),
            ),
          ]);
          if (
            disconnects.some((r) => r.status === "rejected") ||
            stops.some(
              (item) =>
                item.status === "rejected" || item.value.state !== "stopped",
            )
          )
            throw new Error("Group shutdown unconfirmed");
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
