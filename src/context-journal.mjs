// Trusted controller adapter. Never accept project/channel/agent scope from tool arguments.
export class ContextJournal {
  constructor(service, projectIds) {
    this.service = service;
    this.projectIds = new Set(projectIds);
  }
  supports(p, d) {
    return (
      this.projectIds.has(p.id) &&
      p.status === "active" &&
      d.kind === "message" &&
      ["feishu", "feishu-recovered"].includes(d.source?.source) &&
      d.source.actorId === p.ownerId &&
      typeof d.source.chatId === "string" &&
      !!d.source.chatId &&
      (d.source.chatType !== "group" ||
        p.allowedChatIds.includes(d.source.chatId))
    );
  }
  scope(p, d) {
    if (!this.supports(p, d))
      throw new Error("Conversation scope is not authorized");
    return {
      projectId: p.id,
      channelId: `${d.source.chatType === "group" ? "group" : "private"}:${d.source.chatId}`,
      agentId: d.target?.id ?? "owner",
    };
  }
  async record(p, d) {
    const body = d.source?.text;
    if (
      typeof body !== "string" ||
      !body.trim() ||
      body.includes("\0") ||
      !body.isWellFormed() ||
      Buffer.byteLength(body) > 200000
    ) {
      const error = new Error("Message cannot be stored losslessly");
      error.code = "context_input_invalid";
      throw error;
    }
    const scope = this.scope(p, d),
      control = this.service.control;
    await control("registerAgent", { projectId: p.id, agentId: "owner" });
    await control("registerAgent", { projectId: p.id, agentId: scope.agentId });
    await control("registerChannel", {
      projectId: p.id,
      channelId: scope.channelId,
      kind: d.source.chatType === "group" ? "group" : "private",
      mainAgentId: "owner",
    });
    const record = await control("append", {
      scope: { ...scope, agentId: "owner" },
      input: {
        sourceKey: d.source.messageId ?? d.source.eventId,
        actorId: d.source.actorId,
        targetAgentId: scope.agentId,
        body: d.source.text,
      },
    });
    return { messageId: record.messageId, taskId: record.taskId, scope };
  }
  async grant(p, d) {
    const { scope } = await this.record(p, d);
    return this.service.control("grant", { scope, options: { ttlMs: 60000 } });
  }
  async read(p, d, options = {}) {
    return this.request(p, d, "read", options);
  }
  async message(p, d, messageId, options = {}) {
    return this.request(p, d, "message", { ...options, messageId });
  }
  async request(p, d, tool, options) {
    const token = await this.grant(p, d);
    try {
      const response = await fetch(this.service.endpoint + "/v1/context", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + token,
        },
        body: JSON.stringify({ ...options, tool }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error("Scoped context read failed");
      return (await response.json()).result;
    } finally {
      await this.service.control("revoke", { token });
    }
  }
}
