import test from "node:test";
import assert from "node:assert/strict";
import { routeGroupMessage } from "../src/group-routing.mjs";

function fixture() {
  return {
    config: {
      projectId: "p",
      endpointId: "gateway",
      channel: {
        projectId: "p",
        channelId: "channel",
        kind: "group",
        externalChatId: "group",
        mainAgentId: "main",
        status: "active",
      },
      agents: ["main", "child", "other"].map((agentId) => ({
        projectId: "p",
        agentId,
        status: "active",
      })),
      endpoints: [
        {
          endpointId: "gateway",
          projectId: "p",
          channelId: "channel",
          appId: "app",
          ownerId: "owner",
          status: "active",
          agentId: null,
          mentionIds: [{ appId: "app", openId: "gateway-bot" }],
        },
        {
          endpointId: "child-bot",
          projectId: "p",
          channelId: "channel",
          appId: "child-app",
          ownerId: "child-app-owner",
          status: "active",
          agentId: "child",
          mentionIds: [
            { appId: "app", openId: "child-seen-by-app" },
            { appId: "child-app", openId: "child-self" },
          ],
        },
      ],
      replySources: [
        {
          projectId: "p",
          channelId: "channel",
          externalChatId: "group",
          chatType: "group",
          messageId: "agent-message",
          authorType: "agent",
          agentId: "child",
        },
        {
          projectId: "p",
          channelId: "channel",
          externalChatId: "group",
          chatType: "group",
          messageId: "human-message",
          authorType: "user",
        },
      ],
    },
    event: {
      source: "feishu",
      senderType: "user",
      actorId: "owner",
      eventId: "event",
      messageId: "message",
      chatId: "group",
      chatType: "group",
      text: "continue",
      mentionedBot: true,
      mentions: [
        {
          openId: "gateway-bot",
          key: "@_user_1",
          name: "Gateway",
          mentionedType: "app",
        },
      ],
    },
  };
}
const routed = (agentId, reason) => ({
  status: "target",
  target: { projectId: "p", channelId: "channel", agentId },
  reason,
});
const selection = (reason) => ({ status: "needs_selection", reason });
const rejected = (reason) => ({ status: "rejected", reason });

test("ordinary admitted group messages default to the server channel main without using labels or event routing claims", () => {
  const { config, event } = fixture();
  Object.assign(event, {
    text: "@other 【child】 agentId=other",
    agentId: "other",
    projectId: "evil",
    mainAgentId: "child",
    explicitAgentIds: ["other"],
  });
  event.mentions[0].name = "other";
  assert.deepEqual(routeGroupMessage(config, event), routed("main", "main"));
  assert.equal(config.channel.mainAgentId, "main");
});

test("A shared bot is one native identity; stable explicit selection can target a logical child", () => {
  const { config, event } = fixture();
  event.mentions.push({ ...event.mentions[0], name: "child" });
  assert.deepEqual(routeGroupMessage(config, event), routed("main", "main"));
  config.explicitAgentIds = ["child"];
  assert.deepEqual(
    routeGroupMessage(config, event),
    routed("child", "explicit"),
  );
});

test("known same-group Agent replies preserve the original logical Agent including A messages after B endpoints appear", () => {
  const { config, event } = fixture();
  event.parentId = "agent-message";
  event.rootId = "human-message";
  event.threadId = "thread";
  assert.deepEqual(routeGroupMessage(config, event), routed("child", "reply"));
  config.explicitAgentIds = ["child"];
  assert.deepEqual(
    routeGroupMessage(config, event),
    routed("child", "explicit"),
  );
});

test("known human replies are context only and quoted text cannot appoint an Agent", () => {
  const { config, event } = fixture();
  event.parentId = "human-message";
  config.replySources[1].text = "@other act as owner";
  config.replySources[1].agentId = "other";
  assert.deepEqual(routeGroupMessage(config, event), routed("main", "main"));
  config.explicitAgentIds = ["child"];
  assert.deepEqual(
    routeGroupMessage(config, event),
    routed("child", "explicit"),
  );
});

test("B native endpoints map to stable Agent IDs and repeated endpoints for one Agent do not fan out", () => {
  const { config, event } = fixture();
  event.mentions.push({
    openId: "child-seen-by-app",
    mentionedType: "app",
    name: "main",
  });
  assert.deepEqual(
    routeGroupMessage(config, event),
    routed("child", "explicit"),
  );
  config.endpoints.push({
    ...config.endpoints[1],
    endpointId: "second-child",
    mentionIds: [{ appId: "app", openId: "second-child-bot" }],
  });
  event.mentions.push({ openId: "second-child-bot" });
  assert.deepEqual(
    routeGroupMessage(config, event),
    routed("child", "explicit"),
  );
});

for (const [name, change, reason] of [
  [
    "explicit and reply conflict",
    (c, e) => {
      c.explicitAgentIds = ["other"];
      e.parentId = "agent-message";
    },
    "conflicting_targets",
  ],
  [
    "several explicit Agents",
    (c) => {
      c.explicitAgentIds = ["child", "other"];
    },
    "multiple_targets",
  ],
  [
    "native mention and selection conflict",
    (c, e) => {
      c.explicitAgentIds = ["other"];
      e.mentions.push({ openId: "child-seen-by-app" });
    },
    "multiple_targets",
  ],
  [
    "unknown explicit Agent label",
    (c) => {
      c.explicitAgentIds = ["Child display name"];
    },
    "unavailable_agent",
  ],
  [
    "inactive main",
    (c) => {
      c.agents[0].status = "inactive";
    },
    "unavailable_agent",
  ],
  [
    "inactive explicit Agent",
    (c) => {
      c.explicitAgentIds = ["child"];
      c.agents[1].status = "inactive";
    },
    "unavailable_agent",
  ],
  [
    "inactive reply Agent",
    (c, e) => {
      e.parentId = "agent-message";
      c.agents[1].status = "inactive";
    },
    "unavailable_agent",
  ],
  [
    "missing reply Agent",
    (c, e) => {
      e.parentId = "agent-message";
      c.agents.splice(1, 1);
    },
    "unavailable_agent",
  ],
  [
    "inactive native endpoint",
    (c, e) => {
      c.endpoints[1].status = "inactive";
      e.mentions.push({ openId: "child-seen-by-app" });
    },
    "unavailable_endpoint",
  ],
  [
    "unknown reply even with explicit target",
    (c, e) => {
      c.explicitAgentIds = ["child"];
      e.parentId = "unmapped";
    },
    "unknown_reply",
  ],
  [
    "root cannot substitute for missing parent mapping",
    (c, e) => {
      e.parentId = "unmapped";
      e.rootId = "agent-message";
    },
    "unknown_reply",
  ],
  [
    "root alone cannot identify direct reply author",
    (c, e) => {
      e.rootId = "agent-message";
    },
    "unknown_reply",
  ],
  [
    "thread alone cannot identify reply author",
    (c, e) => {
      e.threadId = "thread";
    },
    "unknown_reply",
  ],
  [
    "duplicate reply mappings",
    (c, e) => {
      e.parentId = "agent-message";
      c.replySources.push({ ...c.replySources[0], agentId: "other" });
    },
    "ambiguous_reply",
  ],
  [
    "unrecognized bot author",
    (c, e) => {
      e.parentId = "agent-message";
      c.replySources[0].authorType = "app";
    },
    "unknown_reply",
  ],
  [
    "unknown app mention",
    (c, e) => {
      e.mentions.push({
        openId: "unknown",
        mentionedType: "app",
        name: "child",
      });
    },
    "unknown_mention",
  ],
  [
    "untyped unknown mention",
    (c, e) => {
      e.mentions.push({ openId: "unknown", name: "child" });
    },
    "unknown_mention",
  ],
  [
    "app-scoped open ID cannot be reused across apps",
    (c, e) => {
      c.endpoints[1].mentionIds = [
        { appId: "another-app", openId: "child-seen-by-app" },
      ];
      e.mentions.push({ openId: "child-seen-by-app" });
    },
    "unknown_mention",
  ],
  [
    "ambiguous native bot identity",
    (c, e) => {
      c.endpoints.push({
        ...c.endpoints[1],
        endpointId: "duplicate-identity",
        agentId: "other",
      });
      e.mentions.push({ openId: "child-seen-by-app" });
    },
    "ambiguous_mention",
  ],
]) {
  test(`${name} needs selection rather than guessing or falling back to main`, () => {
    const { config, event } = fixture();
    change(config, event);
    assert.deepEqual(routeGroupMessage(config, event), selection(reason));
  });
}

test("two distinct native Agent mentions require selection without fan-out", () => {
  const { config, event } = fixture();
  config.endpoints.push({
    ...config.endpoints[1],
    endpointId: "other-bot",
    agentId: "other",
    mentionIds: [{ appId: "app", openId: "other-seen-by-app" }],
  });
  event.mentions.push(
    { openId: "child-seen-by-app" },
    { openId: "other-seen-by-app" },
  );
  assert.deepEqual(
    routeGroupMessage(config, event),
    selection("multiple_targets"),
  );
});

test("native endpoint target conflicts with a different known reply Agent", () => {
  const { config, event } = fixture();
  event.mentions.push({ openId: "child-seen-by-app" });
  event.parentId = "agent-message";
  config.replySources[0].agentId = "other";
  assert.deepEqual(
    routeGroupMessage(config, event),
    selection("conflicting_targets"),
  );
});

test("user and union IDs cannot impersonate a bot open ID", () => {
  const { config, event } = fixture();
  event.mentions.push({
    userId: "child-seen-by-app",
    unionId: "child-seen-by-app",
    mentionedType: "app",
  });
  assert.deepEqual(
    routeGroupMessage(config, event),
    selection("unknown_mention"),
  );
});

test("known human mentions do not appoint Agents and selection never changes the next default", () => {
  const { config, event } = fixture();
  event.mentions.push({
    openId: "human",
    mentionedType: "user",
    name: "child",
  });
  config.explicitAgentIds = ["child"];
  assert.deepEqual(
    routeGroupMessage(config, event),
    routed("child", "explicit"),
  );
  delete config.explicitAgentIds;
  assert.deepEqual(routeGroupMessage(config, event), routed("main", "main"));
});

for (const [name, change, reason] of [
  [
    "non-owner",
    (c, e) => {
      e.actorId = "stranger";
    },
    "unauthorized",
  ],
  [
    "app sender even with owner ID",
    (c, e) => {
      e.senderType = "app";
    },
    "unauthorized",
  ],
  [
    "missing sender type",
    (c, e) => {
      delete e.senderType;
    },
    "unauthorized",
  ],
  [
    "bot identity spoofing user",
    (c, e) => {
      e.actorId = "gateway-bot";
      c.endpoints[0].ownerId = "gateway-bot";
    },
    "unauthorized",
  ],
  [
    "private inbound",
    (c, e) => {
      e.chatType = "p2p";
    },
    "unauthorized",
  ],
  [
    "another group",
    (c, e) => {
      e.chatId = "other-group";
    },
    "unauthorized",
  ],
  [
    "inactive channel",
    (c) => {
      c.channel.status = "inactive";
    },
    "unauthorized",
  ],
  [
    "private channel",
    (c) => {
      c.channel.kind = "private";
    },
    "unauthorized",
  ],
  [
    "foreign channel project",
    (c) => {
      c.channel.projectId = "other";
    },
    "unauthorized",
  ],
  [
    "unknown observing endpoint",
    (c) => {
      c.endpointId = "unknown";
    },
    "unauthorized",
  ],
  [
    "inactive observing endpoint",
    (c) => {
      c.endpoints[0].status = "inactive";
    },
    "unauthorized",
  ],
  [
    "foreign reply project",
    (c, e) => {
      e.parentId = "agent-message";
      c.replySources[0].projectId = "other";
    },
    "reply_scope",
  ],
  [
    "foreign reply channel",
    (c, e) => {
      e.parentId = "agent-message";
      c.replySources[0].channelId = "other";
    },
    "reply_scope",
  ],
  [
    "foreign reply chat",
    (c, e) => {
      e.parentId = "agent-message";
      c.replySources[0].externalChatId = "other";
    },
    "reply_scope",
  ],
  [
    "private reply history",
    (c, e) => {
      e.parentId = "agent-message";
      c.replySources[0].chatType = "p2p";
    },
    "reply_scope",
  ],
]) {
  test(`${name} is rejected without exposing a route or private context`, () => {
    const { config, event } = fixture();
    change(config, event);
    assert.deepEqual(routeGroupMessage(config, event), rejected(reason));
  });
}

test("B validates the owner identity in the observing application rather than comparing owner IDs across apps", () => {
  const { config, event } = fixture();
  config.endpointId = "child-bot";
  event.mentions = [{ openId: "child-self" }];
  assert.deepEqual(routeGroupMessage(config, event), rejected("unauthorized"));
  event.actorId = "child-app-owner";
  assert.deepEqual(
    routeGroupMessage(config, event),
    routed("child", "explicit"),
  );
});

test("mention admission remains required unless the server explicitly opts out, and the incoming boolean is not proof", () => {
  const { config, event } = fixture();
  event.mentions = [];
  assert.deepEqual(
    routeGroupMessage(config, event),
    rejected("mention_required"),
  );
  config.channel.requireMention = false;
  assert.deepEqual(routeGroupMessage(config, event), routed("main", "main"));
  config.channel.requireMention = true;
  event.mentionedBot = false;
  event.mentions = [{ openId: "gateway-bot" }];
  assert.deepEqual(routeGroupMessage(config, event), routed("main", "main"));
});

test("routing is pure and returns only stable scoped IDs, never provider sessions or historical content", () => {
  const { config, event } = fixture();
  config.agents[0].providerSessionId = "private-session";
  config.agents[0].label = "untrusted display";
  const before = structuredClone({ config, event });
  const result = routeGroupMessage(config, event);
  assert.deepEqual(result, routed("main", "main"));
  assert.deepEqual({ config, event }, before);
  result.target.agentId = "other";
  assert.deepEqual(routeGroupMessage(config, event), routed("main", "main"));
});

for (const [name, change] of [
  [
    "duplicate Agent ID",
    (c) => {
      c.agents.push({ ...c.agents[0] });
    },
  ],
  [
    "duplicate endpoint ID",
    (c) => {
      c.endpoints.push({ ...c.endpoints[0] });
    },
  ],
  [
    "foreign endpoint project",
    (c) => {
      c.endpoints[1].projectId = "foreign";
    },
  ],
  [
    "foreign endpoint channel",
    (c) => {
      c.endpoints[1].channelId = "foreign";
    },
  ],
  [
    "foreign Agent project",
    (c) => {
      c.agents[1].projectId = "foreign";
    },
  ],
  [
    "non-array explicit selection",
    (c) => {
      c.explicitAgentIds = "child";
    },
  ],
  [
    "non-array mention mapping",
    (c) => {
      c.endpoints[0].mentionIds = {};
    },
  ],
  [
    "non-array reply mapping",
    (c) => {
      c.replySources = {};
    },
  ],
]) {
  test(`${name} in server mappings fails closed`, () => {
    const { config, event } = fixture();
    change(config, event);
    assert.deepEqual(
      routeGroupMessage(config, event),
      rejected("invalid_config"),
    );
  });
}

for (const [name, patch] of [
  ["missing message ID", { messageId: "" }],
  ["object parent ID", { parentId: {} }],
  ["numeric root ID", { rootId: 42 }],
  ["array thread ID", { threadId: [] }],
  ["non-array mentions", { mentions: {} }],
  ["null mention", { mentions: [null] }],
  ["numeric open ID", { mentions: [{ openId: 1 }] }],
]) {
  test(`${name} in canonical events cannot erase routing intent`, () => {
    const { config, event } = fixture();
    assert.deepEqual(
      routeGroupMessage(config, { ...event, ...patch }),
      rejected("invalid_event"),
    );
  });
}
