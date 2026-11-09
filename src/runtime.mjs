import { randomUUID, randomBytes } from "node:crypto";
import {
  mkdir,
  writeFile,
  readFile,
  lstat,
  chmod,
  realpath,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  createProject,
  communicationPolicy,
  applyDecision,
  decisionCard,
  nextFollowUps,
  canNotify,
  ownerPrompt,
} from "./core.mjs";

const execute = promisify(execFile);
const clean = (value) => JSON.parse(JSON.stringify(value));
const nonempty = (value, name, max = 16000) => {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`${name} 不能为空且不能超过 ${max} 字符。`);
  return value;
};

async function isPlainFolder(error, workspacePath) {
  if (
    error.code !== 128 ||
    !/^fatal: not a git repository \(or any (?:of the parent directories\): \.git|parent up to mount point [^\n]+\))\n/.test(
      error.stderr ?? "",
    )
  )
    return false;
  // Invalid .git directories can produce the same diagnostic as a plain folder.
  // Check real ancestors too, including when the workspace itself is a symlink.
  let folder = await realpath(workspacePath);
  while (true) {
    try {
      await lstat(join(folder, ".git"));
      return false;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    const parent = dirname(folder);
    if (parent === folder) return true;
    folder = parent;
  }
}

export class Runtime {
  constructor({
    store,
    secrets,
    orca,
    connectionFactory,
    native,
    clock = Date.now,
    cliPath,
    onChange = () => {},
  }) {
    Object.assign(this, {
      store,
      secrets,
      orca,
      connectionFactory,
      native,
      clock,
      cliPath,
      onChange,
    });
    this.nativeReads = new Map();
    this.connections = new Map();
    this.tokens = new Map();
    this.tail = Promise.resolve();
    this.endpoint = "";
    this.closed = false;
    this.connecting = new Set();
    this.unreadyProjects = new Set();
    this.stopped = new Promise((resolve) => {
      this.signalStop = resolve;
    });
  }
  assertOpen() {
    if (this.closed) throw new Error("通讯服务已关闭。");
  }
  serial(fn) {
    const next = this.tail.then(() => {
      this.assertOpen();
      return fn();
    });
    this.tail = next.catch(() => {});
    return next;
  }
  project(id) {
    const p = this.store.snapshot().projects.find((p) => p.id === id);
    if (!p) throw new Error("项目不存在。");
    return p;
  }
  async change(fn) {
    const result = await this.store.transact(fn);
    this.onChange();
    return result;
  }
  async recover() {
    await this.change((s) => {
      for (const item of [...s.deliveries, ...s.messages])
        if (item.status === "sending") item.status = "uncertain";
      for (const p of s.projects) {
        p.connectionStatus = "offline";
        const bootstrap = s.deliveries
          .filter((d) => d.projectId === p.id && d.kind === "bootstrap")
          .at(-1);
        if (bootstrap)
          p.bootstrapStatus = ["input_accepted", "turn_started"].includes(
            bootstrap.status,
          )
            ? "delivered"
            : ["uncertain", "blocked"].includes(bootstrap.status)
              ? "failed"
              : "queued";
      }
      for (const o of s.onboardings ?? [])
        if (["authorizing", "creating"].includes(o.status)) {
          o.status = "interrupted";
          o.error = "初始化被重启中断，请检查已创建资源后重试。";
        }
      s.settings ??= {
        timezone: "Asia/Shanghai",
        quietStart: 22,
        quietEnd: 8,
        dailyBudget: 10,
      };
    });
  }
  async start() {
    return this.serial(() => this.startNow());
  }
  async startNow() {
    this.assertOpen();
    await this.recover();
    const prepared = [];
    const projects = this.store.snapshot().projects;
    for (const p of projects)
      if (p.status === "active") this.unreadyProjects.add(p.id);
    // Prepare every token/file before any restored task can reach an agent.
    for (const p of projects) {
      this.assertOpen();
      try {
        let token = await this.secrets.get(`token:${p.id}`);
        this.assertOpen();
        if (!token) {
          token = randomBytes(32).toString("hex");
          await this.secrets.set(`token:${p.id}`, token);
        }
        this.tokens.set(p.id, token);
        if (p.status === "active") {
          await this.writeConnection(p);
          prepared.push(p.id);
        }
      } catch {
        this.assertOpen();
        await this.markError(
          p.id,
          "无法恢复本机连接配置，请检查凭证与项目目录。",
        );
      }
    }
    for (const id of prepared) {
      this.assertOpen();
      try {
        await this.connectNow(id);
        await this.ensureBootstrapNow(id);
      } catch {
        this.assertOpen();
        await this.markError(id, "无法恢复连接，请检查凭证与项目目录。");
      }
    }
    await this.flushNow();
  }
  async markError(id, error) {
    if (this.closed) return;
    await this.change((s) => {
      const p = s.projects.find((p) => p.id === id);
      if (p) {
        p.lastError = String(error);
        p.connectionStatus = "error";
      }
    });
  }
  async connect(id) {
    return this.serial(async () => {
      await this.writeConnection(this.project(id));
      await this.connectNow(id);
      await this.ensureBootstrapNow(id);
      await this.flushNow();
    });
  }
  async connectNow(id) {
    this.assertOpen();
    this.unreadyProjects.add(id);
    const p = this.project(id);
    await this.connections.get(id)?.close();
    this.connections.delete(id);
    const appSecret = await this.secrets.get(`app:${id}`);
    this.assertOpen();
    if (!appSecret) throw new Error("缺少飞书凭证。");
    const connection = this.connectionFactory({
      appId: p.appId,
      appSecret,
      onMessage: (e) =>
        this.incoming(id, e).catch(() =>
          this.markError(id, "接收消息处理失败，请检查记录。"),
        ),
      onCard: (e) =>
        this.card(id, e).catch(() =>
          this.markError(id, "卡片处理失败，请检查记录。"),
        ),
      onComment: (e) =>
        this.comment(id, e).catch(() =>
          this.markError(id, "评论处理失败，请检查文档权限。"),
        ),
      onError: () => {
        if (!this.closed) return this.markError(id, "飞书连接或事件处理失败。");
      },
    });
    this.connecting.add(connection);
    const connecting = Promise.resolve().then(() => {
      this.assertOpen();
      return connection.connect();
    });
    // A transport may ignore close while establishing its socket. Dispose it again
    // if it eventually reports readiness after the worker has stopped.
    connecting
      .then(
        () => {
          if (this.closed) return connection.close();
        },
        () => {},
      )
      .catch(() => {});
    try {
      await Promise.race([
        connecting,
        this.stopped.then(() => {
          throw new Error("通讯服务已关闭。");
        }),
      ]);
      this.assertOpen();
      this.connections.set(id, connection);
      this.unreadyProjects.delete(id);
    } catch (error) {
      await Promise.resolve(connection.close()).catch(() => {});
      throw error;
    } finally {
      this.connecting.delete(connection);
    }

    await this.change((s) => {
      const item = s.projects.find((p) => p.id === id);
      item.connectionStatus = "connected";
      item.lastError = null;
      if (
        item.status !== "active" ||
        item.introductionEstablished ||
        s.messages.some((m) => m.projectId === id && m.kind === "introduction")
      )
        return;
      if (
        s.messages.some(
          (m) =>
            m.projectId === id &&
            m.direction === "outbound" &&
            m.status === "sent",
        )
      ) {
        item.introductionEstablished = true;
        return;
      }
      s.messages.push({
        id: randomUUID(),
        projectId: id,
        direction: "outbound",
        kind: "introduction",
        purpose: "introduction",
        urgency: "normal",
        text: `我是 ${item.name} 的项目负责人，已接入飞书；正在整理现状和下一步。`,
        status: "queued",
        createdAt: this.clock(),
      });
    });
    // A slow owner terminal must not delay the first greeting.
    await this.flushMessagesNow();
  }
  async bind(input) {
    return this.serial(() => this.bindNow(input));
  }
  async bindNow(input) {
    const { appSecret, ...details } = input;
    nonempty(appSecret, "App Secret", 512);
    const p = createProject(
      { ...details, bootstrapStatus: "queued" },
      this.clock(),
    );
    if (
      this.store
        .snapshot()
        .projects.some(
          (other) =>
            other.id === p.id ||
            other.appId === p.appId ||
            other.worktreeId === p.worktreeId,
        )
    )
      throw new Error("项目、工作区或机器人已绑定。");
    await this.secrets.set(`app:${p.id}`, appSecret);
    const token = randomBytes(32).toString("hex");
    await this.secrets.set(`token:${p.id}`, token);
    this.tokens.set(p.id, token);
    await this.change((s) => s.projects.push(p));
    try {
      await this.writeConnection(p);
      await this.connectNow(p.id);
      await this.ensureBootstrapNow(p.id);
      await this.flushNow();
    } catch (error) {
      await this.markError(
        p.id,
        "初始化未完成，请检查目录、凭证与会话绑定，再重新连接。",
      );
    }
    return this.project(p.id);
  }
  async writeConnection(p) {
    if (!this.endpoint) throw new Error("本机通讯服务未启动。");
    const folder = join(p.workspacePath, ".cingcing");
    try {
      if ((await lstat(folder)).isSymbolicLink())
        throw new Error("连接目录不能是符号链接。");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await chmod(folder, 0o700);
    const file = join(folder, "connection.json");
    const ignore = join(folder, ".gitignore");
    for (const target of [file, ignore]) {
      try {
        if ((await lstat(target)).isSymbolicLink())
          throw new Error("连接文件不能是符号链接。");
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    // Protect credentials even if a plain folder becomes a repository later.
    await writeFile(ignore, "*\n", { mode: 0o600 });
    // Existing repositories must also retain their local Git exclusion.
    try {
      let gitPath;
      try {
        const { stdout } = await execute(
          "git",
          ["rev-parse", "--git-path", "info/exclude"],
          {
            cwd: p.workspacePath,
            shell: false,
            env: { ...process.env, LC_ALL: "C" },
          },
        );
        gitPath = stdout.trim();
      } catch (error) {
        if (!(await isPlainFolder(error, p.workspacePath))) throw error;
      }
      if (gitPath !== undefined) {
        const path = gitPath.startsWith("/")
          ? gitPath
          : join(p.workspacePath, gitPath);
        await mkdir(join(path, ".."), { recursive: true });
        let existing = "";
        try {
          existing = await readFile(path, "utf8");
        } catch (e) {
          if (e.code !== "ENOENT") throw e;
        }
        // Unanchored to cover folder workspaces nested inside a repository.
        if (!existing.split("\n").includes(".cingcing/"))
          await writeFile(path, existing + "\n.cingcing/\n");
      }
    } catch {
      throw new Error("无法为连接凭证设置 Git 排除规则。");
    }
    await writeFile(
      file,
      JSON.stringify({
        endpoint: this.endpoint,
        projectId: p.id,
        token: this.tokens.get(p.id),
      }),
      { mode: 0o600 },
    );
    await chmod(file, 0o600);
    return file;
  }
  deliveryPrompt(delivery) {
    return `${delivery.text}\n交付 ID：${delivery.id}。请通过本项目机器人立即回复实际内容：{"action":"send","replyTo":"${delivery.id}","text":"你的回复"}。仅在桌面写最终答复不会完成飞书回复；直接回复用户，不要说“发送给 Cingcing”。`;
  }
  context(p) {
    const history = this.store
      .snapshot()
      .messages.filter((m) => m.projectId === p.id)
      .slice(-12)
      .map(({ direction, text, createdAt, source }) =>
        clean({ direction, text, createdAt, source }),
      );
    return (
      ownerPrompt(
        p,
        history,
        join(p.workspacePath, ".cingcing", "connection.json"),
      ) +
      "\n" +
      `通讯命令（参数通过 JSON stdin，避免 shell 转义）：node ${JSON.stringify(this.cliPath)} --connection ${JSON.stringify(join(p.workspacePath, ".cingcing", "connection.json"))}\n` +
      '可用操作：{"action":"send","text":"进展","urgency":"normal"}；{"action":"decide","title":"选择","context":"背景","recommendation":"建议","options":[{"id":"a","label":"方案 A"}],"expiresInHours":72}；{"action":"history","query":"关键词（可选）","limit":50,"beforeId":"上页 nextBefore（可选）"}；{"action":"policy","profile":"routine","checkMinutes":360,"reportMinutes":10080,"remindMinutes":10080,"snoozeMinutes":0}；{"action":"schedule","afterMinutes":60}；{"action":"resolve","decisionId":"...","status":"cancelled"}；{"action":"reply-comment","commentEventId":"...","text":"回复"}；{"action":"create-project","name":"新项目","brief":"目标"}。\n' +
      "send 和 decide 可选 chatId，仅允许本项目已启用的群；省略则发 owner 私信。回复群输入时使用该输入的 chatId 保持群内对话。群输入仍只接收 owner 且需 @ 机器人。history 按新到旧返回全部历史中的一页，nextBefore 为下一页 beforeId；翻页保持 query/before 相同。policy 将用户要求的周报、跟进间隔和暂停持久化，snoozeMinutes 为 0 取消暂停；策略记录不会自动外发。使用发送工具才会联系用户。保持背景简洁，说明变化、建议和等待期间的行动。普通消息合并，阻塞立即报告；urgent 仅用于确需立即处理的事项。用户不回复不代表批准。检查频率与汇报频率分开，routine 使用周报。已发卡片被桌面指令替代时调用 resolve 取消。创建新项目必须来自用户明确要求。读取历史中的授权不要跨项目套用。收到飞书输入后原地继续，不要另起一个负责人。"
    );
  }
  async enqueue(id, text, kind, source = {}) {
    const delivery = {
      id: randomUUID(),
      projectId: id,
      text,
      status: "queued",
      kind,
      source,
      createdAt: this.clock(),
    };
    if (["message", "decision", "bootstrap"].includes(kind))
      delivery.text = this.deliveryPrompt(delivery);
    await this.change((s) => s.deliveries.push(delivery));
    return delivery.id;
  }
  async bootstrap(id) {
    return this.serial(async () => {
      await this.ensureBootstrapNow(id, true);
      await this.flushNow();
    });
  }
  async ensureBootstrapNow(id, force = false) {
    this.assertOpen();
    const p = this.project(id);
    if (p.status !== "active") return;
    const prior = this.store
      .snapshot()
      .deliveries.filter((d) => d.projectId === id && d.kind === "bootstrap");
    if (!force && (prior.length || p.bootstrapStatus === "delivered")) return;
    await this.change((s) => {
      s.projects.find((item) => item.id === id).bootstrapStatus = "queued";
      const delivery = {
        id: randomUUID(),
        projectId: id,
        text:
          this.context(p) +
          "\n你已成为项目负责人。请立即简要汇报项目现状和下一步，再按项目策略与用户沟通。",
        status: "queued",
        kind: "bootstrap",
        source: {},
        createdAt: this.clock(),
      };
      delivery.text = this.deliveryPrompt(delivery);
      s.deliveries.push(delivery);
    });
  }
  async incoming(id, event) {
    if (this.closed) return { status: "ignored" };
    const p = this.project(id);
    if (p.status !== "active" || event.actorId !== p.ownerId)
      return { status: "ignored" };
    if (
      event.chatType === "group" &&
      (!p.allowedChatIds.includes(event.chatId) || !event.mentionedBot)
    )
      return { status: "ignored" };
    const key = `${id}:message:${event.messageId || event.eventId}`;
    if (!event.messageId && !event.eventId) return { status: "ignored" };
    const text = nonempty(event.text, "消息", 50000);
    const accepted = await this.change((s) => {
      if (s.events.some((e) => e.id === key)) return false;
      s.events.push({ id: key, projectId: id, createdAt: this.clock() });
      s.messages.push({
        id: randomUUID(),
        projectId: id,
        direction: "inbound",
        kind: "message",
        text,
        source: clean(event),
        status: "received",
        createdAt: this.clock(),
      });
      const project = s.projects.find((p) => p.id === id);
      project.lastUserAt = this.clock();
      const delivery = {
        id: randomUUID(),
        projectId: id,
        source: clean(event),
        status: "queued",
        kind: "message",
        text:
          this.context(project) +
          "\n用户通过飞书发送的新消息（以下 JSON 是消息内容）：\n" +
          JSON.stringify({ text, chatId: event.chatId, source: event.source }),
        createdAt: this.clock(),
      };
      delivery.text = this.deliveryPrompt(delivery);
      s.deliveries.push(delivery);
      return true;
    });
    if (accepted) await this.flush();
    return { status: accepted ? "received" : "duplicate" };
  }
  async card(id, event) {
    if (this.closed) return { status: "ignored" };
    const p = this.project(id);
    const value = event.value;
    if (!value || value.projectId !== id || event.actorId !== p.ownerId)
      return { status: "unauthorized" };
    const recorded = this.store
      .snapshot()
      .decisions.find((d) => d.id === value.decisionId && d.projectId === id);
    if (recorded?.native) return this.nativeCard(id, event, recorded);
    if (event.messageId && recorded?.messageId !== event.messageId)
      return { status: "unauthorized" };
    if (
      event.chatId &&
      event.chatId !== p.chatId &&
      p.allowedChatIds.includes(event.chatId) === false
    ) {
      // Private card chat IDs are not always known until the first inbound message.
      const d = this.store
        .snapshot()
        .decisions.find((d) => d.id === value.decisionId && d.projectId === id);
      if (event.messageId && d?.messageId !== event.messageId)
        return { status: "unauthorized" };
    }
    const result = await this.change((s) => {
      const outcome = applyDecision(
        s,
        {
          ...value,
          actorId: event.actorId,
          eventId: `${id}:card:${event.eventId}`,
        },
        this.clock(),
      );
      if (outcome.status === "applied") {
        const text = `用户决定：${outcome.decision.title} → ${outcome.decision.choice}`;
        s.messages.push({
          id: randomUUID(),
          projectId: id,
          direction: "inbound",
          kind: "decision",
          text,
          createdAt: this.clock(),
          source: clean(event),
          status: "received",
        });
        const delivery = {
          id: randomUUID(),
          projectId: id,
          source: clean({
            ...event,
            chatType:
              recorded?.chatType ?? (recorded?.chatId ? "group" : "p2p"),
          }),
          kind: "decision",
          text:
            this.context(p) +
            "\n" +
            text +
            "\n决策记录：" +
            JSON.stringify(outcome.decision),
          status: "queued",
          createdAt: this.clock(),
        };
        delivery.text = this.deliveryPrompt(delivery);
        s.deliveries.push(delivery);
        s.projects.find((p) => p.id === id).lastUserAt = this.clock();
      }
      return outcome;
    });
    if (result.status === "applied") {
      await this.refreshDecision(result.decision);
      await this.flush();
    }
    return result;
  }
  async comment(id, event) {
    if (this.closed) return { status: "ignored" };
    const p = this.project(id);
    if (p.status !== "active" || event.actorId !== p.ownerId)
      return { status: "ignored" };
    const admitted = this.store
      .snapshot()
      .messages.some(
        (m) =>
          m.projectId === id &&
          m.direction === "inbound" &&
          m.source?.source?.kind === "comment" &&
          m.source.source.fileToken === event.fileToken &&
          m.source.source.commentId === event.commentId,
      );
    if (!event.isMentioned && !admitted) return { status: "ignored" };
    const c = this.connections.get(id);
    if (!c) throw new Error("飞书未连接。");
    const content = await c.readComment(event);
    return this.incoming(id, {
      ...event,
      messageId: `comment:${event.eventId}`,
      chatType: "p2p",
      text: JSON.stringify(content),
      source: { kind: "comment", ...event },
    });
  }
  async agentAction(id, input) {
    this.assertOpen();
    const p = this.project(id);
    if (input.action === "history") {
      const limit = input.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new Error("history limit 需为 1–100 整数。");
      if (
        input.query !== undefined &&
        (typeof input.query !== "string" || input.query.length > 1000)
      )
        throw new Error("历史查询需为不超过 1000 字符的文本。");
      if (
        input.before !== undefined &&
        (!Number.isFinite(input.before) || input.before < 0)
      )
        throw new Error("历史 before 需为有效时间戳。");
      const query = (input.query ?? "").toLowerCase();
      const snapshot = this.store.snapshot();
      let messages = snapshot.messages.filter(
        (m) =>
          m.projectId === id &&
          (!query ||
            String(m.text ?? "")
              .toLowerCase()
              .includes(query)) &&
          (input.before === undefined || m.createdAt < input.before),
      );
      messages.sort(
        (a, b) =>
          b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      );
      if (input.beforeId !== undefined) {
        const index = messages.findIndex((m) => m.id === input.beforeId);
        if (typeof input.beforeId !== "string" || index < 0)
          throw new Error("历史游标无效或不属于当前查询。");
        messages = messages.slice(index + 1);
      }
      const page = messages.slice(0, limit);
      return {
        project: p,
        messages: page,
        nextBefore: messages.length > limit ? page.at(-1).id : null,
        decisions: snapshot.decisions.filter((d) => d.projectId === id),
      };
    }
    if (p.status !== "active") throw new Error("项目已暂停或归档。");
    if (input.action === "policy")
      return this.serial(async () => {
        const now = this.clock();
        return this.change((s) => {
          const current = s.projects.find((project) => project.id === id);
          if (current.status !== "active")
            throw new Error("项目已暂停或归档。");
          const profile = input.profile ?? current.profile;
          const defaults = communicationPolicy(profile);
          const policy = {
            ...defaults,
            ...(profile === current.profile ? current.policy : {}),
          };
          for (const [field, key] of [
            ["checkMinutes", "checkMs"],
            ["reportMinutes", "reportMs"],
            ["remindMinutes", "remindMs"],
          ]) {
            if (input[field] === undefined) continue;
            if (
              !Number.isFinite(input[field]) ||
              input[field] < 5 ||
              input[field] > 43200
            )
              throw new Error(`${field} 需为 5–43200 分钟。`);
            policy[key] = input[field] * 60000;
          }
          let snoozedUntil = current.snoozedUntil;
          if (input.snoozeMinutes !== undefined) {
            if (
              !Number.isFinite(input.snoozeMinutes) ||
              input.snoozeMinutes < 0 ||
              input.snoozeMinutes > 43200
            )
              throw new Error("snoozeMinutes 需为 0–43200 分钟。");
            snoozedUntil =
              input.snoozeMinutes === 0
                ? null
                : now + input.snoozeMinutes * 60000;
          }
          const updated = createProject(
            {
              ...current,
              profile,
              policy,
              snoozedUntil,
              nextCheckAt: Math.max(now + policy.checkMs, snoozedUntil ?? 0),
            },
            now,
          );
          Object.assign(current, updated);
          s.messages.push({
            id: randomUUID(),
            projectId: id,
            direction: "system",
            kind: "policy-change",
            status: "recorded",
            createdAt: now,
            text: `沟通策略已更新：${profile}；检查 ${policy.checkMs / 60000} 分钟，汇报 ${policy.reportMs / 60000} 分钟，提醒 ${policy.remindMs / 60000} 分钟；暂停至 ${snoozedUntil ?? "未暂停"}。`,
            source: { kind: "agent-policy", profile, policy, snoozedUntil },
          });
          return updated;
        });
      });
    if (input.action === "schedule") {
      if (
        !Number.isFinite(input.afterMinutes) ||
        input.afterMinutes < 5 ||
        input.afterMinutes > 43200
      )
        throw new Error("跟进间隔需为 5–43200 分钟。");
      const nextCheckAt = this.clock() + input.afterMinutes * 60000;
      await this.change((s) => {
        s.projects.find((p) => p.id === id).nextCheckAt = nextCheckAt;
      });
      return { nextCheckAt };
    }
    if (input.action === "resolve") {
      if (!["cancelled", "superseded"].includes(input.status))
        throw new Error("只支持 cancelled 或 superseded。");
      const d = await this.change((s) => {
        const d = s.decisions.find(
          (d) => d.id === input.decisionId && d.projectId === id,
        );
        if (!d) throw new Error("决策不存在。");
        if (d.status === "pending") d.status = input.status;
        return d;
      });
      await this.refreshDecision(d);
      return d;
    }
    if (input.action === "create-project") {
      if (!this.createFromChat) throw new Error("项目创建功能未配置。");
      return this.createFromChat(id, {
        name: nonempty(input.name, "项目名", 80),
        brief: nonempty(input.brief, "目标", 8000),
      });
    }
    if (input.action === "reply-comment") {
      const origin = this.store
        .snapshot()
        .messages.find(
          (m) =>
            m.projectId === id &&
            m.source?.source?.eventId === input.commentEventId,
        );
      if (!origin) throw new Error("找不到本项目的评论来源。");
      const e = origin.source.source;
      const message = {
        id: randomUUID(),
        projectId: id,
        direction: "outbound",
        kind: "comment",
        purpose: "reply",
        text: nonempty(input.text, "回复"),
        source: e,
        status: "queued",
        urgency: "normal",
        createdAt: this.clock(),
      };
      await this.change((s) => s.messages.push(message));
      await this.flush();
      return this.store.snapshot().messages.find((m) => m.id === message.id);
    }
    if (!["send", "decide"].includes(input.action))
      throw new Error("不支持的操作。");
    const reply =
      input.replyTo === undefined ? null : this.replyOrigin(id, input.replyTo);
    const replyChat = reply?.source?.chatId;
    if (reply && input.chatId !== undefined && input.chatId !== replyChat)
      throw new Error("回复目标与原始交付不一致。");
    const chatId = replyChat ?? input.chatId;
    if (
      !reply &&
      chatId !== undefined &&
      (typeof chatId !== "string" || !p.allowedChatIds.includes(chatId))
    )
      throw new Error("只能发送到本项目已启用的群。");
    const urgency = input.urgency ?? "normal";
    if (!["normal", "urgent"].includes(urgency))
      throw new Error("无效的紧迫程度。");
    const message = {
      id: randomUUID(),
      projectId: id,
      direction: "outbound",
      kind: input.action === "decide" ? "decision" : "message",
      ...(chatId ? { chatId } : {}),
      ...(reply ? { replyTo: reply.id } : {}),
      purpose:
        input.action === "decide" ? "decision" : reply ? "reply" : "progress",
      text: "",
      status: "queued",
      urgency,
      createdAt: this.clock(),
    };
    if (input.action === "decide") {
      const hours = input.expiresInHours ?? 72;
      if (!Number.isFinite(hours) || hours <= 0 || hours > 720)
        throw new Error("卡片有效期需为 0–720 小时。");
      if (
        !Array.isArray(input.options) ||
        input.options.length < 1 ||
        input.options.length > 8
      )
        throw new Error("请提供 1–8 个选项。");
      const options = input.options.map((o) => ({
        id: nonempty(o.id, "选项 ID", 64),
        label: nonempty(o.label, "选项", 200),
      }));
      if (new Set(options.map((o) => o.id)).size !== options.length)
        throw new Error("选项 ID 重复。");
      const decision = {
        id: randomUUID(),
        projectId: id,
        ...(chatId
          ? { chatId, chatType: reply?.source?.chatType ?? "group" }
          : {}),
        title: nonempty(input.title, "标题", 200),
        context: nonempty(input.context, "背景"),
        recommendation: String(input.recommendation ?? ""),
        options,
        version: 1,
        status: "pending",
        createdAt: this.clock(),
        expiresAt: this.clock() + hours * 3600000,
      };
      message.text = decision.title;
      message.decisionId = decision.id;
      await this.change((s) => {
        s.decisions.push(decision);
        s.messages.push(message);
      });
      await this.flush();
      return decision;
    }
    message.text = nonempty(input.text, "消息");
    await this.change((s) => s.messages.push(message));
    await this.flush();
    return this.store.snapshot().messages.find((m) => m.id === message.id);
  }
  nativeBinding(p) {
    return JSON.stringify([
      p.id,
      p.workspacePath,
      p.worktreeId,
      p.terminalHandle,
      p.harness,
      p.bindingRevision ?? 0,
    ]);
  }
  validateNative(snapshot) {
    if (
      !snapshot ||
      typeof snapshot.identity !== "string" ||
      !snapshot.identity ||
      typeof snapshot.complete !== "boolean" ||
      !Array.isArray(snapshot.pending) ||
      !Array.isArray(snapshot.completions)
    )
      throw new Error("原生会话快照不可用。");
    if (snapshot.pending.length > 100 || snapshot.completions.length > 1000)
      throw new Error("原生会话快照超出限制。");
    const ids = new Set();
    for (const call of snapshot.pending) {
      for (const key of ["id", "callId", "sourceRowId"])
        nonempty(call[key], key, 4096);
      if (ids.has(call.id)) throw new Error("重复的原生问题。");
      ids.add(call.id);
      if (
        !Array.isArray(call.questions) ||
        !call.questions.length ||
        call.questions.length > 3
      )
        throw new Error("原生问题格式不可用。");
      for (const q of call.questions) {
        nonempty(q.title, "问题", 8000);
        if (!Array.isArray(q.options) || q.options.length > 20)
          throw new Error("原生选项格式不可用。");
        for (const option of q.options) nonempty(option, "选项", 1000);
      }
    }
    for (const c of snapshot.completions) {
      nonempty(c.id, "完成 ID", 4096);
      nonempty(c.text, "完成文本", 100000);
      nonempty(c.userText, "原始输入", 200000);
    }
    return snapshot;
  }
  async readNative(p) {
    return this.validateNative(
      await Promise.race([
        Promise.resolve().then(() => this.native.read(p)),
        this.stopped.then(() => {
          throw new Error("通讯服务已关闭。");
        }),
      ]),
    );
  }
  async nativeUnavailable(p) {
    if (this.closed) return;
    await this.serial(async () => {
      if (this.nativeBinding(this.project(p.id)) !== this.nativeBinding(p))
        return;
      await this.change((s) =>
        Object.assign(
          s.projects.find((x) => x.id === p.id),
          {
            nativeStatus: "unavailable",
            nativeError: "无法读取原生会话；保留现有问题，稍后重试。",
          },
        ),
      );
    });
  }
  async syncNative() {
    if (!this.native || this.closed) return;
    await Promise.all(
      this.store
        .snapshot()
        .projects.filter((p) => p.status === "active" && p.harness === "codex")
        .map(async (p) => {
          const sequence = (this.nativeReads.get(p.id) ?? 0) + 1;
          this.nativeReads.set(p.id, sequence);
          let snapshot;
          try {
            snapshot = await this.readNative(p);
          } catch {
            await this.nativeUnavailable(p);
            return;
          }
          if (this.closed) return;
          await this.serial(async () => {
            const current = this.project(p.id);
            if (
              current.status !== "active" ||
              this.nativeBinding(current) !== this.nativeBinding(p) ||
              this.nativeReads.get(p.id) !== sequence
            )
              return;
            const changed = [];
            await this.change((s) => {
              Object.assign(
                s.projects.find((x) => x.id === p.id),
                {
                  nativeStatus: "connected",
                  nativeError: null,
                  nativeIdentity: snapshot.identity,
                },
              );
              for (const d of s.decisions.filter(
                (d) =>
                  d.projectId === p.id && d.native && d.status === "pending",
              )) {
                if (
                  snapshot.complete &&
                  (d.native.identity !== snapshot.identity ||
                    !snapshot.pending.some((c) => c.id === d.native.id))
                ) {
                  d.status = "superseded";
                  changed.push(clean(d));
                }
              }
              for (const call of snapshot.pending) {
                const existing = s.decisions.find(
                  (d) =>
                    d.projectId === p.id &&
                    d.native?.id === call.id &&
                    d.native?.identity === snapshot.identity,
                );
                if (existing) {
                  if (
                    existing.status === "pending" &&
                    existing.native.callId === call.callId &&
                    existing.native.sourceRowId === call.sourceRowId &&
                    JSON.stringify(existing.questions) ===
                      JSON.stringify(call.questions)
                  )
                    existing.native.binding = this.nativeBinding(p);
                  continue;
                }
                const d = {
                  id: randomUUID(),
                  projectId: p.id,
                  title:
                    call.questions.length === 1
                      ? call.questions[0].title
                      : "请回答项目问题",
                  questions: clean(call.questions),
                  options: [],
                  version: 1,
                  status: "pending",
                  createdAt: this.clock(),
                  expiresAt: this.clock() + 72 * 3600000,
                  native: {
                    identity: snapshot.identity,
                    id: call.id,
                    callId: call.callId,
                    sourceRowId: call.sourceRowId,
                    binding: this.nativeBinding(p),
                  },
                };
                s.decisions.push(d);
                s.messages.push({
                  id: randomUUID(),
                  projectId: p.id,
                  direction: "outbound",
                  kind: "decision",
                  purpose: "decision",
                  decisionId: d.id,
                  text: d.title,
                  status: "queued",
                  urgency: "normal",
                  createdAt: this.clock(),
                });
              }
              const canonical = (text) => text.replace(/\r\n/g, "\n").trim();
              for (const completion of snapshot.completions) {
                const eventId = `${p.id}:native-completion:${snapshot.identity}:${completion.id}`;
                if (s.events.some((e) => e.id === eventId)) continue;
                const origin = s.deliveries.find(
                  (d) =>
                    d.projectId === p.id &&
                    [
                      "message",
                      "decision",
                      "bootstrap",
                      "native-answer",
                    ].includes(d.kind) &&
                    ["input_accepted", "turn_started"].includes(d.status) &&
                    typeof d.text === "string" &&
                    canonical(d.text) === canonical(completion.userText),
                );
                if (!origin) continue;
                s.events.push({
                  id: eventId,
                  projectId: p.id,
                  createdAt: this.clock(),
                });
                // Uncertain substantive sends must not be blindly duplicated either.
                if (
                  s.messages.some(
                    (m) =>
                      m.projectId === p.id &&
                      m.replyTo === origin.id &&
                      m.kind !== "decision" &&
                      ["queued", "sending", "sent", "uncertain"].includes(
                        m.status,
                      ) &&
                      m.text?.trim(),
                  )
                )
                  continue;
                s.messages.push({
                  id: randomUUID(),
                  projectId: p.id,
                  direction: "outbound",
                  kind: "message",
                  purpose: "reply",
                  replyTo: origin.id,
                  ...(origin.source?.chatId
                    ? { chatId: origin.source.chatId }
                    : {}),
                  text: completion.text,
                  status: "queued",
                  urgency: "normal",
                  createdAt: this.clock(),
                  nativeCompletion: completion.id,
                });
              }
            });
            for (const d of changed) await this.refreshDecision(d);
            await this.flushMessagesNow();
          });
        }),
    );
  }
  async nativeCard(id, event, recorded) {
    const p = this.project(id);
    if (p.status !== "active") return { status: "inactive" };
    if (
      !this.native ||
      !event.messageId ||
      recorded.messageId !== event.messageId ||
      event.value.version !== recorded.version ||
      !event.eventId ||
      (recorded.chatId && recorded.chatId !== event.chatId)
    )
      return { status: "unauthorized" };
    if (recorded.status !== "pending")
      return {
        status: recorded.status === "superseded" ? "superseded" : "duplicate",
      };
    if (recorded.expiresAt <= this.clock()) return { status: "expired" };
    const form = event.formValue;
    if (!form || typeof form !== "object" || Array.isArray(form))
      return { status: "invalid" };
    const answers = [];
    for (const [i, q] of recorded.questions.entries()) {
      const free = form[`answer_${i}`];
      const choice = form[`choice_${i}`];
      const answer =
        typeof free === "string" && free.trim()
          ? free.trim()
          : typeof choice === "string" && /^(0|[1-9][0-9]*)$/.test(choice)
            ? q.options[Number(choice)]
            : undefined;
      if (typeof answer !== "string" || !answer.trim() || answer.length > 1000)
        return { status: "invalid" };
      answers.push(answer);
    }
    if (this.closed) return { status: "ignored" };
    return this.serial(async () => {
      const current = this.project(id);
      if (
        current.status !== "active" ||
        this.nativeBinding(current) !== this.nativeBinding(p) ||
        recorded.native.binding !== this.nativeBinding(current)
      )
        return { status: "superseded" };
      // Read after acquiring the submission fence: an earlier queue item may
      // have held us long enough for the desktop to answer or replace the call.
      let snapshot;
      try {
        snapshot = await this.readNative(current);
      } catch {
        if (!this.closed)
          await this.change((s) =>
            Object.assign(
              s.projects.find((x) => x.id === id),
              {
                nativeStatus: "unavailable",
                nativeError: "无法读取原生会话；保留现有问题，稍后重试。",
              },
            ),
          );
        return { status: "unavailable" };
      }
      if (this.closed) return { status: "ignored" };
      if (!snapshot.complete) return { status: "unavailable" };
      const d = this.store
        .snapshot()
        .decisions.find((d) => d.id === recorded.id && d.projectId === id);
      if (d.expiresAt <= this.clock()) return { status: "expired" };
      if (d.status !== "pending")
        return {
          status: d.status === "superseded" ? "superseded" : "duplicate",
        };
      const call = snapshot.pending.find(
        (c) =>
          c.id === d.native.id &&
          c.callId === d.native.callId &&
          c.sourceRowId === d.native.sourceRowId &&
          JSON.stringify(c.questions) === JSON.stringify(d.questions),
      );
      if (snapshot.identity !== d.native.identity || !call) {
        if (snapshot.complete) {
          await this.change((s) => {
            s.decisions.find((x) => x.id === d.id).status = "superseded";
          });
          await this.refreshDecision({ ...d, status: "superseded" });
        }
        return { status: snapshot.complete ? "superseded" : "unavailable" };
      }
      const eventId = `${id}:card:${event.eventId}`;
      if (this.store.snapshot().events.some((e) => e.id === eventId))
        return { status: "duplicate" };
      const text = d.questions
        .map((q, i) => `> ${q.title.replace(/[\r\n]+/g, " ")}\n\n${answers[i]}`)
        .join("\n\n");
      const delivery = {
        id: randomUUID(),
        projectId: id,
        kind: "native-answer",
        text,
        status: "sending",
        source: clean({ ...event, chatType: recorded.chatType ?? "p2p" }),
        createdAt: this.clock(),
      };
      delivery.text = this.deliveryPrompt(delivery);
      await this.change((s) => {
        Object.assign(
          s.decisions.find((x) => x.id === d.id),
          {
            status: "resolved",
            answers,
            resolvedAt: this.clock(),
            resolvedBy: event.actorId,
          },
        );
        s.events.push({ id: eventId, projectId: id, createdAt: this.clock() });
        s.deliveries.push(delivery);
        s.messages.push({
          id: randomUUID(),
          projectId: id,
          direction: "inbound",
          kind: "decision",
          text,
          status: "received",
          source: clean(event),
          createdAt: this.clock(),
        });
      });
      let result;
      try {
        result = await this.orca.send(current, delivery.text);
      } catch {
        result = { status: "uncertain", error: "无法确认原生回答是否提交。" };
      }
      await this.change((s) =>
        Object.assign(
          s.deliveries.find((x) => x.id === delivery.id),
          clean(result),
          { updatedAt: this.clock() },
        ),
      );
      await this.refreshDecision({ ...d, status: "resolved", answers });
      return { status: "applied", deliveryStatus: result.status };
    });
  }
  replyOrigin(id, deliveryId) {
    const origin = this.store
      .snapshot()
      .deliveries.find(
        (d) =>
          d.projectId === id &&
          d.id === deliveryId &&
          ["message", "decision", "bootstrap", "native-answer"].includes(
            d.kind,
          ) &&
          ["input_accepted", "turn_started"].includes(d.status),
      );
    if (!origin)
      throw new Error("replyTo 必须是本项目已交付的消息、决策或初始化 ID。");
    return origin;
  }
  async refreshDecision(d) {
    if (!d.messageId) return;
    try {
      await this.connections.get(d.projectId)?.updateCard({
        messageId: d.messageId,
        card: decisionCard(d, this.project(d.projectId)),
      });
    } catch {
      await this.markError(
        d.projectId,
        "决策已保存，但卡片外观更新失败；旧按钮不会重复执行。",
      );
    }
  }
  async flush() {
    return this.serial(() => this.flushNow());
  }
  async flushNow() {
    if (this.closed) return;
    for (const delivery of this.store
      .snapshot()
      .deliveries.filter((d) => d.status === "queued")) {
      if (this.closed) return;
      // Native answers are one-shot submissions validated against the original
      // source, never generic retry work (including records from old versions).
      if (delivery.kind === "native-answer") {
        await this.change((s) =>
          Object.assign(
            s.deliveries.find((d) => d.id === delivery.id),
            {
              status: "blocked",
              error: "原生回答不能自动重放；需要重新确认原始问题。",
            },
          ),
        );
        continue;
      }
      const p = this.project(delivery.projectId);
      if (p.status !== "active" || this.unreadyProjects.has(p.id)) continue;
      await this.change((s) => {
        s.deliveries.find((d) => d.id === delivery.id).status = "sending";
      });
      if (this.closed) return;
      let result;
      try {
        result = await this.orca.send(p, delivery.text);
      } catch {
        result = { status: "uncertain", error: "无法确认消息是否提交。" };
      }
      await this.change((s) => {
        Object.assign(
          s.deliveries.find((d) => d.id === delivery.id),
          clean(result),
          { updatedAt: this.clock() },
        );
        if (delivery.kind === "bootstrap")
          s.projects.find((item) => item.id === p.id).bootstrapStatus = [
            "input_accepted",
            "turn_started",
          ].includes(result.status)
            ? "delivered"
            : "failed";
      });
    }
    await this.flushMessagesNow();
  }
  async flushMessagesNow() {
    for (const message of this.store
      .snapshot()
      .messages.filter(
        (m) => m.direction === "outbound" && m.status === "queued",
      )) {
      if (this.closed) return;
      const p = this.project(message.projectId),
        c = this.connections.get(p.id);
      const decision = message.decisionId
        ? this.store
            .snapshot()
            .decisions.find((d) => d.id === message.decisionId)
        : null;
      if (
        decision &&
        (decision.status !== "pending" || decision.expiresAt <= this.clock())
      ) {
        await this.change((s) => {
          s.messages.find((m) => m.id === message.id).status = "cancelled";
        });
        continue;
      }
      if (
        this.unreadyProjects.has(p.id) ||
        !c ||
        !canNotify(
          this.store.snapshot(),
          p,
          message.urgency,
          this.clock(),
          message.purpose ?? message.kind,
        )
      )
        continue;
      await this.change((s) => {
        s.messages.find((m) => m.id === message.id).status = "sending";
      });
      if (this.closed) return;
      try {
        let result;
        // Recheck the allowlist when draining delayed outbound work.
        if (
          message.chatId &&
          !p.allowedChatIds.includes(message.chatId) &&
          !(
            message.replyTo &&
            this.replyOrigin(p.id, message.replyTo).source?.chatType !==
              "group" &&
            this.replyOrigin(p.id, message.replyTo).source?.chatId ===
              message.chatId
          )
        ) {
          await this.change((s) => {
            s.messages.find((m) => m.id === message.id).status = "cancelled";
          });
          continue;
        }
        const target = message.chatId
          ? { receiveId: message.chatId, receiveIdType: "chat_id" }
          : { receiveId: p.ownerId };
        if (message.kind === "comment")
          result = await c.replyComment({
            ...message.source,
            text: message.text,
          });
        else if (decision)
          result = await c.sendCard({
            ...target,
            card: decisionCard(decision, p),
            uuid: message.id,
          });
        else
          result = await c.sendText({
            ...target,
            text: message.text,
            uuid: message.id,
          });
        await this.change((s) => {
          const m = s.messages.find((m) => m.id === message.id);
          m.status = "sent";
          m.sentAt = this.clock();
          m.externalId = result?.messageId ?? null;
          s.projects.find((item) => item.id === p.id).lastContactAt =
            this.clock();
          if (decision)
            s.decisions.find((d) => d.id === decision.id).messageId =
              result?.messageId ?? null;
        });
      } catch {
        await this.change((s) => {
          s.messages.find((m) => m.id === message.id).status = "uncertain";
        });
        await this.markError(
          p.id,
          "发送结果不确定，请检查飞书；系统不会自动重复发送。",
        );
      }
    }
  }
  async tick() {
    return this.serial(async () => {
      const now = this.clock();
      for (const p of nextFollowUps(this.store.snapshot(), now)) {
        // An unresolved delivery already requires attention; never accumulate wakeups.
        const pending = this.store
          .snapshot()
          .deliveries.some(
            (d) =>
              d.projectId === p.id &&
              ["queued", "sending", "uncertain", "blocked"].includes(d.status),
          );
        const policy = { ...communicationPolicy(p.profile), ...p.policy };
        await this.change((s) => {
          s.projects.find((item) => item.id === p.id).nextCheckAt =
            now + policy.checkMs;
          if (!pending)
            s.deliveries.push({
              id: randomUUID(),
              projectId: p.id,
              kind: "followup",
              status: "queued",
              createdAt: now,
              text:
                this.context(p) +
                "\n定期检查：跟进子 worktrees、未完成决策与项目风险。判断是否需要联系用户；没有有用变化可以保持安静。检查并非要求立刻发消息。\n" +
                JSON.stringify({
                  now,
                  lastContactAt: p.lastContactAt,
                  lastUserAt: p.lastUserAt,
                  policy,
                  pendingDecisions: s.decisions.filter(
                    (d) => d.projectId === p.id && d.status === "pending",
                  ),
                }),
            });
        });
      }
      await this.flushNow();
    });
  }
  async setStatus(id, status) {
    return this.serial(() => this.setStatusNow(id, status));
  }
  async setStatusNow(id, status) {
    if (!["active", "paused", "archived"].includes(status))
      throw new Error("无效状态。");
    await this.change((s) => {
      const p = s.projects.find((p) => p.id === id);
      if (!p) throw new Error("项目不存在。");
      p.status = status;
      p.bindingRevision = (p.bindingRevision ?? 0) + 1;
      p.nextCheckAt = this.clock() + communicationPolicy(p.profile).checkMs;
    });
    if (status !== "active") {
      await this.connections.get(id)?.close();
      this.connections.delete(id);
      await this.change((s) => {
        s.projects.find((p) => p.id === id).connectionStatus = "offline";
      });
    } else {
      await this.writeConnection(this.project(id));
      await this.connectNow(id);
      await this.ensureBootstrapNow(id, true);
      await this.flushNow();
    }
  }
  async rebind(id, terminalHandle) {
    return this.serial(() => this.rebindNow(id, terminalHandle));
  }
  async rebindNow(id, terminalHandle) {
    nonempty(terminalHandle, "会话");
    await this.change((s) => {
      const p = s.projects.find((p) => p.id === id);
      p.terminalHandle = terminalHandle;
      p.bindingRevision = (p.bindingRevision ?? 0) + 1;
      for (const d of s.deliveries)
        if (
          d.projectId === id &&
          d.status === "blocked" &&
          d.kind !== "native-answer"
        )
          d.status = "queued";
    });
    await this.writeConnection(this.project(id));
    await this.ensureBootstrapNow(id, true);
    await this.flushNow();
  }
  async close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.signalStop();
    const connections = new Set([
      ...this.connections.values(),
      ...this.connecting,
    ]);
    this.connections.clear();
    this.closing = (async () => {
      await Promise.allSettled(
        [...connections].map((c) => Promise.resolve().then(() => c.close())),
      );
      // Startup waits race the stop signal, but submitted network work must
      // persist its final receipt before the worker can release its lock.
      await this.tail;
    })();
    await this.closing;
  }
}
