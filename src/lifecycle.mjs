import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { communicationPolicy } from "./core.mjs";

const execute = promisify(execFile);
const activeStatuses = ["authorizing", "creating"];
const required = (value, label, max, multiline = false) => {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    (multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(
      value,
    )
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value.trim();
};
const nameKey = (name) => name.normalize("NFKC").toLocaleLowerCase();

// Creation never resumes automatically: Runtime.recover marks unfinished records
// interrupted, preserving workspace details for manual inspection and retry.
export class Lifecycle {
  constructor({
    runtime,
    registerBot,
    baseDir,
    provision,
    clock = runtime?.clock ?? Date.now,
  }) {
    if (!runtime?.store || typeof registerBot !== "function")
      throw new TypeError("Runtime and registration required");
    if (!isAbsolute(required(baseDir, "base directory", 4096)))
      throw new TypeError("Base directory must be absolute");
    Object.assign(this, {
      runtime,
      registerBot,
      baseDir: resolve(baseDir),
      provision,
      clock,
    });
    this.jobs = new Map();
    this.controllers = new Map();
    this.closed = false;
  }

  sourceActive(sourceProjectId, state = this.runtime.store.snapshot()) {
    return (
      !sourceProjectId ||
      state.projects.some(
        (project) =>
          project.id === sourceProjectId && project.status === "active",
      )
    );
  }

  assertSource(sourceProjectId) {
    if (!this.sourceActive(sourceProjectId))
      throw new Error("Source project is no longer active");
  }

  async start(input) {
    if (this.closed) throw new Error("Lifecycle is closed");
    const name = required(input?.name, "name", 80);
    if (name === "." || name === ".." || /[/\\]/.test(name))
      throw new TypeError("Invalid project name");
    const brief = required(input?.brief, "brief", 8000, true);
    const profile = input.profile ?? "standard";
    communicationPolicy(profile);
    const sourceProjectId =
      input.sourceProjectId === undefined
        ? undefined
        : required(input.sourceProjectId, "source project", 200);
    const bindingFields = ["workspacePath", "worktreeId", "terminalHandle"];
    const existing = bindingFields.some((field) => input[field] !== undefined);
    const harness = input.harness ?? "codex";
    if (!["codex", "claude"].includes(harness))
      throw new TypeError("Unsupported harness");
    if (!existing && harness !== "codex")
      throw new TypeError("New projects require the Codex harness");
    const binding = {};
    if (existing) {
      for (const field of bindingFields)
        binding[field] = required(input[field], field, 4096);
      if (!isAbsolute(binding.workspacePath))
        throw new TypeError("Workspace path must be absolute");
      binding.workspacePath = resolve(binding.workspacePath);
    }
    const id = randomUUID();
    const row = {
      id,
      name,
      brief,
      profile,
      harness,
      status: "authorizing",
      createdAt: this.clock(),
      updatedAt: this.clock(),
      ...binding,
    };
    if (sourceProjectId) row.sourceProjectId = sourceProjectId;
    await this.runtime.change((state) => {
      if (this.closed) throw new Error("Lifecycle is closed");
      if (!this.sourceActive(sourceProjectId, state))
        throw new Error("Source project is not active");
      if (
        state.projects.some(
          (project) =>
            project.status !== "archived" &&
            nameKey(project.name) === nameKey(name),
        ) ||
        (state.onboardings ?? []).some(
          (item) =>
            activeStatuses.includes(item.status) &&
            nameKey(item.name) === nameKey(name),
        )
      ) {
        throw new Error("An active project creation already uses this name");
      }
      state.onboardings ??= [];
      state.onboardings.push(row);
    });
    const controller = new AbortController();
    if (this.closed) controller.abort();
    this.controllers.set(id, controller);
    const job = this.run(row, controller, existing);
    this.jobs.set(id, job);
    return { id, status: "authorizing" };
  }

  async update(id, patch) {
    await this.runtime.change((state) => {
      const row = state.onboardings?.find((item) => item.id === id);
      if (row) Object.assign(row, patch, { updatedAt: this.clock() });
    });
  }

  async publishUrl(row, url, signal, authorizationExpiresAt) {
    signal.throwIfAborted();
    const parsed = new URL(required(url, "authorization URL", 8192));
    if (
      parsed.protocol !== "https:" ||
      !(
        parsed.hostname === "feishu.cn" ||
        parsed.hostname.endsWith(".feishu.cn")
      ) ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error("Invalid Feishu authorization URL");
    }
    const published = await this.runtime.change((state) => {
      const current = state.onboardings.find((item) => item.id === row.id);
      if (
        signal.aborted ||
        current.status !== "authorizing" ||
        !this.sourceActive(row.sourceProjectId, state)
      )
        return false;
      Object.assign(current, {
        url: parsed.href,
        updatedAt: this.clock(),
        ...(authorizationExpiresAt ? { authorizationExpiresAt } : {}),
      });
      return true;
    });
    if (
      published &&
      row.sourceProjectId &&
      !signal.aborted &&
      this.sourceActive(row.sourceProjectId)
    ) {
      await this.runtime.agentAction(row.sourceProjectId, {
        action: "send",
        urgency: "urgent",
        text: `请打开飞书链接授权新项目「${row.name}」的独立机器人：${parsed.href}`,
      });
    }
  }

  // Racing abort permits shutdown even if an SDK fails to observe its signal.
  // Late provider completion is ignored; no project is bound after this race aborts.
  async wait(promise, signal) {
    signal.throwIfAborted();
    let listener;
    const aborted = new Promise((_, reject) => {
      listener = () => reject(signal.reason ?? new Error("Aborted"));
      signal.addEventListener("abort", listener, { once: true });
    });
    try {
      return await Promise.race([promise, aborted]);
    } finally {
      signal.removeEventListener("abort", listener);
    }
  }

  async run(row, controller, existing) {
    const { signal } = controller;
    const notifications = [];
    let phase = "registration";
    let timer;
    const deadline = (milliseconds) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const error = new Error("Registration timed out");
        error.code = "REGISTRATION_TIMEOUT";
        controller.abort(error);
      }, milliseconds);
      timer.unref();
    };
    try {
      signal.throwIfAborted();
      deadline(10 * 60_000);
      const credentials = await this.wait(
        Promise.resolve().then(() =>
          this.registerBot({
            name: row.name,
            signal,
            onUrl: (url, details = {}) => {
              if (signal.aborted) return;
              const seconds =
                Number.isFinite(details.expireIn) &&
                details.expireIn > 0 &&
                details.expireIn <= 3600
                  ? details.expireIn
                  : 600;
              // The provider starts this lifetime when it issues the URL, not when
              // our initial request begins. Leave time for its explicit expiry result.
              deadline(seconds * 1000 + 5000);
              const notification = this.publishUrl(
                row,
                url,
                signal,
                this.clock() + seconds * 1000,
              ).catch(async () => {
                if (!signal.aborted)
                  await this.update(row.id, {
                    warning: "授权链接通知失败，请从面板查看授权状态。",
                  });
              });
              notifications.push(notification);
              return notification;
            },
          }),
        ),
        signal,
      );
      clearTimeout(timer);
      await Promise.all(notifications);
      signal.throwIfAborted();
      this.assertSource(row.sourceProjectId);
      if (credentials?.brand !== "feishu")
        throw new Error("Unsupported registration brand");
      for (const field of ["appId", "appSecret", "ownerId"])
        required(credentials[field], field, 4096);
      phase = "workspace";
      await this.update(row.id, { status: "creating" });
      let binding;
      if (existing) {
        binding = {
          workspacePath: row.workspacePath,
          worktreeId: row.worktreeId,
          terminalHandle: row.terminalHandle,
        };
      } else {
        const slug =
          row.name
            .normalize("NFKC")
            .replace(/[^\p{L}\p{N}_-]+/gu, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 48) || "project";
        const directory = join(this.baseDir, `${slug}-${row.id.slice(0, 8)}`);
        await this.update(row.id, { workspacePath: directory });
        await mkdir(this.baseDir, { recursive: true, mode: 0o700 });
        signal.throwIfAborted();
        await mkdir(directory, { mode: 0o700 }); // Exclusive: never reuse or delete another directory.
        await execute("git", ["init", "--quiet"], {
          cwd: directory,
          shell: false,
          timeout: 30_000,
          signal,
        });
        this.assertSource(row.sourceProjectId);
        signal.throwIfAborted();
        phase = "provisioning";
        const provision =
          this.provision ?? ((...args) => this.runtime.orca.provision(...args));
        const session = await this.wait(
          Promise.resolve().then(() =>
            provision(directory, row.brief, { signal }),
          ),
          signal,
        );
        binding = {
          workspacePath: directory,
          worktreeId: required(session?.worktreeId, "worktreeId", 4096),
          terminalHandle: required(
            session?.terminalHandle,
            "terminalHandle",
            4096,
          ),
        };
        await this.update(row.id, binding);
      }
      signal.throwIfAborted();
      this.assertSource(row.sourceProjectId);
      phase = "binding";
      const project = await this.runtime.bind({
        id: row.id,
        name: row.name,
        profile: row.profile,
        brief: row.brief,
        harness: row.harness,
        ...binding,
        appId: credentials.appId,
        appSecret: credentials.appSecret,
        ownerId: credentials.ownerId,
      });
      // A bind already in progress cannot be rolled back safely; retain its id
      // even if cancellation was requested while it completed.
      await this.update(row.id, { status: "complete", projectId: project.id });
    } catch (error) {
      const timedOut = signal.reason?.code === "REGISTRATION_TIMEOUT";
      const status = signal.aborted && !timedOut ? "cancelled" : "failed";
      const failureCode = timedOut
        ? "REGISTRATION_TIMEOUT"
        : phase === "registration" &&
            ["REGISTRATION_EXPIRED", "REGISTRATION_DENIED"].includes(
              error?.code,
            )
          ? error.code
          : status === "cancelled"
            ? "CANCELLED"
            : `${phase.toUpperCase()}_FAILED`;
      const messages = {
        registration: "飞书授权未完成，请检查授权状态后重试。",
        workspace: "项目目录初始化失败，请检查已记录的目录后重试。",
        provisioning: "目录已保留，Orca 会话创建未完成，请检查已有资源。",
        binding: "绑定未完成，请检查已有机器人、工作区与会话后重试。",
      };
      await this.update(row.id, {
        status,
        failureCode,
        error:
          status === "cancelled"
            ? "初始化已取消；已创建的外部资源与目录予以保留。"
            : failureCode === "REGISTRATION_EXPIRED"
              ? "飞书授权链接已过期。若飞书尚未显示创建成功，请重新接入；若已创建，请使用已有应用接入。"
              : failureCode === "REGISTRATION_DENIED"
                ? "飞书授权已被拒绝。确认账号与企业权限后可重新接入。"
                : timedOut
                  ? "等待飞书授权结果超时。若飞书尚未显示创建成功，请重新接入；若已创建，请使用已有应用接入。"
                  : messages[phase],
      });
    } finally {
      clearTimeout(timer);
      this.controllers.delete(row.id);
    }
  }

  async cancel(id) {
    const controller = this.controllers.get(id);
    if (controller) controller.abort();
    await this.jobs.get(id);
    return this.runtime.store
      .snapshot()
      .onboardings?.find((item) => item.id === id);
  }

  async close() {
    this.closed = true;
    for (const controller of this.controllers.values()) controller.abort();
    await Promise.allSettled(this.jobs.values());
  }
}
