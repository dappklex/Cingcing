import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { communicationPolicy } from "./core.mjs";

const execute = promisify(execFile);
const ownedLifecycles = new WeakMap();
const lifecycleOperation = (instance, fn) =>
  ownedLifecycles.get(instance)?.operation(fn) ?? fn();
const lifecycleFilesystem = (instance, fn) =>
  ownedLifecycles.get(instance)?.critical(fn) ?? fn();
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

// complete means resources exist and initialization demonstrably started. It is
// not an end-to-end ready claim; publication, model/trust and trial remain unknown.
// Recomputed over the full store before panel truncation, including legacy rows.
export function onboardingView(row, state) {
  const resourcesCreated = Boolean(row.projectId);
  const current = state.projects?.find((p) => p.id === row.projectId);
  const p = current ?? row.bindingObservation;
  const bootstrap = state.deliveries
    ?.filter((d) => d.projectId === row.projectId && d.kind === "bootstrap")
    .at(-1);
  const connection = p?.connectionStatus ?? "unknown";
  let initialization = bootstrap?.status ?? "unknown";
  const changed =
    current &&
    [
      "appId",
      "ownerId",
      "workspacePath",
      "worktreeId",
      "terminalHandle",
      "harness",
    ].some(
      (key) =>
        (row.bindingObservation ?? row)[key] !== undefined &&
        current[key] !== (row.bindingObservation ?? row)[key],
    );
  if (changed) initialization = "unknown";
  let status =
    row.status === "complete" && !resourcesCreated ? "verifying" : row.status;
  if (
    resourcesCreated &&
    !["cancelled", "failed", "interrupted"].includes(status)
  ) {
    status =
      connection === "error"
        ? "connection_failed"
        : initialization === "uncertain"
          ? "needs_review"
          : initialization === "blocked"
            ? "initialization_failed"
            : connection === "connected" && initialization === "turn_started"
              ? "complete"
              : "verifying";
  }
  const errors = {
    connection_failed: "资源已保留；飞书连接失败，请在原项目管理中检查连接。",
    initialization_failed:
      "资源已保留；负责人初始化失败或受阻，请检查原会话，不要重新创建。",
    needs_review:
      "初始化提交结果不明；请核对原会话，不能自动重发或另建负责人。",
  };
  const initializationSummary = {
    queued: "负责人初始化已排队，尚未提交。",
    sending: "正在提交负责人初始化，尚未确认开始执行。",
    input_accepted: "负责人已接收初始化输入，尚未确认开始执行。",
    turn_started: "已观察到负责人启动初始化。收发试运行仍待验证。",
    blocked: "负责人初始化暂未提交。",
    uncertain: "系统未确认初始化提交结果。",
  };
  let summary = "正在准备飞书授权链接。";
  if (resourcesCreated)
    summary =
      initializationSummary[initialization] ??
      "资源已创建，连接与初始化仍需验证。";
  else if (row.registration)
    summary =
      row.registration.credentialStatus === "saving"
        ? "已收到飞书注册结果，正在保存凭证。"
        : "飞书应用资源已保留；尚未完成工作区与负责人绑定。";
  else if (row.status === "authorizing" && row.url)
    summary = "等待你在飞书完成授权。";
  else if (!activeStatuses.includes(row.status))
    summary =
      row.registrationStatus === "unconfirmed"
        ? "注册结果未确认；请先核对是否已有应用。"
        : "没有已确认的应用注册结果。";
  return {
    status,
    resourcesCreated,
    ...(row.registration
      ? {
          resourceSummary: {
            appId: row.registration.appId,
            ownerId: row.registration.ownerId,
            credentialStatus: row.registration.credentialStatus,
          },
        }
      : {}),
    ...(resourcesCreated &&
    !["cancelled", "failed", "interrupted"].includes(status)
      ? { error: errors[status] ?? null }
      : {}),
    readiness: {
      connection,
      initialization,
      trial: "unverified",
      summary,
      unverified: [
        "平台发布与审批",
        "owner 收件",
        "模型可用性",
        "宿主与 Agent 信任",
      ],
    },
  };
}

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
    if (
      !runtime?.store ||
      typeof runtime.secrets?.set !== "function" ||
      typeof runtime.secrets?.get !== "function" ||
      typeof registerBot !== "function"
    )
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
    this.owned = new Set();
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

  assertCheckpointOpen() {
    if (this.closed || this.runtime.closed)
      throw new Error("Lifecycle checkpoint is closed");
  }

  async change(fn) {
    this.assertCheckpointOpen();
    return this.runtime.change((state) => {
      this.assertCheckpointOpen();
      return fn(state);
    });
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
    // The chat message that asked for this creation: what a redelivered or
    // resumed source reads back to recognize its own record.
    const sourceMessageId =
      input.sourceMessageId === undefined
        ? undefined
        : required(input.sourceMessageId, "source message", 512);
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
      phase: "registration",
      registrationStatus: "not_started",
      createdAt: this.clock(),
      updatedAt: this.clock(),
      ...binding,
    };
    if (sourceProjectId) row.sourceProjectId = sourceProjectId;
    if (sourceMessageId) row.sourceMessageId = sourceMessageId;
    this.owned.add(id);
    // A refusal is decided inside the transaction, so the check stays atomic
    // with the insert, but it is raised after the transaction: a write that
    // rejects fails the host's write gate for good (plugin-write-gate.mjs), and
    // every later write goes down with it, including the reply that says no.
    let refusal;
    await this.change((state) => {
      if (this.closed) throw new Error("Lifecycle is closed");
      if (!this.sourceActive(sourceProjectId, state)) {
        refusal = new Error("Source project is not active");
        return;
      }
      if (
        state.projects.some(
          (project) =>
            project.status !== "archived" &&
            nameKey(project.name) === nameKey(name),
        ) ||
        (state.onboardings ?? []).some(
          (item) =>
            (activeStatuses.includes(item.status) ||
              ((item.registration ||
                item.registrationStatus === "unconfirmed" ||
                item.provisionStatus ||
                item.workspacePath ||
                item.worktreeId ||
                item.terminalHandle ||
                item.projectId ||
                item.status === "complete") &&
                !state.projects.some(
                  (project) =>
                    project.id === (item.projectId ?? item.id) &&
                    project.status === "archived",
                ))) &&
            nameKey(item.name) === nameKey(name),
        )
      ) {
        refusal = new Error("已有同名创建任务或已确认资源，请先核对已有资源");
        return;
      }
      if (sourceProjectId) {
        const source = state.projects.find((p) => p.id === sourceProjectId);
        row.sourceOwnerId = source.ownerId;
        row.sourceAppId = source.appId;
      }
      state.onboardings ??= [];
      state.onboardings.push(row);
    });
    if (refusal) throw refusal;
    const controller = new AbortController();
    if (this.closed) controller.abort();
    this.controllers.set(id, controller);
    const job = this.run(row, controller, existing);
    this.jobs.set(id, job);
    job.catch(() => {});
    return { id, status: "authorizing" };
  }

  async update(id, patch) {
    await this.change((state) => {
      const row = state.onboardings?.find((item) => item.id === id);
      if (row) Object.assign(row, patch, { updatedAt: this.clock() });
    });
  }

  async checkpointRegistration(id, credentials) {
    this.assertCheckpointOpen();
    // Immutable per-registration slot: a host write admitted before close may
    // finish late, but cannot replace a new worker's active app:<id> credential.
    const credentialRef = `onboarding-app:${id}`;
    const registration = {
      credentialRef,
      appId: required(credentials?.appId, "appId", 4096),
      ownerId: required(credentials?.ownerId, "ownerId", 4096),
      brand: ["feishu", "lark"].includes(credentials?.brand)
        ? credentials.brand
        : "unknown",
      credentialStatus: "saving",
      confirmedAt: this.clock(),
    };
    const saveIdentity = (credentialStatus) =>
      this.change((state) => {
        const row = state.onboardings.find((o) => o.id === id);
        row.registration = { ...registration, credentialStatus };
        row.registrationStatus = "confirmed";
        if (activeStatuses.includes(row.status)) {
          row.status = "creating";
          row.phase = "credential_checkpoint";
        } else row.resourceReviewNeeded = true;
        delete row.url;
        delete row.authorizationExpiresAt;
      });
    // Each store is attempted independently: one failing cannot erase the only
    // copy returned by the provider. A checkpoint failure still stops provision.
    let metadataFailed = false,
      secretFailed = false;
    try {
      await saveIdentity("saving");
    } catch {
      metadataFailed = true;
    }
    this.assertCheckpointOpen();
    try {
      required(credentials.appSecret, "appSecret", 512);
      await this.runtime.secrets.set(credentialRef, credentials.appSecret);
    } catch {
      secretFailed = true;
    }
    this.assertCheckpointOpen();
    try {
      await saveIdentity(secretFailed ? "failed" : "saved");
    } catch {
      metadataFailed = true;
    }
    if (secretFailed || metadataFailed)
      throw Object.assign(new Error("Registration checkpoint failed"), {
        code: secretFailed
          ? "CREDENTIAL_CHECKPOINT_FAILED"
          : "REGISTRATION_CHECKPOINT_FAILED",
      });
    return { ...registration, credentialStatus: "saved", credentialRef };
  }

  async checkpointProvision(id, session) {
    this.assertCheckpointOpen();
    const worktreeId = required(session?.worktreeId, "worktreeId", 4096);
    let terminalHandle, invalid;
    try {
      terminalHandle = required(
        session?.terminalHandle,
        "terminalHandle",
        4096,
      );
    } catch (error) {
      invalid = error;
    }
    let metadataFailed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.change((state) => {
          const row = state.onboardings.find((o) => o.id === id);
          Object.assign(row, {
            worktreeId,
            ...(terminalHandle ? { terminalHandle } : {}),
            provisionStatus: terminalHandle ? "confirmed" : "unconfirmed",
          });
          if (!activeStatuses.includes(row.status))
            row.resourceReviewNeeded = true;
        });
        break;
      } catch {
        metadataFailed = true;
        this.assertCheckpointOpen();
      }
    }
    if (invalid) throw invalid;
    if (metadataFailed)
      throw Object.assign(new Error("Provision checkpoint failed"), {
        code: "REGISTRATION_CHECKPOINT_FAILED",
      });
    return { worktreeId, terminalHandle };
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
    const published = await this.change((state) => {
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
        authorizationExpiresAt:
          authorizationExpiresAt ?? this.clock() + 600_000,
        authorizationRevision: (current.authorizationRevision ?? 0) + 1,
      });
      return current.authorizationRevision;
    });
    if (
      published &&
      row.sourceProjectId &&
      !signal.aborted &&
      this.sourceActive(row.sourceProjectId)
    ) {
      await this.runtime.sendOnboardingInvitation(row.id, published);
    }
  }

  // Racing abort permits shutdown even if an SDK fails to observe its signal.
  // Late completion may checkpoint confirmed resources, but never continues work.
  async wait(promise, signal) {
    // The operation may already be running when cancellation wins this race.
    // Always observe its rejection, including an already-aborted signal.
    const observed = Promise.resolve(promise);
    observed.catch(() => {});
    signal.throwIfAborted();
    let listener;
    const aborted = new Promise((_, reject) => {
      listener = () => reject(signal.reason ?? new Error("Aborted"));
      signal.addEventListener("abort", listener, { once: true });
    });
    try {
      return await Promise.race([observed, aborted]);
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
      const registration = lifecycleOperation(this, () =>
        Promise.resolve()
          .then(async () => {
            signal.throwIfAborted();
            await this.update(row.id, { registrationStatus: "unconfirmed" });
            signal.throwIfAborted();
            this.assertSource(row.sourceProjectId);
            return this.registerBot({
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
            });
          })
          .then((credentials) =>
            this.checkpointRegistration(row.id, credentials),
          ),
      );
      // Observe even if cancellation wins before wait attaches to this promise.
      registration.catch(() => {});
      const credentials = await this.wait(registration, signal);
      clearTimeout(timer);
      await this.wait(Promise.all(notifications), signal);
      signal.throwIfAborted();
      this.assertSource(row.sourceProjectId);
      if (credentials?.brand !== "feishu")
        throw new Error("Unsupported registration brand");
      phase = "workspace";
      await this.update(row.id, { status: "creating", phase });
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
        await lifecycleFilesystem(this, () =>
          mkdir(this.baseDir, { recursive: true, mode: 0o700 }),
        );
        signal.throwIfAborted();
        await lifecycleFilesystem(this, () =>
          mkdir(directory, { mode: 0o700 }),
        ); // Exclusive: never reuse or delete another directory.
        signal.throwIfAborted();
        await lifecycleFilesystem(this, () =>
          execute("git", ["init", "--quiet"], {
            cwd: directory,
            shell: false,
            timeout: 30_000,
            signal,
          }),
        );
        this.assertSource(row.sourceProjectId);
        signal.throwIfAborted();
        phase = "provisioning";
        const provision =
          this.provision ?? ((...args) => this.runtime.orca.provision(...args));
        await this.update(row.id, { phase, provisionStatus: "unconfirmed" });
        const provisioning = lifecycleOperation(this, () =>
          Promise.resolve()
            .then(() => {
              signal.throwIfAborted();
              return provision(directory, row.brief, { signal });
            })
            .then((session) => this.checkpointProvision(row.id, session)),
        );
        provisioning.catch(() => {});
        const session = await this.wait(provisioning, signal);
        binding = { workspacePath: directory, ...session };
      }
      signal.throwIfAborted();
      this.assertSource(row.sourceProjectId);
      phase = "binding";
      await this.update(row.id, { phase });
      const appSecret = await this.wait(
        this.runtime.secrets.get(credentials.credentialRef),
        signal,
      );
      required(appSecret, "saved appSecret", 512);
      signal.throwIfAborted();
      this.assertSource(row.sourceProjectId);
      const bindingWork = this.runtime.bind(
        {
          id: row.id,
          name: row.name,
          profile: row.profile,
          brief: row.brief,
          harness: row.harness,
          ...binding,
          appId: credentials.appId,
          appSecret,
          ownerId: credentials.ownerId,
        },
        { signal, sourceProjectId: row.sourceProjectId },
      );
      bindingWork.catch(() => {});
      const project = await this.wait(bindingWork, signal);
      // A bind already in progress cannot be rolled back safely; retain its id
      // even if cancellation was requested while it completed.
      const projectId = required(project?.id, "projectId", 4096);
      signal.throwIfAborted();
      await this.change((state) => {
        const item = state.onboardings.find((o) => o.id === row.id);
        item.projectId = projectId;
        item.phase = "verification";
        item.status = "verifying";
        item.cancelRequested = signal.aborted;
        item.bindingObservation = {
          appId: credentials.appId,
          ownerId: credentials.ownerId,
          workspacePath: binding.workspacePath,
          worktreeId: binding.worktreeId,
          terminalHandle: binding.terminalHandle,
          harness: row.harness,
          connectionStatus: [
            "connected",
            "error",
            "offline",
            "reconnecting",
          ].includes(project.connectionStatus)
            ? project.connectionStatus
            : "unknown",
          bootstrapStatus: ["queued", "delivered", "failed"].includes(
            project.bootstrapStatus,
          )
            ? project.bootstrapStatus
            : "unknown",
        };
        Object.assign(item, onboardingView(item, state), {
          updatedAt: this.clock(),
        });
      });
    } catch (error) {
      if (this.closed || this.runtime.closed) return;
      const timedOut = signal.reason?.code === "REGISTRATION_TIMEOUT";
      const status = signal.aborted && !timedOut ? "cancelled" : "failed";
      const failureCode = [
        "CREDENTIAL_CHECKPOINT_FAILED",
        "REGISTRATION_CHECKPOINT_FAILED",
      ].includes(error?.code)
        ? error.code
        : timedOut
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
        registration:
          "飞书授权未完成；若已有资源，请先核对原记录，不要直接重新创建。",
        credential_checkpoint:
          "应用已创建，但凭证保存未完成；请核对原应用，不要重复创建。",
        workspace: "项目目录初始化失败，请检查已记录的目录后重试。",
        provisioning: "目录已保留，Orca 会话创建未完成，请检查已有资源。",
        binding: "绑定未完成，请检查已有机器人、工作区与会话后重试。",
      };
      const snapshot = this.runtime.store.snapshot();
      const checkpoint = snapshot.onboardings.find((o) => o.id === row.id);
      const retained =
        phase === "binding" &&
        snapshot.projects.find(
          (p) =>
            p.id === row.id &&
            p.appId === checkpoint?.registration?.appId &&
            p.ownerId === checkpoint?.registration?.ownerId &&
            p.worktreeId === checkpoint?.worktreeId,
        );
      await this.update(row.id, {
        status,
        failureCode,
        ...(retained ? { projectId: retained.id, resourcesCreated: true } : {}),
        resourceReviewNeeded: Boolean(
          checkpoint?.registration ||
            checkpoint?.registrationStatus === "unconfirmed" ||
            checkpoint?.provisionStatus,
        ),
        error:
          failureCode === "REGISTRATION_CHECKPOINT_FAILED"
            ? "资源检查点曾保存失败；后续创建已停止，请先核对保留的应用和会话。"
            : failureCode === "CREDENTIAL_CHECKPOINT_FAILED"
              ? messages.credential_checkpoint
              : status === "cancelled"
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
    const ownership = ownedLifecycles.get(this);
    if (ownership) return ownership.close();
    if (this.closing) return this.closing;
    this.closed = true;
    for (const controller of this.controllers.values()) controller.abort();
    // Only this final owned intent may bypass the Lifecycle fence. Runtime still
    // owns the shared writer until its close/drain boundary; no late result may.
    const intent = this.runtime.closed
      ? Promise.resolve()
      : this.runtime.change((state) => {
          for (const row of state.onboardings ?? [])
            if (this.owned.has(row.id) && activeStatuses.includes(row.status)) {
              row.status = "cancelled";
              row.failureCode = "CANCELLED";
              row.resourceReviewNeeded = Boolean(
                row.registration ||
                  row.registrationStatus === "unconfirmed" ||
                  row.provisionStatus,
              );
              row.error =
                "初始化已取消；未确认的外部结果需人工核对，不会自动重建。";
            }
        });
    this.closing = Promise.allSettled([intent, ...this.jobs.values()]);
    await this.closing;
  }
}

// INTERNAL owned-operation retention. In particular wait's abort race does not
// remove the underlying provider/provision/bind writer from parent ownership.
export function attachLifecycleOwnership(lifecycle, ports) {
  if (ownedLifecycles.has(lifecycle))
    throw new Error("Lifecycle ownership already attached");
  ownedLifecycles.set(lifecycle, ports);
  const originalChange = lifecycle.change.bind(lifecycle),
    checkpoint = lifecycle.assertCheckpointOpen.bind(lifecycle);
  lifecycle.assertCheckpointOpen = () => {
    if (!ports.hasReceipt()) {
      ports.assertAdmission();
      checkpoint();
    }
  };
  for (const name of Object.getOwnPropertyNames(Lifecycle.prototype)) {
    if (["constructor", "close", "change", "wait"].includes(name)) continue;
    const fn = lifecycle[name];
    if (typeof fn !== "function" || fn.constructor.name !== "AsyncFunction")
      continue;
    if (name === "checkpointRegistration")
      lifecycle[name] = (...args) => {
        if (!ports.isDraining())
          return ports.run(() => fn.apply(lifecycle, args));
        const [id, credentials] = args;
        const registration = {
          credentialRef: `onboarding-app:${id}`,
          appId: required(credentials?.appId, "appId", 4096),
          ownerId: required(credentials?.ownerId, "ownerId", 4096),
          brand: credentials?.brand === "feishu" ? "feishu" : "unknown",
          credentialStatus: "failed",
          confirmedAt: lifecycle.clock(),
        };
        return ports.receipt(async () => {
          await originalChange((s) => {
            const row = s.onboardings.find((o) => o.id === id);
            if (!row) throw Error("Missing registration");
            row.registration = registration;
            row.registrationStatus = "confirmed";
            row.resourceReviewNeeded = true;
            delete row.url;
            delete row.authorizationExpiresAt;
          });
          return registration;
        });
      };
    else if (name === "checkpointProvision")
      lifecycle[name] = (...args) =>
        ports.isDraining()
          ? ports.receipt(() => fn.apply(lifecycle, args))
          : ports.run(() => fn.apply(lifecycle, args));
    else
      lifecycle[name] = (...args) =>
        (name === "run" ? ports.operation : ports.run)(() =>
          fn.apply(lifecycle, args),
        );
  }
  lifecycle.change = (fn) => ports.receipt(() => originalChange(fn));
  const wait = lifecycle.wait.bind(lifecycle);
  lifecycle.wait = (promise, signal) => {
    const retained = ports.retain(promise);
    void retained.catch(() => {});
    return ports.run(() => wait(retained, signal));
  };
  // Retain whole promises independently of the race, including late checkpoints.
  const register = lifecycle.registerBot,
    provision =
      lifecycle.provision ?? ((...a) => lifecycle.runtime.orca.provision(...a));
  lifecycle.registerBot = (...a) => ports.critical(() => register(...a));
  lifecycle.provision = (...a) => ports.critical(() => provision(...a));
  lifecycle.close = () => ports.close();
  return Object.freeze({
    stop() {
      lifecycle.closed = true;
      for (const c of lifecycle.controllers.values()) c.abort();
    },
    async drain() {
      await Promise.all([...lifecycle.jobs.values()]);
    },
    finalize(state) {
      for (const row of state.onboardings ?? [])
        if (
          lifecycle.owned.has(row.id) &&
          activeStatuses.includes(row.status)
        ) {
          row.status = "cancelled";
          row.failureCode = "CANCELLED";
          row.resourceReviewNeeded = true;
          for (const d of state.deliveries)
            if (
              d.projectId === (row.projectId ?? row.id) &&
              d.kind === "bootstrap" &&
              ["queued", "sending"].includes(d.status)
            )
              d.status = "cancelled";
        }
    },
  });
}
