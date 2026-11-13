/**
 * Pure, synchronous shadow router. No dispatch, history reads or state changes.
 *
 * routeGroupMessage(config, event) ->
 *   {status: "target", target: {projectId, channelId, agentId}, reason}
 *   {status: "needs_selection", reason} for admitted but ambiguous/unavailable routes
 *   {status: "rejected", reason} for invalid input, admission or reply-scope failures
 *
 * config is a SERVER snapshot, never a message/tool argument:
 * - projectId; channel: {projectId, channelId, kind: "group", externalChatId,
 *   mainAgentId, status: "active", requireMention?: boolean} (defaults to true).
 * - agents: [{projectId, agentId, status}]; IDs are unique within this project.
 * - endpointId identifies the observing connection; endpoints are scoped to this
 *   project/channel: [{endpointId, projectId, channelId, appId, ownerId, status,
 *   agentId: string|null, mentionIds: [{appId, openId}]}]. ownerId is confirmed
 *   separately in EACH observing app; mention open IDs are also app-scoped.
 *   A's shared gateway has agentId:null: its native @ is admission, not a set
 *   of simulated Agent identities. B endpoints map to stable logical agentIds.
 * - explicitAgentIds?: string[] comes from a server-validated stable selection
 *   or command parser, never from matching display names or quoted body text.
 * - replySources?: [{projectId, channelId, externalChatId, chatType, messageId,
 *   authorType: "agent"|"user", agentId?}] is a trusted persisted external-message
 *   mapping, including old A messages. It must not be synthesized from quotes.
 *
 * event is FeishuConnection's canonical user event: source, senderType, actorId,
 * eventId, messageId, chatId, chatType, text, mentions:[{openId?, userId?, unionId?,
 * mentionedType?, key?, name?, tenantKey?}], parentId?, rootId?, threadId?. Labels,
 * text, mentionedBot and event-supplied routing/scope fields confer no authority.
 * Direct parent mappings determine reply targets; root/thread alone cannot prove
 * an Agent author. Known ordinary-user replies are context, not target changes.
 *
 * Targets contain NO provider/private-session identifiers or history. Integrating
 * this module with live dispatch requires audience-isolated sessions plus fresh
 * authorization at execution; legacy shared private/group contexts are unsafe.
 */
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const id = (v) =>
  typeof v === "string" &&
  v.length > 0 &&
  v.trim() === v &&
  !/[\x00-\x1f\x7f]/.test(v);
const unique = (items, key) =>
  new Set(items.map((v) => v[key])).size === items.length;
const selection = (reason) => ({ status: "needs_selection", reason });
const rejected = (reason) => ({ status: "rejected", reason });

function validConfig(c) {
  return (
    record(c) &&
    id(c.projectId) &&
    record(c.channel) &&
    id(c.channel.channelId) &&
    id(c.channel.externalChatId) &&
    id(c.channel.mainAgentId) &&
    Array.isArray(c.agents) &&
    c.agents.every(
      (a) => record(a) && a.projectId === c.projectId && id(a.agentId),
    ) &&
    unique(c.agents, "agentId") &&
    Array.isArray(c.endpoints) &&
    c.endpoints.every(
      (e) =>
        record(e) &&
        id(e.endpointId) &&
        e.projectId === c.projectId &&
        e.channelId === c.channel.channelId &&
        id(e.appId) &&
        id(e.ownerId) &&
        (e.agentId === null || id(e.agentId)) &&
        Array.isArray(e.mentionIds) &&
        e.mentionIds.length > 0 &&
        e.mentionIds.every((m) => record(m) && id(m.appId) && id(m.openId)),
    ) &&
    unique(c.endpoints, "endpointId") &&
    (c.explicitAgentIds === undefined ||
      (Array.isArray(c.explicitAgentIds) && c.explicitAgentIds.every(id))) &&
    (c.replySources === undefined ||
      (Array.isArray(c.replySources) &&
        c.replySources.every((r) => record(r) && id(r.messageId))))
  );
}
function validEvent(e) {
  return (
    record(e) &&
    id(e.eventId) &&
    id(e.messageId) &&
    id(e.chatId) &&
    typeof e.text === "string" &&
    e.text.trim().length > 0 &&
    ["parentId", "rootId", "threadId"].every(
      (key) => e[key] === undefined || id(e[key]),
    ) &&
    Array.isArray(e.mentions) &&
    e.mentions.every(
      (m) =>
        record(m) &&
        ["openId", "userId", "unionId"].some((key) => id(m[key])) &&
        ["openId", "userId", "unionId"].every(
          (key) => m[key] === undefined || id(m[key]),
        ),
    )
  );
}

export function routeGroupMessage(config, event) {
  if (!validConfig(config)) return rejected("invalid_config");
  if (!validEvent(event)) return rejected("invalid_event");
  const { projectId, channel, endpoints, agents } = config;
  const observing = endpoints.find((e) => e.endpointId === config.endpointId);
  if (
    channel.projectId !== projectId ||
    channel.kind !== "group" ||
    channel.status !== "active" ||
    event.chatType !== "group" ||
    event.chatId !== channel.externalChatId ||
    event.source !== "feishu" ||
    event.senderType !== "user" ||
    !observing ||
    observing.status !== "active" ||
    event.actorId !== observing.ownerId
  )
    return rejected("unauthorized");
  const identities = (endpoint) =>
    endpoint.mentionIds
      .filter((m) => m.appId === observing.appId)
      .map((m) => m.openId);
  // Defense in depth against bot events mislabeled as users at an adapter edge.
  if (endpoints.some((e) => identities(e).includes(event.actorId)))
    return rejected("unauthorized");
  if (
    channel.requireMention !== false &&
    !event.mentions.some((m) => identities(observing).includes(m.openId))
  )
    return rejected("mention_required");

  let replyAgent;
  if (event.parentId !== undefined) {
    const matches = (config.replySources ?? []).filter(
      (r) => r.messageId === event.parentId,
    );
    if (
      matches.some(
        (r) =>
          r.projectId !== projectId ||
          r.channelId !== channel.channelId ||
          r.externalChatId !== channel.externalChatId ||
          r.chatType !== "group",
      )
    )
      return rejected("reply_scope");
    if (matches.length === 0) return selection("unknown_reply");
    if (matches.length !== 1) return selection("ambiguous_reply");
    const reply = matches[0];
    if (reply.authorType === "agent") {
      if (!id(reply.agentId)) return selection("unknown_reply");
      replyAgent = reply.agentId;
    } else if (reply.authorType !== "user") return selection("unknown_reply");
  } else if (event.rootId !== undefined || event.threadId !== undefined) {
    return selection("unknown_reply");
  }

  const explicit = new Set(config.explicitAgentIds ?? []);
  for (const mention of event.mentions) {
    const matches = endpoints.filter((e) =>
      identities(e).includes(mention.openId),
    );
    if (matches.length > 1) return selection("ambiguous_mention");
    if (!matches.length) {
      if (mention.mentionedType !== "user") return selection("unknown_mention");
      continue;
    }
    const endpoint = matches[0];
    if (endpoint.status !== "active") return selection("unavailable_endpoint");
    if (endpoint.agentId !== null) explicit.add(endpoint.agentId);
  }
  if (explicit.size > 1) return selection("multiple_targets");
  const explicitAgent = [...explicit][0];
  const active = (agentId) =>
    agents.some((a) => a.agentId === agentId && a.status === "active");
  if (
    (explicitAgent && !active(explicitAgent)) ||
    (replyAgent && !active(replyAgent))
  )
    return selection("unavailable_agent");
  if (explicitAgent && replyAgent && explicitAgent !== replyAgent)
    return selection("conflicting_targets");
  const agentId = explicitAgent ?? replyAgent ?? channel.mainAgentId;
  if (!active(agentId)) return selection("unavailable_agent");
  return {
    status: "target",
    target: { projectId, channelId: channel.channelId, agentId },
    reason: explicitAgent ? "explicit" : replyAgent ? "reply" : "main",
  };
}
