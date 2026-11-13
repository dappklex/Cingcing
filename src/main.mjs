import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { Store, createProject, communicationPolicy } from "./core.mjs";
import { createAuthorityTracker } from "./authority-tracker.mjs";
import { Runtime } from "./runtime.mjs";
import { OrcaAdapter } from "./orca.mjs";
import { FeishuConnection, registerProjectBot } from "./feishu.mjs";
import { createBridge } from "./server.mjs";
import { Lifecycle } from "./lifecycle.mjs";
import { NativeSessionAdapter } from "./native.mjs";
import { panelSnapshot } from "./panel-snapshot.mjs";
import { startContextProcess } from "./context-process.mjs";
import { ContextJournal } from "./context-journal.mjs";

// Legacy status/error remain the display aggregate. Host lifecycle, startup
// completion and current project connections are independent evidence; connected
// does not imply a model is available or a task has completed.
function workerHealth(state, startup) {
  const active = state.projects.filter((p) => p.status === "active");
  const connected = active.filter(
    (p) => p.connectionStatus === "connected",
  ).length;
  const unavailable = active.length - connected;
  const previous = state.worker ?? {};
  const owned =
    previous.errorSource === "connection_recovery" &&
    previous.errorCode === "project_connections_unavailable";
  const next = {
    ...previous,
    lifecycle: "running",
    startup,
    connections: {
      status: unavailable ? "degraded" : active.length ? "connected" : "idle",
      active: active.length,
      connected,
      unavailable,
    },
  };
  // Untyped/foreign errors are not ours to clear, even if their wording matches.
  if (previous.status === "error" && !owned) return next;
  if (owned)
    for (const key of ["error", "errorSource", "errorCode"]) delete next[key];
  next.status = startup === "recovering" ? "recovering" : "ready";
  if (startup === "complete" && unavailable)
    Object.assign(next, {
      status: "error",
      errorSource: "connection_recovery",
      errorCode: "project_connections_unavailable",
      error: `部分启用项目尚未连接（${unavailable}/${active.length}），请检查项目连接状态。`,
    });
  if (startup === "failed")
    Object.assign(next, {
      status: "error",
      errorSource: "diagnostic",
      errorCode: "startup_recovery_failed",
      error: "项目恢复失败，请检查本机凭证、目录与连接状态。",
    });
  return next;
}

let active;
export default async function activate(orca) {
  active = await activatePlugin(orca);
}
export async function deactivate() {
  await active?.close();
  active = null;
}

export async function activatePlugin(host, options = {}) {
  if (!host.host.has("statusBar.update"))
    throw new Error("Cingcing 需要 Orca 1.4.248 或更新版本。");
  const directory =
    options.stateDirectory ?? join(homedir(), ".local", "share", "cingcing");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, "worker.lock");
  let lock;
  try {
    lock = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    let pid;
    try {
      pid = Number(await readFile(lockPath, "utf8"));
    } catch {
      throw new Error("无法读取 Cingcing 运行锁。");
    }
    if (!Number.isInteger(pid) || pid < 1)
      throw new Error("Cingcing 运行锁损坏，请检查 worker.lock。");
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e.code === "ESRCH") alive = false;
    }
    if (alive) throw new Error("另一个 Cingcing 实例正在运行。");
    await unlink(lockPath);
    lock = await open(lockPath, "wx", 0o600);
  }
  await lock.writeFile(String(process.pid));
  const store = new Store(join(directory, "state.json"));
  let bridge,
    timer,
    nativeTimer,
    nativePoll,
    runtime,
    authority,
    lifecycle,
    contextProcess;
  let closed = false,
    closePromise,
    recovery = Promise.resolve(),
    startup = "recovering",
    healthJob,
    healthDirty = false;
  const disposables = [];
  const callHost = async (name, params) => {
    // A development worker can start before Orca publishes its existing consent.
    // Retry only explicit pre-execution refusals; never re-approve or replay an
    // ambiguous call. Ordinary permission failures still surface after this bound.
    for (let attempt = 0; ; attempt++) {
      if (closed) throw new Error("Cingcing 已关闭。");
      try {
        return await host.host.call(name, params);
      } catch (error) {
        if (error?.code !== "consent_required" || attempt >= 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
      }
    }
  };
  // Direct Store writes avoid recursively invoking Runtime.onChange. Compare
  // before enqueueing and recompute inside the transaction, preserving any
  // diagnostic queued since the observation. Shutdown drains this owned job.
  const refreshHealth = () => {
    if (closed) return Promise.resolve();
    healthDirty = true;
    if (healthJob) return healthJob;
    healthJob = Promise.resolve()
      .then(async () => {
        while (healthDirty && !closed) {
          healthDirty = false;
          const snapshot = store.snapshot();
          if (
            JSON.stringify(snapshot.worker) ===
            JSON.stringify(workerHealth(snapshot, startup))
          )
            continue;
          const changed = await store.transact((state) => {
            if (closed) return false;
            const next = workerHealth(state, startup);
            if (JSON.stringify(state.worker) === JSON.stringify(next))
              return false;
            state.worker = next;
            return true;
          });
          if (changed && !closed) host.panels.post("changed", {});
        }
      })
      .catch(() =>
        diagnostic(
          "worker_health_refresh_failed",
          "后台状态汇总失败，请检查本机存储状态。",
        ),
      )
      .finally(() => {
        healthJob = null;
        if (healthDirty && !closed) return refreshHealth();
      });
    return healthJob;
  };
  const diagnostic = async (code, message) => {
    if (closed) return;
    console.error(`[Cingcing] ${message}`);
    try {
      await store.transact((state) => {
        if (closed) return;
        state.worker = {
          ...workerHealth(state, startup),
          status: "error",
          errorSource: "diagnostic",
          errorCode: code,
          error: message,
        };
      });
      if (!closed) host.panels.post("changed", {});
    } catch {
      console.error("[Cingcing] 无法保存后台诊断状态。");
    }
  };
  const release = () => {
    if (closePromise) return closePromise;
    closed = true;
    // One shared diagnostic authority; fence every proof before async teardown.
    authority?.close();
    clearInterval(timer);
    clearInterval(nativeTimer);
    for (const d of disposables) d?.dispose();
    // Fence the runtime immediately, before waiting for registration or I/O.
    const stopping = runtime?.close();
    closePromise = (async () => {
      const results = await Promise.allSettled([
        stopping,
        lifecycle?.close(),
        bridge?.close(),
        contextProcess?.close(),
      ]);
      await recovery;
      await healthJob;
      // This final lifecycle record is still under this instance's worker lock;
      // callbacks are fenced above, and no network/model work is involved.
      if (runtime && store.snapshot().worker) {
        await store
          .transact((state) => {
            state.worker = {
              ...state.worker,
              lifecycle: "stopped",
              startup: startup === "recovering" ? "interrupted" : startup,
            };
          })
          .catch(() => console.error("[Cingcing] 无法保存后台关闭状态。"));
      }
      // No old worker may persist after a replacement acquires this lock.
      await store.drain();
      if (results.some((result) => result.status === "rejected"))
        console.error("[Cingcing] 后台关闭未全部完成，请检查宿主连接。");
      await lock.close();
      await unlink(lockPath).catch(() => {});
    })();
    return closePromise;
  };
  try {
    await store.load();
    // Shared by read diagnostics; committed epochs survive authorization ABA.
    authority = createAuthorityTracker(store);
    const secrets = {
      get: async (key) => (await callHost("secrets.get", { key })).value,
      set: async (key, value) => {
        await callHost("secrets.set", { key, value });
      },
    };
    runtime = new Runtime({
      store,
      secrets,
      orca: options.orca ?? new OrcaAdapter(),
      // A caller supplying a custom Orca transport must explicitly supply its
      // matching history adapter too; never read a different local host.
      native: Object.hasOwn(options, "native")
        ? options.native
        : options.orca
          ? undefined
          : new NativeSessionAdapter(),
      cliPath: join(dirname(fileURLToPath(import.meta.url)), "cli.mjs"),
      connectionFactory:
        options.connectionFactory ?? ((config) => new FeishuConnection(config)),
      onChange: () => {
        if (closed) return;
        const snapshot = store.snapshot();
        void refreshHealth();
        host.panels.post("changed", {});
        const pending = snapshot.decisions.filter(
          (d) => d.status === "pending",
        ).length;
        callHost("statusBar.update", {
          id: "cingcing-status",
          text: `Cingcing · ${snapshot.projects.filter((p) => p.status === "active").length} 项目`,
          tooltip: `${pending} 项待决策`,
          tone: pending ? "accent" : "neutral",
        }).catch((error) => {
          if (closed) return;
          return diagnostic(
            "status_bar_update_failed",
            "状态栏更新失败，请检查宿主能力。",
          );
        });
      },
    });
    bridge = await createBridge(runtime);
    runtime.endpoint = bridge.endpoint;
    lifecycle = new Lifecycle({
      runtime,
      registerBot: options.registerBot ?? registerProjectBot,
      baseDir: join(homedir(), "orca", "projects"),
    });
    runtime.createFromChat = (sourceProjectId, input) =>
      lifecycle.start({ ...input, sourceProjectId });
    await store.transact((state) => {
      state.settings ??= {
        timezone: "Asia/Shanghai",
        quietStart: 22,
        quietEnd: 8,
        dailyBudget: 10,
      };
      state.worker = workerHealth(
        { ...state, worker: { status: "recovering" } },
        startup,
      );
    });
    const handle = (name, fn) =>
      disposables.push(
        host.panels.handle(name, (input) => {
          if (closed) throw new Error("Cingcing 已关闭。");
          return fn(input);
        }),
      );
    const startContext = async (config) => {
      const { nodeExecutable, projectIds } = config;
      if (
        !isAbsolute(nodeExecutable) ||
        !Array.isArray(projectIds) ||
        !projectIds.length ||
        projectIds.some(
          (id) => !store.snapshot().projects.some((p) => p.id === id),
        )
      )
        throw new Error("需要明确的 Node 路径与已绑定项目。");
      runtime.contextJournal = new ContextJournal(
        {
          control: async () => {
            throw new Error("Context service unavailable");
          },
        },
        projectIds,
      );
      await contextProcess?.close();
      contextProcess = null;
      try {
        const service = await (options.contextFactory ?? startContextProcess)({
          databasePath: join(directory, "conversations.sqlite"),
          nodeExecutable,
        });
        if (closed) {
          await service.close();
          return;
        }
        contextProcess = service;
        runtime.contextJournal = new ContextJournal(service, projectIds);
        await store.transact((s) => {
          s.contextService = { nodeExecutable, projectIds, status: "ready" };
        });
      } catch (error) {
        await store.transact((s) => {
          s.contextService = { nodeExecutable, projectIds, status: "blocked" };
        });
        throw new Error("会话服务无法启动；请检查 Node >=24 和服务进程状态。");
      }
    };
    handle("context-service", (config) =>
      runtime.serial(() => startContext(config)),
    );
    handle("context-read", ({ id, deliveryId, after, limit }) =>
      runtime.serial(async () => {
        const p = runtime.project(id);
        const d = store
          .snapshot()
          .deliveries.find(
            (item) => item.id === deliveryId && item.projectId === id,
          );
        if (!d || !runtime.contextJournal)
          throw new Error("没有可读取的会话记录。");
        return runtime.contextJournal.read(p, d, {
          ...(after === undefined ? {} : { after }),
          ...(limit === undefined ? {} : { limit }),
        });
      }),
    );
    const syncNative = () => {
      if (closed || !runtime.native) return Promise.resolve();
      if (nativePoll) return nativePoll;
      nativePoll = runtime
        .syncNative()
        .catch(() => {
          if (!closed)
            console.error("[Cingcing] 原生会话同步失败，将稍后重试。");
        })
        .finally(() => {
          nativePoll = null;
        });
      return nativePoll;
    };
    const inboxObservations = new Map();
    handle("snapshot", () => {
      const state = runtime.healthSnapshot(store.snapshot());
      return panelSnapshot({ ...state, worker: workerHealth(state, startup) });
    });
    // Operator-only observations: no runtime mutation, send, receipt or retry.
    const outboundPages = new Map();
    handle("inspect-outbound", async (input) => {
      const reject = (code) => {
        throw Object.assign(
          new Error(`远端发件核对失败（${code}）；投递仍未确认。`),
          { code },
        );
      };
      const text = (value, max = 256) =>
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= max &&
        !value.includes("\0");
      try {
        if (
          !input ||
          Object.keys(input).some(
            (k) => !["id", "messageId", "pageToken"].includes(k),
          ) ||
          !text(input.id) ||
          !text(input.messageId) ||
          (input.pageToken !== undefined && !text(input.pageToken))
        )
          reject("INVALID_INPUT");
        const { id, messageId, pageToken } = input;
        const cursor = pageToken ? outboundPages.get(pageToken) : undefined;
        // Continue the original proof for pagination; never recapture its epoch.
        const authorityProof = cursor?.authorityProof ?? authority.capture(id);
        const gate = () => {
          if (closed || runtime.closed) reject("CONTEXT_CHANGED");
          authority.assertCurrent(authorityProof);
          const state = store.snapshot(),
            p = state.projects.find((p) => p.id === id),
            m = state.messages.find(
              (m) =>
                m.id === messageId &&
                m.projectId === id &&
                m.direction === "outbound",
            ),
            c = runtime.connections.get(id);
          if (
            !p ||
            p.status !== "active" ||
            p.connectionStatus !== "connected" ||
            !c ||
            c.options?.appId !== p.appId ||
            typeof c.client?.im?.message?.list !== "function" ||
            typeof c.call !== "function"
          )
            reject("CONNECTION_UNCONFIRMED");
          if (
            !m ||
            !Number.isSafeInteger(m.attemptedAt) ||
            m.attemptedAt <= 0 ||
            m.attemptedAt > Date.now() + 5000
          )
            reject("ATTEMPT_UNCONFIRMED");
          const target =
            m.target?.id === "owner"
              ? p
              : p.targets?.find((t) => t.id === m.target?.id);
          if (!target || !runtime.sameTarget(target, m.target))
            reject("TARGET_UNCONFIRMED");
          if (m.ownerId && m.ownerId !== p.ownerId)
            reject("DESTINATION_UNCONFIRMED");
          let origin, proof, chatId;
          if (m.replyTo) {
            origin = state.deliveries.find(
              (d) =>
                d.id === m.replyTo &&
                d.projectId === id &&
                !d.contextReset &&
                ["message", "decision", "bootstrap", "native-answer"].includes(
                  d.kind,
                ) &&
                ["input_accepted", "turn_started"].includes(d.status),
            );
            const source = origin?.source;
            if (
              !origin ||
              !runtime.sameTarget(origin.target, m.target) ||
              source?.source !== "feishu" ||
              source.senderType !== "user" ||
              source.actorId !== p.ownerId ||
              !["p2p", "group"].includes(source.chatType) ||
              source.chatId !== m.chatId
            )
              reject("DESTINATION_UNCONFIRMED");
            chatId = source.chatId;
            if (
              source.chatType === "group" &&
              !p.allowedChatIds.includes(chatId)
            )
              reject("DESTINATION_UNCONFIRMED");
          } else if (
            m.chatId &&
            !m.ownerChat &&
            p.allowedChatIds.includes(m.chatId)
          ) {
            chatId = m.chatId;
          } else {
            // A bare ownerChat flag is not evidence of the actual recipient.
            if (m.ownerId !== p.ownerId) reject("DESTINATION_UNCONFIRMED");
            proof = state.messages.findLast(
              (row) =>
                row.projectId === id &&
                row.direction === "inbound" &&
                row.createdAt <= m.attemptedAt &&
                row.source?.source === "feishu" &&
                row.source.senderType === "user" &&
                row.source.actorId === p.ownerId &&
                row.source.chatType === "p2p" &&
                text(row.source.chatId) &&
                (!m.chatId || m.chatId === row.source.chatId),
            );
            chatId = proof?.source.chatId;
          }
          if (!text(chatId)) reject("DESTINATION_UNCONFIRMED");
          const fingerprint = JSON.stringify([
            p.appId,
            p.ownerId,
            p.bindingRevision,
            p.status,
            p.connectionStatus,
            p.workspacePath,
            p.worktreeId,
            p.terminalHandle,
            p.harness,
            p.targets,
            p.allowedChatIds,
            m,
            origin,
            proof,
          ]);
          return {
            authorityProof,
            fingerprint,
            c,
            chatId,
            appId: p.appId,
            attemptedAt: m.attemptedAt,
          };
        };
        const initial = gate(),
          now = Date.now();
        for (const [key, value] of outboundPages)
          if (value.expires < now) outboundPages.delete(key);
        const previous = pageToken ? outboundPages.get(pageToken) : undefined;
        if (
          pageToken &&
          (!previous ||
            previous.id !== id ||
            previous.messageId !== messageId ||
            previous.fingerprint !== initial.fingerprint ||
            previous.c !== initial.c)
        )
          reject("INVALID_PAGE_TOKEN");
        if (pageToken) outboundPages.delete(pageToken);
        const start =
            previous?.start ?? Math.floor(initial.attemptedAt / 1000) - 120,
          end = previous?.end ?? Math.ceil(initial.attemptedAt / 1000) + 300,
          page = previous?.page ?? 1;
        let timer;
        const response = await Promise.race([
          initial.c.call("outbound-list", () => {
            const before = gate();
            if (
              before.fingerprint !== initial.fingerprint ||
              before.c !== initial.c
            )
              reject("CONTEXT_CHANGED");
            return initial.c.client.im.message.list({
              params: {
                container_id_type: "chat",
                container_id: initial.chatId,
                sort_type: "ByCreateTimeAsc",
                page_size: 50,
                start_time: String(start),
                end_time: String(end),
                ...(previous ? { page_token: previous.upstream } : {}),
              },
            });
          }),
          new Promise((_, fail) => {
            timer = setTimeout(
              () => fail(Object.assign(new Error(), { code: "TIMEOUT" })),
              5000,
            );
          }),
        ]).finally(() => clearTimeout(timer));
        const current = gate();
        if (
          current.fingerprint !== initial.fingerprint ||
          current.c !== initial.c
        )
          reject("CONTEXT_CHANGED");
        if (!response || response.code !== 0)
          reject(
            Number.isInteger(response?.code)
              ? `API_${response.code}`
              : "INVALID_RESPONSE",
          );
        if (Buffer.byteLength(JSON.stringify(response)) > 512 * 1024)
          reject("RESPONSE_TOO_LARGE");
        const data = response.data;
        if (
          !Array.isArray(data?.items) ||
          data.items.length > 50 ||
          typeof data.has_more !== "boolean" ||
          (data.has_more && !text(data.page_token, 4096))
        )
          reject("INVALID_RESPONSE");
        const items = data.items
          .filter((row) => {
            const time = Number(row.create_time);
            return (
              !row.deleted &&
              row.chat_id === initial.chatId &&
              row.sender?.sender_type === "app" &&
              row.sender.id_type === "app_id" &&
              row.sender.id === initial.appId &&
              text(row.message_id) &&
              Number.isSafeInteger(time) &&
              time >= start * 1000 &&
              time <= end * 1000
            );
          })
          .map((row) => {
            let content;
            if (
              row.msg_type === "text" &&
              typeof row.body?.content === "string"
            ) {
              try {
                const parsed = JSON.parse(row.body.content);
                if (typeof parsed.text === "string") content = parsed.text;
              } catch {}
            }
            return {
              messageId: row.message_id,
              chatId: initial.chatId,
              createdAt: Number(row.create_time),
              messageType: text(row.msg_type, 64) ? row.msg_type : "unknown",
              ...(content === undefined
                ? {}
                : {
                    text: content.slice(0, 1000),
                    textTruncated: content.length > 1000,
                  }),
            };
          });
        let next;
        if (data.has_more && page < 5) {
          if (
            [...(previous?.seen ?? []), previous?.upstream].includes(
              data.page_token,
            )
          )
            reject("INVALID_RESPONSE");
          next = randomUUID();
          outboundPages.set(next, {
            id,
            messageId,
            ...initial,
            start,
            end,
            page: page + 1,
            expires: now + 5 * 60 * 1000,
            upstream: data.page_token,
            seen: [
              ...(previous?.seen ?? []),
              ...(previous ? [previous.upstream] : []),
            ],
          });
          while (outboundPages.size > 100)
            outboundPages.delete(outboundPages.keys().next().value);
        }
        return {
          status: "observed_unconfirmed",
          messageId,
          chatId: initial.chatId,
          attemptedAt: initial.attemptedAt,
          startTime: start * 1000,
          endTime: end * 1000,
          items,
          hasMore: data.has_more,
          ...(next ? { pageToken: next } : {}),
          pageLimitReached: data.has_more && page >= 5,
        };
      } catch (error) {
        const code =
          error?.code === "AUTHORITY_CHANGED"
            ? "CONTEXT_CHANGED"
            : typeof error?.code === "string" &&
                /^(API_[0-9]{1,10}|TIMEOUT|TRANSPORT_ERROR|INVALID_RESPONSE|INVALID_INPUT|CONTEXT_CHANGED|CONNECTION_UNCONFIRMED|ATTEMPT_UNCONFIRMED|TARGET_UNCONFIRMED|DESTINATION_UNCONFIRMED|INVALID_PAGE_TOKEN|RESPONSE_TOO_LARGE)$/.test(
                  error.code,
                )
              ? error.code
              : "UNAVAILABLE";
        reject(code);
      }
    });
    handle("inspect-inbox", async ({ id, since, pageToken }) => {
      const p = runtime.project(id),
        c = runtime.connections.get(id);
      if (!c) throw new Error("项目连接未就绪。");
      try {
        const s = store.snapshot();
        const inbound = s.messages.findLast(
          (m) =>
            m.projectId === id &&
            m.direction === "inbound" &&
            m.source?.chatType === "p2p" &&
            m.source?.chatId,
        );
        let chatId = inbound?.source.chatId;
        if (!chatId) {
          const sent = s.messages.find(
            (m) =>
              m.projectId === id &&
              m.direction === "outbound" &&
              m.externalId &&
              !m.chatId,
          );
          if (!sent) throw new Error("没有可核对的私聊消息。");
          const r = await c.call("inbox-message", () =>
            c.client.im.message.get({
              path: { message_id: sent.externalId },
              params: { user_id_type: "open_id" },
            }),
          );
          chatId = r.data?.items?.[0]?.chat_id;
          if (!chatId) throw new Error("私聊来源不可确认。");
        }
        if (since !== undefined && (!Number.isFinite(since) || since < 0))
          throw new Error("无效时间。");
        const r = await c.call("inbox-list", () =>
          c.client.im.message.list({
            params: {
              container_id_type: "chat",
              container_id: chatId,
              sort_type: "ByCreateTimeAsc",
              page_size: 50,
              ...(since === undefined
                ? {}
                : { start_time: String(Math.floor(since / 1000)) }),
              ...(pageToken ? { page_token: pageToken } : {}),
            },
          }),
        );
        if (!Array.isArray(r.data?.items))
          throw new Error("远端消息格式不可用。");
        const items = r.data.items
          .filter(
            (m) =>
              !m.deleted &&
              m.msg_type === "text" &&
              m.sender?.sender_type === "user" &&
              m.sender.id_type === "open_id" &&
              m.sender.id === p.ownerId &&
              (!m.chat_id || m.chat_id === chatId),
          )
          .map((m) => ({
            messageId: m.message_id,
            chatId,
            text: JSON.parse(m.body.content).text,
            createdAt: Number(m.create_time),
            recorded: s.messages.some(
              (local) =>
                local.projectId === id &&
                local.source?.messageId === m.message_id,
            ),
          }));
        for (const item of items)
          inboxObservations.set(`${id}:${item.messageId}`, {
            ...item,
            observedAt: Date.now(),
          });
        while (inboxObservations.size > 350)
          inboxObservations.delete(inboxObservations.keys().next().value);
        return {
          chatId,
          items,
          hasMore: !!r.data.has_more,
          pageToken: r.data.page_token,
        };
      } catch (e) {
        const code =
          typeof e?.code === "string" &&
          /^(API_[0-9]{1,10}|TIMEOUT|TRANSPORT_ERROR|INVALID_RESPONSE)$/.test(
            e.code,
          )
            ? e.code
            : "UNAVAILABLE";
        throw new Error(
          `远端收件读取失败（${code}）；不能据此判断没有漏收消息。`,
        );
      }
    });
    handle("recover-inbox", async ({ id, messageId }) => {
      const p = runtime.project(id),
        item = inboxObservations.get(`${id}:${messageId}`);
      if (
        !item ||
        Date.now() - item.observedAt > 600000 ||
        typeof item.text !== "string"
      )
        throw new Error("请先读取并核对本项目远端消息。");
      if (item.text.trim().startsWith("/"))
        throw new Error("旧原生命令不能补投，请用户在当前会话重新发送。");
      return runtime.incoming(id, {
        eventId: `history:${messageId}`,
        messageId,
        chatId: item.chatId,
        chatType: "p2p",
        actorId: p.ownerId,
        text: item.text,
        source: "feishu-recovered",
        originalCreatedAt: item.createdAt,
      });
    });
    handle("retry-blocked", ({ id, deliveryId }) =>
      runtime.serial(async () => {
        const p = runtime.project(id),
          d = store
            .snapshot()
            .deliveries.find((d) => d.projectId === id && d.id === deliveryId);
        if (
          p.status !== "active" ||
          d?.kind !== "message" ||
          d.status !== "blocked" ||
          d.contextReset ||
          !d.target
        )
          throw new Error("只允许重试已确认未提交的普通消息。");
        const targets = await runtime.orca.targets(p);
        if (
          !targets.some((t) =>
            ["terminalHandle", "worktreeId", "workspacePath", "harness"].every(
              (k) => t[k] === d.target[k],
            ),
          )
        )
          throw new Error("原目标已变化，未重试。");
        await runtime.change((s) => {
          const item = s.deliveries.find((x) => x.id === deliveryId);
          item.status = "queued";
          item.retryRequestedAt = Date.now();
          delete item.error;
        });
        await runtime.flushNow();
        return store.snapshot().deliveries.find((d) => d.id === deliveryId);
      }),
    );
    handle("sync-native", async () => {
      await syncNative();
      return { ok: true };
    });
    handle("workspaces", async () =>
      (await runtime.orca.workspaces()).filter(
        (w) => !w.hostId || w.hostId === "local",
      ),
    );
    handle("terminals", (input) => runtime.orca.terminals(input));
    const validateBinding = async (input) => {
      const workspaces = await runtime.orca.workspaces();
      if (
        typeof input.workspacePath !== "string" ||
        !isAbsolute(input.workspacePath) ||
        !workspaces.some(
          (w) =>
            w.id === input.worktreeId &&
            (!w.hostId || w.hostId === "local") &&
            typeof w.path === "string" &&
            resolve(w.path) === resolve(input.workspacePath),
        )
      )
        throw new Error("请选择实际存在的本地工作区。");
      const candidates = await runtime.orca.terminals(input);
      const terminal = candidates.find(
        (t) =>
          t.handle === input.terminalHandle &&
          t.worktreeId === input.worktreeId,
      );
      if (
        !terminal ||
        !["codex", "claude"].includes(terminal.agentIdentity) ||
        (input.harness !== undefined &&
          input.harness !== terminal.agentIdentity)
      )
        throw new Error(
          "请选择该工作区中身份匹配的 Codex 或 Claude Code 会话。",
        );
      return { ...input, harness: terminal.agentIdentity };
    };
    handle("bind", async (input) => runtime.bind(await validateBinding(input)));
    handle("register", async (input) => {
      const existing = ["workspacePath", "worktreeId", "terminalHandle"].some(
        (field) => input?.[field] !== undefined,
      );
      return lifecycle.start(existing ? await validateBinding(input) : input);
    });
    handle("cancel-registration", ({ id }) => lifecycle.cancel(id));
    handle("status", async ({ id, status }) => {
      const result = await runtime.setStatus(id, status);
      await refreshHealth();
      return result;
    });
    handle("reconnect", async ({ id, appSecret }) => {
      if (appSecret)
        await runtime.serial(() => secrets.set(`app:${id}`, appSecret));
      // connect already performs its non-forced missing-bootstrap check. A
      // health repair must not force a second initialization or replay a receipt.
      await runtime.connect(id);
      await refreshHealth();
      return { ok: true };
    });
    handle("rebind", async ({ id, terminalHandle }) => {
      const p = runtime.project(id);
      await validateBinding({
        ...p,
        terminalHandle,
        harness: p.harness ?? "codex",
      });
      await runtime.rebind(id, terminalHandle);
      return { ok: true };
    });
    handle("policy", (input) =>
      runtime.serial(() =>
        runtime.change((state) => {
          const { id } = input;
          const index = state.projects.findIndex(
            (project) => project.id === id,
          );
          if (index < 0) throw new Error("项目不存在。");
          const current = state.projects[index];
          const changes = {};
          for (const key of [
            "profile",
            "policy",
            "allowedChatIds",
            "snoozedUntil",
          ]) {
            if (Object.hasOwn(input, key)) changes[key] = input[key];
          }
          const effective = {
            ...communicationPolicy(changes.profile ?? current.profile),
            ...(Object.hasOwn(changes, "policy")
              ? changes.policy
              : current.policy),
          };
          const updated = createProject({
            ...current,
            ...changes,
            nextCheckAt: Date.now() + effective.checkMs,
          });
          state.projects[index] = updated;
          return updated;
        }),
      ),
    );
    handle("settings", async (settings) => {
      new Intl.DateTimeFormat("en", { timeZone: settings.timezone }).format();
      for (const key of ["quietStart", "quietEnd"])
        if (
          !Number.isInteger(settings[key]) ||
          settings[key] < 0 ||
          settings[key] > 23
        )
          throw new Error("免打扰时间应为 0–23。");
      if (
        !Number.isInteger(settings.dailyBudget) ||
        settings.dailyBudget < 1 ||
        settings.dailyBudget > 200
      )
        throw new Error("每日普通消息上限为 1–200。");
      const safe = {
        timezone: settings.timezone,
        quietStart: settings.quietStart,
        quietEnd: settings.quietEnd,
        dailyBudget: settings.dailyBudget,
      };
      await runtime.change((s) => {
        s.settings = safe;
      });
      return safe;
    });
    handle("acknowledge", async ({ id }) => {
      await runtime.change((s) => {
        const item = s.deliveries.find((d) => d.id === id);
        if (!item || !["uncertain", "blocked"].includes(item.status))
          throw new Error("没有待核对的投递。");
        item.status = "acknowledged";
      });
      return { ok: true };
    });
    handle("check", async () => {
      await runtime.tick();
      return { ok: true };
    });
    disposables.push(
      host.commands.register("cingcing.check", () => {
        if (closed) throw new Error("Cingcing 已关闭。");
        return runtime.tick();
      }),
    );
    // Register all handlers before starting external connections. Orca's worker
    // ready timeout is shorter than recovering multiple project bots.
    recovery = Promise.resolve()
      .then(async () => {
        const config = store.snapshot().contextService;
        if (config) {
          try {
            await runtime.serial(() => startContext(config));
          } catch {
            await diagnostic(
              "context_recovery_failed",
              "会话记录服务恢复失败，已启用项目的消息保持排队。",
            );
          }
        }
        if (!closed) await runtime.start();
      })
      .then(async () => {
        if (closed) return;
        startup = "complete";
        await refreshHealth();
        if (!closed) void syncNative();
      })
      .catch(async () => {
        if (closed) return;
        startup = "failed";
        await diagnostic(
          "startup_recovery_failed",
          "项目恢复失败，请检查本机凭证、目录与连接状态。",
        );
      });
    timer = setInterval(() => {
      if (!closed)
        runtime
          .tick()
          .catch(() =>
            diagnostic(
              "periodic_check_failed",
              "定期检查失败，请检查项目状态后重试。",
            ),
          );
    }, 30000);
    timer.unref?.();
    nativeTimer = setInterval(() => {
      void syncNative();
    }, 10000);
    nativeTimer.unref?.();
    return { runtime, store, recovery, close: release };
  } catch (error) {
    await release();
    throw error;
  }
}
