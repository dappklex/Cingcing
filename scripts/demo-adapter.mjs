const now = Date.now();
const projects = [
  {
    id: "p1",
    name: "Cingcing 移动协作",
    profile: "focus",
    status: "active",
    connectionStatus: "connected",
    workspacePath: "/projects/cingcing",
    worktreeId: "r1",
    terminalHandle: "t1",
    harness: "codex",
    ownerId: "demo",
    appId: "demo1",
    allowedChatIds: [],
    nextCheckAt: now + 900000,
  },
  {
    id: "p2",
    name: "依赖与安全巡检",
    profile: "routine",
    status: "active",
    connectionStatus: "connected",
    workspacePath: "/projects/dependencies",
    worktreeId: "r2",
    terminalHandle: "t2",
    harness: "codex",
    ownerId: "demo",
    appId: "demo2",
    allowedChatIds: [],
    nextCheckAt: now + 3600000,
  },
  {
    id: "p3",
    name: "个人网站改版",
    profile: "standard",
    status: "paused",
    connectionStatus: "offline",
    workspacePath: "/projects/portfolio",
    worktreeId: "r3",
    terminalHandle: "t3",
    harness: "codex",
    ownerId: "demo",
    appId: "demo3",
    allowedChatIds: [],
    nextCheckAt: now + 86400000,
  },
];
const state = {
  projects,
  messages: [
    {
      id: "m1",
      projectId: "p1",
      direction: "outbound",
      kind: "message",
      text: "消息收发已经接通，正在验证断线恢复。接下来会检查隔天回复和重复点击，确保同一决定只执行一次。",
      status: "sent",
      createdAt: now - 1800000,
    },
    {
      id: "m2",
      projectId: "p2",
      direction: "outbound",
      kind: "message",
      text: "本周检查已完成，未发现需要立即处理的问题。两项普通更新已记录，将在下次周报中一起说明。",
      status: "sent",
      createdAt: now - 7200000,
    },
    {
      id: "m3",
      projectId: "p1",
      direction: "inbound",
      kind: "message",
      text: "先把现有项目的完整沟通体验做好，再扩展其他 harness。",
      status: "received",
      createdAt: now - 900000,
    },
  ],
  decisions: [
    {
      id: "d1",
      projectId: "p1",
      title: "离线期间的回复如何处理？",
      context:
        "你上次希望手机和桌面能同时使用。现在消息接收已打通，需要确定电脑离线时的行为。",
      recommendation:
        "先保存消息，电脑上线后交给负责人处理，并明确显示等待状态。",
      options: [{ id: "a", label: "按建议做" }],
      status: "pending",
      version: 1,
      expiresAt: now + 86400000,
    },
  ],
  deliveries: [],
  onboardings: [],
  settings: {
    timezone: "Asia/Shanghai",
    quietStart: 22,
    quietEnd: 8,
    dailyBudget: 10,
  },
};
window.orca = {
  host: {
    call: async (_method, { name, input }) => {
      if (name === "snapshot") return { output: structuredClone(state) };
      if (name === "workspaces")
        return {
          output: projects.map((p) => ({
            id: p.worktreeId,
            path: p.workspacePath,
            displayName: p.name,
          })),
        };
      if (name === "terminals")
        return {
          output: [
            {
              handle: "t1",
              title: "Codex · 项目负责人",
              agentIdentity: "codex",
              worktreeId: input.worktreeId,
            },
          ],
        };
      if (name === "settings") {
        state.settings = input;
        return { output: input };
      }
      if (name === "status") {
        state.projects.find((p) => p.id === input.id).status = input.status;
        return { output: { ok: true } };
      }
      if (name === "policy") {
        Object.assign(
          state.projects.find((p) => p.id === input.id),
          input,
        );
        return { output: { ok: true } };
      }
      if (["bind", "register"].includes(name))
        throw new Error("这是本地演示，请在 Orca 插件中接入真实项目。");
      return { output: { ok: true } };
    },
  },
};
document.querySelector(".beta").textContent = "本地演示";
