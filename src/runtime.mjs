import { protectedOwnerDelivery } from "./owner-terminal-handoff-state.mjs";
import {
  stampOwnerDelivery,
  ownerArrivalEpoch,
  ownerHandoffPermit,
} from "./owner-terminal-handoff.mjs";
import {
  ownerApproval,
  ownerPilotCommand,
  ownerPilotClaimsSource,
  ownerPilotStartupNoticeKind,
  ownerPilotStartupNoticeCurrent,
} from "./managed-owner-pilot-contract.mjs";
import {
  componentHealth,
  connectionLabel,
  connectionFaultCode,
  healthFault,
  healthTime,
} from "./component-health.mjs";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readAttachment } from "./attachments.mjs";
import { createFeishuEgressDiagnostic } from "./feishu-egress-diagnostics.mjs";
import { unverifiedCardClickText } from "./feishu-ws-control.mjs";
import {
  isCanonicalFeishuInbound,
  sanitizeIngressDiagnostics,
} from "./feishu-inbound.mjs";
import { isReportMarkdown } from "./message-format.mjs";
import { sameSessionAnchor } from "./native.mjs";
import {
  STATUS_NOTICE_KIND,
  STATUS_NOTICE_LIMITS,
  statusNoticeText,
} from "./status-notice.mjs";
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
import { isDeepStrictEqual, promisify, types } from "node:util";
import { pilotShape } from "./managed-pilot-profile.mjs";
import { managedProjectBlocked } from "./authority-tracker.mjs";
import {
  COORDINATOR_NOTIFY_KIND,
  coordinatorNotifyId,
  coordinatorNotifyInput,
  coordinatorNotifyAuthorized,
  coordinatorNotifyExpired,
  coordinatorNotifyEgressBlocked,
  coordinatorNotifyRate,
  coordinatorNotifyLookup,
  recordCoordinatorNotify,
} from "./coordinator-notify.mjs";
import {
  workerFaultNoticeText,
  workerNoticeAuthorized,
} from "./project-worker-watch.mjs";
import { withStatusTag } from "./status-tag.mjs";
import {
  BINDING_FOLLOW_BOUNDARY_SENTENCE,
  BINDING_FOLLOW_CARD_TITLE,
  BINDING_FOLLOW_LIMITS,
  BINDING_FOLLOW_OWNERSHIP_UNAVAILABLE,
  bindingFollowApplyPreferred,
  bindingFollowOwnershipUnavailableText,
  bindingFollowPreferredLabel,
  BINDING_FOLLOW_NONE_OPTION_ID,
  BINDING_FOLLOW_ORDER,
  BINDING_FOLLOW_PREFERRED_ORDER,
  FORWARD_PREFIX,
  bindingFollowAutoNoticeText,
  bindingFollowBootstrapFailedText,
  bindingFollowBlockedNoticeText,
  bindingFollowCardContext,
  bindingFollowGroupNoticeText,
  bindingFollowName,
  bindingFollowNativeBinding,
  bindingFollowOwnerLineageTarget,
  bindingFollowNoneNoticeText,
  bindingFollowOptionId,
  bindingFollowQuotaNoticeText,
  bindingFollowRebindReply,
  bindingFollowRecoveredText,
  bindingFollowStableMs,
  bindingFollowToken,
  bindingFollowUnreachableNoticeText,
  debounceRecord,
  debounceReady,
  forwardable,
  observeBinding,
  ownerLane,
} from "./binding-follow.mjs";
import {
  SESSION_MAIL_TIMEOUT_MS,
  SESSION_MAIL_LATE_GRACE_MS,
  sessionMailRouteApplies,
  sessionMailSubject,
  sessionMailWakeText,
  sessionMailReplyMatches,
  sessionMailReceiptFromRequest,
  sessionMailTimeoutNotice,
  sessionMailUncertainNotice,
  sessionMailFailedNotice,
  sessionMailLateTag,
  sessionMailPreferredSetNotice,
  sessionMailTerminalRollbackNotice,
  sessionMailSelectableSessions,
  sessionMailListText,
} from "./session-mail.mjs";
import {
  Store,
  createProject,
  communicationPolicy,
  applyDecision,
  decisionCard,
  nextFollowUps,
  canNotify,
  notificationPolicyDecision,
  ownerPrompt,
  validReportFault,
  reportFaultMatchesProject,
  reportFaultNoticeId,
} from "./core.mjs";

const execute = promisify(execFile);
const transportStableMs = 60_000;
const transportProbeWindowMs = 15 * 60_000;
// Fault-shaped outbound kinds always carry the blocked tag on the wire, even
// if their source text ever loses it; every other kind keeps its truthful
// trailing tag or gets the default idle tag at flush time.
export const forcedStatusTag = (kind) =>
  kind === "native-alert" ||
  kind === "report-fault-notice" ||
  kind === "worker-fault-notice"
    ? "blocked"
    : null;
const managedGroupAudiences = new WeakMap();
const managedGroupKey = (projectId, chatId) =>
  JSON.stringify([projectId, chatId]);
const claimsManagedGroup = (runtime, projectId, chatId) =>
  managedGroupAudiences.get(runtime)?.has(managedGroupKey(projectId, chatId)) ===
  true;
// The opt-in Claude private-chat route owns its claimed sources durably; the
// service answers synchronously so the ordinary path can deny them.
const managedClaudeRouting = new WeakMap();
const claimsManagedClaude = (runtime, projectId, source) =>
  source?.chatType === "p2p" &&
  typeof source.messageId === "string" &&
  managedClaudeRouting.get(runtime)?.claims(projectId, source.chatId, source.messageId, source.text) === true;
// A source held at the handover boundary whose transport terminated or was
// replaced, when no attached route could record it: neither received nor
// promised a redelivery — its receipt is unconfirmed, explicitly.
const handoverSourceUnconfirmed = (cause) =>
  Object.assign(
    new Error("Claude handover source receipt unconfirmed", cause ? { cause } : undefined),
    { code: "claude_handover_source_unconfirmed" },
  );
// SEND-only observational receipt. This does not claim, schedule or drain work;
// only the latest durable status decides whether a queue explanation applies.
function sendActionResult(runtime, projectId, messageId, originalProject) {
  let now;
  try {
    now = runtime.clock();
  } catch {
    /* Unknown policy time. */
  }
  const snapshot = runtime.store.snapshot();
  const message = snapshot.messages.find(
    (m) => m.id === messageId && m.projectId === projectId,
  );
  if (!message || message.status !== "queued") return message;
  const unknown = { reason: "unknown", nextPolicyEligibleAt: null };
  let queue = unknown;
  try {
    const project = snapshot.projects.find((p) => p.id === projectId);
    if (!project || runtime.closed) queue = unknown;
    else if (project.status !== "active")
      queue = { reason: "inactive", nextPolicyEligibleAt: null };
    else if (
      project.appId !== originalProject.appId ||
      project.ownerId !== originalProject.ownerId ||
      project.brand !== originalProject.brand ||
      (project.bindingRevision ?? 0) !== (originalProject.bindingRevision ?? 0)
    )
      // Matching fields are not an authority/continuity proof; mismatches make
      // even the conditional policy forecast inapplicable to this SEND source.
      queue = { reason: "source_unknown", nextPolicyEligibleAt: null };
    else if (runtime.unreadyProjects.has(projectId))
      queue = { reason: "unready", nextPolicyEligibleAt: null };
    else if (!runtime.connections.get(projectId))
      queue = { reason: "missing_connection", nextPolicyEligibleAt: null };
    else {
      // Reuse the actual origin validator. A raw purpose/replyTo field is not
      // proof, and diagnostics must never manufacture a reply exemption.
      const origin = message.replyTo
        ? runtime.replyOrigin(projectId, message.replyTo)
        : null;
      const sourceUnknown =
        (message.purpose === "reply" && !origin) ||
        (message.chatId &&
          !project.allowedChatIds.includes(message.chatId) &&
          !(
            origin &&
            origin.source?.chatType !== "group" &&
            origin.source?.chatId === message.chatId
          ));
      if (sourceUnknown)
        queue = { reason: "source_unknown", nextPolicyEligibleAt: null };
      else if (Number.isFinite(now) && now >= 0) {
        const policy = notificationPolicyDecision(
          snapshot,
          project,
          message.urgency,
          now,
          message.purpose ?? message.kind,
        );
        queue = {
          reason: policy.reason,
          nextPolicyEligibleAt: policy.nextPolicyEligibleAt,
        };
      }
    }
  } catch {
    queue = { reason: "source_unknown", nextPolicyEligibleAt: null };
  }
  return { ...message, queue: Object.freeze(queue) };
}
const clean = (value) => JSON.parse(JSON.stringify(value));
const nonempty = (value, name, max = 16000) => {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`${name} 不能为空且不能超过 ${max} 字符。`);
  return value;
};
const incomingAuthorized = (p, event) =>
  p?.status === "active" &&
  event.actorId === p.ownerId &&
  (event.chatType !== "group" ||
    (p.allowedChatIds.includes(event.chatId) && event.mentionedBot));
const decisionChatType = (d) => d.chatType ?? (d.chatId ? "group" : "p2p");
const sessionCommands = new Set([
  "/sessions",
  "/agents",
  "/owner",
  "/rebind",
  "/mail-sessions",
  "/clear",
  "/new",
]);
// A listed Orca address selects the same chat even if the list changes.
const rebindSessionCommand = /^\/rebind session(?:\s+([\s\S]+))?$/;
const rebindTerminalCommand = /^\/rebind terminal$/;
const sessionMailRefusalCodes = new Set([
  "orca_session_unreachable",
  "session_caller_unknown",
  "session_caller_chat_not_declarable",
]);
const sessionMailSourceCurrent = (project, row) =>
  project?.status === "active" &&
  project.ownerId === row.ownerId &&
  project.appId === row.appId &&
  (project.brand ?? "feishu") === row.brand &&
  project.worktreeId === row.projectWorktreeId &&
  project.workspacePath === row.projectWorkspacePath;
const sessionMailPreferenceCurrent = (project, row) =>
  sessionMailSourceCurrent(project, row) &&
  Boolean(row.selectionId && row.sessionWorktreeId) &&
  project.bindingFollowPreferred?.kind === "session" &&
  project.bindingFollowPreferred.ownerId === row.ownerId &&
  project.bindingFollowPreferred.appId === row.appId &&
  project.bindingFollowPreferred.brand === row.brand &&
  project.bindingFollowPreferred.projectWorktreeId === row.projectWorktreeId &&
  project.bindingFollowPreferred.selectionId === row.selectionId &&
  project.bindingFollowPreferred.worktreeId === row.sessionWorktreeId &&
  project.bindingFollowPreferred.orcaSessionId === row.sessionOrcaId;
const sessionMailOriginCurrent = (state, project, row) => {
  if (!sessionMailSourceCurrent(project, row) || !row.chatId) return false;
  const inbound = state.messages.find((message) => message.id === row.inboundId);
  return (
    inbound?.direction === "inbound" &&
    inbound.kind === "message" &&
    inbound.projectId === project.id &&
    inbound.text === row.text &&
    inbound.source?.actorId === row.ownerId &&
    inbound.source.chatType === "p2p" &&
    inbound.source.chatId === row.chatId &&
    (inbound.source.messageId || inbound.source.eventId) === row.sourceMessageId
  );
};
const sessionMailSeatTerminal = (terminal, project) =>
  terminal.worktreeId === project.worktreeId &&
  !terminal.agentIdentity &&
  (!terminal.executionHostId || terminal.executionHostId === "local") &&
  (!terminal.hostId || terminal.hostId === "local") &&
  !terminal.orphaned;
const staleSessionMail = (row, reason = "authorization-unverified") => {
  row.status = "stale";
  row.staleReason = reason;
  if (row.replyEvidence) row.replyEvidence.revoked = true;
};
const initializationIngress = Symbol("current initialization ingress");

const scheduledReport = (delivery) =>
  delivery.kind === "followup" && Number.isFinite(delivery.reportDueAt);

const reportFaultAcknowledged = (delivery) =>
  delivery.reportFault !== undefined &&
  Object.hasOwn(delivery, "reportFaultAcknowledgedAt");

// The persisted status-notice turn reference: {userRowId, cursor} or null.
const boundedNoticeTurn = (turn) =>
  !!turn &&
  typeof turn === "object" &&
  !Array.isArray(turn) &&
  Object.keys(turn).length === 2 &&
  typeof turn.userRowId === "string" &&
  turn.userRowId.length > 0 &&
  turn.userRowId.length <= 4096 &&
  typeof turn.cursor === "string" &&
  turn.cursor.length > 0 &&
  turn.cursor.length <= 128;

function followUpBlocked(state, projectId, report, exceptId) {
  return state.deliveries.some(
    (delivery) =>
      delivery.projectId === projectId &&
      delivery.id !== exceptId &&
      (["queued", "sending"].includes(delivery.status) ||
        (["uncertain", "blocked"].includes(delivery.status) &&
          !reportFaultAcknowledged(delivery) &&
          (!report || delivery.kind !== "followup" || scheduledReport(delivery)))),
  );
}

function reportWakeupDeferred(state, project, delivery, now) {
  return (
    delivery.reportDueAt > now ||
    project.snoozedUntil > now ||
    followUpBlocked(state, project.id, true, delivery.id)
  );
}

function followUpPlan(state, project, now) {
  if (project?.status !== "active" || project.snoozedUntil > now) return null;
  const checkDue = project.nextCheckAt <= now;
  const policy = { ...communicationPolicy(project.profile), ...project.policy };
  const explicitSchedule = Number.isFinite(project.nextReportAt);
  let reportSlot = project.nextReportAt;
  if (
    explicitSchedule &&
    reportSlot <= now &&
    state.deliveries.some(
      (delivery) =>
        delivery.projectId === project.id &&
        delivery.reportDueAt === reportSlot &&
        reportFaultAcknowledged(delivery) &&
        reportFaultMatchesProject(project, delivery.reportFault),
    )
  ) {
    // An acknowledged slot keeps its evidence. The next wake belongs to a
    // later period on the same cadence, coalesced at the time it can queue.
    const elapsed = Math.floor((now - reportSlot) / policy.reportMs);
    reportSlot += Math.max(1, elapsed) * policy.reportMs;
  }
  const explicitReport = explicitSchedule && reportSlot <= now;
  if (!checkDue && !explicitReport) return null;
  return {
    policy,
    checkDue,
    explicitReport,
    reportSlot,
    reportDue: explicitSchedule
      ? explicitReport
      : !Number.isFinite(project.lastContactAt) ||
        now - project.lastContactAt >= policy.reportMs,
    wake: !followUpBlocked(state, project.id, explicitReport),
  };
}

const inboundFields = new Set([
  "eventId",
  "messageId",
  "chatId",
  "chatType",
  "actorId",
  "senderType",
  "source",
  "mentionedBot",
  "mentions",
  "parentId",
  "rootId",
  "threadId",
  "text",
  "originalCreatedAt",
  "messageType",
  "parts",
  // The authenticated Feishu event's own creation time (epoch milliseconds),
  // carried by every real receive_v1 message; validated like the canonical
  // event validates it. Older shapes without it keep their ordinary path.
  "createdAt",
]);
function mediaNoticeAuthorized(state, message) {
  const p = state.projects.find((p) => p.id === message.projectId);
  const inbound = state.messages.find(
    (m) =>
      m.id === message.inboundMediaId &&
      m.projectId === message.projectId &&
      m.kind === "inbound-media",
  );
  const source = inbound?.source;
  return Boolean(
    p?.status === "active" &&
      inbound?.status === "unsupported" &&
      source?.source === "feishu" &&
      source.senderType === "user" &&
      source.actorId === p.ownerId &&
      message.ownerId === p.ownerId &&
      source.chatId === message.chatId &&
      ["p2p", "group"].includes(source.chatType) &&
      message.ownerChat === (source.chatType === "p2p") &&
      (source.chatType === "p2p" ||
        (source.mentionedBot === true &&
          p.allowedChatIds.includes(source.chatId))),
  );
}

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

async function waitForSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) Promise.resolve(promise).catch(() => {});
  signal.throwIfAborted();
  let listener;
  const aborted = new Promise((_, reject) => {
    listener = () => reject(signal.reason ?? new Error("Cancelled"));
    signal.addEventListener("abort", listener, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", listener);
  }
}

export class Runtime {
  #ingressObservations = new WeakMap();
  #groupRouting;
  #claudeRouting;
  #claudeHandover = new Map();
  #initializingInboxes = new Map();
  #groupBotOpenId;
  #candidatePending;
  #candidateResumes = new Map();
  constructor({
    store,
    groupRouting,
    groupAudiences = [],
    claudeRouting,
    groupBotOpenId,
    candidatePending = () => false,
    secrets,
    orca,
    connectionFactory,
    native,
    clock = Date.now,
    cliPath,
    onChange = () => {},
  }) {
    this.#groupRouting = groupRouting;
    this.#claudeRouting = claudeRouting;
    this.#groupBotOpenId = groupBotOpenId;
    this.#candidatePending = candidatePending;
    if (groupAudiences.length)
      managedGroupAudiences.set(
        this,
        new Set(groupAudiences.map(({ projectId, chatId }) =>
          managedGroupKey(projectId, chatId))),
      );
    if (claudeRouting) managedClaudeRouting.set(this, claudeRouting);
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
    // Identifies this process boot for start-evidence scoping: receipts only
    // count as start evidence for the boot that observed them.
    this.statusBoot = randomUUID();
    // Per project+target session-activity tracking for status notices: the
    // last stable activity cursor with the time it first appeared, and the
    // latest native observation seen by this boot (re-verification source for
    // notice rows at enqueue and at outbound flush).
    this.statusActivity = new Map();
    this.statusLatest = new Map();
    // Binding-follow handover state (spec §3.3): per-project debounce entry,
    // projects due for a sweep this tick, the 24h unreachable-notice window,
    // and the in-flight lane merge map keyed by project id.
    this.bindingFollowObserved = new Map();
    this.bindingFollowDirty = new Set();
    this.bindingFollowUnreachable = new Map();
    this.bindingFollowInflight = new Map();
    this.connections = new Map();
    this.tokens = new Map();
    this.tail = Promise.resolve();
    this.endpoint = "";
    this.closed = false;
    this.writesClosed = false;
    this.connecting = new Set();
    this.unreadyProjects = new Set();
    this.stopped = new Promise((resolve) => {
      this.signalStop = resolve;
    });
    runtimeManaged.set(this, {
      store,
      identityBroken: false,
      writeRefused: false,
      fences: new Map(),
      outboundFences: new WeakMap(),
      operations: new Set(),
      allUnknown: false,
      consume: null,
    });
    runtimeAttempts.set(this, {
      attached: false,
      closed: false,
      broken: false,
      projects: new Map(),
      intents: new Map(),
      retirements: new Map(),
    });
  }
  // The Claude handover boundary. While the trusted decision for a project is
  // being persisted and its route composed, the project's private-chat sources
  // wait here; they resume through whichever route the decision attached and
  // never fall to the ordinary path meanwhile. Other projects never wait.
  claudeTargetHeld(projectId) {
    return this.#claudeHandover.has(projectId);
  }
  async claudeTargetReady(projectId) {
    await this.#claudeHandover.get(projectId)?.ready;
  }
  holdClaudeTarget(projectId) {
    if (this.#claudeHandover.has(projectId))
      throw Object.assign(new Error("Claude handover already in progress"), {
        code: "claude_handover_busy",
      });
    let release;
    const ready = new Promise((resolve) => {
      release = resolve;
    });
    this.#claudeHandover.set(projectId, { ready, release });
    return ready;
  }
  attachClaudeRouting(route) {
    this.#claudeRouting = route;
    if (route) managedClaudeRouting.set(this, route);
    else managedClaudeRouting.delete(this);
  }
  // Resumes the held sources after the route is in place; with no route the
  // previous one keeps serving them (a refused decision changes nothing).
  releaseClaudeTarget(projectId, route) {
    const held = this.#claudeHandover.get(projectId);
    if (!held) return false;
    this.#claudeHandover.delete(projectId);
    if (route) this.attachClaudeRouting(route);
    held.release(route ?? this.#claudeRouting);
    return true;
  }
  assertOpen() {
    assertRuntimeManagedStore(this);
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
    const componentHealth = this.getHealthSnapshot(id);
    return {
      ...p,
      componentHealth,
      connectionStatus: connectionLabel(componentHealth, p.connectionStatus),
    };
  }
  getHealthSnapshot(id, state = this.store.snapshot()) {
    const p = state.projects.find((p) => p.id === id);
    if (!p) throw new Error("项目不存在。");
    const health = componentHealth(p, this.connections.get(id), state, {
      closed: this.closed,
    });
    health.ingress.diagnostics = sanitizeIngressDiagnostics(
      p.componentHealth?.ingress?.diagnostics,
    );
    return health;
  }
  healthSnapshot(state = this.store.snapshot()) {
    return {
      ...state,
      projects: state.projects.map((p) => {
        const health = this.getHealthSnapshot(p.id, state);
        return {
          ...p,
          componentHealth: health,
          connectionStatus: connectionLabel(health, p.connectionStatus),
        };
      }),
    };
  }
  async change(fn) {
    assertRuntimeManagedStore(this);
    if (this.writesClosed) throw new Error("Runtime writer is closed");
    const transact = runtimeManaged.get(this)?.consume
      ? (fn) =>
          managedRuntimeTransact(this, fn)
      : (fn) => this.store.transact(fn);
    const result = await transact((state) => {
      if (this.writesClosed) throw new Error("Runtime writer is closed");
      return fn(state);
    });
    this.onChange();
    return result;
  }
  async recover() {
    await this.change((s) => {
      for (const item of [...s.deliveries, ...s.messages])
        if (
          item.status === "sending" ||
          (item.documentResume && item.status === "queued")
        )
          item.status = "uncertain";
      for (const wake of s.deliveries)
        if (!protectedOwnerDelivery(s, wake)) this.#recordReportFault(s, wake);
      // Session-mail crash takeover: a row left "sending" by a crash between
      // the claim and the settle is taken over as uncertain — with a request
      // id the sweep reconciles it via request-show, without one it follows
      // the honest-uncertain path (kept, no blind resend, never delegated).
      for (const p of s.projects)
        for (const row of p.sessionMail ?? [])
          if (row.status === "sending") {
            row.status = "uncertain";
            row.uncertainAt = this.clock();
          }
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
    if (!ownedRuntimes.has(this)) return this.serial(() => this.startNow());
    const intents = startupIntents(this);
    return this.serial(() => this.#startNow(intents));
  }
  async startNow() {
    return this.#startNow(startupIntents(this));
  }
  async #startNow(intents) {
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
        if (p.status === "active")
          assertRuntimeIntent(this, intents?.get(p.id));
        let token = await this.secrets.get(`token:${p.id}`);
        this.assertOpen();
        if (p.status === "active")
          assertRuntimeIntent(this, intents?.get(p.id));
        if (!token) {
          token = randomBytes(32).toString("hex");
          await this.secrets.set(`token:${p.id}`, token);
          if (p.status === "active")
            assertRuntimeIntent(this, intents?.get(p.id));
        }
        this.tokens.set(p.id, token);
        if (p.status === "active") {
          await this.writeConnection(p);
          prepared.push(p.id);
        }
      } catch {
        this.assertOpen();
        if (!runtimeIntentCurrent(this, intents?.get(p.id))) continue;
        await this.markError(
          p.id,
          "无法恢复本机连接配置，请检查凭证与项目目录。",
        );
      }
    }
    for (const id of prepared) {
      this.assertOpen();
      try {
        await this.connectNow(id, { [connectionIntent]: intents?.get(id) });
        assertRuntimeIntent(this, intents?.get(id));
        if (!this.#candidatePending()) await this.ensureBootstrapNow(id);
      } catch (error) {
        this.assertOpen();
        if (!runtimeIntentCurrent(this, intents?.get(id))) continue;
        await this.markError(id, "无法恢复连接，请检查凭证与项目目录。", {
          stage: "transport",
          code: connectionFaultCode(error),
        });
      }
    }
    if (
      intents &&
      [...intents.values()].some(
        (intent) => !runtimeIntentCurrent(this, intent),
      )
    )
      return;
    if (!this.#candidatePending()) await this.flushNow();
  }
  async resumeCandidateStartup() {
    return this.serial(async () => {
      this.assertOpen();
      if (this.#candidatePending()) throw Error("candidate_admission_pending");
      await this.store.drain();
      for (const resume of this.#candidateResumes.values()) resume();
      this.#candidateResumes.clear();
      for (const p of this.store.snapshot().projects)
        if (p.status === "active" && !this.unreadyProjects.has(p.id))
          await this.ensureBootstrapNow(p.id);
      await this.flushNow();
    });
  }
  async markError(
    id,
    error,
    { stage = "execution", code = "OPERATION_FAILED", guard } = {},
  ) {
    if (this.closed) return;
    stage = healthFault(stage, code, 0, this.clock()).stage;
    // Synchronous observation order, independent of wall-clock values or when
    // the fault transaction gets its turn. Stale guarded callbacks do not fence
    // a different current connection's successful message.
    const observation = this.#ingressObservations.get(this.connections.get(id));
    if (stage === "ingress" && observation && (!guard || guard()))
      observation.faultEpoch = Symbol();
    await this.change((s) => {
      const p = s.projects.find((p) => p.id === id);
      if (p && (!guard || guard(s))) {
        p.componentHealth ??= {};
        p.componentHealth[stage] ??= {};
        p.componentHealth[stage].fault = healthFault(
          stage,
          code,
          p.componentHealth.transport?.generation ?? 0,
          this.clock(),
        );
        p.componentHealth.lastErrorStage = stage;
        p.lastError = String(error);
        if (stage === "transport") {
          p.connectionStatus = "error";
          p.componentHealth.transport.state = "blocked";
        }
      }
    });
  }
  async connect(id) {
    const intent = captureRuntimeIntent(this, id);
    return this.serial(async () => {
      assertRuntimeIntent(this, intent);
      await this.writeConnection(this.project(id));
      assertRuntimeIntent(this, intent);
      await this.connectNow(id, { [connectionIntent]: intent });
      assertRuntimeIntent(this, intent);
      await this.ensureBootstrapNow(id);
      assertRuntimeIntent(this, intent);
      await this.flushNow();
    });
  }
  // Management-scoped transport-only recovery: replace exactly this project's
  // failed Feishu transport slot through the same replacement path the periodic
  // health check uses (connectNow with the transport-only option). The caller
  // must name the project, its bound app and the transport generation it
  // observed; every value is re-verified against the committed state inside the
  // serial queue, so a duplicate, a stale or a racing call refuses without
  // acting once any committed replacement has moved the generation. No flush of
  // any scope, no bootstrap, no business-model work and no introduction runs
  // here: queued rows of every project — this one included — keep their
  // statuses until an ordinary flush drains them.
  async repairTransport(id, expected = {}) {
    return this.serial(async () => {
      this.assertOpen();
      if (this.#candidatePending()) throw Error("candidate_admission_pending");
      if (
        !expected ||
        Object.getPrototypeOf(expected) !== Object.prototype ||
        Reflect.ownKeys(expected).length !== 2 ||
        !["appId", "generation"].every((k) =>
          Reflect.ownKeys(expected).includes(k),
        ) ||
        typeof expected.appId !== "string" ||
        !expected.appId.trim() ||
        !Number.isSafeInteger(expected.generation) ||
        expected.generation < 0
      )
        throw new Error(
          "transport-only 恢复需要恰好 appId 与 generation 两个字段。",
        );
      const p = this.store.snapshot().projects.find((item) => item.id === id);
      if (!p) throw new Error("项目不存在。");
      if (p.status !== "active")
        throw new Error("项目未激活，transport-only 恢复拒绝。");
      if (p.appId !== expected.appId)
        throw new Error("app 与项目绑定不一致，transport-only 恢复拒绝。");
      if ((p.componentHealth?.transport?.generation ?? 0) !== expected.generation)
        throw new Error(
          "传输代次已变化，transport-only 恢复拒绝；请按最新状态重试。",
        );
      if (this.getHealthSnapshot(id).transport.state !== "blocked")
        throw new Error(
          "传输槽未处于可恢复的故障状态，transport-only 恢复拒绝。",
        );
      await this.connectNow(id, {
        [transportOnly]: true,
        [noBusinessResume]: true,
      });
      return { ok: true };
    });
  }
  // Main's periodic check owns at most one replacement. Read-only health
  // sampling and dial waits run outside the business serial queue.
  #checkingTransport = false;
  #lastTransportCheckAt = null;
  #startupTimeouts = new Map();
  #unconfirmedTransport = new Set();
  #transportProbes = new Map();
  async recheckTransport() {
    const attempts = runtimeAttempts.get(this);
    if (!attempts?.publishConnection || this.#checkingTransport) return;
    this.assertOpen();
    const now = this.clock();
    const gap = this.#lastTransportCheckAt === null
      ? 0 : now - this.#lastTransportCheckAt;
    this.#lastTransportCheckAt = now;
    const resumed = gap < 0 || gap > transportStableMs;
    this.#checkingTransport = true;
    try {
      for (const p of this.store.snapshot().projects) {
        if (p.status !== "active" || this.#unconfirmedTransport.has(p.id))
          continue;
        if (this.closed || attempts.closed || attempts.broken) return;
        const id = p.id;
        const generation = p.componentHealth?.transport?.generation;
        if (!Number.isSafeInteger(generation)) continue;
        const slot = this.connections.get(id);
        const retirement = attempts.retirements.get(id);
        const probe = this.#transportProbes.get(id);
        const current = () =>
          !this.closed && !attempts.closed && !attempts.broken &&
          attempts.retirements.get(id) === retirement &&
          attempts.projects.get(id)?.generation === generation &&
          this.connections.get(id) === slot &&
          this.store.snapshot().projects.some((item) =>
            item.id === id && item.status === "active");
        if (attempts.intents.get(id)?.generation > generation || !current())
          continue;

        let health = slot?.getHealthSnapshot?.();
        // A slot the host itself fenced is dead for good. A terminal SDK
        // fault always was; a callback the host timed out is the same kind
        // of death — the worker is disposed and nothing on this slot can
        // send. A callback that failed (callback_failed) disposes its
        // worker the same way: the slot is just as dead, only never
        // replaced by this check.
        const terminated = () =>
          health?.state === "blocked" &&
          (health.faultCode === "sdk_failed" || health.faultCode === "callback_timeout");
        let refreshed = false;
        if (slot && !terminated() && (resumed || probe?.spent || health?.state !== "connected")) {
          try {
            health = await slot.refreshHealth({ timeoutMs: 1000 });
            refreshed = true;
          } catch {
            // A terminal SDK fault fences the host and causes refresh to reject.
            // Unavailable health, by itself, never authorizes replacement.
            health = slot.getHealthSnapshot?.();
          }
        }
        if (!current()) continue;
        if (probe?.spent) {
          if (refreshed && health?.state === "connected" && health.sdkState === "connected") {
            const transition = this.getHealthSnapshot(id).transport.lastTransitionAt;
            const stable = probe.stable;
            if (stable && !resumed && stable.generation === generation && stable.transition === transition) {
              if (now - stable.at >= transportStableMs) probe.spent = false;
            } else probe.stable = { generation, transition, at: now };
          } else probe.stable = null;
          continue;
        }
        if (slot ? !terminated() : this.#startupTimeouts.get(id) !== generation) continue;
        const starts = (probe?.starts ?? []).filter((at) => now - at < transportProbeWindowMs);
        if (starts.length >= 3 || gap < 0) continue;
        this.#transportProbes.set(id, { starts: [...starts, now], spent: true, stable: null });
        try {
          await this.connectNow(id, { [transportOnly]: true });
        } catch {
          // connectNow owns the typed fault and disposal evidence. This
          // incident has spent its one automatic probe, even if it failed.
        }
        return;
      }
    } finally {
      this.#checkingTransport = false;
    }
  }
  async connectNow(id, options = {}) {
    const { signal, check: suppliedCheck } = options;
    const attemptState = runtimeAttempts.get(this);
    const managedFactory = attemptState?.connectionProducer;
    this.assertOpen();
    signal?.throwIfAborted();
    suppliedCheck?.();
    const repair = options[transportOnly] === true;
    if (this.#unconfirmedTransport.has(id))
      throw Object.assign(new Error("Feishu worker disposal unconfirmed"), {
        connectionFault: "WS_DISPOSAL_UNCONFIRMED",
      });
    const intent = options[connectionIntent] ?? captureRuntimeIntent(this, id);
    const check = intent
      ? (state) => {
          suppliedCheck?.(state);
          assertRuntimeIntent(this, intent);
        }
      : suppliedCheck;
    if (intent) assertRuntimeIntent(this, intent);
    const change = options[pickerContinuation]
      ? (mutation) => this.#changeWhileCurrent(check, mutation)
      : (mutation) => this.change(mutation);
    this.#startupTimeouts.delete(id);
    this.unreadyProjects.add(id);
    const p = this.project(id);
    // Retire the old observation before teardown can yield or emit callbacks.
    const previous = this.connections.get(id);
    this.connections.delete(id);
    if (previous) this.connecting.add(previous);
    let connection, slots;
    const observation = {
      faultEpoch: Symbol(),
      intent,
      appId: p.appId,
      ownerId: p.ownerId,
      brand: p.brand ?? "feishu",
    };
    const generation =
      intent?.generation ?? (p.componentHealth?.transport?.generation ?? 0) + 1;
    observation.generation = generation;
    const current = (s = this.store.snapshot()) =>
      !this.closed &&
      (!managedFactory || Boolean(connection)) &&
      this.connections.get(id) === connection &&
      s.projects.find((p) => p.id === id)?.status === "active" &&
      s.projects.find((p) => p.id === id)?.componentHealth?.transport
        ?.generation === generation;
    // A transport that will carry no frame anymore: the SDK's reconnect
    // exhaustion, which the periodic check replaces, or a host that fenced
    // itself (its callback deadline, a failed callback) and disposed its
    // worker — nothing acknowledges such a callback and no reply leaves
    // through it. Either connection stays current until something replaces
    // it; a held copy must never resume onto it.
    const terminated = () => connection?.getHealthSnapshot?.()?.state === "blocked";
    try {
      try {
        await change((s) => {
          this.assertOpen();
          signal?.throwIfAborted();
          check?.(s);
          const item = s.projects.find((p) => p.id === id);
          if (intent) intent.publishing = "generation";
          item.connectionStatus = "reconnecting";
          item.componentHealth ??= {};
          item.componentHealth.transport = {
            state: "reconnecting",
            generation,
            lastTransitionAt: this.clock(),
            fault: null,
          };
        });
      } finally {
        if (intent) intent.publishing = null;
      }
      if (previous) {
        await previous.close();
        this.connecting.delete(previous);
      }
      this.assertOpen();
      signal?.throwIfAborted();
      check?.();
      // Owned Main captures the original lease/proof itself; never perform a
      // second generic app get or put its value in the factory descriptor.
      let appSecret;
      if (!managedFactory) {
        appSecret = await this.secrets.get(`app:${id}`);
        this.assertOpen();
        signal?.throwIfAborted();
        check?.();
        if (!appSecret) throw new Error("缺少飞书凭证。");
      }
      const handlerFailed = (channel, message, callbackCheck) => {
        if (
          runtimeManaged.get(this)?.identityBroken ||
          runtimeManaged.get(this)?.writeRefused
        )
          return Promise.resolve();
        callbackCheck?.();
        const diagnosticCurrent = (state) => {
          try {
            callbackCheck?.();
          } catch {
            return false;
          }
          return current(state);
        };
        // Observe/persist failure before awaiting the diagnostic write so an old
        // in-flight success cannot erase it while that write is still queued.
        const failed = this.markError(id, message, {
          stage: "ingress",
          code: "HANDLER_FAILED",
          guard: diagnosticCurrent,
        });
        return Promise.all([
          failed,
          this.change((s) => {
            if (!diagnosticCurrent(s)) return;
            const h = s.projects.find((item) => item.id === id).componentHealth;
            h.ingress ??= {};
            const d = sanitizeIngressDiagnostics(h.ingress.diagnostics ?? {});
            d.counters[channel].handler_failed = Math.min(
              Number.MAX_SAFE_INTEGER,
              d.counters[channel].handler_failed + 1,
            );
            d.last = {
              channel,
              phase: "handler_failed",
              path: null,
              reason: "internal_exception",
              at: this.clock(),
              generation,
            };
            h.ingress.diagnostics = d;
          }),
        ]).then(() => undefined);
      };
      const controlCallback = (name, event, callbackCheck, message, stagePicker) => {
        // SDK ingress rejects missing original IDs before invoking Runtime.
        if (
          name === "card" &&
          (typeof event?.messageId !== "string" || !event.messageId.trim())
        )
          return Promise.resolve({ status: "unauthorized" });
        const feedback = (result, check) =>
          name === "card"
            ? this.reportCardRejection(id, event, result, check)
            : undefined;
        if (!managedFactory)
          return this[name](id, event)
            .then(async (result) => {
              await feedback(result, () => {
                if (!current()) throw attemptUnavailable();
              });
              return result;
            })
            .catch(() => handlerFailed(name, message));
        const check = () => {
          callbackCheck();
          assertRuntimeManagedStore(this);
          if (!connection || !current()) throw attemptUnavailable();
        };
        return (async () => {
          check();
          try {
            const result = await runtimeApply(runtimeControlHandlers[name], this, [
              id,
              event,
              {
                check,
                [pickerContinuation]: stagePicker &&
                  ((selection) => stagePicker(selection, (current) =>
                    this.#connectPickerSuccessor(id, connection, intent, current))),
              },
            ]);
            await feedback(result, check);
          } catch (error) {
            check();
            await handlerFailed(name, message, check);
            throw error;
          }
        })();
      };
      const attempt = intent && issueRuntimeAttempt(this, intent);
      const descriptor = {
        appId: p.appId,
        ...(!managedFactory ? { appSecret } : {}),
        ...(intent ? { attempt } : {}),
        onMessage: (e, { check: callbackCheck } = {}) => {
          const originalCheck = callbackCheck;
          if (runtimeManaged.get(this)?.consume) {
            const capturedCheck = callbackCheck;
            callbackCheck = () => assertRuntimeManagedCheck(capturedCheck);
          }
          callbackCheck?.();
          assertRuntimeManagedStore(this);
          const eligible =
            Boolean(connection) &&
            current() &&
            this.#ingressObservations.get(connection) === observation;
          // Held at the handover boundary: the same source resumes once the
          // decision attached its route, through the ordinary checks again.
          // A copy whose transport terminated, fenced itself or was replaced
          // while it waited never resumes: a turn would start on a dead
          // transport and its reply could not leave. The attached route records
          // it as unserved — never
          // a claim, so a redelivery on the recovered connection is the one
          // service — and it settles without acknowledgement. Without a route
          // able to record it, its receipt cannot be confirmed: an explicit
          // refusal, never "received".
          if (e?.chatType === "p2p" && this.claudeTargetHeld(id))
            return this.claudeTargetReady(id).then(() => {
              if (current() && !terminated())
                return descriptor.onMessage(e, { check: originalCheck });
              const routing = this.#claudeRouting;
              let settled = null;
              try {
                settled =
                  claimsManagedClaude(this, id, e) &&
                  typeof routing?.unserved === "function"
                    ? routing.unserved(id, e, "transport_terminated")
                    : null;
              } catch (error) {
                throw handoverSourceUnconfirmed(error);
              }
              if (settled) return settled;
              throw handoverSourceUnconfirmed();
            });
          if (e?.chatType === "group" && claimsManagedGroup(this, id, e.chatId)) {
            if (!eligible || !this.#groupRouting)
              return Promise.resolve({ status: "ignored" });
            const checkGroupIngress = () => {
              callbackCheck?.();
              if (
                !current() ||
                this.#ingressObservations.get(connection) !== observation
              )
                throw Object.assign(new Error("Group transport retired"), {
                  code: "authorization_revoked",
                });
            };
            return this.#groupRouting.receive(id, e, {
              appId: p.appId,
              botOpenId: this.#groupBotOpenId?.(connection),
              check: checkGroupIngress,
              sendText: (input, assertCurrent) =>
                createFeishuEgressDiagnostic(input.uuid, () => {
                  assertCurrent();
                  return true;
                }).run(() => connection.sendText(input)),
            });
          }
          if (e?.chatType === "p2p" && claimsManagedClaude(this, id, e)) {
            // A claimed private-chat source never falls to the ordinary path,
            // including redeliveries after the route retired or only its
            // durable claims remain.
            const routing = this.#claudeRouting;
            if (!eligible || typeof routing?.receive !== "function")
              return Promise.resolve({ status: "ignored" });
            const checkClaudeIngress = () => {
              callbackCheck?.();
              if (
                !current() ||
                this.#ingressObservations.get(connection) !== observation
              )
                throw Object.assign(new Error("Claude transport retired"), {
                  code: "authorization_revoked",
                });
            };
            return routing.receive(id, e, {
              appId: p.appId,
              check: checkClaudeIngress,
              sendText: (input, assertCurrent) =>
                createFeishuEgressDiagnostic(input.uuid, () => {
                  assertCurrent();
                  return true;
                }).run(() => connection.sendText(input)),
            });
          }
          const source = eligible
            ? issueRuntimeManagedSource(
                this,
                id,
                e,
                intent,
                connection,
                callbackCheck,
                current,
                attempt,
                originalCheck,
                () => this.#ingressObservations.get(connection) === observation,
              )
            : undefined;
          const assertInitializationIngress =
            eligible && this.#initializingInboxes.has(id)
              ? () => {
                  signal?.throwIfAborted();
                  check?.();
                  if (
                    !current() ||
                    this.#ingressObservations.get(connection) !== observation
                  )
                    throw attemptUnavailable();
                }
              : undefined;
          const faultEpoch = observation.faultEpoch;
          const after = async (result) => {
            if (
              eligible &&
              current() &&
              ["received", "duplicate"].includes(result?.status) &&
              this.store.snapshot().projects.find((p) => p.id === id)
                ?.componentHealth?.ingress?.fault
            ) {
              await this.change((s) => {
                callbackCheck?.();
                if (!current(s) || observation.faultEpoch !== faultEpoch)
                  return;
                const item = s.projects.find((p) => p.id === id),
                  h = item.componentHealth;
                if (!h.ingress?.fault) return;
                const old = h.ingress.fault;
                h.ingress.lastFault = healthFault(
                  "ingress",
                  old.code,
                  old.generation,
                  old.at,
                );
                h.ingress.fault = null;
                if (h.lastErrorStage === "ingress") {
                  item.lastError = null;
                  h.lastErrorStage = null;
                }
              });
            }
          };
          if (managedFactory) {
            return observeRuntimeIncoming(
              this,
              id,
              e,
              callbackCheck,
              after,
              () =>
                handlerFailed(
                  "message",
                  "接收消息处理失败，请检查记录。",
                  callbackCheck,
                ),
              source,
              assertInitializationIngress,
            );
          }
          return (async () => {
            const ingressCurrent = (state = this.store.snapshot()) => {
              const project = state.projects.find((item) => item.id === id);
              return (
                !this.closed &&
                Boolean(connection) &&
                this.#ingressObservations.get(connection) === observation &&
                (current(state) || (
                  !this.connections.has(id) && this.connecting.has(connection)
                )) &&
                project?.status === "active" &&
                project.componentHealth?.transport?.generation === generation &&
                project.appId === observation.appId &&
                project.ownerId === observation.ownerId &&
                (project.brand ?? "feishu") === observation.brand
              );
            };
            if (!ingressCurrent()) return { status: "ignored" };
            const assertIngressCurrent = (state) => {
              callbackCheck?.();
              if (!ingressCurrent(state)) throw attemptUnavailable();
            };
            let result;
            try {
              result = await this.incoming(id, e, {
                check: assertIngressCurrent,
                [managedRuntimeSource]: source,
                [initializationIngress]: assertInitializationIngress,
              });
            } catch {
              if (!ingressCurrent()) return { status: "ignored" };
              return handlerFailed("message", "接收消息处理失败，请检查记录。");
            }
            await after(result);
            return result;
          })();
        },
        onCard: (e, { check, stagePicker } = {}) =>
          controlCallback("card", e, check, "卡片处理失败，请检查记录。", stagePicker),
        onComment: (e, { check } = {}) =>
          controlCallback("comment", e, check, "评论处理失败，请检查文档权限。"),
        onHealth: (health, { check: callbackCheck } = {}) => {
          callbackCheck?.();
          if (!current()) return;
          return this.change((s) => {
            callbackCheck?.();
            if (!current(s)) return;
            const item = s.projects.find((p) => p.id === id),
              h = item.componentHealth;
            const observed = this.getHealthSnapshot(id, s).transport;
            const reported = [
              "connected",
              "reconnecting",
              "connecting",
              "closed",
              "error",
            ].includes(health?.status)
              ? health.status
              : "unknown";
            const status =
              observed.capability === "available"
                ? observed.state === "blocked"
                  ? "error"
                  : observed.state
                : reported;
            const nextState = status === "error" ? "blocked" : status;
            if (h.transport.state !== nextState)
              h.transport.lastTransitionAt = this.clock();
            h.transport.state = nextState;
            if (status === "connected") {
              if (
                !h.transport.fault ||
                h.transport.fault.generation === generation
              ) {
                h.transport.fault = null;
                if (h.lastErrorStage === "transport") {
                  item.lastError = null;
                  h.lastErrorStage = null;
                }
              }
            } else if (["error", "reconnecting"].includes(status)) {
              h.transport.fault = healthFault(
                "transport",
                "WS_CONNECTION_FAILED",
                generation,
                this.clock(),
              );
              if (!item.lastError || h.lastErrorStage === "transport") {
                item.lastError = "飞书长连接中断，请检查连接状态。";
                h.lastErrorStage = "transport";
              }
            }
            item.connectionStatus = status === "error" ? "error" : status;
            const diagnostics = sanitizeIngressDiagnostics(
              health?.ingressDiagnostics,
            );
            if (diagnostics) {
              h.ingress ??= {};
              if (diagnostics.last) diagnostics.last.generation = generation;
              const prior = sanitizeIngressDiagnostics(h.ingress.diagnostics);
              if (
                prior &&
                (!diagnostics.last || prior.last?.generation === generation)
              ) {
                let advanced = false;
                for (const channel of Object.keys(diagnostics.counters))
                  for (const phase of Object.keys(
                    diagnostics.counters[channel],
                  )) {
                    const previous = prior.counters[channel][phase];
                    if (diagnostics.counters[channel][phase] > previous)
                      advanced = true;
                    diagnostics.counters[channel][phase] = Math.max(
                      previous,
                      diagnostics.counters[channel][phase],
                    );
                  }
                // SDK readiness alone cannot erase a Runtime-caught handler failure.
                if (!advanced) diagnostics.last = prior.last;
              }
              h.ingress.diagnostics = diagnostics;
            }
            if (healthTime(health?.lastEventAt) !== null) {
              h.ingress ??= {};
              h.ingress.lastCanonicalEventAt = health.lastEventAt;
            }
          });
        },
        onError: (error, { check: callbackCheck } = {}) => {
          callbackCheck?.();
          if (!current()) return;
          const stage =
            error?.stage === "transport" ||
            error?.code === "WS_CONNECTION_FAILED"
              ? "transport"
              : "ingress";
          const code =
            stage === "transport"
              ? "WS_CONNECTION_FAILED"
              : error?.code === "WS_TRANSPORT_ERROR"
                ? "WS_TRANSPORT_ERROR"
                : "EVENT_ERROR";
          return this.markError(
            id,
            stage === "transport"
              ? "飞书连接失败，请检查连接状态。"
              : "飞书事件处理失败，请检查接收记录。",
            {
              stage,
              code,
              guard: (s) => {
                callbackCheck?.();
                return current(s);
              },
            },
          );
        },
      };
      const allocated = managedFactory
        ? runtimeApply(managedFactory, this, [descriptor])
        : this.connectionFactory(descriptor);
      connection = ownedRuntimes.has(this) ? await allocated : allocated;
      this.assertOpen();
      if (intent) check();
      this.#ingressObservations.set(connection, observation);
      this.connecting.add(connection);
      const connecting = Promise.resolve().then(() => {
        this.assertOpen();
        signal?.throwIfAborted();
        check?.();
        return connection.connect();
      });
      // A transport may ignore close while establishing its socket. Dispose it again
      // if it eventually reports readiness after the worker has stopped.
      connecting
        .then(
          () => {
            if (
              this.closed ||
              signal?.aborted ||
              !runtimeIntentCurrent(this, intent)
            )
              return connection.close();
          },
          () => {},
        )
        .catch(() => {});
      try {
        await waitForSignal(
          Promise.race([
            connecting,
            this.stopped.then(() => {
              throw new Error("通讯服务已关闭。");
            }),
          ]),
          signal,
        );
        this.assertOpen();
        signal?.throwIfAborted();
        check?.();
        slots = this.connections;
        slots.set(id, connection);
        if (!repair) this.unreadyProjects.delete(id);
        // A fresh transport is the route's one chance to serve what an
        // earlier transport received but provably never started: the route
        // decides from its own ledger, idempotently, whatever connected
        // here. Fire and forget — this connect's callback budget is not the
        // resumed turn's, and the transport's own checks guard every send.
        const resumeRouting = this.#claudeRouting;
        const resume = () => {
          if (!current() || typeof resumeRouting?.resume !== "function") return;
          try {
            resumeRouting.resume(id, {
              appId: p.appId,
              check: () => {
                if (
                  !current() ||
                  this.#ingressObservations.get(connection) !== observation
                )
                  throw Object.assign(new Error("Claude transport retired"), {
                    code: "authorization_revoked",
                  });
              },
              sendText: (input, assertCurrent) =>
                createFeishuEgressDiagnostic(input.uuid, () => {
                  assertCurrent();
                  return true;
                }).run(() => connection.sendText(input)),
            });
          } catch {}
        };
        if (options[noBusinessResume] !== true) {
          if (this.#candidatePending()) this.#candidateResumes.set(id, resume);
          else resume();
        }
      } finally {
        this.connecting.delete(connection);
      }

      const publishedConnected = await change((s) => {
        this.assertOpen();
        signal?.throwIfAborted();
        check?.(s);
        const item = s.projects.find((p) => p.id === id);
        const observed = this.getHealthSnapshot(id, s).transport;
        if (repair && (observed.capability !== "available" || observed.state !== "connected"))
          throw attemptUnavailable();
        const readyState =
          observed.capability === "available" ? observed.state : "connected";
        item.connectionStatus = readyState === "blocked" ? "error" : readyState;
        if (readyState === "connected") {
          if (item.componentHealth?.lastErrorStage === "transport") {
            item.lastError = null;
            item.componentHealth.lastErrorStage = null;
          } else if (!item.lastError) item.lastError = null;
          item.componentHealth.transport.fault = null;
        } else if (readyState === "blocked")
          item.componentHealth.transport.fault = healthFault(
            "transport",
            "WS_CONNECTION_FAILED",
            generation,
            this.clock(),
          );
        item.componentHealth.transport.state = readyState;
        item.componentHealth.transport.lastTransitionAt = this.clock();
        const connected = readyState === "connected";
        if (
          repair ||
          !connected ||
          item.status !== "active" ||
          item.introductionEstablished ||
          s.messages.some(
            (m) => m.projectId === id && m.kind === "introduction",
          )
        )
          return connected;
        if (
          s.messages.some(
            (m) =>
              m.projectId === id &&
              m.direction === "outbound" &&
              m.status === "sent" &&
              // 协调通知不是 Agent 的对外交付，不能替代 introduction。
              m.kind !== "coordinator-notify",
          )
        ) {
          item.introductionEstablished = true;
          return connected;
        }
        s.messages.push({
          id: randomUUID(),
          projectId: id,
          direction: "outbound",
          kind: "introduction",
          purpose: "introduction",
          urgency: "normal",
          text: `${item.name} 的机器人已连接飞书。负责人初始化尚待确认；你可以先发送消息。`,
          status: "queued",
          createdAt: this.clock(),
        });
        return connected;
      });
      if (attemptState?.publishConnection) {
        this.assertOpen();
        signal?.throwIfAborted();
        check?.();
        const assertSlot = () => {
          assertRuntimeIntent(this, intent);
          const liveSlots = Object.getOwnPropertyDescriptor(this, "connections");
          const closed = Object.getOwnPropertyDescriptor(this, "closed");
          if (
            closed?.value !== false || liveSlots?.value !== slots ||
            runtimeApply(runtimeConnectionGet, slots, [id]) !== connection ||
            this.#ingressObservations.get(connection) !== observation
          ) throw attemptUnavailable();
        };
        const assertPublished = () => {
          signal?.throwIfAborted();
          assertSlot();
          if (publishedConnected !== true || !intent.observed.connected)
            throw attemptUnavailable();
        };
        // The real Store transaction returned its original mutation result.
        // Signal only; the observer may itself need this Runtime.serial turn.
        runtimeApply(attemptState.publishConnection, undefined, [
          connection, attempt, assertPublished, assertSlot,
        ]);
      }
      if (repair) this.unreadyProjects.delete(id);
    } catch (error) {
      const attempts = runtimeAttempts.get(this);
      const failedCurrent = !intent || runtimeIntentCurrent(this, intent);
      const failureEpoch =
        intent && failedCurrent ? retireRuntimeIntent(attempts, id) : undefined;
      // A direct newer connectNow may already have published while this factory
      // or handshake was pending. Cleanup owns its handles, not a successor slot.
      if (
        failedCurrent &&
        (!intent ||
          !this.connections.has(id) ||
          this.connections.get(id) === connection)
      ) {
        this.connections.delete(id);
        this.unreadyProjects.add(id);
      }
      const failureCurrent = intent
        ? () =>
            failedCurrent &&
            !attempts.closed &&
            !attempts.broken &&
            attempts.retirements.get(id) === failureEpoch &&
            !attempts.intents.has(id) &&
            attempts.projects.get(id) === intent.observed &&
            !this.connections.has(id)
        : undefined;
      if (intent) intent.failureCurrent = failureCurrent;
      // A stop or cancellation may win while invalidation is queued.
      let cleanupConfirmed = true;
      for (const retired of [previous && this.connecting.has(previous) ? previous : null, connection]) {
        if (!retired) continue;
        try {
          await retired.close();
          this.connecting.delete(retired);
        } catch {
          cleanupConfirmed = false;
          this.connecting.add(retired);
        }
      }
      const fault = connectionFaultCode(error);
      if (managedFactory && !cleanupConfirmed) this.#unconfirmedTransport.add(id);
      // Cancellation/source revocation has its own retained-resource receipts.
      // Never write after stop or replace those receipts with a connection fault.
      if (
        !this.closed &&
        !signal?.aborted &&
        (!failureCurrent || failureCurrent()) &&
        !(intent && error?.code === "transport_attempt_unavailable") &&
        error?.code !== "ONBOARDING_SOURCE_INACTIVE"
      ) {
        await this.markError(id, "无法恢复连接，请检查凭证与项目目录。", {
          stage: "transport",
          code: managedFactory && !cleanupConfirmed ? "WS_DISPOSAL_UNCONFIRMED" : fault,
          ...(failureCurrent ? { guard: failureCurrent } : {}),
        });
        if (managedFactory && cleanupConfirmed && connection && failureCurrent?.() &&
            ["WS_START_TIMEOUT", "WS_RETRY_START_TIMEOUT"].includes(fault))
          this.#startupTimeouts.set(id, generation);
      }
      throw error;
    }
    if (repair || this.#candidatePending()) return;
    // A slow owner terminal must not delay the first greeting.
    signal?.throwIfAborted();
    check?.();
    await this.flushMessagesNow({
      signal,
      check,
      projectId: signal || check ? id : undefined,
    });
    signal?.throwIfAborted();
    check?.();
  }
  async bind(input, { signal, sourceProjectId } = {}) {
    return this.serial(() => this.bindNow(input, { signal, sourceProjectId }));
  }
  async bindNow(input, { signal, sourceProjectId } = {}) {
    let intent;
    // Authorization is execution-time state, not admission-time evidence. Keep
    // the source outside persisted project input and check each initialization
    // boundary; already-submitted side effects retain their actual receipts.
    const check = (state = this.store.snapshot()) => {
      this.assertOpen();
      signal?.throwIfAborted();
      if (intent) assertRuntimeIntent(this, intent);
      if (
        sourceProjectId &&
        !state.projects.some(
          (p) => p.id === sourceProjectId && p.status === "active",
        )
      )
        throw Object.assign(new Error("Source project is no longer active"), {
          code: "ONBOARDING_SOURCE_INACTIVE",
        });
    };
    check();
    const initialization = {
      signal,
      ...(sourceProjectId || ownedRuntimes.has(this) ? { check } : {}),
    };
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
    intent = captureRuntimeIntent(this, p.id, p);
    initialization[connectionIntent] = intent;
    await this.secrets.set(`app:${p.id}`, appSecret);
    check();
    const token = randomBytes(32).toString("hex");
    await this.secrets.set(`token:${p.id}`, token);
    check();
    this.tokens.set(p.id, token);
    try {
      await this.change((s) => {
        check(s);
        if (intent) intent.publishing = "initial";
        s.projects.push(p);
        const onboarding = s.onboardings?.find((row) => row.id === p.id);
        if (onboarding)
          Object.assign(onboarding, {
            projectId: p.id,
            resourcesCreated: true,
          });
      });
    } finally {
      if (intent) intent.publishing = null;
    }
    const inbox = { pending: new Set(), orderedBySerial: false, admitted: false };
    this.#initializingInboxes.set(p.id, inbox);
    try {
      check();
      await this.writeConnection(p);
      check();
      await this.connectNow(p.id, initialization);
      check();
      await this.ensureBootstrapNow(p.id, false, initialization);
      check();
      await this.flushNow({
        ...initialization,
        projectId: signal || sourceProjectId ? p.id : undefined,
      });
      check();
      this.#initializingInboxes.delete(p.id);
      await Promise.allSettled(inbox.pending);
      check();
      if (inbox.admitted)
        await this.flushNow({ ...initialization, projectId: p.id });
      check();
    } catch (error) {
      // A failed current connect may already have retired its token, but only
      // its exact failure projection can still publish initialization facts.
      const failureCurrent = intent
        ? () =>
            runtimeIntentCurrent(this, intent) ||
            intent.failureCurrent?.() === true
        : undefined;
      if (failureCurrent && !failureCurrent()) throw error;
      if (
        signal?.aborted ||
        this.closed ||
        error?.code === "ONBOARDING_SOURCE_INACTIVE"
      ) {
        if (intent && runtimeIntentCurrent(this, intent)) {
          const attempts = runtimeAttempts.get(this);
          const failureEpoch = retireRuntimeIntent(attempts, p.id);
          intent.failureCurrent = () =>
            !attempts.closed &&
            !attempts.broken &&
            attempts.retirements.get(p.id) === failureEpoch &&
            !attempts.intents.has(p.id) &&
            attempts.projects.get(p.id) === intent.observed &&
            !this.connections.has(p.id);
        }
        const connection = this.connections.get(p.id);
        this.connections.delete(p.id);
        await Promise.resolve(connection?.close()).catch(() => {});
        await this.change((s) => {
          if (failureCurrent && !failureCurrent()) throw error;
          const saved = s.projects.find((item) => item.id === p.id);
          saved.status = "paused";
          saved.connectionStatus = "offline";
          // Submitted initialization calls persist their receipts before returning;
          // a remaining sending claim failed its guard before submission.
          for (const d of s.deliveries)
            if (
              d.projectId === p.id &&
              d.kind === "bootstrap" &&
              ["queued", "sending"].includes(d.status)
            )
              d.status = "cancelled";
          for (const m of s.messages)
            if (
              m.projectId === p.id &&
              m.kind === "introduction" &&
              ["queued", "sending"].includes(m.status)
            )
              m.status = "cancelled";
        });
        throw error;
      }
      await this.markError(
        p.id,
        "初始化未完成，请检查目录、凭证与会话绑定，再重新连接。",
        failureCurrent ? { guard: failureCurrent } : {},
      );
      if (failureCurrent && !failureCurrent()) throw error;
    } finally {
      this.#initializingInboxes.delete(p.id);
    }
    return this.project(p.id);
  }
  async writeConnection(p) {
    const owned = ownedRuntimes.get(this);
    if (!owned) return writeConnectionFile(this, p);
    const saved = { id: p.id, workspacePath: p.workspacePath },
      endpoint = this.endpoint,
      token = this.tokens.get(p.id);
    return owned.write(() =>
      writeConnectionFile(
        { endpoint, tokens: new Map([[saved.id, token]]) },
        saved,
      ),
    );
  }
  deliveryPrompt(delivery) {
    return `${delivery.text}\n交付 ID：${delivery.id}。请通过本项目机器人立即回复实际内容：{"action":"send","replyTo":"${delivery.id}","text":"你的回复"}。仅在桌面写最终答复不会完成飞书回复；直接回复用户，不要说“发送给 Cingcing”。`;
  }
  piDeliveryPrompt(p, delivery, text) {
    const root = this.project(p.id);
    const connection = join(
      p.connectionWorkspacePath ?? root.workspacePath,
      ".cingcing",
      "connection.json",
    );
    return `${text}\n\n[Cingcing transport]\n${JSON.stringify({
      deliveryId: delivery.id,
      reportFormat: root.reportFormat ?? "chat",
      command: `node ${JSON.stringify(this.cliPath)} --connection ${JSON.stringify(connection)}`,
      send: { action: "send", replyTo: delivery.id, text: "简短回复" },
      publish: {
        action: "publish-document",
        path: "项目内 Markdown 文件绝对路径",
        title: "报告标题",
        replyTo: delivery.id,
      },
    })}\n参数通过 JSON stdin。reportFormat=document 时，报告通过 publish-document 创建飞书云文档，聊天只回复简短标题和链接；普通回复使用 send。保留当前业务角色，业务答复中不要描述这些传输配置。`;
  }
  // Called only inside a store transaction; publication and chat I/O happen later.
  enqueueDocument(s, message, { title, markdown, ownerId, deliveryKey }) {
    nonempty(title, "文档标题", 800);
    nonempty(markdown, "文档内容", 200000);
    if (deliveryKey !== undefined) nonempty(deliveryKey, "交付去重键", 200);
    const sha256 = createHash("sha256")
      .update(JSON.stringify([title, markdown]))
      .digest("hex");
    const logicalKey =
      deliveryKey !== undefined
        ? `explicit:${deliveryKey}`
        : message.replyTo
          ? `reply:${message.replyTo}`
          : `content:${sha256}`;
    const prior = s.messages.find(
      (m) =>
        m.projectId === message.projectId &&
        m.kind === "document" &&
        m.ownerId === ownerId &&
        m.chatId === message.chatId &&
        this.sameTarget(m.target, message.target) &&
        ["queued", "sending", "sent", "uncertain"].includes(m.status) &&
        (m.logicalKey === logicalKey ||
          (message.replyTo &&
            m.replyTo === message.replyTo &&
            (message.nativeCompletion || m.nativeCompletion))),
    );
    if (prior)
      return {
        ...prior,
        duplicate: true,
        contentChanged: prior.sha256 !== sha256,
      };
    Object.assign(message, {
      kind: "document",
      title,
      markdown,
      text: markdown,
      ownerId,
      sha256,
      logicalKey,
      ...(deliveryKey !== undefined ? { deliveryKey } : {}),
    });
    s.messages.push(message);
    return message;
  }
  assertDocumentResumeRoute(p, message) {
    if (message.ownerId !== p.ownerId)
      throw new Error("文档 owner 已变化，不能恢复交付。");
    const target =
      message.target?.id === "owner"
        ? this.pinTarget(p)
        : p.targets?.find((t) => t.id === message.target?.id);
    if (!target || !this.sameTarget(target, message.target))
      throw new Error("文档原始目标已变化，不能恢复交付。");
    const origin = message.replyTo
      ? this.replyOrigin(p.id, message.replyTo)
      : null;
    if (
      origin &&
      (origin.source?.chatId !== message.chatId ||
        !this.sameTarget(origin.target, message.target))
    )
      throw new Error("文档原始交付目标不一致。");
    if (
      message.chatId &&
      !p.allowedChatIds.includes(message.chatId) &&
      !(
        origin &&
        origin.source?.chatType !== "group" &&
        origin.source?.chatId === message.chatId
      )
    )
      throw new Error("文档原始群未启用，不能恢复交付。");
  }
  context(p, { initializing = false } = {}) {
    const root = this.project(p.id);
    const reset = root.resetTargets?.[p.targetId ?? "owner"];
    const resetAt =
      typeof reset === "object" ? reset.at : reset ? Infinity : -Infinity;
    const connectionRoot = p.connectionWorkspacePath ?? root.workspacePath;
    const lineageTarget = (m) =>
      m.target?.id === "owner" &&
      bindingFollowOwnerLineageTarget(p.bindingLineage, m.target);
    const window = this.store
      .snapshot()
      .messages.filter(
        (m) =>
          m.projectId === p.id &&
          // 协调通知只走 history 审计，不进入项目 Agent 的上下文，
          // ownerPrompt 也不宣传 notify 动作；状态通知同样只对外发送，
          // 不进入上下文。
          m.kind !== "coordinator-notify" &&
          m.kind !== STATUS_NOTICE_KIND &&
          (!initializing || !m.duringInitialization) &&
          (m.target?.id ?? "owner") === (p.targetId ?? "owner") &&
          (!m.target ||
            this.sameTarget(m.target, p) ||
            lineageTarget(m)) &&
          m.createdAt > resetAt,
      )
      .slice(-12);
    // §4.5: lineage only ever widens this history read. Old-owner rows keep
    // their own targets, and the boundary note heads their block so the
    // successor reads them as handover context, never as its own turns.
    const history = window.map(({ direction, text, createdAt, source }) =>
      clean({ direction, text, createdAt, source }),
    );
    const firstLineage = window.findIndex((m) => lineageTarget(m));
    if (firstLineage >= 0)
      history.splice(
        firstLineage,
        0,
        clean({
          direction: "note",
          text: BINDING_FOLLOW_BOUNDARY_SENTENCE,
          createdAt: p.bindingChangedAt ?? this.clock(),
        }),
      );
    return (
      ownerPrompt(
        reset ? { ...p, brief: null } : p,
        history,
        join(connectionRoot, ".cingcing", "connection.json"),
      ) +
      "\n" +
      `通讯命令（参数通过 JSON stdin，避免 shell 转义）：node ${JSON.stringify(this.cliPath)} --connection ${JSON.stringify(join(connectionRoot, ".cingcing", "connection.json"))}\n` +
      `报告格式：${root.reportFormat ?? "chat"}。` +
      '报告格式策略可用 {"action":"report-policy","mode":"document"} 或 {"action":"report-policy","mode":"chat"} 持久化，不会自动外发。文档操作：{"action":"publish-document","path":"项目内 Markdown 文件绝对路径","title":"报告标题","replyTo":"本条交付ID","deliveryKey":"可选逻辑交付键"}，发布成功后仅在聊天发送标题和链接。文档策略下报告使用飞书云文档；不要以 PDF 替代失败的云文档。\n附件操作：{"action":"send-image","path":"项目内截图绝对路径","replyTo":"本条交付ID"}；{"action":"send-file","path":"项目内文件绝对路径","replyTo":"本条交付ID"}。图片或文件应通过飞书上传；不能只给手机用户本地路径。仅允许本项目和已识别子工作区文件，不允许凭证文件。\n可用操作：{"action":"send","text":"进展","urgency":"normal"}；{"action":"decide","title":"选择","context":"背景","recommendation":"建议","options":[{"id":"a","label":"方案 A"}],"expiresInHours":72}；{"action":"history","query":"关键词（可选）","limit":50,"beforeId":"上页 nextBefore（可选）"}；{"action":"policy","profile":"routine","checkMinutes":360,"reportMinutes":10080,"remindMinutes":10080,"snoozeMinutes":0}；{"action":"schedule","afterMinutes":60}；{"action":"resolve","decisionId":"...","status":"cancelled"}；{"action":"reply-comment","commentEventId":"...","text":"回复"}；{"action":"create-project","name":"新项目","brief":"目标"}。\n' +
      "send、decide、附件和文档动作可选 chatId，仅允许本项目已启用的群；省略则发 owner 私信。回复群输入时使用该输入的 chatId 保持群内对话。群输入仍只接收 owner 且需 @ 机器人。history 按新到旧返回全部历史中的一页，nextBefore 为下一页 beforeId；翻页保持 query/before 相同。policy 将用户要求的周报、跟进间隔和暂停持久化，snoozeMinutes 为 0 取消暂停；策略记录不会自动外发。使用发送工具才会联系用户。保持背景简洁，说明变化、建议和等待期间的行动。普通消息合并，阻塞立即报告；urgent 仅用于确需立即处理的事项。用户不回复不代表批准。检查频率与汇报频率分开，routine 使用周报。已发卡片被桌面指令替代时调用 resolve 取消。创建新项目必须来自用户明确要求。读取历史中的授权不要跨项目套用。收到飞书输入后原地继续，不要另起一个负责人。"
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
  // The bootstrap delivery row, extracted so the binding-follow transaction
  // (spec §4.3) can queue the successor's 上任汇报 with the same shape the
  // initial enrollment path uses. No I/O, no store writes of its own.
  queueBootstrap(s, p, now, { initializing = false, push = true } = {}) {
    p.bootstrapStatus = "queued";
    const delivery = {
      id: randomUUID(),
      projectId: p.id,
      text:
        this.context(p, { initializing }) +
        "\n你已成为项目负责人。请立即简要汇报项目现状和下一步，再按项目策略与用户沟通。",
      status: "queued",
      kind: "bootstrap",
      source: {},
      createdAt: now,
    };
    delivery.text = this.deliveryPrompt(delivery);
    if (push) s.deliveries.push(delivery);
    return delivery;
  }
  async ensureBootstrapNow(id, force = false, { signal, check } = {}) {
    if (managedLegacyBlocked(this, id, undefined)) return;
    this.assertOpen();
    signal?.throwIfAborted();
    check?.();
    const p = this.project(id);
    if (p.status !== "active" || p.ownerTerminalHandoff) return;
    const prior = this.store
      .snapshot()
      .deliveries.filter((d) => d.projectId === id && d.kind === "bootstrap");
    if (!force && (prior.length || p.bootstrapStatus === "delivered")) return;
    await this.change((s) => {
      signal?.throwIfAborted();
      check?.(s);
      this.queueBootstrap(s, s.projects.find((item) => item.id === id), this.clock(), {
        initializing: true,
      });
    });
  }
  targetProject(p, target) {
    if (!target) return p;
    return {
      ...p,
      workspacePath: target.workspacePath,
      worktreeId: target.worktreeId,
      terminalHandle: target.terminalHandle,
      harness: target.harness,
      connectionWorkspacePath: p.connectionWorkspacePath ?? p.workspacePath,
      ...(target.id === "owner"
        ? {}
        : { targetId: target.id, targetLabel: target.label }),
    };
  }
  pinTarget(p, target = null) {
    if (target) return clean(target);
    return {
      id: "owner",
      label: "核心负责人",
      workspacePath: p.workspacePath,
      worktreeId: p.worktreeId,
      terminalHandle: p.terminalHandle,
      harness: p.harness,
    };
  }
  sameTarget(a, b) {
    return (
      a &&
      b &&
      ["terminalHandle", "workspacePath", "worktreeId", "harness"].every(
        (k) => a[k] === b[k],
      )
    );
  }
  canonicalTargetId(p, target) {
    return !target || this.sameTarget(p, target) ? "owner" : target.id;
  }
  selectedTarget(p, chatId) {
    const id = p.chatTargets?.[chatId] ?? p.defaultTarget;
    if (!id || id === "owner") return null;
    const target = p.targets?.find((t) => t.id === id);
    if (!target)
      throw new Error("所选会话已不可用，请重新选择；不会改发负责人。");
    return this.canonicalTargetId(p, target) === "owner" ? null : target;
  }
  currentNative(p) {
    const current = this.project(p.id);
    if (!p.targetId) return current;
    const target = current.targets?.find((t) => t.id === p.targetId);
    return target ? this.targetProject(current, target) : null;
  }
  async sessionInput(id, event, text, { check } = {}) {
    check?.();
    const rebindSession = rebindSessionCommand.exec(text.trim());
    const rebindTerminal = rebindTerminalCommand.exec(text.trim());
    if (!rebindSession && !rebindTerminal && !sessionCommands.has(text))
      return false;
    return this.serial(async () => {
      check?.();
      let p = this.project(id);
      if (
        p.ownerTerminalHandoff &&
        !this.selectedTarget(p, event.chatId) &&
        ["/clear", "/new"].includes(text)
      )
        return false;
      const key = `${id}:message:${event.messageId || event.eventId}`;
      if (
        !incomingAuthorized(p, event) ||
        this.store.snapshot().events.some((e) => e.id === key)
      )
        return true;
      const targets = ["/sessions", "/agents"].includes(text)
        ? await this.orca.targets(p)
        : null;
      // Session-mail candidates are fetched after admission: the listing is
      // advisory and the later explicit /rebind session writes the preference.
      if (rebindSession) check?.();
      // Discovery can yield while access changes. Reject before consuming the
      // event or creating a picker, changing selection, or claiming a command.
      check?.();
      p = this.project(id);
      if (this.closed || !incomingAuthorized(p, event)) return true;
      const admitted = await this.change((s) => {
        check?.();
        if (
          !incomingAuthorized(
            s.projects.find((p) => p.id === id),
            event,
          ) ||
          s.events.some((e) => e.id === key)
        )
          return false;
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
        return true;
      });
      if (!admitted) return true;
      if (targets) {
        const d = {
          id: randomUUID(),
          projectId: id,
          kind: "target-picker",
          title: "选择对话对象",
          context:
            "选择后，本聊天的后续消息发送给该会话。/owner 返回核心负责人；/clear 重置当前对象上下文。",
          options: targets.map((t) => ({ id: t.id, label: t.label })),
          targets,
          chatId: event.chatId,
          chatType: event.chatType ?? "p2p",
          version: 1,
          status: "pending",
          createdAt: this.clock(),
          expiresAt: this.clock() + 3600000,
        };
        if (!targets.length) throw new Error("本项目没有可用会话。");
        await this.change((s) => {
          check?.();
          s.decisions.push(d);
          s.messages.push({
            id: randomUUID(),
            projectId: id,
            direction: "outbound",
            kind: "decision",
            purpose: "decision",
            decisionId: d.id,
            chatId: event.chatId,
            text: d.title,
            status: "queued",
            urgency: "normal",
            createdAt: this.clock(),
            ownerChat: event.chatType !== "group",
          });
        });
      } else if (text === "/owner") {
        await this.change((s) => {
          check?.();
          const item = s.projects.find((x) => x.id === id);
          item.chatTargets ??= {};
          item.chatTargets[event.chatId] = "owner";
        });
        await this.sessionNotice(p, event, "已切换到核心负责人。");
      } else if (text === "/rebind") {
        // §5.1: same lane as the auto paths, minus the debounce. We are
        // already inside this serial; call the lane directly so the inner
        // resolveBindingFollow serial cannot queue behind ourselves.
        const result = await this.#bindingFollowLane(id, {
          trigger: "command",
          event,
          check,
        });
        const current = this.project(id);
        const reply = bindingFollowRebindReply(result, {
          who: bindingFollowName(current.harness),
          blocked: result.blocked,
        });
        // followed / card / none already answered on the wire (§4.6 notice,
        // decision card, no-candidate notice).
        if (reply) await this.sessionNotice(p, event, reply, { check });
      } else if (rebindSession) {
        await this.#sessionMailRebind(p, event, rebindSession[1], {
          check,
        });
      } else if (rebindTerminal) {
        await this.#sessionMailRollback(p, event, { check });
      } else if (text === "/mail-sessions") {
        await this.#sessionMailList(p, event, { check });
      } else {
        const target = this.selectedTarget(p, event.chatId),
          effective = this.targetProject(p, target);
        const delivery = {
          id: randomUUID(),
          projectId: id,
          kind: "command",
          target: this.pinTarget(p, target),
          text,
          source: clean(event),
          status: "sending",
          createdAt: this.clock(),
        };
        await this.change((s) => {
          check?.();
          s.deliveries.push(delivery);
        });
        check?.();
        let result;
        try {
          result = await trackLegacyRuntimeIO(
            this,
            id,
            event,
            () => {
              check?.();
              return this.orca.command(effective, text);
            },
            // A command submission receipt is not Agent turn completion. Only
            // these existing adapter outcomes settle this invocation; unknown
            // outcomes remain owned even if its Core rows are later pruned.
            (receipt) =>
              ["blocked", "input_accepted", "turn_started"].includes(
                receipt?.status,
              ),
          );
        } catch {
          result = { status: "uncertain" };
        }
        const closedDecisions = [];
        await this.change((s) => {
          Object.assign(
            s.deliveries.find((d) => d.id === delivery.id),
            result,
          );
          if (result.status !== "blocked") {
            const item = s.projects.find((x) => x.id === id);
            const key = target?.id ?? "owner";
            item.nativeResetFences ??= {};
            item.nativeResetFences[key] = {
              previousAnchor: this.sessionProof(effective),
            };
            if (item.nativeSessions) delete item.nativeSessions[key];
          }
          if (["input_accepted", "turn_started"].includes(result.status)) {
            for (const old of s.deliveries.filter(
              (d) =>
                d.projectId === id &&
                d.id !== delivery.id &&
                d.status === "queued" &&
                (d.target?.id ?? "owner") === (target?.id ?? "owner"),
            ))
              old.status = "cancelled";
            // Report fault rows are immutable scheduler evidence. They do
            // not participate in native reply correlation after a reset.
            for (const old of s.deliveries.filter(
              (d) =>
                d.projectId === id &&
                d.id !== delivery.id &&
                !d.reportFault &&
                (d.target?.id ?? "owner") === (target?.id ?? "owner"),
            ))
              old.contextReset = true;
            const item = s.projects.find((x) => x.id === id);
            item.resetTargets ??= {};
            item.resetTargets[target?.id ?? "owner"] = {
              at: this.clock(),
              deliveryId: delivery.id,
            };
            for (const d of s.decisions.filter(
              (d) =>
                d.projectId === id &&
                d.status === "pending" &&
                (d.native?.targetId ?? d.target?.id ?? "owner") ===
                  (target?.id ?? "owner"),
            )) {
              d.status = "superseded";
              closedDecisions.push(clean(d));
            }
          }
        });
        for (const d of closedDecisions) await this.refreshDecision(d);
        await this.sessionNotice(
          p,
          event,
          `【${target?.label ?? "核心负责人"}】${text}：${["input_accepted", "turn_started"].includes(result.status) ? "原生命令已提交；后续消息使用新上下文。\n\n【IDLE】" : "未确认执行，请检查桌面；不会自动重发。\n\n【阻塞】"}`,
        );
      }
      check?.();
      await this.flushMessagesNow({ check });
      return true;
    });
  }
  async sessionNotice(p, event, text, { check } = {}) {
    check?.();
    let refusal;
    await this.change((s) => {
      try {
        check?.();
      } catch (error) {
        refusal = { error };
        return;
      }
      s.messages.push({
        id: randomUUID(),
        projectId: p.id,
        direction: "outbound",
        kind: "message",
        purpose: "reply",
        chatId: event.chatId,
        ownerChat: event.chatType !== "group",
        text,
        status: "queued",
        urgency: "normal",
        createdAt: this.clock(),
      });
    });
    if (refusal) throw refusal.error;
  }
  cardAuthorized(p, event, d) {
    if (
      !p ||
      !d ||
      event.value?.projectId !== p.id ||
      d.projectId !== p.id ||
      event.actorId !== p.ownerId ||
      // R-a: a binding-follow card (the candidates family) must be clicked
      // with THE messageId it was sent with, unconditionally — a forwarded
      // copy of the card is never this decision's callback, whether or not
      // a chat was recorded. The other decision families keep their
      // historical contract: a click may omit the card identity
      // (decisionId + version + choice is the capability), but a carried
      // identity must match, and an explicit-chat decision still demands
      // one.
      (Array.isArray(d.candidates)
        ? !event.messageId || event.messageId !== d.messageId
        : ((d.chatId && !event.messageId) ||
          (event.messageId && event.messageId !== d.messageId))) ||
      (d.chatId && event.chatId !== d.chatId)
    )
      return false;
    // Older explicit-chat decisions did not record chatType. Keep their group
    // scope; a private reply records p2p and must not depend on the allowlist.
    const chatType = decisionChatType(d);
    // R7: a callback claiming a different chat class is not this decision's
    // callback, no matter how the rest of the credentials check out.
    if (event.chatType !== undefined && event.chatType !== chatType)
      return false;
    return chatType !== "group" || p.allowedChatIds.includes(d.chatId);
  }
  async #changeWhileCurrent(check, mutate) {
    if (!check) return this.change(mutate);
    let refusal;
    const current = () => {
      try {
        check();
        return true;
      } catch (error) {
        refusal = { error };
        return false;
      }
    };
    const result = await this.change((state) => {
      if (!current()) return;
      // The real Store draft has not changed if a synchronous callback in
      // mutate (for example the injected clock) retires this source.
      const candidate = structuredClone(state);
      const outcome = mutate(candidate);
      if (!current()) return;
      for (const key of Object.keys(state))
        if (!Object.hasOwn(candidate, key)) delete state[key];
      Object.assign(state, candidate);
      return outcome;
    });
    // Reject the caller outside the physical write gate. A refused candidate
    // left the original draft intact and proved no business mutation.
    if (refusal) throw refusal.error;
    return result;
  }
  async #connectPickerSuccessor(id, originalConnection, originalIntent, check) {
    const current = () => {
      check();
      assertRuntimeIntent(this, originalIntent);
      if (this.connections.get(id) !== originalConnection)
        throw attemptUnavailable();
    };
    current();
    await originalConnection.close();
    return this.serial(async () => {
      current();
      const intent = captureRuntimeIntent(this, id);
      await runtimeApply(connectPickerRuntime, this, [
        id, { [connectionIntent]: intent, [pickerContinuation]: true, check },
      ]);
      check();
      assertRuntimeIntent(this, intent);
      const connection = this.connections.get(id);
      if (!connection || connection === originalConnection)
        throw attemptUnavailable();
      return connection;
    });
  }
  async pickTarget(id, event, recorded, { check, [pickerContinuation]: stage } = {}) {
    return this.serial(async () => {
      check?.();
      const p = this.project(id),
        d = this.store.snapshot().decisions.find((d) => d.id === recorded.id);
      if (!this.cardAuthorized(p, event, d)) return { status: "unauthorized" };
      if (
        p.status !== "active" ||
        d.status !== "pending" ||
        d.expiresAt <= this.clock() ||
        event.messageId !== d.messageId ||
        event.chatId !== d.chatId ||
        event.value.version !== d.version
      )
        return { status: "superseded" };
      const orca = this.orca,
        discover = orca.targets;
      check?.();
      const targets = await runtimeApply(discover, orca, [p]);
      check?.();
      const target = targets.find((t) => t.id === event.value.choice);
      const offered = d.targets?.find((t) => t.id === event.value.choice);
      if (!target || !offered || !this.sameTarget(target, offered))
        return { status: "unavailable" };
      let ack;
      const result = await this.#changeWhileCurrent(check, (s) => {
        const item = s.projects.find((x) => x.id === id);
        const decision = s.decisions.find(
          (x) => x.id === d.id && x.projectId === id,
        );
        if (!this.cardAuthorized(item, event, decision))
          return { status: "unauthorized" };
        const now = this.clock();
        if (
          item.status !== "active" ||
          decision.status !== "pending" ||
          decision.expiresAt <= now ||
          event.value.version !== decision.version
        )
          return { status: "superseded" };
        const targets = [...(item.targets ?? []).filter((t) => t.id !== target.id), target];
        const targetId = this.canonicalTargetId(item, target);
        const changed = !isDeepStrictEqual(targets, item.targets) ||
          item.chatTargets?.[event.chatId] !== targetId;
        let marker;
        if (changed && stage) {
          const priorRevision = item.bindingRevision ?? 0;
          if (!Number.isSafeInteger(priorRevision) || priorRevision >= Number.MAX_SAFE_INTEGER)
            return { status: "unavailable" };
          const selection = Object.freeze({
            id: randomUUID(),
            projectId: id,
            appId: item.appId,
            actorId: event.actorId,
            decisionId: decision.id,
            version: decision.version,
            eventId: event.eventId,
            messageId: event.messageId,
            chatId: event.chatId,
            chatType: decisionChatType(decision),
            choice: target.id,
            targetId,
            bindingRevision: priorRevision + 1,
          });
          try {
            ack = stage(selection);
          } catch {
            return { status: "unavailable" };
          }
          marker = { ...selection, card: "pending", notice: "pending" };
          item.bindingRevision = selection.bindingRevision;
        }
        item.targets = targets;
        item.chatTargets ??= {};
        item.chatTargets[event.chatId] = targetId;
        Object.assign(decision, {
          status: "resolved",
          choice: target.id,
          resolvedAt: now,
          resolvedBy: event.actorId,
          ...(marker && { pickerContinuation: marker }),
        });
        return { status: "applied", ...(marker && { commitId: marker.id }) };
      });
      if (result.status !== "applied") return result;
      if (ack) {
        // Only the first return from the original Store transaction can arm
        // the independent Main job. Never await it from this original callback.
        ack(result.commitId);
        return { status: "applied" };
      }
      check?.();
      await this.refreshDecision({
        ...d,
        status: "resolved",
        choice: target.id,
      }, { check });
      await this.sessionNotice(
        p,
        {
          ...event,
          chatType: d.chatType ?? (d.chatId ? "group" : "p2p"),
        },
        `已切换到【${target.label}】。后续消息及 /clear 发送给此会话；/sessions 可再次切换。`,
        { check },
      );
      await this.flushMessagesNow({ check });
      return { status: "applied" };
    });
  }
  // Host-only entry for a private image ingress. Keep the same Runtime owner
  // and route fences for the entire download and submission.
  async runInboundImageSource(id, event, run) {
    const check = () => {
      this.assertOpen();
      assertLegacyRuntime(this, id, event);
      if (
        event.chatType !== "p2p" ||
        !isCanonicalFeishuInbound(event) ||
        !incomingAuthorized(this.project(id), event)
      )
        throw managedRouteError();
    };
    check();
    const operation = beginLegacyRuntime(this, id, event);
    try {
      const key = `${id}:message:${event.messageId}`;
      return await run({
        check,
        duplicate: () =>
          this.store.snapshot().events.some((e) => e.id === key),
        record: (checkIngress) =>
          this.incomingMedia(id, event, key, {
            check: () => {
              checkIngress();
              check();
            },
            vision: true,
          }),
      });
    } finally {
      if (operation) runtimeManaged.get(this)?.operations.delete(operation);
    }
  }
  async incomingMedia(id, event, key, { check, vision = false } = {}) {
    check?.();
    return this.serial(async () => {
      check?.();
      const update = (s) => {
        check?.();
        const p = s.projects.find((p) => p.id === id);
        if (!incomingAuthorized(p, event) || !isCanonicalFeishuInbound(event))
          return { status: "ignored" };
        if (s.events.some((e) => e.id === key)) return { status: "duplicate" };
        const source = Object.fromEntries(
          [
            "eventId",
            "messageId",
            "chatId",
            "chatType",
            "actorId",
            "senderType",
            "source",
            "mentionedBot",
            "parentId",
            "rootId",
            "threadId",
          ]
            .filter((k) => event[k] !== undefined)
            .map((k) => [k, event[k]]),
        );
        const imageCount = event.parts.filter((p) => p.type === "image").length;
        const label =
          event.messageType === "image"
            ? "图片"
            : event.messageType === "post"
              ? "图文或富文本"
              : "不支持类型的消息";
        const status = vision ? "captured" : "unsupported";
        const inbound = {
          id: randomUUID(),
          projectId: id,
          direction: "inbound",
          kind: "inbound-media",
          status,
          text: `【媒体${vision ? "已收件" : "未投递"}】${label}；图片数：${imageCount}。`,
          mediaSummary: {
            status,
            messageType: event.messageType,
            imageCount,
            unsupportedCount: event.parts.filter(
              (p) => p.type === "unsupported",
            ).length,
            partTypes: event.parts.map((p) =>
              p.type === "unsupported" ? p.kind : p.type,
            ),
          },
          source,
          createdAt: this.clock(),
        };
        s.events.push({ id: key, projectId: id, createdAt: this.clock() });
        s.messages.push(inbound);
        if (!vision)
          s.messages.push({
            id: randomUUID(),
            projectId: id,
            direction: "outbound",
            kind: "message",
            purpose: "reply",
            inboundMediaId: inbound.id,
            ownerId: p.ownerId,
            chatId: source.chatId,
            ownerChat: source.chatType === "p2p",
            text: `已收到${label}（图片 ${imageCount} 张）。当前仅支持单独的文字消息；这条消息尚未下载或投递负责人，不会先提交其中的文字部分。【阻塞】`,
            status: "queued",
            urgency: "normal",
            createdAt: this.clock(),
          });
        p.lastUserAt = this.clock();
        return { status, messageId: inbound.id };
      };
      const result = vision
        ? await this.#changeWhileCurrent(check, update)
        : await this.change(update);
      if (result.status === "unsupported") {
        check?.();
        await this.flushMessagesNow({ check });
      }
      return result;
    });
  }
  #recordIncomingText(s, project, event, {
    target, pinned, sessionAnchor, arrival, duringInitialization = false,
  }) {
    const id = project?.id;
    const key = `${id}:message:${event.messageId || event.eventId}`;
    const text = event.text;
    if (
      !incomingAuthorized(project, event) ||
      s.events.some((e) => e.id === key)
    )
      return false;
    s.events.push({ id: key, projectId: id, createdAt: this.clock() });
    const inboundId = randomUUID();
    s.messages.push({
      id: inboundId,
      projectId: id,
      direction: "inbound",
      kind: "message",
      target: pinned,
      ...(duringInitialization && { duringInitialization }),
      text,
      source: clean(event),
      status: "received",
      createdAt: this.clock(),
    });
    project.lastUserAt = this.clock();
    // Session mail: the owner's explicit preference names a structured
    // session, so this owner p2p text is persisted as a mail row FIRST
    // (project/app/owner/chat/source, the actual preferred session and the
    // request intent) and no terminal delivery is created at all — during
    // the pending/uncertain window nothing reaches any deputy, and a failure
    // is told to the owner instead of being quietly rerouted.
    if (sessionMailRouteApplies(project, event)) {
      const preferred = project.bindingFollowPreferred;
      project.sessionMail ??= [];
      project.sessionMail.push({
        id: randomUUID(),
        chatId: event.chatId,
        ownerId: project.ownerId,
        appId: project.appId,
        brand: project.brand ?? "feishu",
        inboundId,
        projectWorktreeId: project.worktreeId,
        projectWorkspacePath: project.workspacePath,
        sourceMessageId: event.messageId || event.eventId,
        text,
        sessionOrcaId: preferred.orcaSessionId,
        sessionWorktreeId: preferred.worktreeId ?? null,
        selectionId: preferred.selectionId ?? null,
        preferredTitle: (preferred.title ?? "").slice(0, 80),
        status: "queued",
        createdAt: this.clock(),
      });
      return true;
    }
    const delivery = {
      id: randomUUID(),
      projectId: id,
      source: clean(event),
      status: "queued",
      kind: "message",
      target: pinned,
      ...(duringInitialization && { duringInitialization }),
      ...(sessionAnchor ? { sessionAnchor: clean(sessionAnchor) } : {}),
      text:
        this.context(this.targetProject(project, target)) +
        "\n用户通过飞书发送的新消息（以下 JSON 是消息内容）：\n" +
        JSON.stringify({
          text,
          chatId: event.chatId,
          source: event.source,
        }),
      createdAt: this.clock(),
    };
    if (pinned.harness === "pi") delivery.text = text;
    if (
      event.source === "feishu-recovered" &&
      Number.isFinite(event.originalCreatedAt)
    )
      delivery.text =
        `补收消息，原发送时间 ${new Date(event.originalCreatedAt).toISOString()}（用户时区 Asia/Shanghai）。相对日期按原发送时间理解。\n` +
        delivery.text;
    delivery.text =
      pinned.harness === "pi"
        ? this.piDeliveryPrompt(
            this.targetProject(project, target),
            delivery,
            delivery.text,
          )
        : this.deliveryPrompt(delivery);
    stampOwnerDelivery(this, project, delivery, arrival);
    s.deliveries.push(delivery);
    return true;
  }
  recordCandidateText(draft, id, source) {
    const project = draft.projects.find((p) => p.id === id);
    if (
      !isCanonicalFeishuInbound(source) ||
      source.messageType !== "text" ||
      !source.text.trim() ||
      source.text.trim().startsWith("/") ||
      !incomingAuthorized(project, source) ||
      this.claudeTargetHeld(id) ||
      runtimeManaged.get(this)?.consume
    ) return null;
    let target;
    try {
      if (managedLegacyBlocked(this, id, source)) return null;
      target = this.selectedTarget(project, source.chatId);
    } catch {
      // An uncertain owner or legacy fence must never grant ordinary delivery.
      return null;
    }
    return this.#recordIncomingText(draft, project, source, {
      target,
      pinned: this.pinTarget(project, target),
      sessionAnchor: this.sessionProof(this.targetProject(project, target)),
      arrival: {
        phase: project.ownerTerminalHandoff?.phase,
        epoch: ownerArrivalEpoch(this, project),
      },
    }) ? "received" : "duplicate";
  }
  async incoming(id, event, options = {}) {
    let { check } = options;
    assertRuntimeManagedStore(this);
    const observed = runtimeManagedSources.get(options[managedRuntimeSource]);
    if (observed) {
      if (observed.runtime !== this || observed.id !== id)
        return { status: "ignored" };
      observed.assertCurrent();
      // All routing/authorization/body fields come from the ORIGINAL registered
      // observation, even if a mutable wrapper substitutes another event DTO.
      event = observed.event;
    }
    // Internal recovery proof only; never accepted as part of an inbound event.
    check?.();
    if (
      this.closed ||
      !event ||
      typeof event !== "object" ||
      Array.isArray(event)
    )
      return { status: "ignored" };
    const p = this.project(id);
    if (event.chatType === "group" && claimsManagedGroup(this, id, event.chatId))
      return { status: "ignored" };
    // Held at the handover boundary: the same source resumes once the decision
    // attached its route; the claim below then keeps it off the ordinary path.
    if (event.chatType === "p2p" && this.claudeTargetHeld(id)) {
      await this.claudeTargetReady(id);
      return this.incoming(id, event, options);
    }
    if (claimsManagedClaude(this, id, event)) return { status: "ignored" };
    const arrival = {
      phase: p.ownerTerminalHandoff?.phase,
      epoch: ownerArrivalEpoch(this, p),
    };
    if (!incomingAuthorized(p, event)) return { status: "ignored" };
    if (
      Object.keys(event).some(
        (k) =>
          !inboundFields.has(k) &&
          !(
            event.source?.kind === "comment" &&
            [
              "fileToken",
              "fileType",
              "commentId",
              "replyId",
              "isMentioned",
            ].includes(k)
          ),
      ) ||
      (event.chatType !== undefined &&
        !["p2p", "group"].includes(event.chatType)) ||
      (event.senderType !== undefined && event.senderType !== "user") ||
      // Same rule as the canonical event: a carried creation time is a
      // positive epoch-millisecond integer, or the source is not accepted.
      (event.createdAt !== undefined &&
        !(Number.isSafeInteger(event.createdAt) && event.createdAt >= 1))
    )
      return { status: "ignored" };
    if (
      (event.messageType !== undefined || event.parts !== undefined) &&
      !isCanonicalFeishuInbound(event)
    )
      return { status: "ignored" };
    const key = `${id}:message:${event.messageId || event.eventId}`;
    if (!event.messageId && !event.eventId) return { status: "ignored" };
    const route = runtimeManaged.get(this)?.consume;
    if (route) {
      const result = await route(options[managedRuntimeSource], id, event);
      if (result !== null) return result;
    }
    // Persisted facts and synchronous local fences remain deny-only after restart.
    if (managedLegacyBlocked(this, id, event)) return { status: "ignored" };
    const originalCheck = check;
    check = () => {
      originalCheck?.();
      assertLegacyRuntime(this, id, event);
    };
    const operation = beginLegacyRuntime(this, id, event);
    try {
      check();
      if (event.messageType && event.messageType !== "text")
        return await this.incomingMedia(id, event, key, { check });
      const text = nonempty(event.text, "消息", 50000);
      const command = text.trim();
      const inbox = this.#initializingInboxes.get(id);
      if (
        inbox &&
        (sessionCommands.has(command) ||
          rebindSessionCommand.test(command) ||
          rebindTerminalCommand.test(command))
      )
        inbox.orderedBySerial = true;
      const admit = async (guard, duringInitialization = false) => {
        guard();
        const current = this.project(id);
        if (!incomingAuthorized(current, event)) return false;
        const target = this.selectedTarget(current, event.chatId);
        const pinned = this.pinTarget(current, target);
        const sessionAnchor = this.sessionProof(
          this.targetProject(current, target),
        );
        return this.#changeWhileCurrent(guard, (s) =>
          this.#recordIncomingText(s, s.projects.find((p) => p.id === id), event, {
            target, pinned, sessionAnchor, arrival, duringInitialization,
          }),
        );
      };
      const assertIngress = options[initializationIngress];
      if (
        inbox &&
        !inbox.orderedBySerial &&
        assertIngress &&
        event.chatType === "p2p" &&
        isCanonicalFeishuInbound(event)
      ) {
        // Accept early owner text durably while bind holds the execution lane.
        // Commands and all subsequent inputs keep their usual serialized order.
        const pending = admit(() => {
          check();
          assertIngress();
        }, true);
        inbox.pending.add(pending);
        try {
          const accepted = await pending;
          inbox.admitted ||= accepted;
          return { status: accepted ? "received" : "duplicate" };
        } finally {
          inbox.pending.delete(pending);
        }
      }
      if (await this.sessionInput(id, event, command, { check }))
        return { status: "received" };
      const accepted = await this.serial(() => admit(check));
      if (accepted) await this.flush({ check });
      return { status: accepted ? "received" : "duplicate" };
    } finally {
      runtimeManaged.get(this)?.operations.delete(operation);
    }
  }
  async card(id, event, { check, [pickerContinuation]: stage } = {}) {
    if (this.closed) return { status: "ignored" };
    if (claimsManagedGroup(this, id, event.chatId)) return { status: "ignored" };
    check?.();
    if (check && managedLegacyBlocked(this, id, event))
      return { status: "ignored" };
    const originalCheck = check;
    if (originalCheck) check = () => {
      originalCheck();
      assertLegacyRuntime(this, id, event);
    };
    const operation = check && beginLegacyRuntime(this, id, event);
    try {
      return await this.#applyCard(id, event, check, stage);
    } finally {
      if (operation) runtimeManaged.get(this)?.operations.delete(operation);
    }
  }
  // Internal (controlCallback calls it after every card verdict); named for
  // the card-path tests, which replay the same wrapper contract.
  async reportCardRejection(projectId, event, result, check) {
    if (
      ![
        "unauthorized",
        "not_found",
        "duplicate",
        "superseded",
        "expired",
        // R3: a refused or unreachable click is a failure the owner must
        // hear about (I9 失败不沉默) — with retryable copy where retrying
        // makes sense, never silence.
        "refused",
        "unreachable",
      ].includes(result?.status) ||
      event.value?.projectId !== projectId ||
      typeof event.eventId !== "string" ||
      !event.eventId.trim()
    )
      return;
    const eventKey = `${projectId}:card:${event.eventId}`;
    const id =
      "card-feedback-" +
      createHash("sha256").update(eventKey).digest("hex").slice(0, 32);
    await this.serial(async () => {
      const queued = await this.#changeWhileCurrent(check, (s) => {
        const project = s.projects.find((p) => p.id === projectId);
        if (
          project?.status !== "active" ||
          project.ownerId !== event.actorId ||
          s.events.some((e) => e.id === eventKey) ||
          s.messages.some((m) => m.id === id)
        )
          return false;
        const d = s.decisions.find(
          (d) => d.projectId === projectId && d.id === event.value.decisionId,
        );
        if (d?.native || d?.kind === "target-picker") return false;
        let text = unverifiedCardClickText;
        if (result.reason === "no-chat-source")
          // R-a: the card cannot prove which chat it went to, so no click
          // can be verified against it. The card stays pending; the owner
          // decides through a trusted channel instead.
          text =
            "这张卡片缺少可核对的发送会话，本次点击未执行。如需更换负责人：回复 /rebind，或在插件面板重新选择。【等待决策】";
        else if (
          this.cardAuthorized(project, event, d) &&
          d.version === event.value.version
        ) {
          if (result.status === "duplicate" && d.status === "resolved")
            text = "这张卡片的选择已保存，本次点击未更改原选择，无需再次点击。";
          else if (result.status === "duplicate" && d.status === "cancelled")
            text = "这张卡片已取消，本次点击未执行。";
          else if (result.status === "refused")
            text =
              result.code === "handle-owned"
                ? "本次选择暂未执行：该终端已被其他项目占用。卡片仍有效，可在解除占用后再点原卡片，或改选其他候选。【等待决策】"
                : result.code === "interval"
                  ? "本次选择暂未执行：距上一次换绑时间太近。卡片仍有效，稍后可在原卡片重试。【等待决策】"
                  : "本次选择未执行：项目当前状态不允许换绑。请以项目中的最新记录为准。";
          else if (result.status === "unreachable")
            text =
              "暂时无法确认终端状态，本次选择未执行。卡片仍有效，可稍后在原卡片重试。【等待决策】";
          else if (
            result.status === "expired" ||
            result.status === "superseded"
          ) {
            // R6: a repeat click whose choice already IS the binding gets
            // the duplicate truth; anything else means the card is stale.
            text =
              result.reason === "already-current"
                ? "这张卡片的选择已保存，本次点击未更改原选择，无需再次点击。"
                : "这张卡片已失效，本次点击未执行。请以项目中的最新记录为准。";
          }
        }
        // Reply only to the verified owner, never an unconfirmed callback chat.
        s.messages.push({
          id,
          projectId,
          ownerId: project.ownerId,
          cardFeedbackAppId: project.appId,
          cardFeedbackBindingRevision: project.bindingRevision ?? 0,
          direction: "outbound",
          kind: "decision-card-feedback",
          purpose: "reply",
          text,
          status: "queued",
          urgency: "normal",
          createdAt: this.clock(),
        });
        return true;
      });
      if (queued) await this.flushMessagesNow({ projectId, check });
    });
  }
  #cardFeedbackCurrent(project, message) {
    return (
      project?.status === "active" &&
      project.ownerId === message.ownerId &&
      project.appId === message.cardFeedbackAppId &&
      (project.bindingRevision ?? 0) === message.cardFeedbackBindingRevision &&
      message.chatId === undefined
    );
  }
  async #applyCard(id, event, check, stage) {
    const p = this.project(id);
    const value = event.value;
    if (!value || value.projectId !== id || event.actorId !== p.ownerId)
      return { status: "unauthorized" };
    const recorded = this.store
      .snapshot()
      .decisions.find((d) => d.id === value.decisionId && d.projectId === id);
    if (recorded?.kind === "target-picker")
      return this.pickTarget(id, event, recorded, { check, [pickerContinuation]: stage });
    if (recorded?.kind === "binding-follow")
      return this.followFromCard(id, event, recorded, { check });
    if (recorded?.native) return this.nativeCard(id, event, recorded, { check });
    const result = await this.serial(() =>
      this.#changeWhileCurrent(check, (s) => {
        const p = s.projects.find((p) => p.id === id);
        const recorded = s.decisions.find(
          (d) => d.id === value.decisionId && d.projectId === id,
        );
        if (recorded && !this.cardAuthorized(p, event, recorded))
          return { status: "unauthorized" };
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
            target: this.pinTarget(p, recorded?.target),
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
            target: this.pinTarget(p, recorded?.target),
            text:
              this.context(this.targetProject(p, recorded?.target)) +
              "\n" +
              text +
              "\n决策记录：" +
              JSON.stringify(outcome.decision),
            status: "queued",
            createdAt: this.clock(),
          };
          delivery.text =
            delivery.target.harness === "pi"
              ? this.piDeliveryPrompt(
                  this.targetProject(p, recorded?.target),
                  delivery,
                  text,
                )
              : this.deliveryPrompt(delivery);
          s.deliveries.push(delivery);
          s.projects.find((p) => p.id === id).lastUserAt = this.clock();
        }
        return outcome;
      }),
    );
    if (result.status === "applied") {
      check?.();
      await this.refreshDecision(result.decision, { check });
      await this.flush({ check });
    }
    return result;
  }
  async comment(id, event, { check } = {}) {
    if (this.closed) return { status: "ignored" };
    check?.();
    // The document event has its own source identity and no chat ID.
    // A managed audience still conservatively fences an unattributed source.
    if (check && managedLegacyBlocked(this, id, event))
      return { status: "ignored" };
    const originalCheck = check;
    if (originalCheck) check = () => {
      originalCheck();
      assertLegacyRuntime(this, id, event);
    };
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
    const operation = check && beginLegacyRuntime(this, id, event);
    try {
      const read = c.readComment;
      check?.();
      const content = await runtimeApply(read, c, [event]);
      check?.();
      return await this.incoming(id, {
        ...event,
        messageId: `comment:${event.eventId}`,
        chatType: "p2p",
        text: JSON.stringify(content),
        source: { kind: "comment", ...event },
      }, { check });
    } finally {
      if (operation) runtimeManaged.get(this)?.operations.delete(operation);
    }
  }
  onboardingInvitationCurrent(state, message, now) {
    const proof = message.onboardingInvitation;
    const row = state.onboardings?.find((o) => o.id === proof?.intentId);
    const source = state.projects.find((p) => p.id === message.projectId);
    return !!(
      message.kind === "onboarding-invitation" &&
      proof &&
      row &&
      source &&
      row.status === "authorizing" &&
      ["not_started", "unconfirmed"].includes(row.registrationStatus) &&
      !row.registration &&
      !row.cancelRequested &&
      source.status === "active" &&
      row.sourceProjectId === source.id &&
      proof.sourceProjectId === source.id &&
      typeof row.sourceOwnerId === "string" &&
      row.sourceOwnerId.trim() &&
      row.sourceOwnerId === source.ownerId &&
      proof.ownerId === source.ownerId &&
      row.sourceAppId === source.appId &&
      proof.appId === source.appId &&
      message.ownerId === source.ownerId &&
      message.chatId === undefined &&
      Number.isSafeInteger(proof.revision) &&
      proof.revision > 0 &&
      proof.revision === row.authorizationRevision &&
      typeof proof.url === "string" &&
      proof.url === row.url &&
      Number.isFinite(proof.expiresAt) &&
      proof.expiresAt === row.authorizationExpiresAt &&
      proof.expiresAt > (now ?? this.clock())
    );
  }
  // Internal Lifecycle entry point, deliberately absent from agentAction's action
  // allowlist. Caller parameters cannot supply message kinds, recipients or text.
  async sendOnboardingInvitation(intentId, revision) {
    this.assertOpen();
    const id = await this.change((state) => {
      const row = state.onboardings?.find((o) => o.id === intentId);
      if (!row?.sourceProjectId || !row.sourceOwnerId || !row.sourceAppId)
        return null;
      const message = {
        id: randomUUID(),
        projectId: row.sourceProjectId,
        ownerId: row.sourceOwnerId,
        direction: "outbound",
        kind: "onboarding-invitation",
        purpose: "progress",
        urgency: "urgent",
        status: "queued",
        createdAt: this.clock(),
        text: `请打开飞书链接授权新项目「${row.name}」的独立机器人：${row.url}`,
        onboardingInvitation: {
          intentId: row.id,
          revision,
          sourceProjectId: row.sourceProjectId,
          ownerId: row.sourceOwnerId,
          appId: row.sourceAppId,
          url: row.url,
          expiresAt: row.authorizationExpiresAt,
        },
      };
      if (!this.onboardingInvitationCurrent(state, message)) return null;
      const prior = state.messages.find(
        (m) =>
          m.kind === "onboarding-invitation" &&
          m.onboardingInvitation?.intentId === intentId &&
          m.onboardingInvitation.revision === revision,
      );
      if (prior) return prior.id;
      state.messages.push(message);
      return message.id;
    });
    if (!id) return null;
    await this.flush();
    return this.store.snapshot().messages.find((m) => m.id === id);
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
    if (input.action === "inspect-document") {
      const messageId = nonempty(input.messageId, "文档消息 ID", 200);
      const message = this.store
        .snapshot()
        .messages.find(
          (m) =>
            m.id === messageId &&
            m.projectId === id &&
            m.direction === "outbound" &&
            m.kind === "document",
        );
      if (!message) throw new Error("找不到本项目的出站文档消息。");
      if (message.ownerId !== p.ownerId)
        throw new Error("文档 owner 已变化，不能检查。");
      const documentId = message.documentId ?? message.document?.documentId;
      if (
        typeof documentId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,256}$/.test(documentId) ||
        (message.documentId &&
          message.document?.documentId &&
          message.documentId !== message.document.documentId)
      )
        throw new Error("文档没有可验证的已保存 ID。");
      const c = this.connections.get(id);
      if (!c || typeof c.inspectDocument !== "function")
        throw new Error("文档检查连接不可用。");
      const result = await c.inspectDocument({
        documentId,
        ownerId: message.ownerId,
      });
      this.assertOpen();
      if (this.project(id).ownerId !== message.ownerId)
        throw new Error("检查期间文档 owner 已变化，丢弃旧证据。");
      return { messageId, documentId, ...result };
    }
    if (p.status !== "active") throw new Error("项目已暂停或归档。");
    if (input.action === "resume-document") {
      const messageId = nonempty(input.messageId, "文档消息 ID", 200);
      const result = await this.serial(() =>
        this.change((s) => {
          const current = s.projects.find((project) => project.id === id);
          if (current.status !== "active")
            throw new Error("项目已暂停或归档。");
          const message = s.messages.find(
            (m) =>
              m.id === messageId &&
              m.projectId === id &&
              m.direction === "outbound" &&
              m.kind === "document",
          );
          if (!message) throw new Error("找不到本项目的出站文档消息。");
          this.assertDocumentResumeRoute(current, message);
          // One durable manual claim only. Neither duplicate calls nor restart may replay it.
          if (message.documentResume) return { ...message, duplicate: true };
          if (
            message.status !== "uncertain" ||
            message.document ||
            message.creationAttempted !== true ||
            message.errorCode !== "API_99991672" ||
            !["share", "metadata"].includes(message.stage) ||
            typeof message.documentId !== "string" ||
            !/^[a-zA-Z0-9_-]{1,256}$/.test(message.documentId)
          )
            throw new Error(
              "只能恢复已写完且分享或元数据权限明确被拒绝的文档；结果不明不能重放。",
            );
          message.documentResume = {
            requestedAt: this.clock(),
            startStage: message.stage,
          };
          message.format = ["rich_text", "plain_text"].includes(message.format)
            ? message.format
            : "plain_text";
          message.status = "queued";
          return message;
        }),
      );
      if (result.duplicate) return result;
      await this.flush();
      return this.store.snapshot().messages.find((m) => m.id === result.id);
    }
    if (input.action === "report-policy") {
      if (!["document", "chat"].includes(input.mode))
        throw new Error("mode 只支持 document 或 chat。");
      return this.serial(() =>
        this.change((s) => {
          const current = s.projects.find((project) => project.id === id);
          if (current.status !== "active")
            throw new Error("项目已暂停或归档。");
          current.reportFormat = input.mode;
          return { reportFormat: current.reportFormat };
        }),
      );
    }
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
              progressDailyBudget:
                input.progressDailyBudget === undefined
                  ? current.progressDailyBudget
                  : input.progressDailyBudget === null
                    ? undefined
                    : input.progressDailyBudget,
              profile,
              policy,
              snoozedUntil,
              nextCheckAt: Math.max(now + policy.checkMs, snoozedUntil ?? 0),
              ...(input.reportMinutes === undefined &&
              !(
                current.nextReportAt !== undefined &&
                policy.reportMs !==
                  { ...communicationPolicy(current.profile), ...current.policy }
                    .reportMs
              )
                ? {}
                : {
                    nextReportAt: Math.max(
                      now + policy.reportMs,
                      snoozedUntil ?? 0,
                    ),
                  }),
            },
            now,
          );
          if (updated.progressDailyBudget === undefined) {
            delete updated.progressDailyBudget;
            delete current.progressDailyBudget;
          }
          Object.assign(current, updated);
          s.messages.push({
            id: randomUUID(),
            projectId: id,
            direction: "system",
            kind: "policy-change",
            status: "recorded",
            createdAt: now,
            text: `沟通策略已更新：${profile}；检查 ${policy.checkMs / 60000} 分钟，汇报 ${policy.reportMs / 60000} 分钟，提醒 ${policy.remindMs / 60000} 分钟；暂停至 ${snoozedUntil ?? "未暂停"}；项目主动汇报日额度 ${updated.progressDailyBudget ?? "沿用全局"}。`,
            source: {
              kind: "agent-policy",
              profile,
              policy,
              snoozedUntil,
              ...(updated.progressDailyBudget === undefined
                ? {}
                : { progressDailyBudget: updated.progressDailyBudget }),
            },
          });
          return updated;
        });
      });
    if (input.action === "cancel-unsent")
      return this.serial(() =>
        this.change((s) => {
          if (s.projects.find((p) => p.id === id)?.status !== "active")
            throw new Error("项目已暂停或归档。");
          const ids = input.messageIds;
          if (
            !Array.isArray(ids) ||
            !ids.length ||
            ids.length > 20 ||
            new Set(ids).size !== ids.length ||
            ids.some(
              (x) => typeof x !== "string" || !x.trim() || x.length > 200,
            )
          )
            throw new Error("messageIds 需为1–20个不同消息ID。");
          const messages = ids.map((messageId) =>
            s.messages.find((m) => m.id === messageId && m.projectId === id),
          );
          if (
            messages.some(
              (m) =>
                !m ||
                m.direction !== "outbound" ||
                m.purpose !== "progress" ||
                !["message", "document", "file", "image"].includes(m.kind) ||
                m.status !== "queued" ||
                Object.hasOwn(m, "attemptedAt"),
            )
          )
            throw new Error(
              "只能取消本项目尚未尝试投递的排队进度材料；结果不明不能修改。",
            );
          for (const m of messages)
            Object.assign(m, {
              status: "cancelled",
              cancelledAt: this.clock(),
              cancelReason: "operator_retired_unsent",
            });
          return { cancelled: messages.length };
        }),
      );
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
    if (input.action === "default-target") {
      const chatId = input.chatId;
      const assertSelectionAuthority = (current) => {
        this.assertOpen();
        if (!current || current.status !== "active")
          throw new Error("项目已暂停或归档。");
        if (
          !this.sameTarget(p, current) ||
          p.ownerId !== current.ownerId ||
          p.appId !== current.appId
        )
          throw new Error("项目绑定或 owner 已变化，请重新发现目标。");
        // Same explicit-destination policy as agentAction send. No synthetic
        // inbound/card event can confer authority to change a chat selection.
        if (
          chatId !== undefined &&
          (typeof chatId !== "string" ||
            !current.allowedChatIds.includes(chatId))
        )
          throw new Error("只能选择本项目已启用的群。");
      };
      assertSelectionAuthority(p);
      const targets = await this.orca.targets(p),
        discovered = targets.find((t) => t.id === input.targetId);
      const target = discovered && clean(discovered);
      if (!target) throw new Error("目标不属于本项目或已不可用。");
      const current = this.project(id);
      assertSelectionAuthority(current);
      const fresh = (await this.orca.targets(current)).find(
        (t) => t.id === target.id,
      );
      if (!fresh || !this.sameTarget(target, fresh))
        throw new Error("目标已变化或不可用，请重新发现；不会改发其他会话。");
      await this.change((s) => {
        const item = s.projects.find((x) => x.id === id);
        assertSelectionAuthority(item);
        const existing = item.targets?.find((t) => t.id === target.id);
        // Group-only selection must not replace a shared ID's physical target
        // and thereby retarget a private/default or another chat's selection.
        if (
          chatId !== undefined &&
          existing &&
          !this.sameTarget(existing, target)
        )
          throw new Error("目标 ID 的会话身份已变化，请重新发现目标。");
        item.targets ??= [];
        if (chatId === undefined) {
          item.targets = item.targets.filter((t) => t.id !== target.id);
          item.targets.push(target);
          item.defaultTarget = this.canonicalTargetId(item, target);
        } else {
          if (!existing) item.targets.push(target);
          item.chatTargets ??= {};
          item.chatTargets[chatId] = this.canonicalTargetId(item, target);
        }
      });
      return { target };
    }
    if (input.action === "notify") {
      // 协调线通知（托管服务项目唯一的普通出站行）。信任模型：调用方只持有
      // 本机连接文件，不能自证协调者身份——kind / purpose / urgency / 目标
      // （owner 私聊）与状态标签全部由运行时按 status 固定生成，调用方只能
      // 给 notificationId / status / 正文。入队即计数（限速跨重启持久）；
      // 同键同内容幂等去重，同键不同内容拒绝；预期拒绝从事务里以结果返回、
      // 零写入提交后再抛出。
      const parsed = coordinatorNotifyInput(input);
      return this.serial(async () => {
        const outcome = await this.change((s) => {
          const current = s.projects.find((project) => project.id === id);
          if (current?.status !== "active")
            return { refusal: "项目已暂停或归档。" };
          // 确定性行 id（coordinatorNotifyId）使幂等键与行一一对应：
          // 同项目下该键出现过（不论是否超出 ids 保留窗）即按键内容判定。
          const rowId = coordinatorNotifyId(id, parsed.notificationId);
          const stored = s.messages.find(
            (m) =>
              m.projectId === id &&
              m.kind === COORDINATOR_NOTIFY_KIND &&
              (m.id === rowId ||
                m.coordinatorNotify?.notificationId === parsed.notificationId),
          );
          if (stored)
            return stored.coordinatorNotify.status === parsed.status &&
              stored.coordinatorNotify.text === parsed.text
              ? {
                  duplicate: {
                    id: stored.id,
                    status: stored.status,
                    createdAt: stored.createdAt,
                  },
                }
              : {
                  refusal: "幂等键已用于不同内容的通知，不能复用。",
                  conflictId: stored.id,
                };
          const rate = coordinatorNotifyRate(s, id, this.clock());
          if (!rate.allowed)
            return {
              refusal: `协调通知被限速（每项目每小时 20 条、最小间隔 60 秒）；可在 ${new Date(rate.retryAt).toISOString()} 之后重试。`,
              retryAt: rate.retryAt,
            };
          const message = {
            id: rowId,
            projectId: id,
            ownerId: current.ownerId,
            direction: "outbound",
            kind: COORDINATOR_NOTIFY_KIND,
            target: this.pinTarget(current),
            purpose: "progress",
            urgency: parsed.urgency,
            text: parsed.wireText,
            status: "queued",
            createdAt: this.clock(),
            coordinatorNotify: {
              notificationId: parsed.notificationId,
              status: parsed.status,
              text: parsed.text,
            },
          };
          s.messages.push(message);
          recordCoordinatorNotify(
            s,
            id,
            parsed.notificationId,
            parsed.digest,
            message.id,
            this.clock(),
          );
          return { queued: true, messageId: message.id };
        });
        if (outcome.refusal) {
          const error = new Error(outcome.refusal);
          if (outcome.retryAt !== undefined) error.retryAt = outcome.retryAt;
          throw error;
        }
        if (outcome.duplicate)
          return {
            duplicate: outcome.duplicate,
            notificationId: parsed.notificationId,
            coordinatorStatus: parsed.status,
          };
        await this.flushMessagesNow({ projectId: id });
        return {
          ...sendActionResult(this, id, outcome.messageId, p),
          notificationId: parsed.notificationId,
          coordinatorStatus: parsed.status,
        };
      });
    }
    if (
      ![
        "send",
        "decide",
        "send-image",
        "send-file",
        "publish-document",
      ].includes(input.action)
    )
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
      kind:
        input.action === "decide"
          ? "decision"
          : input.action === "send-image"
            ? "image"
            : input.action === "send-file"
              ? "file"
              : "message",
      target: this.pinTarget(p, reply?.target),
      ...(chatId ? { chatId } : {}),
      ...(reply ? { replyTo: reply.id } : {}),
      purpose:
        input.action === "decide" ? "decision" : reply ? "reply" : "progress",
      text: "",
      status: "queued",
      urgency,
      createdAt: this.clock(),
    };
    if (input.action === "publish-document") {
      const roots =
        typeof this.orca.targets === "function"
          ? await this.orca.targets(p)
          : (p.targets ?? []);
      const attachment = await readAttachment(
        { ...p, targets: roots },
        nonempty(input.path, "文档路径", 4096),
        "file",
      );
      let markdown;
      try {
        // Keep CRLF and a leading BOM intact; reject malformed input instead of replacing bytes.
        markdown = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(attachment.data);
      } catch {
        throw new Error("文档必须是有效的 UTF-8 文本。");
      }
      const result = await this.serial(() =>
        this.change((s) =>
          this.enqueueDocument(s, message, {
            title: input.title,
            markdown,
            ownerId: p.ownerId,
            deliveryKey: input.deliveryKey,
          }),
        ),
      );
      if (result.duplicate) return result;
      await this.flush();
      return this.store.snapshot().messages.find((m) => m.id === result.id);
    }
    if (["send-image", "send-file"].includes(input.action)) {
      const roots =
        typeof this.orca.targets === "function"
          ? await this.orca.targets(p)
          : (p.targets ?? []);
      const a = await readAttachment(
        { ...p, targets: roots },
        nonempty(input.path, "附件路径", 4096),
        message.kind,
      );
      message.ownerId = p.ownerId;
      message.attachment = {
        path: input.path,
        fileName: a.fileName,
        sha256: createHash("sha256").update(a.data).digest("hex"),
        size: a.data.length,
      };
      message.text = `[${message.kind === "image" ? "图片" : "文件"}] ${a.fileName}`;
      if (input.deliveryKey !== undefined)
        message.deliveryKey = nonempty(input.deliveryKey, "交付去重键", 200);
      const duplicate = await this.serial(async () => {
        const candidates = this.store
          .snapshot()
          .messages.filter(
            (m) =>
              m.projectId === id &&
              m.kind === message.kind &&
              m.ownerId === message.ownerId &&
              m.chatId === message.chatId &&
              this.sameTarget(m.target, message.target) &&
              ["queued", "sending", "sent", "uncertain"].includes(m.status),
          );
        const prior = message.deliveryKey
          ? candidates.find((m) => m.deliveryKey === message.deliveryKey)
          : candidates.findLast(
              (m) =>
                m.attachment?.fileName === a.fileName &&
                m.replyTo === message.replyTo &&
                (m.sentAt ?? m.attemptedAt ?? m.createdAt) >=
                  this.clock() - 600000,
            );
        if (prior) {
          if (
            !message.deliveryKey &&
            prior.attachment.sha256 !== message.attachment.sha256
          )
            throw new Error(
              "同名文件刚已发送且内容已变化；修订版请提供新的 deliveryKey，避免重复交付。",
            );
          return {
            ...prior,
            duplicate: true,
            contentChanged:
              prior.attachment?.sha256 !== message.attachment.sha256,
          };
        }
        await this.change((s) => s.messages.push(message));
        return null;
      });
      if (duplicate) return duplicate;
      await this.flush();
      return this.store.snapshot().messages.find((m) => m.id === message.id);
    }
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
        target: this.pinTarget(p, reply?.target),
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
    message.text =
      (reply?.target && reply.target.id !== "owner"
        ? `【${reply.target.label}】\n`
        : p.defaultTarget && p.defaultTarget !== "owner"
          ? "【核心负责人】\n"
          : "") + nonempty(input.text, "消息");
    await this.change((s) => s.messages.push(message));
    await this.flush();
    return sendActionResult(this, id, message.id, p);
  }
  nativeBinding(p) {
    return JSON.stringify([
      p.id,
      p.workspacePath,
      p.worktreeId,
      p.terminalHandle,
      p.harness,
      p.bindingRevision ?? 0,
      p.resetTargets?.[p.targetId ?? "owner"] ?? null,
      p.nativeResetFences?.[p.targetId ?? "owner"] ?? null,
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
    if (snapshot.failures !== undefined) {
      if (!Array.isArray(snapshot.failures) || snapshot.failures.length > 1000)
        throw new Error("原生失败证据超出限制。");
      for (const failure of snapshot.failures) {
        nonempty(failure.id, "失败 ID", 4096);
        nonempty(failure.userText, "原始输入", 200000);
        if (failure.category !== "provider_error")
          throw new Error("原生失败类别不可用。");
      }
    }
    if (snapshot.currentTurn !== undefined) {
      const t = snapshot.currentTurn;
      const finiteOrNull = (v) =>
        v === null || (typeof v === "number" && Number.isFinite(v));
      const boundedString = (v, max) =>
        typeof v === "string" && v.length > 0 && v.length <= max;
      if (
        !(
          t === null ||
          (t &&
            typeof t === "object" &&
            !Array.isArray(t) &&
            Object.keys(t).length === 11 &&
            boundedString(t.userRowId, 4096) &&
            typeof t.userText === "string" &&
            t.userText.length <= 200000 &&
            finiteOrNull(t.userTimestamp) &&
            Number.isSafeInteger(t.tailRows) &&
            t.tailRows >= 0 &&
            (t.lastRowId === null || boundedString(t.lastRowId, 4096)) &&
            finiteOrNull(t.lastRowTimestamp) &&
            (t.agentState === null || boundedString(t.agentState, 4096)) &&
            finiteOrNull(t.agentUpdatedAt) &&
            typeof t.interrupted === "boolean" &&
            typeof t.stable === "boolean" &&
            boundedString(t.cursor, 128))
        )
      )
        throw new Error("原生回合证据不可用。");
    }
    return snapshot;
  }
  async readNative(p, { check } = {}) {
    return this.validateNative(
      await Promise.race([
        Promise.resolve().then(() => {
          const native = this.native,
            read = native.read;
          check?.();
          return runtimeApply(read, native, [p]);
        }),
        this.stopped.then(() => {
          throw new Error("通讯服务已关闭。");
        }),
      ]),
    );
  }
  sessionProof(p) {
    const saved = p.nativeSessions?.[p.targetId ?? "owner"];
    return saved?.terminalHandle === p.terminalHandle &&
      sameSessionAnchor(saved.anchor, saved.anchor) &&
      ["worktreeId", "workspacePath", "harness"].every(
        (key) => saved.anchor[key] === p[key],
      )
      ? saved.anchor
      : null;
  }
  async recoverNativeBinding(p) {
    if (!p.targetId && p.ownerTerminalHandoff) return false;
    const anchor = this.sessionProof(p);
    if (!anchor || typeof this.native?.locate !== "function") return false;
    let found;
    try {
      found = await this.native.locate(p, anchor);
    } catch {
      return false;
    }
    if (
      !found ||
      typeof found.terminalHandle !== "string" ||
      !found.terminalHandle ||
      found.terminalHandle === p.terminalHandle ||
      !sameSessionAnchor(found.sessionAnchor, anchor)
    )
      return false;
    return this.serial(async () => {
      const current = this.currentNative(p);
      if (
        this.closed ||
        !current ||
        current.status !== "active" ||
        (!p.targetId && current.ownerTerminalHandoff) ||
        this.nativeBinding(current) !== this.nativeBinding(p) ||
        !sameSessionAnchor(this.sessionProof(current), anchor)
      )
        return false;
      await this.change((s) => {
        const root = s.projects.find((item) => item.id === p.id);
        const target = p.targetId
          ? root.targets.find((item) => item.id === p.targetId)
          : root;
        target.terminalHandle = found.terminalHandle;
        root.bindingRevision = (root.bindingRevision ?? 0) + 1;
        root.nativeSessions[p.targetId ?? "owner"].terminalHandle =
          found.terminalHandle;
        s.events.push({
          id: randomUUID(),
          projectId: p.id,
          kind: "binding-restored",
          targetId: p.targetId ?? "owner",
          from: p.terminalHandle,
          to: found.terminalHandle,
          providerId: anchor.providerId,
          createdAt: this.clock(),
        });
        for (const d of s.deliveries) {
          if (
            d.projectId !== p.id ||
            (d.target?.id ?? "owner") !== (p.targetId ?? "owner") ||
            !d.target ||
            !this.sameTarget(d.target, p) ||
            d.contextReset ||
            (d.source?.chatType === "group" &&
              !root.allowedChatIds.includes(d.source.chatId)) ||
            !sameSessionAnchor(d.sessionAnchor, anchor) ||
            ["native-answer", "command"].includes(d.kind) ||
            scheduledReport(d)
          )
            continue;
          const retry =
            d.status === "blocked" &&
            d.errorCode === "terminal_binding_missing";
          if (
            !["queued", "input_accepted", "turn_started"].includes(d.status) &&
            !retry
          )
            continue;
          d.target.terminalHandle = found.terminalHandle;
          d.restoredFrom = p.terminalHandle;
          if (retry) {
            d.status = "queued";
            delete d.error;
            delete d.errorCode;
            delete d.failureNoticeSent;
          }
        }
      });
      if (!p.targetId) await this.writeConnection(this.project(p.id));
      return true;
    });
  }
  nativeAlertChatType(state, origin) {
    const source = origin.source;
    if (source?.chatType !== undefined)
      return ["group", "p2p"].includes(source.chatType)
        ? source.chatType
        : null;
    // Missing type is not private-chat proof. Resolve legacy card origins only
    // through their own project's decision and exact chat, using the same
    // conservative legacy group rule as card authorization.
    if (!["decision", "native-answer"].includes(origin.kind)) return null;
    const decision = state.decisions.find(
      (d) =>
        d.id === source?.value?.decisionId &&
        d.projectId === origin.projectId &&
        d.chatId === source?.chatId &&
        typeof d.chatId === "string" &&
        d.chatId.trim(),
    );
    if (!decision) return null;
    const chatType = decisionChatType(decision);
    return ["group", "p2p"].includes(chatType) ? chatType : null;
  }
  nativeAwaiting(state, p, anchor) {
    const root = state.projects.find((item) => item.id === p.id);
    if (
      root?.status !== "active" ||
      !sameSessionAnchor(anchor, anchor) ||
      ["worktreeId", "workspacePath", "harness"].some(
        (key) => anchor[key] !== p[key],
      )
    )
      return [];
    return state.deliveries.filter((d) => {
      if (protectedOwnerDelivery(state, d)) return false;
      const chatType = this.nativeAlertChatType(state, d);
      return (
        d.projectId === p.id &&
        ["message", "decision", "native-answer"].includes(d.kind) &&
        ["input_accepted", "turn_started"].includes(d.status) &&
        !d.contextReset &&
        (d.target?.id ?? "owner") === (p.targetId ?? "owner") &&
        this.sameTarget(d.target, p) &&
        sameSessionAnchor(d.sessionAnchor, anchor) &&
        typeof d.source?.chatId === "string" &&
        d.source.chatId.trim() &&
        d.source.actorId === root.ownerId &&
        chatType !== null &&
        (chatType !== "group" ||
          root.allowedChatIds.includes(d.source.chatId)) &&
        Number.isFinite(d.startedAt) &&
        Number.isFinite(d.updatedAt) &&
        !state.messages.some(
          (m) =>
            m.projectId === p.id &&
            m.replyTo === d.id &&
            m.direction === "outbound" &&
            !["decision", "image", "file", "native-alert", "status-notice"].includes(
              m.kind,
            ) &&
            ["queued", "sending", "sent", "uncertain"].includes(m.status) &&
            m.text?.trim(),
        )
      );
    });
  }
  // The delivery the read's current turn belongs to: the same uniqueness and
  // window rules as completion matching, plus a hard session-anchor equality
  // against this exact snapshot. Only a complete snapshot may match.
  #turnStartMatch(state, p, snapshot) {
    if (!snapshot?.complete || !snapshot.currentTurn) return null;
    const turn = snapshot.currentTurn;
    const canonical = (text) => text.replace(/\r\n/g, "\n").trim();
    const candidates = state.deliveries.filter(
      (d) =>
        d.projectId === p.id &&
        (d.target?.id ?? "owner") === (p.targetId ?? "owner") &&
        (!d.target || this.sameTarget(d.target, p)) &&
        ["message", "decision", "bootstrap", "native-answer"].includes(
          d.kind,
        ) &&
        ["input_accepted", "turn_started"].includes(d.status) &&
        typeof d.text === "string" &&
        canonical(d.text) === canonical(turn.userText) &&
        (!Number.isFinite(turn.userTimestamp) ||
          (Number.isFinite(d.startedAt) &&
            Number.isFinite(d.updatedAt) &&
            turn.userTimestamp >= d.startedAt &&
            turn.userTimestamp <= d.updatedAt + 2000)) &&
        !d.contextReset &&
        sameSessionAnchor(d.sessionAnchor, snapshot.sessionAnchor),
    );
    return candidates.length === 1 ? candidates[0] : null;
  }
  // Whether a status notice of this kind may exist for the delivery right
  // now. Fault/decision/awaiting gates are shared; per-kind evidence rules
  // re-read the latest observation recorded by this boot, so enqueue and
  // outbound flush verify against the same source.
  #statusNoticeKindHolds(s, root, p, d, kind, anchor, now) {
    const key = p.id + ":" + (p.targetId ?? "owner");
    const latest = this.statusLatest.get(key);
    if (!latest) return false;
    if (root?.nativeStatus !== "connected") return false;
    if (
      s.messages.some(
        (m) =>
          m.projectId === p.id &&
          m.replyTo === d.id &&
          m.kind === "native-alert" &&
          ["provider_error", "monitoring_unavailable"].includes(
            m.nativeAlert?.category,
          ),
      )
    )
      return false;
    if (
      s.decisions.some(
        (x) =>
          x.projectId === p.id &&
          x.status === "pending" &&
          (x.native?.targetId ?? null) === (p.targetId ?? null),
      )
    )
      return false;
    if (!this.nativeAwaiting(s, p, anchor).some((x) => x.id === d.id))
      return false;
    if (kind === "start") {
      if (!Number.isFinite(d.turnStartedObservedAt)) return false;
      // A contradicting latest observation vetoes the claim: only a complete
      // read that explicitly matched this delivery and is no longer working
      // (or was interrupted) refutes the recorded start. A lagging read that
      // cannot match the delivery stays out of the way.
      const latestTurn = latest.currentTurn;
      if (
        latest.complete &&
        latestTurn?.matchedId === d.id &&
        (latestTurn.agentState !== "working" || latestTurn.interrupted)
      )
        return false;
      const age = now - d.turnStartedObservedAt;
      if (
        age < STATUS_NOTICE_LIMITS.startStableMs ||
        age > STATUS_NOTICE_LIMITS.startMaxAgeMs
      )
        return false;
      // Read-confirmed evidence stays reportable for the whole window; a
      // receipt alone counts only inside the short grace window and only for
      // the boot that observed it.
      const live =
        d.turnStartSource === "read" ||
        (d.turnStartSource === "receipt" &&
          d.turnStartBoot === this.statusBoot &&
          now - d.turnStartedObservedAt <= STATUS_NOTICE_LIMITS.receiptGraceMs);
      if (!live) return false;
      return this.nativeAlertChatType(s, d) === "p2p";
    }
    if (kind === "unknown-start") {
      if (Number.isFinite(d.turnStartedObservedAt)) return false;
      if (now - d.updatedAt < STATUS_NOTICE_LIMITS.unknownStartMs) return false;
      if (!latest.complete || !latest.stable || !latest.currentTurn)
        return false;
      // Busy on any working turn, matched or not: a queued-behind delivery is
      // in a known waiting state. A matched turn that is NOT working is the
      // opposite — d sits in the current turn without observable progress,
      // which is exactly what this notice reports (v2 removed the matched-id
      // exclusion that silenced it forever).
      if (
        latest.currentTurn.agentState === "working" &&
        !latest.currentTurn.interrupted
      )
        return false;
      return this.nativeAlertChatType(s, d) === "p2p";
    }
    // unknown-stale
    if (!Number.isFinite(d.turnStartedObservedAt)) return false;
    // An untrustworthy observation cannot support the claim (B5: complete ∧
    // stable). Intentional deviation from B5: there is deliberately no
    // working ∧ ¬interrupted requirement here — a turn already done or
    // interrupted with thirty minutes of no activity and no reply landing is
    // exactly the stall the user needs to know about, and the copy honestly
    // says it cannot tell running from stopped. Adding the condition would
    // turn this case into a permanent silence.
    if (!latest.complete || !latest.stable) return false;
    if (latest.currentTurn?.matchedId !== d.id) return false;
    const activity = this.statusActivity.get(key);
    return (
      !!activity &&
      // Cursor equality only binds the recorded activity to this turn's
      // position — cursors are content hashes that stay equal across reads
      // which merely reword stored questions. The staleness claim itself
      // lives in changedAt, the time the cursor last moved.
      activity.cursor === latest.currentTurn.cursor &&
      now - activity.changedAt >= STATUS_NOTICE_LIMITS.staleMs &&
      this.nativeAlertChatType(s, d) === "p2p"
    );
  }
  // Full row validity: persisted shape, same boot, anchored to the session
  // still proven, unexpired, and its kind's production conditions still true.
  #statusNoticeHolds(s, root, p, row, anchor, now) {
    const notice = row.statusNotice;
    // Structural truth: a held row carries exactly the eight keys the
    // enqueue wrote — no extra bookkeeping may ride along and none may be
    // missing — and the state-derived fields (deliveryId, boot, anchor) are
    // rebuilt here rather than trusted from the row. The observed fields are
    // echoed and value-checked below; this subsumes the looser
    // sameSessionAnchor comparison, which tolerated extra anchor keys.
    if (
      !notice ||
      !isDeepStrictEqual(notice, {
        kind: notice.kind,
        deliveryId: row.replyTo,
        sessionAnchor: clean(anchor),
        observedAt: notice.observedAt,
        boot: this.statusBoot,
        activityCursor: notice.activityCursor,
        turn: notice.turn,
        source: notice.source,
      }) ||
      !["start", "unknown-start", "unknown-stale"].includes(notice.kind) ||
      typeof notice.observedAt !== "number" ||
      !Number.isFinite(notice.observedAt) ||
      !(
        notice.turn === null ||
        (boundedNoticeTurn(notice.turn) &&
          notice.activityCursor === notice.turn.cursor)
      ) ||
      typeof notice.activityCursor !== "string" ||
      notice.activityCursor.length > 128 ||
      (notice.source !== null && notice.source !== "read" && notice.source !== "receipt") ||
      row.direction !== "outbound" ||
      row.purpose !== "progress" ||
      row.ownerId !== root?.ownerId ||
      now > row.expiresAt
    )
      return false;
    const d = s.deliveries.find((x) => x.id === row.replyTo);
    if (!d || d.projectId !== p.id) return false;
    if (row.chatId !== d.source?.chatId) return false;
    if (
      (row.target?.id ?? "owner") !== (d.target?.id ?? "owner") ||
      (row.target && !this.sameTarget(row.target, p))
    )
      return false;
    return this.#statusNoticeKindHolds(s, root, p, d, notice.kind, anchor, now);
  }
  #statusNoticeCurrent(state, p, row) {
    const root = state.projects.find((x) => x.id === p.id);
    return this.#statusNoticeHolds(
      state,
      root,
      p,
      row,
      this.sessionProof(p),
      this.clock(),
    );
  }
  // Fixed support vocabulary for why a status-notice row stopped holding —
  // production users ask "why did I not receive the notice". Only called on
  // rows whose hold already failed; the managed case is labelled by the
  // flush precheck before this runs.
  #statusNoticeCancelReason(s, p, row, anchor, now) {
    const notice = row.statusNotice;
    if (!notice) return "condition";
    if (now > row.expiresAt) return "expired";
    if (notice.boot !== this.statusBoot) return "boot";
    if (!sameSessionAnchor(notice.sessionAnchor, anchor)) return "anchor";
    const d = s.deliveries.find((x) => x.id === row.replyTo);
    if (
      d &&
      d.projectId === p.id &&
      !this.nativeAwaiting(s, p, anchor).some((x) => x.id === d.id)
    )
      return "replied";
    return "condition";
  }
  // Single rule entry for status notices, run inside syncNative's change
  // transaction after the completion loop. Records this read as the latest
  // observation, cancels rows whose conditions no longer hold, and enqueues
  // at most one notice kind per awaiting delivery.
  #syncStatusNotices(s, p, snapshot, now = this.clock()) {
    if (managedLegacyBlocked(this, p.id, undefined)) return;
    if (snapshot.currentTurn === undefined) return;
    const root = s.projects.find((x) => x.id === p.id);
    const key = p.id + ":" + (p.targetId ?? "owner");
    const match = this.#turnStartMatch(s, p, snapshot);
    const turn = snapshot.currentTurn;
    this.statusLatest.set(key, {
      at: now,
      complete: snapshot.complete === true,
      stable: snapshot.stable === true,
      currentTurn: turn
        ? {
            userRowId: turn.userRowId,
            cursor: turn.cursor,
            agentState: turn.agentState,
            interrupted: turn.interrupted === true,
            matchedId: match?.id ?? null,
          }
        : null,
    });
    if (turn && snapshot.stable === true && match) {
      const activity = this.statusActivity.get(key);
      if (!activity || activity.cursor !== turn.cursor)
        this.statusActivity.set(key, { cursor: turn.cursor, changedAt: now });
    }
    for (const row of s.messages) {
      if (
        row.projectId === p.id &&
        row.kind === STATUS_NOTICE_KIND &&
        row.status === "queued" &&
        (row.target?.id ?? "owner") === (p.targetId ?? "owner") &&
        !this.#statusNoticeHolds(
          s,
          root,
          p,
          row,
          snapshot.sessionAnchor,
          now,
        )
      ) {
        row.status = "cancelled";
        if (row.statusNotice)
          row.statusNotice.cancelReason = this.#statusNoticeCancelReason(
            s,
            p,
            row,
            snapshot.sessionAnchor,
            now,
          );
      }
    }
    const anchor = snapshot.sessionAnchor;
    for (const d of this.nativeAwaiting(s, p, anchor)) {
      const kind = Number.isFinite(d.turnStartedObservedAt)
        ? "unknown-stale"
        : "unknown-start";
      const start =
        Number.isFinite(d.turnStartedObservedAt) &&
        this.#statusNoticeKindHolds(s, root, p, d, "start", anchor, now)
          ? "start"
          : null;
      if (start) {
        this.#enqueueStatusNotice(s, root, p, d, "start", anchor, now);
        continue;
      }
      if (this.#statusNoticeKindHolds(s, root, p, d, kind, anchor, now))
        this.#enqueueStatusNotice(s, root, p, d, kind, anchor, now);
    }
  }
  #enqueueStatusNotice(s, root, p, d, kind, anchor, now) {
    const existing = s.messages.filter(
      (m) =>
        m.kind === STATUS_NOTICE_KIND &&
        m.statusNotice?.deliveryId === d.id &&
        m.statusNotice?.kind === kind,
    );
    // Deterministic sequence across restarts: re-creation is allowed only
    // when every earlier row of this kind was cancelled.
    if (existing.some((m) => m.status !== "cancelled")) return;
    if (
      kind === "start" &&
      s.messages.some(
        (m) =>
          m.kind === STATUS_NOTICE_KIND &&
          m.statusNotice?.kind === "start" &&
          m.status !== "cancelled" &&
          m.projectId === p.id &&
          (m.target?.id ?? "owner") === (p.targetId ?? "owner") &&
          m.chatId === d.source.chatId &&
          now - m.createdAt < STATUS_NOTICE_LIMITS.startMergeMs,
      )
    )
      return;
    // Connection-flap containment: a new row of this delivery and kind waits
    // at least rowMinIntervalMs after the previous row of any status, so
    // disconnect-cancel / reconnect-re-create cycles cannot grow without
    // bound. The interval only gates this cancel → re-create loop; the
    // non-cancelled check above is what permanently prevents duplicates of a
    // delivered row. For the start kind re-creation is additionally bounded
    // by the age window below, so rowMinIntervalMs must stay below
    // startMaxAgeMs − startStableMs (pinned in the suite); the longer
    // unknownTtlMs keeps the unknown kinds re-creatable after arbitrarily
    // long quiet periods.
    const previous = existing.reduce(
      (a, m) => (a === null || m.createdAt > a.createdAt ? m : a),
      null,
    );
    if (
      previous &&
      now - previous.createdAt < STATUS_NOTICE_LIMITS.rowMinIntervalMs
    )
      return;
    const key = p.id + ":" + (p.targetId ?? "owner");
    const latest = this.statusLatest.get(key);
    const turn =
      latest?.currentTurn && latest.currentTurn.matchedId === d.id
        ? { userRowId: latest.currentTurn.userRowId, cursor: latest.currentTurn.cursor }
        : null;
    const activity = this.statusActivity.get(key);
    const text = statusNoticeText(kind, {
      observedAt: now,
      timezone: s.settings?.timezone,
      minutes: Math.floor(
        (now - (activity?.changedAt ?? now)) / 60000,
      ),
    });
    if (text.length > STATUS_NOTICE_LIMITS.maxTextLength) return;
    s.messages.push({
      id: `status-${kind}-${d.id}-${existing.length + 1}`,
      projectId: p.id,
      direction: "outbound",
      kind: STATUS_NOTICE_KIND,
      purpose: "progress",
      replyTo: d.id,
      chatId: d.source.chatId,
      ownerId: root.ownerId,
      target: this.pinTarget(root, d.target),
      ownerChat: d.source.chatType !== "group",
      statusNotice: {
        kind,
        deliveryId: d.id,
        sessionAnchor: clean(anchor),
        observedAt: now,
        boot: this.statusBoot,
        activityCursor: activity?.cursor ?? "",
        turn,
        source:
          kind === "start" && d.turnStartSource === "receipt"
            ? "receipt"
            : kind === "start"
              ? "read"
              : null,
      },
      text,
      status: "queued",
      urgency:
        kind === "unknown-start" ? "urgent" : "normal",
      createdAt: now,
      expiresAt:
        now +
        (kind === "start"
          ? STATUS_NOTICE_LIMITS.startTtlMs
          : STATUS_NOTICE_LIMITS.unknownTtlMs),
    });
  }
  queueNativeAlert(state, p, origin, anchor, occurrenceId, category) {
    if (category === "provider_error")
      origin.nativeFailureEvidence = {
        occurrenceId,
        sessionAnchor: clean(anchor),
      };
    const eventId = `${p.id}:native-alert:${p.targetId ?? "owner"}:${occurrenceId}`;
    if (state.events.some((event) => event.id === eventId)) return;
    state.events.push({
      id: eventId,
      projectId: p.id,
      deliveryId: origin.id,
      category,
      createdAt: this.clock(),
    });
    if (
      state.messages.some(
        (m) =>
          m.projectId === p.id &&
          m.replyTo === origin.id &&
          m.nativeAlert?.category === category,
      )
    )
      return;
    state.messages.push({
      id: randomUUID(),
      projectId: p.id,
      direction: "outbound",
      kind: "native-alert",
      purpose: "reply",
      replyTo: origin.id,
      chatId: origin.source.chatId,
      ownerId: state.projects.find((item) => item.id === p.id).ownerId,
      target: clean(origin.target),
      nativeAlert: { occurrenceId, category, sessionAnchor: clean(anchor) },
      text:
        `【${String(origin.target.label ?? "原会话").replace(/[\r\n]/g, " ")}】\n` +
        (category === "provider_error"
          ? "原任务所在会话出现提供方错误，尚未确认完成。请在 Orca 检查原会话并手动继续；不会自动重发原问题。【阻塞】"
          : "暂时无法读取原会话的运行状态，尚未确认原任务完成。请在 Orca 检查原会话；不会自动重发原问题。【阻塞】"),
      status: "queued",
      urgency: "normal",
      createdAt: this.clock(),
    });
  }
  nativeAlertCurrent(state, root, message) {
    const target =
      message.target?.id === "owner"
        ? this.pinTarget(root)
        : root.targets?.find((item) => item.id === message.target?.id);
    if (
      !target ||
      !this.sameTarget(target, message.target) ||
      message.ownerId !== root.ownerId
    )
      return false;
    const p = this.targetProject(root, target);
    return (
      sameSessionAnchor(
        this.sessionProof(p),
        message.nativeAlert.sessionAnchor,
      ) &&
      this.nativeAwaiting(state, p, message.nativeAlert.sessionAnchor).some(
        (d) => d.id === message.replyTo,
      )
    );
  }
  async nativeUnavailable(p, sequence) {
    if (this.closed) return;
    await this.serial(async () => {
      const current = this.currentNative(p);
      if (
        !current ||
        this.nativeBinding(current) !== this.nativeBinding(p) ||
        this.nativeReads.get(p.id + ":" + (p.targetId ?? "owner")) !== sequence
      )
        return;
      await this.change((s) => {
        Object.assign(
          s.projects.find((x) => x.id === p.id),
          {
            nativeStatus: "unavailable",
            nativeError: "无法读取原生会话；保留现有问题，稍后重试。",
          },
        );
        const anchor = this.sessionProof(current);
        const origin = this.nativeAwaiting(s, current, anchor).at(-1);
        if (origin)
          this.queueNativeAlert(
            s,
            current,
            origin,
            anchor,
            `monitor:${origin.id}`,
            "monitoring_unavailable",
          );
      });
      await this.flushMessagesNow();
    });
  }
  async syncNative() {
    if (!this.native || this.closed) return;
    await Promise.all(
      this.store
        .snapshot()
        .projects.filter((p) => p.status === "active")
        .flatMap((p) => [
          p,
          ...(p.targets ?? [])
            .filter((t) => t.terminalHandle !== p.terminalHandle)
            .map((t) => this.targetProject(p, t)),
        ])
        .map(async (p) => {
          if (!p.targetId && p.ownerTerminalHandoff?.phase === "prepared")
            return;
          const sequence =
            (this.nativeReads.get(p.id + ":" + (p.targetId ?? "owner")) ?? 0) +
            1;
          this.nativeReads.set(p.id + ":" + (p.targetId ?? "owner"), sequence);
          let snapshot;
          try {
            snapshot = await this.readNative(p);
          } catch {
            if (await this.recoverNativeBinding(p)) return;
            await this.nativeUnavailable(p, sequence);
            return;
          }
          if (this.closed) return;
          await this.serial(async () => {
            const current = this.currentNative(p);
            if (
              !p.targetId &&
              current?.ownerTerminalHandoff?.phase === "prepared"
            )
              return;
            if (
              !current ||
              current.status !== "active" ||
              this.nativeBinding(current) !== this.nativeBinding(p) ||
              this.nativeReads.get(p.id + ":" + (p.targetId ?? "owner")) !==
                sequence
            )
              return;
            const changed = [];
            await this.change((s) => {
              if (
                sameSessionAnchor(
                  snapshot.sessionAnchor,
                  snapshot.sessionAnchor,
                ) &&
                ["worktreeId", "workspacePath", "harness"].every(
                  (key) => snapshot.sessionAnchor[key] === p[key],
                )
              ) {
                const root = s.projects.find((x) => x.id === p.id);
                const key = p.targetId ?? "owner";
                const fence = root.nativeResetFences?.[key];
                if (
                  !fence ||
                  (fence.previousAnchor &&
                    !sameSessionAnchor(
                      fence.previousAnchor,
                      snapshot.sessionAnchor,
                    ))
                ) {
                  root.nativeSessions ??= {};
                  root.nativeSessions[key] = {
                    anchor: clean(snapshot.sessionAnchor),
                    terminalHandle: p.terminalHandle,
                  };
                  if (root.nativeResetFences)
                    delete root.nativeResetFences[key];
                }
              } else {
                const root = s.projects.find((x) => x.id === p.id);
                if (root.nativeSessions)
                  delete root.nativeSessions[p.targetId ?? "owner"];
              }
              Object.assign(
                s.projects.find((x) => x.id === p.id),
                {
                  nativeStatus: "connected",
                  nativeError: null,
                  nativeIdentity: snapshot.identity,
                },
              );
              // Read-side start evidence: a stable, complete snapshot whose
              // current turn belongs to exactly one awaiting delivery and whose
              // agent is observably working. tailRows alone is never evidence.
              // A receipt keeps its earlier timestamp; the read confirmation
              // upgrades the source and an input_accepted status.
              const started = this.#turnStartMatch(s, p, snapshot);
              if (
                started &&
                snapshot.stable &&
                snapshot.currentTurn.agentState === "working" &&
                !snapshot.currentTurn.interrupted
              ) {
                if (!Number.isFinite(started.turnStartedObservedAt)) {
                  Object.assign(started, {
                    turnStartedObservedAt: this.clock(),
                    turnStartSource: "read",
                  });
                  if (started.status === "input_accepted")
                    started.status = "turn_started";
                } else if (started.turnStartSource === "receipt") {
                  started.turnStartSource = "read";
                }
              }
              for (const d of s.decisions.filter(
                (d) =>
                  d.projectId === p.id &&
                  d.native &&
                  (d.native.targetId ?? null) === (p.targetId ?? null) &&
                  d.status === "pending",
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
                    targetId: p.targetId ?? null,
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
                  target: this.pinTarget(
                    this.project(p.id),
                    p.targetId
                      ? this.project(p.id).targets.find(
                          (t) => t.id === p.targetId,
                        )
                      : null,
                  ),
                  purpose: "decision",
                  decisionId: d.id,
                  text: d.title,
                  status: "queued",
                  urgency: "normal",
                  createdAt: this.clock(),
                });
              }
              const canonical = (text) => text.replace(/\r\n/g, "\n").trim();
              for (const failure of snapshot.failures ?? []) {
                if (
                  typeof failure.userId !== "string" ||
                  !failure.userId.trim() ||
                  !Number.isFinite(failure.userTimestamp) ||
                  !Number.isFinite(failure.timestamp) ||
                  failure.timestamp < failure.userTimestamp
                )
                  continue;
                const candidates = this.nativeAwaiting(
                  s,
                  p,
                  snapshot.sessionAnchor,
                ).filter(
                  (d) =>
                    typeof d.text === "string" &&
                    canonical(d.text) === canonical(failure.userText) &&
                    failure.userTimestamp >= d.startedAt &&
                    failure.userTimestamp <= d.updatedAt + 2000,
                );
                if (candidates.length === 1)
                  this.queueNativeAlert(
                    s,
                    p,
                    candidates[0],
                    snapshot.sessionAnchor,
                    failure.id,
                    "provider_error",
                  );
              }
              for (const completion of snapshot.completions) {
                const eventId = `${p.id}:native-completion:${snapshot.identity}:${completion.id}`;
                if (s.events.some((e) => e.id === eventId)) continue;
                const candidates = s.deliveries.filter(
                  (d) =>
                    d.projectId === p.id &&
                    (d.target?.id ?? "owner") === (p.targetId ?? "owner") &&
                    (!d.target || this.sameTarget(d.target, p)) &&
                    [
                      "message",
                      "decision",
                      "bootstrap",
                      "native-answer",
                    ].includes(d.kind) &&
                    ["input_accepted", "turn_started"].includes(d.status) &&
                    typeof d.text === "string" &&
                    canonical(d.text) === canonical(completion.userText) &&
                    (!Number.isFinite(completion.timestamp) ||
                      completion.timestamp >=
                        (d.startedAt ?? d.createdAt ?? 0)) &&
                    ((p.harness !== "pi" && !completion.historical) ||
                      (typeof completion.userId === "string" &&
                        completion.userId.trim().length > 0 &&
                        Number.isFinite(completion.userTimestamp) &&
                        Number.isFinite(completion.timestamp) &&
                        completion.timestamp >= completion.userTimestamp)) &&
                    (!Number.isFinite(completion.userTimestamp) ||
                      (Number.isFinite(d.startedAt) &&
                        Number.isFinite(d.updatedAt) &&
                        completion.userTimestamp >= d.startedAt &&
                        // Terminal acceptance can precede the provider's async
                        // journal append. Keep a small bounded grace, retaining
                        // exact target/text and unique-occurrence checks.
                        completion.userTimestamp <= d.updatedAt + 2000)) &&
                    !d.contextReset,
                );
                const origin = candidates.length === 1 ? candidates[0] : null;
                if (!origin) continue;
                // A failed delivery remains failed evidence across reads/restarts.
                // Loss of its raw rollout must not reopen the weaker host path.
                // Only a separately proven Codex turn may supersede this evidence.
                if (
                  p.harness === "codex" &&
                  !completion.historical &&
                  sameSessionAnchor(
                    origin.nativeFailureEvidence?.sessionAnchor,
                    origin.sessionAnchor,
                  ) &&
                  (!snapshot.sessionAnchor ||
                    sameSessionAnchor(
                      origin.nativeFailureEvidence.sessionAnchor,
                      snapshot.sessionAnchor,
                    ))
                )
                  continue;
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
                      ![
                        "decision",
                        "image",
                        "file",
                        "native-alert",
                        "status-notice",
                      ].includes(m.kind) &&
                      ["queued", "sending", "sent", "uncertain"].includes(
                        m.status,
                      ) &&
                      m.text?.trim(),
                  )
                )
                  continue;
                const message = {
                  id: randomUUID(),
                  projectId: p.id,
                  direction: "outbound",
                  kind: "message",
                  purpose: "reply",
                  replyTo: origin.id,
                  target: this.pinTarget(this.project(p.id), origin.target),
                  ...(origin.source?.chatId
                    ? { chatId: origin.source.chatId }
                    : {}),
                  text:
                    (p.targetLabel
                      ? `【${p.targetLabel}】\n`
                      : p.defaultTarget && p.defaultTarget !== "owner"
                        ? "【核心负责人】\n"
                        : "") + completion.text,
                  status: "queued",
                  urgency: "normal",
                  createdAt: this.clock(),
                  nativeCompletion: completion.id,
                };
                if (
                  this.project(p.id).reportFormat === "document" &&
                  isReportMarkdown(completion.text)
                ) {
                  const heading = /^ {0,3}#{1,6}[ \t]+(.+)$/m.exec(
                    completion.text,
                  )?.[1];
                  this.enqueueDocument(s, message, {
                    title: (heading ?? `${p.name}报告`).slice(0, 800),
                    markdown: completion.text,
                    ownerId: this.project(p.id).ownerId,
                  });
                } else s.messages.push(message);
              }
            this.#syncStatusNotices(s, p, snapshot);
            });
            for (const d of changed) await this.refreshDecision(d);
            await this.flushMessagesNow();
          });
        }),
    );
    // Trigger B (spec §3.1): observe owner-bound projects after each native
    // sync, outside the serial lane, merged per project.
    if (!this.closed) await this.#bindingFollowSweep();
  }
  async nativeCard(id, event, recorded, { check } = {}) {
    if (!recorded.native?.targetId && this.project(id).ownerTerminalHandoff)
      return { status: "unavailable" };
    check?.();
    const base = this.project(id);
    if (!this.cardAuthorized(base, event, recorded))
      return { status: "unauthorized" };
    const target = recorded.native.targetId
      ? base.targets?.find((t) => t.id === recorded.native.targetId)
      : null;
    if (recorded.native.targetId && !target) return { status: "superseded" };
    const p = this.targetProject(base, target);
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
      check?.();
      const current = this.currentNative(p);
      if (
        !current ||
        current.status !== "active" ||
        this.nativeBinding(current) !== this.nativeBinding(p) ||
        (!p.targetId && current.ownerTerminalHandoff) ||
        recorded.native.binding !== this.nativeBinding(current)
      )
        return { status: "superseded" };
      // Read after acquiring the submission fence: an earlier queue item may
      // have held us long enough for the desktop to answer or replace the call.
      let snapshot;
      try {
        snapshot = await this.readNative(current, { check });
      } catch {
        check?.();
        if (!this.closed)
          await this.#changeWhileCurrent(check, (s) => {
            Object.assign(s.projects.find((x) => x.id === id), {
              nativeStatus: "unavailable",
              nativeError: "无法读取原生会话；保留现有问题，稍后重试。",
            });
          });
        return { status: "unavailable" };
      }
      check?.();
      if (this.closed) return { status: "ignored" };
      if (!snapshot.complete) return { status: "unavailable" };
      const d = this.store
        .snapshot()
        .decisions.find((d) => d.id === recorded.id && d.projectId === id);
      if (
        !this.cardAuthorized(this.project(id), event, d) ||
        event.value.version !== d.version
      )
        return { status: "unauthorized" };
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
          await this.#changeWhileCurrent(check, (s) => {
            s.decisions.find((x) => x.id === d.id).status = "superseded";
          });
          await this.refreshDecision({ ...d, status: "superseded" }, { check });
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
        target: this.pinTarget(base, target),
        text,
        status: "sending",
        startedAt: this.clock(),
        source: clean({
          ...event,
          chatType: d.chatType ?? (d.chatId ? "group" : "p2p"),
        }),
        createdAt: this.clock(),
      };
      delivery.text = this.deliveryPrompt(delivery);
      const accepted = await this.#changeWhileCurrent(check, (s) => {
        const project = s.projects.find((p) => p.id === id);
        const decision = s.decisions.find(
          (x) => x.id === d.id && x.projectId === id,
        );
        if (
          !this.cardAuthorized(project, event, decision) ||
          event.value.version !== decision.version
        )
          return { status: "unauthorized" };
        if (project.status !== "active") return { status: "inactive" };
        if (decision.expiresAt <= this.clock()) return { status: "expired" };
        if (decision.status !== "pending")
          return {
            status:
              decision.status === "superseded" ? "superseded" : "duplicate",
          };
        Object.assign(decision, {
          status: "resolved",
          answers,
          resolvedAt: this.clock(),
          resolvedBy: event.actorId,
        });
        s.events.push({ id: eventId, projectId: id, createdAt: this.clock() });
        s.deliveries.push(delivery);
        s.messages.push({
          id: randomUUID(),
          projectId: id,
          direction: "inbound",
          kind: "decision",
          target: this.pinTarget(base, target),
          text,
          status: "received",
          source: clean(event),
          createdAt: this.clock(),
        });
        return { status: "applied" };
      });
      if (accepted.status !== "applied") return accepted;
      check?.();
      let result;
      try {
        result = await trackLegacyRuntimeIO(this, id, delivery.source, () => {
          assertLegacyRuntime(this, id, delivery.source);
          const orca = this.orca,
            send = orca.send;
          check?.();
          return runtimeApply(send, orca, [current, delivery.text]);
        });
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
      await this.refreshDecision({ ...d, status: "resolved", answers }, { check });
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
          !d.contextReset &&
          ["message", "decision", "bootstrap", "native-answer"].includes(
            d.kind,
          ) &&
          ["input_accepted", "turn_started"].includes(d.status),
      );
    if (!origin)
      throw new Error("replyTo 必须是本项目已交付的消息、决策或初始化 ID。");
    return origin;
  }
  async refreshDecision(d, { check } = {}) {
    if (!d.messageId) return;
    check?.();
    try {
      const connection = this.connections.get(d.projectId);
      if (!connection) return;
      const update = connection.updateCard;
      const data = {
        messageId: d.messageId,
        card: decisionCard(d, this.project(d.projectId)),
      };
      check?.();
      await runtimeApply(update, connection, [data]);
    } catch {
      check?.();
      await this.markError(
        d.projectId,
        "决策已保存，但卡片外观更新失败；旧按钮不会重复执行。",
        {
          guard: check && (() => {
            try {
              check();
              return true;
            } catch {
              return false;
            }
          }),
        },
      );
    }
  }
  #recordReportFault(state, wake) {
    if (
      !scheduledReport(wake) ||
      wake.reportFault ||
      !["uncertain", "blocked"].includes(wake.status)
    )
      return;
    const fault = {
      wakeId: wake.id,
      dueAt: wake.reportDueAt,
      ownerId: wake.reportOwnerId,
      bindingRevision: wake.reportBindingRevision,
      target: wake.target,
      appId: wake.reportAppId ?? null,
      brand: wake.reportBrand ?? null,
    };
    if (!validReportFault(fault)) return;
    wake.reportFault = fault;
    const project = state.projects.find((p) => p.id === wake.projectId);
    // Older wakes did not capture app/brand. Preserve and display the fault,
    // without inferring permission to notify from the replacement connection.
    if (fault.appId === null || !reportFaultMatchesProject(project, fault))
      return;
    const id = reportFaultNoticeId(wake.projectId, wake.id);
    if (state.messages.some((message) => message.id === id)) return;
    state.messages.push({
      id,
      projectId: wake.projectId,
      kind: "report-fault-notice",
      direction: "outbound",
      purpose: "progress",
      urgency: "normal",
      status: "queued",
      reportFaultWakeId: wake.id,
      ownerId: fault.ownerId,
      target: fault.target,
      text:
        wake.status === "uncertain"
          ? "定期汇报已暂停：上次唤醒结果不明。请在 Cingcing 项目面板核对原唤醒并确认处理；系统不会重发原唤醒。"
          : "定期汇报已暂停：上次唤醒受阻。请在 Cingcing 项目面板核对原会话并确认处理；系统不会重发原唤醒。",
      createdAt: this.clock(),
    });
  }

  acknowledgeDelivery(input) {
    const unavailable = () =>
      new Error("没有与原项目和会话绑定匹配的待核对投递。");
    const report = pilotShape(input, ["id", "projectId", "reportFault"]);
    if (!report && !pilotShape(input, ["id"]))
      return Promise.reject(unavailable());
    if (
      typeof input.id !== "string" ||
      input.id.length > 512 ||
      (report &&
        (typeof input.projectId !== "string" ||
          input.projectId.length > 512 ||
          !validReportFault(input.reportFault)))
    )
      return Promise.reject(unavailable());
    const { id, projectId, reportFault } = clean(input);
    return this.serial(() =>
      this.change((state) => {
        const item = state.deliveries.find((delivery) => delivery.id === id);
        if (!item || !["uncertain", "blocked"].includes(item.status))
          throw unavailable();
        if (!report && !scheduledReport(item)) {
          item.status = "acknowledged";
          return { ok: true };
        }
        const project = state.projects.find((p) => p.id === projectId);
        if (
          !report ||
          item.projectId !== projectId ||
          !scheduledReport(item) ||
          reportFaultAcknowledged(item) ||
          !isDeepStrictEqual(item.reportFault, reportFault) ||
          !reportFaultMatchesProject(project, reportFault) ||
          state.deliveries.find(
            (delivery) =>
              delivery.projectId === projectId &&
              delivery.reportFault &&
              !reportFaultAcknowledged(delivery),
          ) !== item ||
          managedLegacyBlocked(this, projectId, undefined)
        )
          throw unavailable();
        item.reportFaultAcknowledgedAt = this.clock();
        return { ok: true };
      }),
    );
  }

  #reportFaultNoticeAuthorized(state, message) {
    const project = state.projects.find((p) => p.id === message.projectId);
    const wake = state.deliveries.find(
      (d) =>
        d.projectId === message.projectId && d.id === message.reportFaultWakeId,
    );
    const fault = wake?.reportFault;
    return Boolean(
      fault?.appId &&
        message.kind === "report-fault-notice" &&
        message.direction === "outbound" &&
        message.purpose === "progress" &&
        message.urgency === "normal" &&
        !reportFaultAcknowledged(wake) &&
        message.id === reportFaultNoticeId(wake.projectId, wake.id) &&
        message.ownerId === fault.ownerId &&
        message.chatId === undefined &&
        isDeepStrictEqual(message.target, fault.target) &&
        reportFaultMatchesProject(project, fault) &&
        !managedLegacyBlocked(this, project.id, undefined),
    );
  }

  #reportFaultNoticeCurrent(state, message, connection) {
    const observation = this.#ingressObservations.get(connection);
    return (
      this.#reportFaultNoticeAuthorized(state, message) &&
      this.connections.get(message.projectId) === connection &&
      runtimeIntentCurrent(this, observation?.intent)
    );
  }

  #reportWakeupCurrent(project, delivery) {
    return (
      project?.status === "active" &&
      project.nextReportAt === delivery.reportDueAt &&
      (project.bindingRevision ?? 0) === delivery.reportBindingRevision &&
      project.ownerId === delivery.reportOwnerId &&
      (delivery.reportAppId === undefined ||
        (project.appId === delivery.reportAppId &&
          (project.brand ?? "feishu") === delivery.reportBrand)) &&
      delivery.target?.id === "owner" &&
      this.sameTarget(project, delivery.target)
    );
  }
  async flush({ check } = {}) {
    return this.serial(() => this.flushNow({ check }));
  }
  async flushNow({ signal, projectId, check } = {}) {
    if (this.closed || signal?.aborted) return;
    check?.();
    const queuedDeliveries = this.store
      .snapshot()
      .deliveries.filter(
        (d) =>
          d.status === "queued" && (!projectId || d.projectId === projectId),
      );
    const earlyProjects = new Set(
      queuedDeliveries
        .filter((d) => d.duringInitialization === true)
        .map((d) => d.projectId),
    );
    // A crash can leave an early message ahead of its bootstrap in the Store.
    // Finish the queued bootstrap attempt before draining that project's inbox.
    const prioritized = (d) =>
      d.kind === "bootstrap" && earlyProjects.has(d.projectId);
    const deliveries =
      earlyProjects.size === 0
        ? queuedDeliveries
        : queuedDeliveries
            .filter(prioritized)
            .concat(queuedDeliveries.filter((d) => !prioritized(d)));
    for (const delivery of deliveries) {
      if (this.closed || signal?.aborted) return;
      check?.();
      const p = this.project(delivery.projectId);
      const lease = p.ownerTerminalHandoff
        ? ownerHandoffPermit(this, delivery)
        : undefined;
      if (lease === null) continue;
      if (lease) {
        try {
          await lease.verify();
        } catch {
          continue;
        }
      }
      // Native answers are one-shot submissions validated against the original
      // source, never generic retry work (including records from old versions).
      if (["native-answer", "command"].includes(delivery.kind)) {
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
      if (managedLegacyBlocked(this, p.id, delivery.source)) continue;
      const legacyCheck = () => {
        lease?.check();
        check?.();
        assertLegacyRuntime(this, p.id, delivery.source);
      };
      if (p.status !== "active" || this.unreadyProjects.has(p.id)) continue;
      const report = scheduledReport(delivery);
      if (report) {
        if (!this.#reportWakeupCurrent(p, delivery)) {
          await this.change((s) => {
            const queued = s.deliveries.find((item) => item.id === delivery.id);
            const project = s.projects.find((item) => item.id === p.id);
            if (
              queued?.status === "queued" &&
              !this.#reportWakeupCurrent(project, queued)
            )
              queued.status = "cancelled";
          });
          continue;
        }
        if (
          reportWakeupDeferred(this.store.snapshot(), p, delivery, this.clock())
        )
          continue;
      }
      if (
        this.contextJournal?.supports(p, delivery) &&
        !delivery.contextRecord
      ) {
        try {
          const contextRecord = await trackLegacyRuntimeIO(
            this,
            p.id,
            delivery.source,
            () =>
              this.contextJournal.record(p, delivery, { check: legacyCheck }),
          );
          await this.change((s) => {
            const item = s.deliveries.find((d) => d.id === delivery.id);
            item.contextRecord = contextRecord;
            delete item.contextError;
          });
        } catch (error) {
          check?.();
          let notify = false,
            refusal;
          await this.change((s) => {
            // A known pre-mutation authority refusal changes no draft fields.
            // Propagate outside Store so it is not misclassified as failed I/O.
            try {
              check?.();
            } catch (error) {
              refusal = { error };
              return;
            }
            const item = s.deliveries.find((d) => d.id === delivery.id);
            item.contextError = "会话记录服务尚未确认收件，原任务保持排队。";
            if (error.code === "context_input_invalid") {
              item.status = "blocked";
              item.errorCode = "context_input_invalid";
              item.contextError =
                "消息包含无法无损保存的字符或超过大小限制，请修正后重新发送。";
            }
            if (!item.contextNoticeSent) {
              item.contextNoticeSent = true;
              notify = true;
            }
          });
          if (refusal) throw refusal.error;
          check?.();
          if (notify && delivery.source?.chatId)
            await this.sessionNotice(
              p,
              delivery.source,
              error.code === "context_input_invalid"
                ? "消息包含无法无损保存的字符或超过大小限制，请修正后重新发送。【阻塞】"
                : "消息已收到，会话记录服务暂未确认；原任务保持排队，恢复后按原消息继续，无需重发。【阻塞】",
              { check },
            );
          continue;
        }
      }
      if (managedLegacyBlocked(this, p.id, delivery.source)) continue;
      if (
        delivery.source?.chatType === "group" &&
        !p.allowedChatIds.includes(delivery.source.chatId)
      ) {
        await this.change((s) =>
          Object.assign(
            s.deliveries.find((d) => d.id === delivery.id),
            {
              status: "blocked",
              errorCode: "group_authorization_revoked",
              error: "群授权已撤销，未提交排队任务。",
            },
          ),
        );
        continue;
      }
      if (
        delivery.target?.id === "owner" &&
        !this.sameTarget(p, delivery.target)
      ) {
        await this.change((s) =>
          Object.assign(
            s.deliveries.find((d) => d.id === delivery.id),
            {
              status: "blocked",
              error: "原始负责人会话已变化；未改发新会话。",
            },
          ),
        );
        await this.blockedNotice(p, delivery, { check });
        continue;
      }
      // A scheduler wake without the Era-3 wakeup evidence (reportDueAt with
      // its binding revision) carries no binding proof of its own: if it was
      // queued before the current binding began, it was addressed to the old
      // owner, and sending it here would hand a stale scheduler prompt to the
      // successor. Cancel it the way stale scheduled reports above are
      // cancelled; the project's cadence keeps waking against the new
      // binding. Rows created against the new binding pass untouched.
      if (
        delivery.target === undefined &&
        delivery.kind === "followup" &&
        !Number.isFinite(delivery.reportDueAt) &&
        Number.isFinite(p.bindingChangedAt) &&
        delivery.createdAt < p.bindingChangedAt
      ) {
        await this.change((s) => {
          const queued = s.deliveries.find((item) => item.id === delivery.id);
          if (queued?.status === "queued") queued.status = "cancelled";
        });
        continue;
      }
      const proof = this.sessionProof(this.targetProject(p, delivery.target));
      if (
        delivery.sessionAnchor &&
        !sameSessionAnchor(delivery.sessionAnchor, proof)
      ) {
        await this.change((s) => {
          const wake = s.deliveries.find((d) => d.id === delivery.id);
          Object.assign(wake, {
            status: "blocked",
            errorCode: "provider_session_changed",
            error: "无法确认仍是原 provider 会话，未提交原任务。",
          });
          if (report) this.#recordReportFault(s, wake);
        });
        await this.blockedNotice(p, delivery, { check });
        continue;
      }
      const claimed = await this.#changeWhileCurrent(legacyCheck, (s) => {
        const queued = s.deliveries.find((d) => d.id === delivery.id);
        if (report) {
          const project = s.projects.find((item) => item.id === p.id);
          if (
            queued?.status !== "queued" ||
            !this.#reportWakeupCurrent(project, queued) ||
            reportWakeupDeferred(s, project, queued, this.clock())
          )
            return false;
        }
        Object.assign(
          queued,
          { status: "sending", startedAt: this.clock() },
          ...(proof ? [{ sessionAnchor: clean(proof) }] : []),
        );
        return true;
      });
      if (!claimed) continue;
      if (signal?.aborted) {
        await this.change((s) => {
          s.deliveries.find((d) => d.id === delivery.id).status = "cancelled";
        });
        return;
      }
      if (this.closed) return;
      check?.();
      let result;
      try {
        result = await trackLegacyRuntimeIO(this, p.id, delivery.source, () => {
          legacyCheck();
          if (report) {
            const current = this.project(p.id);
            if (!this.#reportWakeupCurrent(current, delivery))
              return Promise.resolve({ status: "cancelled" });
            if (
              reportWakeupDeferred(
                this.store.snapshot(),
                current,
                delivery,
                this.clock(),
              )
            )
              return Promise.resolve({ status: "queued" });
          }
          return this.orca.send(
            this.targetProject(p, delivery.target),
            delivery.text,
            ...(lease
              ? [
                  {
                    check: () => {
                      legacyCheck();
                      const row = this.store
                        .snapshot()
                        .deliveries.find(
                          (d) => d.projectId === p.id && d.id === delivery.id,
                        );
                      if (
                        !row ||
                        row.status !== "sending" ||
                        row.ownerTerminalWriterEpoch !== lease.epoch ||
                        !this.sameTarget(row.target, p) ||
                        !sameSessionAnchor(
                          row.sessionAnchor,
                          delivery.sessionAnchor,
                        ) ||
                        row.text !== delivery.text ||
                        !isDeepStrictEqual(row.source, delivery.source)
                      )
                        throw new Error("负责人投递已变化。");
                      lease.check();
                    },
                    ptyId: lease.ptyId,
                    incarnationId: lease.incarnationId,
                  },
                ]
              : []),
          );
        });
      } catch {
        result = { status: "uncertain", error: "无法确认消息是否提交。" };
      }
      await this.change((s) => {
        Object.assign(
          s.deliveries.find((d) => d.id === delivery.id),
          clean(result),
          { updatedAt: this.clock() },
        );
        // A turn_started receipt is direct start evidence from this boot.
        const receipted = s.deliveries.find((d) => d.id === delivery.id);
        if (
          result.status === "turn_started" &&
          !Number.isFinite(receipted.turnStartedObservedAt)
        )
          Object.assign(receipted, {
            turnStartedObservedAt: this.clock(),
            turnStartSource: "receipt",
            turnStartBoot: this.statusBoot,
          });
        if (report)
          this.#recordReportFault(
            s,
            s.deliveries.find((d) => d.id === delivery.id),
          );
        if (
          report &&
          ["input_accepted", "turn_started"].includes(result.status)
        ) {
          const project = s.projects.find((item) => item.id === p.id);
          if (this.#reportWakeupCurrent(project, delivery)) {
            const interval =
              project.policy?.reportMs ??
              communicationPolicy(project.profile).reportMs;
            const elapsed = Math.max(0, this.clock() - delivery.reportDueAt);
            // Advance only on the original owner wake receipt, skipping elapsed
            // slots on the same cadence. Feishu delivery is tracked separately.
            project.nextReportAt =
              delivery.reportDueAt +
              (Math.floor(elapsed / interval) + 1) * interval;
          }
        }
        if (delivery.kind === "bootstrap")
          s.projects.find((item) => item.id === p.id).bootstrapStatus = [
            "input_accepted",
            "turn_started",
          ].includes(result.status)
            ? "delivered"
            : "failed";
      });
      if (delivery.kind === "bootstrap")
        await this.#bindingFollowBootstrapSettled(p, delivery, result);
      // Trigger A (spec §3.1): a blocked owner-lane send with the missing
      // table proof marks the project for the next binding-follow sweep.
      if (result.status === "blocked") {
        if (result.errorCode === "terminal_binding_missing")
          this.bindingFollowDirty.add(p.id);
        check?.();
        await this.blockedNotice(p, delivery, { check });
      }
    }
    await this.flushMessagesNow({ signal, projectId, check });
  }
  #savedCardChoice(state, project, delivery) {
    const { source, target } = delivery;
    const value = source?.value;
    if (
      delivery.kind !== "decision" ||
      !value ||
      !source.messageId ||
      !source.eventId ||
      !target?.id
    )
      return false;
    const decision = state.decisions.find(
      (d) =>
        d.projectId === project.id &&
        d.id === value.decisionId &&
        d.version === value.version,
    );
    if (
      !this.cardAuthorized(project, source, decision) ||
      decision.native ||
      decision.kind === "target-picker" ||
      decision.status !== "resolved" ||
      !Number.isFinite(decision.resolvedAt) ||
      decision.resolvedBy !== source.actorId ||
      !decision.choice ||
      decision.choice !== value.choice ||
      source.chatType !== decisionChatType(decision) ||
      !isDeepStrictEqual(decision.target, target)
    )
      return false;
    // The generic callback saves the decision, event and inbound record in
    // one transaction. The inbound record also binds the actual private chat.
    return (
      state.events.some(
        (e) =>
          e.id === `${project.id}:card:${source.eventId}` &&
          e.projectId === project.id &&
          e.createdAt === decision.resolvedAt,
      ) &&
      state.messages.some(
        (m) =>
          m.projectId === project.id &&
          m.direction === "inbound" &&
          m.kind === "decision" &&
          m.status === "received" &&
          m.source &&
          isDeepStrictEqual(m.target, target) &&
          isDeepStrictEqual({ ...m.source, chatType: source.chatType }, source),
      )
    );
  }
  async blockedNotice(p, delivery, { check } = {}) {
    if (!delivery.source?.chatId) return;
    await this.#changeWhileCurrent(check, (s) => {
      const current = s.deliveries.find(
        (d) => d.projectId === p.id && d.id === delivery.id,
      );
      if (current?.status !== "blocked" || current.failureNoticeSent) return;
      const project = s.projects.find((item) => item.id === p.id);
      const savedChoice =
        project &&
        this.#savedCardChoice(s, project, current) &&
        isDeepStrictEqual(current.source, delivery.source) &&
        isDeepStrictEqual(current.target, delivery.target);
      let text =
        "消息未能提交，目标会话或模型当前不可用。请检查该会话配置；没有改发其他会话，也不会自动重试。\n\n【阻塞】";
      if (savedChoice)
        text = "选择已保存。通知原负责人会话时受阻，无需再次点击。\n\n【阻塞】";
      else if (
        current.errorCode === "terminal_binding_missing" &&
        sameSessionAnchor(current.sessionAnchor, current.sessionAnchor)
      )
        text = bindingFollowBlockedNoticeText({
          quota:
            this.clock() - (project?.bindingFollowNoticeAt?.quota ?? -Infinity) <
            BINDING_FOLLOW_LIMITS.noticeIntervalMs,
        });
      current.failureNoticeSent = true;
      s.messages.push({
        id: randomUUID(),
        projectId: p.id,
        direction: "outbound",
        kind: "message",
        purpose: "reply",
        chatId: delivery.source.chatId,
        ownerChat: delivery.source.chatType !== "group",
        text: `【${delivery.target?.label ?? "核心负责人"}】${text}`,
        status: "queued",
        urgency: "normal",
        createdAt: this.clock(),
      });
    });
  }
  confirmedDocumentLink(message, url) {
    if (
      message.purpose !== "reply" ||
      !message.replyTo ||
      typeof message.chatId !== "string" ||
      !message.chatId.trim() ||
      this.project(message.projectId).ownerId !== message.ownerId
    )
      return null;
    const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const token = new RegExp(
      `(?:^|[\\s(<\\["'：])${escaped}(?=$|[\\s)>\\]"'，。！？])`,
      "u",
    );
    let latest = null;
    for (const prior of this.store.snapshot().messages) {
      if (
        prior.projectId !== message.projectId ||
        prior.direction !== "outbound" ||
        prior.kind !== "message" ||
        prior.purpose !== "reply" ||
        prior.status !== "sent" ||
        prior.replyTo !== message.replyTo ||
        prior.chatId !== message.chatId ||
        prior.target?.id !== message.target?.id ||
        !this.sameTarget(prior.target, message.target) ||
        (prior.ownerId !== undefined && prior.ownerId !== message.ownerId) ||
        typeof prior.externalId !== "string" ||
        !prior.externalId.trim() ||
        !Number.isFinite(prior.sentAt) ||
        prior.sentAt < 0 ||
        typeof prior.text !== "string" ||
        !token.test(prior.text)
      )
        continue;
      if (!latest || prior.sentAt >= latest.sentAt) latest = prior;
    }
    return latest;
  }
  flushWorkerFaultNotices(workerScope) {
    return this.serial(() =>
      this.flushMessagesNow({ projectId: workerScope.projectId, workerScope }),
    );
  }
  #workerNoticeCurrent(state, message, connection, scope, now) {
    const project = state.projects.find((p) => p.id === message.projectId);
    const observation = this.#ingressObservations.get(connection);
    return (
      message.workerDispatchId === scope?.dispatchId &&
      workerNoticeAuthorized(state, message) &&
      scope.current(state) &&
      this.connections.get(project.id) === connection &&
      !this.unreadyProjects.has(project.id) &&
      project.connectionStatus === "connected" &&
      !managedLegacyBlocked(this, project.id, undefined) &&
      observation?.appId === project.appId &&
      observation.ownerId === project.ownerId &&
      observation.brand === (project.brand ?? "feishu") &&
      runtimeIntentCurrent(this, observation.intent) &&
      canNotify(state, project, message.urgency, now, message.purpose)
    );
  }
  // 协调通知行的身份核心：认领与发送之间任何漂移（text/urgency/
  // coordinatorNotify/id）都会让深比较失配。
  #coordinatorNotifyCore(m) {
    return (
      m && {
        id: m.id,
        urgency: m.urgency,
        text: m.text,
        coordinatorNotify: m.coordinatorNotify,
      }
    );
  }
  // 发送瞬时现势判定：行仍是本项目的 sending 行、结构真相成立（authorized：
  // kind/purpose/urgency 映射/确定性 id/wireText/无目标字段/项目存在）、owner
  // 未变、未过期、与认领时的核心逐字段一致。
  #coordinatorNotifyCurrent(state, row, claimed) {
    return (
      row?.status === "sending" &&
      coordinatorNotifyAuthorized(state, row) &&
      !coordinatorNotifyExpired(row, this.clock()) &&
      row.ownerId ===
        state.projects.find((p) => p.id === row.projectId)?.ownerId &&
      isDeepStrictEqual(
        this.#coordinatorNotifyCore(row),
        this.#coordinatorNotifyCore(claimed),
      )
    );
  }
  async flushMessagesNow({ signal, projectId, check, workerScope } = {}) {
    for (const message of this.store
      .snapshot()
      .messages.filter(
        (m) =>
          m.direction === "outbound" &&
          m.status === "queued" &&
          (!projectId || m.projectId === projectId) &&
          (!workerScope ||
            (m.kind === "worker-fault-notice" &&
              m.workerDispatchId === workerScope.dispatchId)),
      )) {
      if (this.closed || signal?.aborted) return;
      check?.();
      const workerNotice = message.kind === "worker-fault-notice";
      if (workerNotice) {
        const state = this.store.snapshot();
        if (!workerNoticeAuthorized(state, message)) {
          await this.change((s) => {
            const item = s.messages.find((m) => m.id === message.id);
            if (item?.status === "queued" && !workerNoticeAuthorized(s, item))
              item.status = "cancelled";
          });
          continue;
        }
        if (!workerScope) continue;
      }
      if (
        message.kind === "onboarding-invitation" &&
        !this.onboardingInvitationCurrent(this.store.snapshot(), message)
      ) {
        await this.change((s) => {
          s.messages.find((m) => m.id === message.id).status = "cancelled";
        });
        continue;
      }
      const p = this.project(message.projectId),
        c = this.connections.get(p.id);
      if (
        message.inboundMediaId &&
        !mediaNoticeAuthorized(this.store.snapshot(), message)
      ) {
        await this.change((s) => {
          s.messages.find((m) => m.id === message.id).status = "cancelled";
        });
        continue;
      }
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
        message.kind === "native-alert" &&
        !this.nativeAlertCurrent(this.store.snapshot(), p, message)
      ) {
        await this.change((s) => {
          s.messages.find((m) => m.id === message.id).status = "cancelled";
        });
        continue;
      }
      // Status notices re-verify against the latest observation of this boot
      // before the quiet-hours gate, so expired rows also cancel in silence.
      // A project that moved to managed routing cancels here already, before
      // any claim or HTTP work, instead of falling to uncertain at the send
      // gate.
      if (message.kind === STATUS_NOTICE_KIND) {
        if (managedLegacyBlocked(this, p.id, undefined)) {
          await this.change((s) => {
            const item = s.messages.find((m) => m.id === message.id);
            if (item?.status === "queued") {
              item.status = "cancelled";
              if (item.statusNotice) item.statusNotice.cancelReason = "managed";
            }
          });
          continue;
        }
        if (!this.#statusNoticeCurrent(this.store.snapshot(), p, message)) {
          const snapshot = this.store.snapshot();
          await this.change((s) => {
            const item = s.messages.find((m) => m.id === message.id);
            if (item?.status === "queued") {
              item.status = "cancelled";
              if (item.statusNotice)
                item.statusNotice.cancelReason =
                  this.#statusNoticeCancelReason(
                    snapshot,
                    p,
                    item,
                    this.sessionProof(p),
                    this.clock(),
                  );
            }
          });
          continue;
        }
      }
      const reportNotice = message.kind === "report-fault-notice";
      const startupNotice = message.kind === ownerPilotStartupNoticeKind;
      const cardFeedback = message.kind === "decision-card-feedback";
      const coordinatorNotice = message.kind === "coordinator-notify";
      const mailOutbox =
        message.mailReply || message.mailNotice || message.mailCommand;
      if (
        coordinatorNotice &&
        (!coordinatorNotifyAuthorized(this.store.snapshot(), message) ||
          coordinatorNotifyExpired(message, this.clock()))
      ) {
        // 篡改行与过期行永不发送；过期行标 cancelReason（这同时使行永久
        // 未授权——过期不补发）。
        await this.change((s) => {
          const item = s.messages.find((m) => m.id === message.id);
          if (item?.status !== "queued") return;
          if (coordinatorNotifyExpired(item, this.clock()))
            item.coordinatorNotify = {
              ...item.coordinatorNotify,
              cancelReason: "expired",
            };
          item.status = "cancelled";
        });
        continue;
      }
      if (
        reportNotice &&
        !this.#reportFaultNoticeAuthorized(this.store.snapshot(), message)
      ) {
        await this.change((s) => {
          const item = s.messages.find((m) => m.id === message.id);
          if (
            item?.status === "queued" &&
            !this.#reportFaultNoticeAuthorized(s, item)
          )
            item.status = "cancelled";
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
      const claimed = await this.#changeWhileCurrent(check, (s) => {
        const item = s.messages.find((m) => m.id === message.id);
        if (mailOutbox && item?.status !== "queued") return false;
        const attemptedAt = workerNotice ? this.clock() : undefined;
        if (
          workerNotice &&
          (item?.status !== "queued" ||
            !this.#workerNoticeCurrent(s, item, c, workerScope, attemptedAt))
        )
          return false;
        if (
          reportNotice &&
          (item?.status !== "queued" ||
            !this.#reportFaultNoticeCurrent(s, item, c))
        ) {
          if (item?.status === "queued") item.status = "cancelled";
          return false;
        }
        if (
          startupNotice &&
          (item?.status !== "queued" ||
            !ownerPilotStartupNoticeCurrent(s, item))
        ) {
          if (item?.status === "queued") item.status = "cancelled";
          return false;
        }
        if (
          cardFeedback &&
          (item?.status !== "queued" ||
            !this.#cardFeedbackCurrent(
              s.projects.find((p) => p.id === item.projectId),
              item,
            ))
        ) {
          if (item?.status === "queued") item.status = "cancelled";
          return false;
        }
        if (
          coordinatorNotice &&
          (item?.status !== "queued" ||
            !coordinatorNotifyAuthorized(s, item) ||
            !isDeepStrictEqual(
              this.#coordinatorNotifyCore(item),
              this.#coordinatorNotifyCore(message),
            ) ||
            coordinatorNotifyEgressBlocked(
              s,
              [...(runtimeManaged.get(this)?.fences.values() ?? [])],
              item.projectId,
            ))
        ) {
          if (item?.status === "queued") {
            // fence 命中与过期同形：认领前落确定的 cancelled(fenced)，不进
            // 出口 catch（无 SEND_UNCERTAIN、lastError 不写「发送结果不确
            // 定」），且 cancelReason 使行永久未授权（fence 单调，不补发）。
            if (
              coordinatorNotifyEgressBlocked(
                s,
                [...(runtimeManaged.get(this)?.fences.values() ?? [])],
                item.projectId,
              )
            )
              item.coordinatorNotify = {
                ...item.coordinatorNotify,
                cancelReason: "fenced",
              };
            item.status = "cancelled";
          }
          return false;
        }
        Object.assign(item, {
          status: "sending",
          attemptedAt: attemptedAt ?? this.clock(),
        });
        return true;
      });
      if (!claimed) continue;
      if (signal?.aborted) {
        await this.change((s) => {
          s.messages.find((m) => m.id === message.id).status = "cancelled";
        });
        return;
      }
      if (this.closed) return;
      check?.();
      const replyRow = message.mailReply && p.sessionMail?.find(
        (row) => row.id === message.mailReply.mailId,
      );
      const replySeatVerified = !message.mailReply || Boolean(
        replyRow && await this.#sessionMailSeatVerified(p, replyRow.seatHandle, { check }),
      );
      const replyCandidates = message.mailReply && replySeatVerified
        ? await this.#sessionMailCandidates(p, { check })
        : [];
      const mailCurrent = (state) => {
        if (!this.#sessionMailOutboxCurrent(state, message)) return false;
        const project = state.projects.find((item) => item.id === p.id);
        const outbox = state.messages.find((item) => item.id === message.id);
        if (
          outbox?.status !== "sending" || outbox.text !== message.text ||
          outbox.chatId !== message.chatId ||
          !isDeepStrictEqual(outbox.mailReply, message.mailReply) ||
          !isDeepStrictEqual(outbox.mailNotice, message.mailNotice) ||
          !isDeepStrictEqual(outbox.mailCommand, message.mailCommand)
        ) return false;
        const observation = this.#ingressObservations.get(c);
        if (
          this.closed ||
          this.connections.get(p.id) !== c ||
          !observation || observation.appId !== project.appId ||
          observation.ownerId !== project.ownerId ||
          observation.brand !== (project.brand ?? "feishu") ||
          observation.generation !== project.componentHealth?.transport?.generation
        ) return false;
        if (!message.mailReply) return true;
        const current = project.sessionMail.find((row) => row.id === replyRow?.id);
        return Boolean(
          replySeatVerified && current &&
          current.seatHandle === replyRow.seatHandle &&
          current.seatEpoch === replyRow.seatEpoch &&
          this.#sessionMailRouteCurrent(state, project, current, replyCandidates),
        );
      };
      if (mailOutbox && !mailCurrent(this.store.snapshot())) {
        await this.change((s) => {
          const item = s.messages.find((m) => m.id === message.id);
          if (item?.status !== "sending") return;
          item.status = "cancelled";
          const row = s.projects
            .find((project) => project.id === item.projectId)
            ?.sessionMail?.find((row) => row.id === mailOutbox.mailId);
          if (row?.replyEvidence?.outboxMessageId === item.id)
            staleSessionMail(row);
        });
        continue;
      }
      // The claim above awaited durable storage. Parent state, recipient and URL
      // may have changed meanwhile; no asynchronous boundary follows this guard
      // before the invitation's text transport is invoked.
      if (
        message.kind === "onboarding-invitation" &&
        !this.onboardingInvitationCurrent(this.store.snapshot(), message)
      ) {
        await this.change((s) => {
          s.messages.find((m) => m.id === message.id).status = "cancelled";
        });
        continue;
      }
      let result, reusedLink, diagnostic, sentDiagnostic;
      try {
        if (startupNotice && !ownerPilotStartupNoticeCurrent(this.store.snapshot(), message)) {
          await this.change((s) => {
            const item = s.messages.find((m) => m.id === message.id);
            if (item?.status === "sending") item.status = "cancelled";
          });
          continue;
        }
        if (
          message.inboundMediaId &&
          !mediaNoticeAuthorized(this.store.snapshot(), message)
        ) {
          await this.change((s) => {
            s.messages.find((m) => m.id === message.id).status = "cancelled";
          });
          continue;
        }
        // Recheck the allowlist when draining delayed outbound work.
        if (
          message.chatId &&
          !p.allowedChatIds.includes(message.chatId) &&
          !message.ownerChat &&
          !(
            message.replyTo &&
            (message.kind === "native-alert"
              ? this.nativeAlertChatType(
                  this.store.snapshot(),
                  this.replyOrigin(p.id, message.replyTo),
                ) === "p2p"
              : this.replyOrigin(p.id, message.replyTo).source?.chatType !==
                "group") &&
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
          : { receiveId: message.ownerId ?? p.ownerId };
        if (message.kind === "document") {
          if (message.documentResume)
            this.assertDocumentResumeRoute(p, message);
          const document =
            message.document ??
            (message.documentResume
              ? await c.finishDocument({
                  documentId: message.documentId,
                  ownerId: message.ownerId,
                  format: message.format,
                  startStage: message.documentResume.startStage,
                  ...(message.accessCheckCode === "API_99991672"
                    ? { accessCheckCode: message.accessCheckCode }
                    : {}),
                })
              : await c.publishDocument({
                  title: message.title,
                  markdown: message.markdown,
                  ownerId: message.ownerId,
                }));
          // A crash after creation or an ambiguous chat receipt must never recreate the document.
          await this.change((s) => {
            s.messages.find((m) => m.id === message.id).document =
              clean(document);
          });
          if (this.closed) return;
          reusedLink = this.confirmedDocumentLink(message, document.url);
          result = reusedLink
            ? { messageId: reusedLink.externalId }
            : await c.sendText({
                ...target,
                text: `${message.title}\n${document.url}${document.format === "plain_text" ? "\n（文档以纯文本呈现）" : ""}`,
                uuid: message.id,
              });
        } else if (["image", "file"].includes(message.kind)) {
          const roots =
            typeof this.orca.targets === "function"
              ? await this.orca.targets(p)
              : (p.targets ?? []);
          const a = await readAttachment(
            { ...p, targets: roots },
            message.attachment.path,
            message.kind,
          );
          if (
            createHash("sha256").update(a.data).digest("hex") !==
            message.attachment.sha256
          )
            throw new Error("附件内容已变化，未发送。");
          result = await c[message.kind === "image" ? "sendImage" : "sendFile"](
            { ...target, data: a.data, fileName: a.fileName, uuid: message.id },
          );
        } else if (workerNotice) {
          const sendText = c.sendText;
          const isCurrent = () => {
            const now = this.clock();
            const state = this.store.snapshot();
            const item = state.messages.find((m) => m.id === message.id);
            return (
              !this.closed &&
              !signal?.aborted &&
              item?.status === "sending" &&
              this.#workerNoticeCurrent(state, item, c, workerScope, now)
            );
          };
          diagnostic = createFeishuEgressDiagnostic(message.id, isCurrent);
          if (!isCurrent()) {
            await this.change((s) => {
              const item = s.messages.find((m) => m.id === message.id);
              if (item?.status === "sending") {
                item.status = workerNoticeAuthorized(s, item)
                  ? "queued"
                  : "cancelled";
                delete item.attemptedAt;
              }
            });
            continue;
          }
          result = await diagnostic.run(() =>
            Reflect.apply(sendText, c, [{
              receiveId: message.ownerId,
              text: withStatusTag(workerFaultNoticeText(message.workerDispatchId), { force: "blocked" }),
              uuid: message.id,
            }]),
          );
          if (typeof result?.messageId !== "string" || !result.messageId.trim())
            throw Object.assign(new Error("Missing worker fault notice receipt"), {
              code: "MISSING_RECEIPT",
            });
        } else if (reportNotice) {
          const sendText = c.sendText;
          // Read the injected clock before the last authority checks.
          const now = this.clock();
          const state = this.store.snapshot();
          const claimed = state.messages.find((m) => m.id === message.id);
          if (
            this.closed ||
            signal?.aborted ||
            claimed?.status !== "sending" ||
            !this.#reportFaultNoticeCurrent(state, claimed, c)
          ) {
            await this.change((s) => {
              const item = s.messages.find((m) => m.id === message.id);
              if (item?.status === "sending") item.status = "cancelled";
            });
            continue;
          }
          const project = state.projects.find(
            (p) => p.id === claimed.projectId,
          );
          if (
            this.unreadyProjects.has(project.id) ||
            !canNotify(
              state,
              project,
              claimed.urgency,
              now,
              claimed.purpose,
            )
          ) {
            await this.change((s) => {
              const item = s.messages.find((m) => m.id === message.id);
              if (item?.status === "sending") {
                item.status = "queued";
                delete item.attemptedAt;
              }
            });
            continue;
          }
          // Retain the queue's original ID as the Feishu dedupe key.
          result = await Reflect.apply(sendText, c, [
            {
              receiveId: claimed.ownerId,
              text: withStatusTag(claimed.text, { force: "blocked" }),
              uuid: claimed.id,
            },
          ]);
          if (typeof result?.messageId !== "string" || !result.messageId.trim())
            throw Object.assign(
              new Error("Missing report fault notice receipt"),
              {
                code: "MISSING_RECEIPT",
              },
            );
        } else if (message.kind === "comment")
          result = await c.replyComment({
            ...message.source,
            text: withStatusTag(message.text),
          });
        else if (decision)
          result = await c.sendCard({
            ...target,
            card: decisionCard(decision, p),
            uuid: message.id,
          });
        else {
          const intent = this.#ingressObservations.get(c)?.intent;
          diagnostic = createFeishuEgressDiagnostic(message.id, () => {
            check?.();
            // The clock may reenter Runtime. Sample it before the fresh
            // authorization snapshot and the final connection checks.
            const invitationNow =
              message.kind === "onboarding-invitation"
                ? this.clock()
                : undefined;
            const current = this.store.snapshot();
            const project = current.projects.find((item) => item.id === p.id);
            const row = current.messages.find((item) => item.id === message.id);
            return (
              !this.closed &&
              !signal?.aborted &&
              !this.unreadyProjects.has(p.id) &&
              this.connections.get(p.id) === c &&
              runtimeIntentCurrent(this, intent) &&
              // coordinator-notify 行按种类分流：authority 墓碑 / 本地 fence
              // 命中即封锁（绝不让协调通知进入托管 audience，不看 activations），
              // 且发送瞬时现势成立；其余行保持 managedLegacyBlocked 原判定。
              (coordinatorNotice
                ? !coordinatorNotifyEgressBlocked(
                    current,
                    [...(runtimeManaged.get(this)?.fences.values() ?? [])],
                    p.id,
                  ) && this.#coordinatorNotifyCurrent(current, row, message)
                : !managedLegacyBlocked(this, p.id, undefined)) &&
              project?.status === "active" &&
              project.appId === p.appId &&
              project.brand === p.brand &&
              project.ownerId === p.ownerId &&
              project.bindingRevision === p.bindingRevision &&
              row?.projectId === p.id &&
              row.status === "sending" &&
              row.kind === message.kind &&
              row.ownerId === message.ownerId &&
              row.chatId === message.chatId &&
              (!mailOutbox || mailCurrent(current)) &&
              (!startupNotice || ownerPilotStartupNoticeCurrent(current, row)) &&
              (!cardFeedback || this.#cardFeedbackCurrent(project, row)) &&
              (row.kind !== STATUS_NOTICE_KIND ||
                this.#statusNoticeCurrent(current, project, row)) &&
              (message.kind !== "onboarding-invitation" ||
                (Number.isFinite(invitationNow) &&
                  isDeepStrictEqual(
                    row.onboardingInvitation,
                    message.onboardingInvitation,
                  ) &&
                  this.onboardingInvitationCurrent(
                    current,
                    row,
                    invitationNow,
                  ))) &&
              (!p.allowedChatIds.includes(message.chatId) ||
                project.allowedChatIds.includes(message.chatId))
            );
          });
          const send = () =>
            c.sendText({
              ...target,
              text: withStatusTag(message.text, {
                force: forcedStatusTag(message.kind),
              }),
              uuid: message.id,
            });
          result = await (diagnostic ? diagnostic.run(send) : send());
        }
        sentDiagnostic = diagnostic?.snapshot({
          outcome: "committed",
          result,
        });
        await this.change((s) => {
          const m = s.messages.find((m) => m.id === message.id);
          m.status = "sent";
          m.sentAt = reusedLink?.sentAt ?? this.clock();
          m.externalId = result?.messageId ?? null;
          if (sentDiagnostic) m.egressDiagnostic = sentDiagnostic;
          if (reusedLink) m.linkMessageId = reusedLink.id;
          else {
            const project = s.projects.find((item) => item.id === p.id);
            // 协调通知不是项目 Agent 的对外联系，不算联系时间；
            // 状态通知（标签/启停提示）同样不算联系时间。
            if (
              project &&
              message.kind !== "coordinator-notify" &&
              m.kind !== STATUS_NOTICE_KIND &&
              (!workerNotice || workerNoticeAuthorized(s, m))
            )
              project.lastContactAt = this.clock();
          }
          if (decision) {
            const decided = s.decisions.find((d) => d.id === decision.id);
            decided.messageId = result?.messageId ?? null;
            // R-a, narrowed by fix round 3 (review B1-新): the send receipt
            // names the chat the card landed in (data.chat_id). That receipt
            // is binding-follow evidence ONLY — other decision families keep
            // their historical chatless meaning (a DM decide card relies on
            // the ABSENCE of chatId for its p2p class inference), so the
            // receipt chatId persists solely on binding-follow decisions.
            // First receipt wins; a receipt without chat_id records nothing.
            if (
              decision.kind === "binding-follow" &&
              typeof result?.chatId === "string" &&
              result.chatId &&
              !decided.chatId
            )
              decided.chatId = result.chatId;
          }
          // Session mail: the outbound vote's Feishu receipt is what finally
          // marks the mail answered (the answer reached the original chat —
          // exactly once, by the existing uuid dedupe).
          if (message.mailReply) {
            const mailProject = s.projects.find((item) => item.id === p.id);
            const mailRow = (mailProject?.sessionMail ?? []).find(
              (r) => r.id === message.mailReply.mailId,
            );
            if (mailRow && mailRow.status === "reply-received") {
              mailRow.status = "answered";
              mailRow.answeredAt = this.clock();
              mailRow.answerOutboundMessageId = result?.messageId ?? null;
            }
          }
        });
      } catch (error) {
        // Keep only codes from the sanitized Feishu boundary, never upstream
        // messages/config/headers. An unknown error must not disclose its code.
        const errorCode =
          typeof error?.code === "string" &&
          /^(API_[0-9]{1,10}|TIMEOUT|TRANSPORT_ERROR|MISSING_RECEIPT|INVALID_RESPONSE|CAPABILITY_UNAVAILABLE|INVALID_INPUT)$/.test(
            error.code,
          )
            ? error.code
            : "UNKNOWN";
        const failureRecorded = await this.change((s) => {
          const m = s.messages.find((m) => m.id === message.id);
          if (workerNotice && m.status === "sent") return false;
          // A synchronous post-commit notification can throw after the
          // receipt transaction committed. Its saved diagnostic is definitive.
          const failedDiagnostic = diagnostic?.snapshot(
            sentDiagnostic
              ? { outcome: "failed", result, error }
              : undefined,
          );
          if (failedDiagnostic && m.status !== "sent")
            m.egressDiagnostic = failedDiagnostic;
          Object.assign(
            m,
            {
              status: "uncertain",
              errorCode,
              ...(message.kind === "document"
                ? {
                    stage: [
                      "prepare",
                      "convert",
                      "create",
                      "write",
                      "share",
                      "metadata",
                    ].includes(error?.stage)
                      ? error.stage
                      : "link",
                    ...(typeof error?.documentId === "string" &&
                    /^[a-zA-Z0-9_-]{1,256}$/.test(error.documentId)
                      ? { documentId: error.documentId }
                      : {}),
                    ...(error?.accessCheckCode === "API_99991672"
                      ? { accessCheckCode: error.accessCheckCode }
                      : {}),
                    ...(["rich_text", "plain_text"].includes(error?.format)
                      ? { format: error.format }
                      : {}),
                    ...(typeof error?.creationAttempted === "boolean"
                      ? { creationAttempted: error.creationAttempted }
                      : {}),
                  }
                : {}),
              failedAt: this.clock(),
            },
          );
          return true;
        });
        if (failureRecorded)
          await this.markError(
            p.id,
            "发送结果不确定，请检查飞书；系统不会自动重复发送。",
            {
              stage: "egress",
              code: "SEND_UNCERTAIN",
              ...(workerNotice && {
                guard: (state) =>
                  this.connections.get(p.id) === c &&
                  workerNoticeAuthorized(state, message),
              }),
            },
          );
      }
    }
    if (!projectId && !signal?.aborted && !this.closed)
      await this.#sessionMailSweep({ check });
  }
  // ---------------------------------------------------------------------------
  // Session mail (structured preferred session). Persist-first, one reply
  // vote, no deputy. See src/session-mail.mjs for the pure contracts.
  // ---------------------------------------------------------------------------
  #sessionMailBusy = false;
  async #sessionMailCandidates(project, { check } = {}) {
    let candidates = [];
    try {
      const sessions = await this.orca.sessions();
      const main = await this.orca.authorizedMainWorkspace(project, { strict: true });
      candidates = sessionMailSelectableSessions(
        sessions,
        main?.worktreeId ?? project.worktreeId,
      );
    } catch {
      // A failed inventory read cannot authorize a destination.
    }
    check?.();
    return candidates;
  }
  #sessionMailRouteCurrent(state, project, row, candidates) {
    return (
      sessionMailPreferenceCurrent(project, row) &&
      sessionMailOriginCurrent(state, project, row) &&
      candidates.some(
        (session) =>
          session.orcaSessionId === row.sessionOrcaId &&
          session.worktreeId === row.sessionWorktreeId,
      )
    );
  }
  #sessionMailSeatRecorded(state, row, current = false) {
    if (!row.seatHandle || !Number.isSafeInteger(row.seatEpoch) || row.seatEpoch < 1)
      return false;
    const seats = (state.sessionMailSeats ?? []).filter(
      (seat) => seat.worktreeId === row.projectWorktreeId,
    );
    const matches = (seat) =>
      seat?.handle === row.seatHandle &&
      seat.epoch === row.seatEpoch &&
      seat.workspacePath === row.projectWorkspacePath;
    return current ? matches(seats.at(-1)) : seats.filter(matches).length === 1;
  }
  async #sessionMailSeatVerified(project, handle, { sending = false, check } = {}) {
    let verified = false;
    try {
      const terminals = await this.orca.terminals(project, { strict: true });
      const matches = terminals.filter((terminal) => terminal.handle === handle);
      const terminal = matches[0];
      // Retired seats may still have an addressable Orca inbox.
      verified = matches.length === 0
        ? !sending
        : matches.length === 1 && sessionMailSeatTerminal(terminal, project) &&
          (!sending || (terminal.connected === true && terminal.writable === true));
    } catch {
      // An unavailable inventory cannot verify a seat.
    }
    check?.();
    return verified;
  }
  #sessionMailOutboxCurrent(state, message) {
    const p = state.projects.find((project) => project.id === message.projectId);
    if (message.mailCommand) {
      const { event, appId, brand, worktreeId } = message.mailCommand;
      return (
        incomingAuthorized(p, event) &&
        p.appId === appId && (p.brand ?? "feishu") === brand &&
        p.worktreeId === worktreeId && event.chatId === message.chatId
      );
    }
    const row = p?.sessionMail?.find(
      (row) => row.id === (message.mailReply ?? message.mailNotice).mailId,
    );
    if (!row || row.chatId !== message.chatId || !sessionMailOriginCurrent(state, p, row))
      return false;
    if (message.mailReply) {
      return (
        sessionMailPreferenceCurrent(p, row) &&
        row.status === "reply-received" &&
        this.#sessionMailSeatRecorded(state, row) &&
        row.replyEvidence?.outboxMessageId === message.id &&
        row.replyEvidence.replyMessageId === message.mailReply.replyMessageId &&
        row.replyEvidence.seatHandle === row.seatHandle &&
        row.replyEvidence.seatEpoch === row.seatEpoch &&
        row.replyEvidence.threadId === row.sentMessageId &&
        row.replyEvidence.textHash === createHash("sha256").update(message.text).digest("hex")
      );
    }
    return row[message.mailNotice.outcome] === message.id;
  }
  #sessionMailRevokeSelection(state, project) {
    const replies = new Map();
    for (const row of project.sessionMail ?? []) {
      if (["queued", "sending", "uncertain", "sent", "expired", "reply-received"].includes(row.status)) {
        row.status = "stale";
        row.staleReason = "selection-changed";
        if (row.replyEvidence) row.replyEvidence.revoked = true;
      }
      if (row.status === "stale" && row.replyEvidence?.outboxMessageId)
        replies.set(row.replyEvidence.outboxMessageId, row);
    }
    for (const message of state.messages) {
      if (message.status !== "queued" || message.projectId !== project.id)
        continue;
      const row = replies.get(message.id);
      if (!row) continue;
      message.status = "cancelled";
      row.status = "stale";
      row.replyEvidence.revoked = true;
    }
  }
  async #sessionMailSweep({ check } = {}) {
    if (this.#sessionMailBusy || this.closed) return;
    const snapshot = this.store.snapshot();
    const hasWork = snapshot.projects.some((p) =>
      (p.sessionMail ?? []).some((row) =>
        ["queued", "uncertain", "sent"].includes(row.status),
      ),
    );
    const seats = snapshot.sessionMailSeats ?? [];
    if (!hasWork && !seats.length) return;
    this.#sessionMailBusy = true;
    try {
      for (const p of snapshot.projects) {
        if (this.closed) return;
        check?.();
        if (
          !(p.sessionMail ?? []).some((row) =>
            ["queued", "uncertain", "sent"].includes(row.status),
          )
        )
          continue;
        await this.#sessionMailDrain(p.id, { check });
      }
      await this.#sessionMailPollReplies({ check });
      for (const p of this.store.snapshot().projects) {
        const pending = p.sessionMail?.filter(
          (row) => ["sent", "uncertain", "expired", "reply-received"].includes(row.status) &&
            (row.status !== "expired" ||
              this.clock() <= row.createdAt + SESSION_MAIL_LATE_GRACE_MS),
        );
        if (!pending?.length) continue;
        const candidates = await this.#sessionMailCandidates(p, { check });
        const canKeep = (state, project, row) =>
          this.#sessionMailRouteCurrent(state, project, row, candidates) &&
          this.#sessionMailSeatRecorded(state, row);
        const snapshot = this.store.snapshot();
        const project = snapshot.projects.find((item) => item.id === p.id);
        if (pending.every((row) => canKeep(snapshot, project, row))) continue;
        const ids = new Set(pending.map((row) => row.id));
        await this.change((s) => {
          check?.();
          const project = s.projects.find((item) => item.id === p.id);
          for (const row of project?.sessionMail ?? []) {
            if (!ids.has(row.id) ||
                !["sent", "uncertain", "expired", "reply-received"].includes(row.status) ||
                canKeep(s, project, row))
              continue;
            staleSessionMail(row);
            const outbox = s.messages.find(
              (item) => item.id === row.replyEvidence?.outboxMessageId,
            );
            if (outbox?.status === "queued") outbox.status = "cancelled";
          }
        });
      }
    } finally {
      this.#sessionMailBusy = false;
    }
  }
  // Keep older generations as evidence for their outstanding replies.
  async #sessionMailSeat(p, { check } = {}) {
    const current = this.store.snapshot().sessionMailSeats ?? [];
    const seat = current.findLast((x) => x.worktreeId === p.worktreeId);
    if (seat) {
      if (await this.#sessionMailSeatVerified(p, seat.handle, { sending: true, check }))
        return seat;
    }
    const created = await this.orca.createSeat(p).catch(() => null);
    check?.();
    if (!created || !await this.#sessionMailSeatVerified(p, created.handle, { sending: true, check }))
      return null;
    const next = {
      handle: created.handle,
      worktreeId: p.worktreeId,
      workspacePath: p.workspacePath,
      epoch: (seat?.epoch ?? 0) + 1,
      createdAt: this.clock(),
    };
    const ok = await this.change((s) => {
      check?.();
      const item = s.projects.find((x) => x.id === p.id);
      if (item?.worktreeId !== p.worktreeId || item.workspacePath !== p.workspacePath)
        return false;
      s.sessionMailSeats ??= [];
      const existing = s.sessionMailSeats.findLast(
        (x) => x.worktreeId === p.worktreeId,
      );
      if (existing?.handle === next.handle) {
        next.epoch = existing.epoch;
        return true;
      }
      if (existing?.epoch !== seat?.epoch ||
          s.sessionMailSeats.some((x) => x.handle === next.handle))
        return false;
      s.sessionMailSeats.push(next);
      return true;
    });
    return ok ? next : null;
  }
  async #sessionMailNotice(p, row, text, marker, { check } = {}) {
    // One notice per mail row per outcome; the outbox row dedupes by uuid at
    // the Feishu boundary like every other business send.
    if (row[marker]) return;
    const queued = await this.change((s) => {
      check?.();
      const item = s.projects.find((x) => x.id === p.id);
      const current = (item?.sessionMail ?? []).find((r) => r.id === row.id);
      return this.#sessionMailQueueNotice(s, item, current, text, marker);
    });
    // The sweep that produced this notice runs at the tail of an already
    // completed drain: drain the fresh outbox row here (the busy flag keeps
    // the nested tail sweep a no-op).
    if (queued) await this.flushMessagesNow({ check });
  }
  #sessionMailQueueNotice(state, project, row, text, marker) {
    if (!row || row.status === "stale" || row[marker] ||
        !sessionMailOriginCurrent(state, project, row))
      return false;
    const message = {
      id: randomUUID(),
      projectId: project.id,
      direction: "outbound",
      kind: "message",
      purpose: "mail-notice",
      chatId: row.chatId,
      ownerChat: true,
      text,
      status: "queued",
      urgency: "normal",
      createdAt: this.clock(),
      mailNotice: { mailId: row.id, outcome: marker },
    };
    state.messages.push(message);
    row[marker] = message.id;
    return true;
  }
  async #sessionMailDrain(projectId, { check } = {}) {
    const snapshot = this.store.snapshot();
    const p = snapshot.projects.find((x) => x.id === projectId);
    if (!p) return;
    const rows = p.sessionMail ?? [];
    // Submit the next source before reconciling older attempts.
    const queued = rows.find((r) => r.status === "queued");
    if (queued) await this.#sessionMailSend(p, queued, { check });
    for (const row of rows) {
      if (row.status !== "uncertain") continue;
      await this.#sessionMailReconcile(p, row, { check });
    }
    // Sent rows wait for a protocol reply; past the window without one they
    // expire (one notice, no resend, no deputy).
    for (const sentRow of rows) {
      if (sentRow.status !== "sent") continue;
      await this.#sessionMailExpireCheck(p, sentRow, { check });
    }
  }
  async #sessionMailSend(p, row, { check } = {}) {
    const projectId = p.id;
    const markStale = async (status, reason) => {
      await this.change((s) => {
        check?.();
        const item = s.projects.find((x) => x.id === projectId);
        const current = item?.sessionMail?.find((r) => r.id === row.id);
        if (current?.status === status) staleSessionMail(current, reason);
      });
    };
    const candidates = await this.#sessionMailCandidates(p, { check });
    if (!this.#sessionMailRouteCurrent(this.store.snapshot(), p, row, candidates)) {
      await markStale("queued");
      return;
    }
    const seat = await this.#sessionMailSeat(p, { check });
    if (!seat) {
      // No seat available: keep queued, surface once; a later sweep retries
      // the seat build. Never deputy.
      await this.#sessionMailNotice(
        p,
        row,
        "邮件席位暂不可用，本条消息仍在排队，未转给其他会话代答。",
        "seatUnavailableNoticeMessageId",
        { check },
      );
      return;
    }
    const claimed = await this.change((s) => {
      check?.();
      const item = s.projects.find((x) => x.id === projectId);
      const current = item?.sessionMail?.find((r) => r.id === row.id);
      if (!current || current.status !== "queued") return false;
      if (!this.#sessionMailRouteCurrent(s, item, current, candidates)) {
        staleSessionMail(current);
        return false;
      }
      current.status = "sending";
      current.seatHandle = seat.handle;
      current.seatEpoch = seat.epoch;
      current.attemptedAt = this.clock();
      return current;
    });
    if (!claimed) return;
    const seatVerified = await this.#sessionMailSeatVerified(
      p, claimed.seatHandle, { sending: true, check },
    );
    const freshCandidates = seatVerified
      ? await this.#sessionMailCandidates(p, { check })
      : [];
    const state = this.store.snapshot();
    const project = state.projects.find((item) => item.id === projectId);
    const current = project?.sessionMail?.find((item) => item.id === row.id);
    if (
      this.closed ||
      !isDeepStrictEqual(current, claimed) ||
      !seatVerified ||
      !this.#sessionMailSeatRecorded(state, claimed, true) ||
      !this.#sessionMailRouteCurrent(state, project, claimed, freshCandidates)
    ) {
      await markStale("sending", seatVerified ? undefined : "seat-unverified");
      return;
    }
    let receipt = null;
    let failure = null;
    try {
      receipt = await this.orca.sendSessionMail({
        fromHandle: claimed.seatHandle,
        toSessionId: claimed.sessionOrcaId,
        subject: sessionMailSubject(claimed),
        body: sessionMailWakeText({
          subject: sessionMailSubject(claimed),
          text: claimed.text,
          chatId: claimed.chatId,
        }),
      });
    } catch (error) {
      failure = error;
    }
    check?.();
    const noticeQueued = await this.change((s) => {
      check?.();
      const item = s.projects.find((x) => x.id === projectId);
      const current = item?.sessionMail?.find((r) => r.id === row.id);
      if (!current || current.attemptedAt !== claimed.attemptedAt) return false;
      if (current.status === "stale") {
        if (receipt) current.submittedBeforeRevocation = receipt;
        return false;
      }
      if (current.status !== "sending") return false;
      if (receipt) {
        current.status = "sent";
        current.sentMessageId = receipt.messageId;
        current.requestId = receipt.requestId ?? current.requestId ?? null;
        current.sentAt = this.clock();
        if (
          !this.#sessionMailSeatRecorded(s, current) ||
          !sessionMailOriginCurrent(s, item, current)
        ) staleSessionMail(current);
        return false;
      }
      // Only explicit pre-delivery refusals prove that this attempt sent
      // nothing. A CLI or transport error can also carry a string code.
      if (sessionMailRefusalCodes.has(failure?.code)) {
        current.status = "failed";
        current.errorCode = failure.code;
        current.failedAt = this.clock();
        return this.#sessionMailQueueNotice(
          s,
          item,
          current,
          sessionMailFailedNotice(current.preferredTitle, failure.code),
          "failedNoticeMessageId",
        );
      }
      current.status = "uncertain";
      current.uncertainAt = this.clock();
      if (current.requestId) return false;
      return this.#sessionMailQueueNotice(
        s,
        item,
        current,
        sessionMailUncertainNotice(current.preferredTitle),
        "uncertainNoticeMessageId",
      );
    });
    if (noticeQueued) await this.flushMessagesNow({ check });
  }
  async #sessionMailReconcile(p, row, { check } = {}) {
    if (typeof row.requestId !== "string" || !row.requestId) {
      // Nothing to reconcile against (e.g. a crash taken over by recover()
      // before the host receipt was recorded): surface the honest-uncertain
      // notice once, then let the timeout bound settle the row.
      await this.#sessionMailNotice(
        p,
        row,
        sessionMailUncertainNotice(row.preferredTitle),
        "uncertainNoticeMessageId",
        { check },
      );
      await this.#sessionMailExpireCheck(p, row, { check });
      return;
    }
    let result = null;
    try {
      result = await this.orca.requestShow(row.requestId);
    } catch {
      result = null;
    }
    check?.();
    const receipt = result && sessionMailReceiptFromRequest(result, row);
    await this.change((s) => {
      check?.();
      const item = s.projects.find((x) => x.id === p.id);
      const current = (item?.sessionMail ?? []).find((r) => r.id === row.id);
      if (
        !current || current.status !== "uncertain" ||
        current.requestId !== row.requestId ||
        current.seatHandle !== row.seatHandle ||
        current.seatEpoch !== row.seatEpoch
      ) return;
      if (receipt) {
        if (
          !this.#sessionMailSeatRecorded(s, current) ||
          !sessionMailOriginCurrent(s, item, current)
        ) {
          staleSessionMail(current);
          return;
        }
        current.status = "sent";
        current.sentMessageId = receipt.messageId;
        current.requestId = receipt.requestId ?? current.requestId;
        current.sentAt = this.clock();
        current.reconciledAt = this.clock();
      }
    });
    if (!receipt) await this.#sessionMailExpireCheck(p, row, { check });
  }
  async #sessionMailExpireCheck(p, row, { check } = {}) {
    if (this.clock() - (row.createdAt ?? 0) < SESSION_MAIL_TIMEOUT_MS)
      return;
    const queued = await this.change((s) => {
      check?.();
      const item = s.projects.find((x) => x.id === p.id);
      const row0 = (item?.sessionMail ?? []).find((r) => r.id === row.id);
      if (
        !row0 ||
        !["uncertain", "sent"].includes(row0.status) ||
        this.clock() - (row0.createdAt ?? 0) < SESSION_MAIL_TIMEOUT_MS
      )
        return;
      const sent = row0.status === "sent";
      row0.status = "expired";
      row0.expiredAt = this.clock();
      return this.#sessionMailQueueNotice(
        s,
        item,
        row0,
        sessionMailTimeoutNotice(row0.preferredTitle, sent),
        "timeoutNoticeMessageId",
      );
    });
    if (queued) await this.flushMessagesNow({ check });
  }
  async #sessionMailPollReplies({ check } = {}) {
    const snapshot = this.store.snapshot();
    const now = this.clock();
    // Poll the seat handles UNRESOLVED ROWS were actually sent from — the
    // registry's current-generation seat is not enough: after an epoch+1
    // replacement the older generation still owns the anchors of its own
    // in-flight mail, and only polling it can deliver those replies. A row
    // stops driving polls once resolved (reply evidence) or once it is past
    // the late-grace window (an expired row then matches nothing anyway).
    const handles = new Set();
    for (const p of snapshot.projects) {
      for (const row of p.sessionMail ?? []) {
        if (!row.sentMessageId || row.replyEvidence ||
            !this.#sessionMailSeatRecorded(snapshot, row))
          continue;
        const withinGrace =
          row.status !== "expired" ||
          now <= (row.createdAt ?? 0) + SESSION_MAIL_LATE_GRACE_MS;
        if (
          ["sent", "uncertain"].includes(row.status) ||
          (row.status === "expired" && withinGrace)
        )
          handles.add(row.seatHandle);
      }
    }
    for (const handle of handles) {
      if (this.closed) return;
      check?.();
      let messages;
      try {
        messages = await this.orca.sessionInbox(handle);
      } catch {
        continue;
      }
      check?.();
      for (const p of snapshot.projects) {
        for (const row of p.sessionMail ?? []) {
          if (row.seatHandle !== handle) continue;
          if (!["sent", "uncertain", "expired"].includes(row.status)) continue;
          const reply = messages.find((m) =>
            sessionMailReplyMatches(row, m, now),
          );
          if (reply)
            await this.#sessionMailCommitReply(p, row, reply, { check });
        }
      }
    }
  }
  async #sessionMailCommitReply(project, observed, reply, { check } = {}) {
    const seatVerified = await this.#sessionMailSeatVerified(
      project, observed.seatHandle, { check },
    );
    const candidates = seatVerified
      ? await this.#sessionMailCandidates(project, { check })
      : [];
    const now = this.clock();
    const outcome = await this.change((s) => {
      check?.();
      const p = s.projects.find((x) => x.id === project.id);
      const row = (p?.sessionMail ?? []).find((r) => r.id === observed.id);
      if (!row || !["sent", "uncertain", "expired"].includes(row.status))
        return null;
      // Verify against the PERSISTED evidence, not the caller's snapshot.
      if (!sessionMailReplyMatches(row, reply, now)) return null;
      if (
        !seatVerified ||
        row.seatHandle !== observed.seatHandle ||
        row.seatEpoch !== observed.seatEpoch ||
        !this.#sessionMailSeatRecorded(s, row) ||
        !this.#sessionMailRouteCurrent(s, p, row, candidates)
      ) {
        row.replyEvidence = {
          replyMessageId: reply.id,
          receivedAt: now,
        };
        staleSessionMail(row, seatVerified ? undefined : "seat-unverified");
        return { stale: true };
      }
      // Exactly one outbound vote per (mail, reply); the send receipt marks
      // the mail answered.
      if (
        s.messages.some(
          (m) =>
            m.mailReply?.mailId === row.id &&
            m.mailReply?.replyMessageId === reply.id,
        )
      )
        return null;
      const late =
        row.status === "expired" ||
        (Number.isFinite(row.sentAt) &&
          now - row.sentAt > SESSION_MAIL_TIMEOUT_MS);
      const outbox = {
        id: randomUUID(),
        projectId: p.id,
        direction: "outbound",
        kind: "message",
        purpose: "mail-reply",
        chatId: row.chatId,
        ownerChat: true,
        text: (reply.body || "（空回执）") + (late ? sessionMailLateTag() : ""),
        status: "queued",
        urgency: "normal",
        createdAt: now,
        mailReply: { mailId: row.id, replyMessageId: reply.id },
      };
      s.messages.push(outbox);
      row.status = "reply-received";
      row.replyEvidence = {
        replyMessageId: reply.id,
        seatHandle: row.seatHandle,
        seatEpoch: row.seatEpoch,
        threadId: reply.threadId,
        textHash: createHash("sha256").update(outbox.text).digest("hex"),
        receivedAt: now,
        outboxMessageId: outbox.id,
        late,
      };
      return { outboxId: outbox.id };
    });
    if (outcome && !outcome.stale) {
      // The outbound row rides the ordinary durable Feishu drain; its send
      // receipt (flushMessagesNow) is what finally marks the mail answered.
      await this.flushMessagesNow({ check });
    }
  }
  #sessionMailQueueCommandNotice(state, project, original, event, text) {
    if (
      !incomingAuthorized(project, event) ||
      project.appId !== original.appId ||
      (project.brand ?? "feishu") !== (original.brand ?? "feishu") ||
      project.worktreeId !== original.worktreeId ||
      project.workspacePath !== original.workspacePath
    ) return false;
    state.messages.push({
      id: randomUUID(),
      projectId: project.id,
      direction: "outbound",
      kind: "message",
      purpose: "reply",
      chatId: event.chatId,
      ownerChat: event.chatType === "p2p",
      text,
      status: "queued",
      urgency: "normal",
      createdAt: this.clock(),
      mailCommand: {
        event: {
          actorId: event.actorId,
          chatType: event.chatType,
          chatId: event.chatId,
          ...(event.mentionedBot === true && { mentionedBot: true }),
        },
        appId: original.appId,
        brand: original.brand ?? "feishu",
        worktreeId: original.worktreeId,
      },
    });
    return true;
  }
  async #sessionMailList(p, event, { check } = {}) {
    const privateChat = event.chatType === "p2p";
    const sessions = privateChat ? await this.#sessionMailCandidates(p, { check }) : [];
    await this.change((s) => {
      check?.();
      this.#sessionMailQueueCommandNotice(
        s, s.projects.find((x) => x.id === p.id), p, event,
        privateChat ? sessionMailListText(sessions) : "请在负责人的飞书私聊中查看并选择首选会话。",
      );
    });
  }
  async #sessionMailRebind(p, event, selector = "", { check } = {}) {
    const privateChat = event.chatType === "p2p";
    const sessions = privateChat ? await this.#sessionMailCandidates(p, { check }) : [];
    const picked = /^\d{1,3}$/.test(selector)
      ? sessions[Number(selector) - 1]
      : sessions.find((session) => `orca_session_id:${session.orcaSessionId}` === selector);
    await this.change((s) => {
      check?.();
      const item = s.projects.find((x) => x.id === p.id);
      const prior = item?.bindingFollowPreferred;
      const sameSelection =
        picked &&
        prior?.kind === "session" &&
        Boolean(prior.selectionId) &&
        prior.orcaSessionId === picked.orcaSessionId &&
        prior.worktreeId === picked.worktreeId &&
        prior.ownerId === item.ownerId &&
        prior.appId === item.appId &&
        prior.brand === (item.brand ?? "feishu") &&
        prior.projectWorktreeId === item.worktreeId;
      let notice = "会话地址或编号无效，或该会话已不可见。请回复 /mail-sessions 查看当前列表。";
      if (!privateChat) notice = "请在负责人的飞书私聊中选择首选会话。";
      if (picked) notice = sessionMailPreferredSetNotice(picked.title || "首选会话", sameSelection);
      const admitted = this.#sessionMailQueueCommandNotice(
        s, item, p, event, notice,
      );
      if (!admitted || !picked) return;
      delete item.bindingFollowDeputy;
      if (sameSelection) return;
      this.#sessionMailRevokeSelection(s, item);
      item.bindingFollowPreferred = {
        kind: "session",
        orcaSessionId: picked.orcaSessionId,
        worktreeId: picked.worktreeId,
        selectionId: randomUUID(),
        ownerId: item.ownerId,
        appId: item.appId,
        brand: item.brand ?? "feishu",
        projectWorktreeId: item.worktreeId,
        harness: picked.agent,
        title: (picked.title ?? "").slice(0, 80),
        source: "command",
        at: this.clock(),
      };
    });
  }
  async #sessionMailRollback(p, event, { check } = {}) {
    await this.change((s) => {
      check?.();
      const item = s.projects.find((x) => x.id === p.id);
      const admitted = this.#sessionMailQueueCommandNotice(
        s, item, p, event, sessionMailTerminalRollbackNotice(),
      );
      if (!admitted) return;
      item.chatTargets ??= {};
      item.chatTargets[event.chatId] = "owner";
      if (item.bindingFollowPreferred?.kind === "session") {
        delete item.bindingFollowPreferred;
        delete item.bindingFollowDeputy;
        this.#sessionMailRevokeSelection(s, item);
      }
    });
  }
  async tick() {
    return this.serial(async () => {
      const now = this.clock();
      const snapshot = this.store.snapshot();
      for (const candidate of nextFollowUps(snapshot, now)) {
        if (candidate.ownerTerminalHandoff) continue;
        if (managedLegacyBlocked(this, candidate.id, undefined)) continue;
        const plan = followUpPlan(snapshot, candidate, now);
        if (!plan || (!plan.checkDue && !plan.wake)) continue;
        await this.change((s) => {
          assertLegacyRuntime(this, candidate.id, undefined);
          const p = s.projects.find((item) => item.id === candidate.id);
          const current = followUpPlan(s, p, now);
          if (!current) return;
          const {
            policy,
            checkDue,
            explicitReport,
            reportDue,
            reportSlot,
            wake,
          } = current;
          if (checkDue) p.nextCheckAt = now + policy.checkMs;
          if (!wake) return;
          if (explicitReport) p.nextReportAt = reportSlot;
          s.deliveries.push({
            id: randomUUID(),
            projectId: p.id,
            kind: "followup",
            status: "queued",
            createdAt: now,
            ...(explicitReport
              ? {
                  reportDueAt: p.nextReportAt,
                  reportBindingRevision: p.bindingRevision ?? 0,
                  reportOwnerId: p.ownerId,
                  reportAppId: p.appId,
                  reportBrand: p.brand ?? "feishu",
                  target: this.pinTarget(p),
                }
              : {}),
            text:
              this.context(p) +
              "\n定期检查：跟进子 worktrees、未完成决策与项目风险。检查和汇报分别计时。" +
              (reportDue
                ? "本轮已到配置的汇报时间；请通过绑定连接汇报实际进展、卡点和下一步，即使没有新增进展也简要说明。按 SEND 回执区分已发送、排队和结果不明。\n"
                : "尚未到汇报时间；有重要变化或阻塞及时联系，否则可以保持安静。\n") +
              JSON.stringify({
                now,
                lastContactAt: p.lastContactAt,
                lastUserAt: p.lastUserAt,
                policy,
                reportDue,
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
    if (!ownedRuntimes.has(this))
      return this.serial(() => this.setStatusNow(id, status));
    const intent = statusIntent(this, id, status);
    return this.serial(() => this.#setStatusNow(id, status, intent));
  }
  async setStatusNow(id, status) {
    return this.#setStatusNow(id, status, statusIntent(this, id, status));
  }
  async #setStatusNow(id, status, intent) {
    if (!["active", "paused", "archived"].includes(status))
      throw new Error("无效状态。");
    await this.change((s) => {
      if (intent) assertRuntimeIntent(this, intent);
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
      assertRuntimeIntent(this, intent);
      await this.writeConnection(this.project(id));
      assertRuntimeIntent(this, intent);
      await this.connectNow(id, { [connectionIntent]: intent });
      assertRuntimeIntent(this, intent);
      await this.ensureBootstrapNow(id, true);
      assertRuntimeIntent(this, intent);
      await this.flushNow();
    }
  }
  // ---------------------------------------------------------------------------
  // Binding-follow handover (spec v3 §3-§4). The sweep observes every active
  // owner-bound project after each native sync; a stable debounce picture
  // enters the serial lane, which re-fetches terminals and the worker pages,
  // re-observes, and commits the single follow transaction.
  // ---------------------------------------------------------------------------
  #bindingFollowOccupancyWarned = false;
  #bindingFollowClaudeRefusal(id) {
    try {
      if (managedClaudeRouting.get(this)?.projects().includes(id)) return "managed";
    } catch (error) {
      if (error?.code !== BINDING_FOLLOW_OWNERSHIP_UNAVAILABLE) throw error;
      if (!this.#bindingFollowOccupancyWarned) {
        this.#bindingFollowOccupancyWarned = true;
        console.warn("[Cingcing] " + bindingFollowOwnershipUnavailableText);
      }
      return BINDING_FOLLOW_OWNERSHIP_UNAVAILABLE;
    }
  }
  #bindingFollowEligible(p) {
    return p.status === "active" && !p.targetId && !p.ownerTerminalHandoff;
  }
  async #bindingFollowSweep() {
    if (this.closed) return;
    this.bindingFollowDirty.clear();
    const tasks = [];
    for (const p of this.store.snapshot().projects) {
      if (!this.#bindingFollowEligible(p)) continue;
      if (this.bindingFollowInflight.has(p.id)) continue;
      const task = this.#bindingFollowObserve(p.id).finally(() =>
        this.bindingFollowInflight.delete(p.id),
      );
      this.bindingFollowInflight.set(p.id, task);
      tasks.push(task);
    }
    await Promise.allSettled(tasks);
  }
  async #bindingFollowObserve(id) {
    if (this.closed) return;
    const before = this.project(id);
    if (!this.#bindingFollowEligible(before)) return;
    let rows;
    try {
      rows = await this.orca.terminals(before);
    } catch {
      await this.#bindingFollowUnreachableTick(before);
      return;
    }
    await this.#bindingFollowReachable(before);
    // The Master seat is fetched only when the binding is actually stale —
    // a healthy project never pays for the second fetch.
    const master =
      observeBinding(before, rows, new Set(), { autoAllowed: true }).state ===
      "stale"
        ? await this.#bindingFollowMasterView(before)
        : null;
    const observed = observeBinding(before, rows, new Set(), {
      autoAllowed: true,
      master,
      excluded: this.#bindingFollowExcludedHandles(before.id),
    });
    const now = this.clock();
    const entry = this.bindingFollowObserved.get(id);
    if (observed.state !== "stale") {
      // healthy or session-unverified: the premise of any open card is gone.
      this.bindingFollowObserved.delete(id);
      await this.#bindingFollowInvalidateCards(id);
      return;
    }
    if (entry && entry.fingerprint !== observed.fingerprint)
      await this.#bindingFollowInvalidateCards(id);
    // R1 (fix round 3): retire any pending card whose whole premise is
    // gone — no card candidate is still observable — regardless of
    // whether a debounce entry exists (the entry is deleted when a card
    // is issued, so the fingerprint-diff trigger above never fired for an
    // issued card, leaving it pending forever). A partial change keeps the
    // card: the surviving options stay operable, and the provisional
    // observation's extra orchestration-worker rows never invalidate a
    // still-valid card.
    await this.#bindingFollowRetireStaleCards(id, observed.candidates);
    const next = debounceRecord(
      entry && entry.fingerprint === observed.fingerprint ? entry : undefined,
      observed.fingerprint,
      observed.mode,
      now,
    );
    const recorded = {
      ...next,
      kind: observed.kind,
      // R4/I6: the candidate tokens the stability window was earned against.
      // The lane re-checks them, so a candidate that restarts (new
      // incarnation/pty) inside the I/O window cannot inherit the old
      // window — the round is refused and the restart re-observes.
      tokens: observed.candidates,
    };
    this.bindingFollowObserved.set(id, recorded);
    if (debounceReady(next, now)) {
      await this.resolveBindingFollow(id, { trigger: "auto", entry: recorded });
    }
  }
  async #bindingFollowUnreachableTick(p) {
    const now = this.clock();
    const since = this.bindingFollowUnreachable.get(p.id) ?? now;
    this.bindingFollowUnreachable.set(p.id, since);
    if (now - since < BINDING_FOLLOW_LIMITS.unreachableAfterMs) return;
    const state = this.store.snapshot();
    const current = state.projects.find((x) => x.id === p.id);
    const hasPending = state.deliveries.some(
      (d) =>
        d.projectId === p.id &&
        (d.status === "queued" ||
          (d.status === "blocked" &&
            d.errorCode === "terminal_binding_missing")),
    );
    if (!hasPending) return;
    const noticed = current?.bindingFollowNoticeAt?.unreachable;
    if (
      Number.isFinite(noticed) &&
      now - noticed < BINDING_FOLLOW_LIMITS.noticeIntervalMs
    )
      return;
    await this.change((s) => {
      const project = s.projects.find((x) => x.id === p.id);
      if (!project) return;
      const seen = project.bindingFollowNoticeAt?.unreachable;
      if (
        Number.isFinite(seen) &&
        this.clock() - seen < BINDING_FOLLOW_LIMITS.noticeIntervalMs
      )
        return;
      project.bindingFollowNoticeAt = {
        ...(project.bindingFollowNoticeAt ?? {}),
        unreachable: this.clock(),
      };
      s.messages.push(
        this.#bindingFollowNoticeRow(
          project,
          bindingFollowUnreachableNoticeText(),
          this.clock(),
        ),
      );
    });
    await this.flushMessagesNow({ projectId: p.id });
  }
  async #bindingFollowReachable(p) {
    if (!this.bindingFollowUnreachable.delete(p.id)) return;
    const noticed = this.project(p.id).bindingFollowNoticeAt?.unreachable;
    if (!Number.isFinite(noticed)) return;
    const now = this.clock();
    await this.change((s) => {
      const project = s.projects.find((x) => x.id === p.id);
      if (!project) return;
      if (Number.isFinite(project.bindingFollowNoticeAt?.unreachable)) {
        delete project.bindingFollowNoticeAt.unreachable;
        s.messages.push(
          this.#bindingFollowNoticeRow(
            project,
            bindingFollowRecoveredText(),
            this.clock(),
          ),
        );
      }
    });
    await this.flushMessagesNow({ projectId: p.id });
  }
  #bindingFollowNoticeRow(p, text, now, id = randomUUID()) {
    return {
      id,
      projectId: p.id,
      ownerId: p.ownerId,
      direction: "outbound",
      kind: "message",
      purpose: "reply",
      ownerChat: true,
      text,
      status: "queued",
      urgency: "normal",
      createdAt: now,
    };
  }
  async #bindingFollowInvalidateCards(id) {
    await this.change((s) => {
      for (const d of s.decisions)
        if (
          d.projectId === id &&
          d.kind === "binding-follow" &&
          d.status === "pending"
        )
          d.status = "cancelled";
    });
  }
  // R1: retire only the pending binding-follow cards whose whole premise is
  // gone — NO candidate of the card is still observable. A partial change
  // keeps the card: its surviving options stay operable (C3 T4), and only
  // the dead options' clicks are refused. Targeted per card, so a card a
  // racing /rebind issued after this observation survives.
  async #bindingFollowRetireStaleCards(id, candidates) {
    const now = this.clock();
    const stale = this.store
      .snapshot()
      .decisions.filter(
        (d) =>
          d.projectId === id &&
          d.kind === "binding-follow" &&
          d.status === "pending" &&
          d.expiresAt > now &&
          !(d.candidates ?? []).some((t) =>
            candidates.some((c) => isDeepStrictEqual(c, t)),
          ),
      );
    if (stale.length === 0) return;
    await this.change((s) => {
      for (const d of s.decisions)
        if (stale.some((x) => x.id === d.id)) d.status = "cancelled";
    });
  }
  resolveBindingFollow(
    id,
    { trigger = "auto", token, card, event, entry, check } = {},
  ) {
    return this.serial(() =>
      this.#bindingFollowLane(id, { trigger, token, card, event, entry, check }),
    );
  }
  async #bindingFollowWorkers() {
    if (typeof this.orca.listWorkerTerminals !== "function")
      return { workerTerminals: new Set(), autoAllowed: false };
    try {
      return await this.orca.listWorkerTerminals();
    } catch {
      return { workerTerminals: new Set(), autoAllowed: false };
    }
  }
  // master-owner-follow: the trusted Master seat is the project-authorized
  // main workspace. This helper only runs AFTER the local view came back
  // stale (a healthy binding never pays for the second fetch), and every
  // failure degrades to "no master this round" — the view then behaves
  // exactly like the pre-master line. The adapter refuses to name a master
  // unless Orca's own evidence (isMainWorktree, same repo, local host)
  // proves exactly one.
  async #bindingFollowMasterView(p) {
    if (typeof this.orca.authorizedMainWorkspace !== "function") return null;
    let main;
    try {
      main = await this.orca.authorizedMainWorkspace(p);
    } catch {
      return null;
    }
    if (!main) return null;
    try {
      const rows = await this.orca.terminals(main);
      return {
        worktreeId: main.worktreeId,
        workspacePath: main.workspacePath,
        rows,
      };
    } catch {
      return null;
    }
  }
  // Handles already bound by other active projects: the Master pool must
  // not campaign for a terminal another project owns (the commit's
  // handle-owned refusal stays the race backstop). The local pool keeps its
  // historical shape — only the new pool filters these.
  #bindingFollowExcludedHandles(id) {
    return new Set(
      this.store
        .snapshot()
        .projects.filter(
          (x) =>
            x.id !== id &&
            x.status === "active" &&
            typeof x.terminalHandle === "string" &&
            x.terminalHandle,
        )
        .map((x) => x.terminalHandle),
    );
  }
  async #bindingFollowLane(id, args) {
    const { trigger, token, card, event, entry, check } = args;
    this.assertOpen();
    check?.();
    const p = this.project(id);
    // I3/R2-06: the fenced classes refuse at every entry before any fetch or
    // verdict — zero writes, no notice, no card (also keeps the auto lane
    // from answering a fenced project with a none notice).
    if (p.status !== "active") return { status: "refused", code: "inactive" };
    if (p.ownerTerminalHandoff) return { status: "refused", code: "handoff" };
    if (managedLegacyBlocked(this, id, undefined))
      return { status: "refused", code: "legacy" };
    const refusal = this.#bindingFollowClaudeRefusal(id);
    if (refusal) return { status: "refused", code: refusal };
    let rows;
    try {
      rows = await this.orca.terminals(p);
    } catch {
      return { status: "unreachable" };
    }
    const workers = await this.#bindingFollowWorkers();
    // The Master seat is only fetched when the binding is stale — the same
    // rule as the sweep. The adapter answers null without Orca's own
    // main-worktree evidence.
    const master =
      observeBinding(p, rows, workers.workerTerminals, {
        autoAllowed: workers.autoAllowed,
      }).state === "stale"
        ? await this.#bindingFollowMasterView(p)
        : null;
    const view = observeBinding(p, rows, workers.workerTerminals, {
      autoAllowed: workers.autoAllowed,
      master,
      excluded: this.#bindingFollowExcludedHandles(id),
    });
    if (view.state === "healthy") {
      // A prior stale observation makes this a recovery (owner-live); a
      // plain /rebind probe with no such entry is just a healthy owner.
      const observed = this.bindingFollowObserved.has(id);
      this.bindingFollowObserved.delete(id);
      // R6: a card click landing on a healthy view means one of three
      // different things. The click's own choice already being the binding
      // is a repeat click; a binding that moved after the card was issued
      // is a manual rebind; only a binding untouched since the card speaks
      // of a real recovery of the original owner session.
      let reason = observed ? "owner-live" : "healthy";
      if (trigger === "card" && card) {
        if (
          token.handle === p.terminalHandle &&
          token.agentIdentity === p.harness
        )
          reason = "already-current";
        else if (
          Number.isFinite(p.bindingChangedAt) &&
          p.bindingChangedAt >= card.createdAt
        )
          reason = "binding-moved";
        // The binding the card was issued against is untouched and healthy
        // again: the original owner session really did come back.
        else reason = "owner-live";
      }
      await this.#bindingFollowOwnerLive(id, trigger, { check, healthy: reason });
      return { status: "superseded", reason };
    }
    if (view.state === "session-unverified") {
      if (trigger === "command") return this.#bindingFollowS3(id, { check });
      this.bindingFollowObserved.delete(id);
      await this.#bindingFollowInvalidateCards(id);
      return { status: "superseded", reason: "observation-changed" };
    }
    if (card) {
      if (!view.candidates.some((c) => isDeepStrictEqual(c, token))) {
        // R1: retire the clicked card only when NONE of its options is
        // still live — the whole premise is gone, and leaving it pending
        // would strand the owner (a later /rebind re-issues with fresh
        // candidates). A partial change keeps the card: its surviving
        // options stay operable (C3 T4), the dead option's click is
        // answered with the stale copy. Targeted to card.id, not
        // invalidateCards — a card a racing /rebind issued must survive.
        const anyLive = (card.candidates ?? []).some((t) =>
          view.candidates.some((c) => isDeepStrictEqual(c, t)),
        );
        if (!anyLive)
          await this.change((s) => {
            const d = s.decisions.find((x) => x.id === card.id);
            if (d?.status === "pending") d.status = "cancelled";
          });
        return { status: "superseded", reason: "candidate-changed" };
      }
      return this.#bindingFollowCommit(id, {
        trigger,
        kind: view.kind,
        mode: view.mode,
        token,
        card,
        event,
        view,
        rows,
        check,
      });
    }
    if (trigger === "auto") {
      // master-owner-follow: an automatic move yields to owner operations
      // that are still valid. A pending unexpired card with at least one
      // live candidate is the owner's manual flow in progress; a recent
      // 「都不是」 was an explicit refusal of this pool. Both hold the round
      // without consuming the stability entry, so the auto lane returns
      // once the manual state resolves.
      const holdNow = this.clock();
      const allRows = [...rows, ...(view.masterRows ?? [])];
      const liveCard = this.store
        .snapshot()
        .decisions.find(
          (d) =>
            d.projectId === id &&
            d.kind === "binding-follow" &&
            d.status === "pending" &&
            d.expiresAt > holdNow &&
            (d.candidates ?? []).some((c) =>
              allRows.some((r) => r.handle === c.handle),
            ),
        );
      if (liveCard) return { status: "superseded", reason: "card-pending" };
      if (
        holdNow - (p.bindingFollowNoneAt ?? -Infinity) <
        BINDING_FOLLOW_LIMITS.noticeIntervalMs
      )
        return { status: "superseded", reason: "none-recent" };
      const sameKind = entry?.kind === view.kind;
      // R4/I6: when the observed handle set is unchanged, the candidate
      // tokens must be too — a restart (new incarnation/pty) inside the
      // I/O window cannot inherit the stability window. A changed handle
      // set is the kind/mode gate's business (the provisional observation
      // deliberately never sees the worker exclusions, and card/none
      // degradations are declared).
      const sameHandles =
        entry?.tokens?.length === view.candidates.length &&
        entry.tokens.every((t, i) => t.handle === view.candidates[i].handle);
      const sameTokens =
        !entry?.tokens ||
        !sameHandles ||
        entry.tokens.every((t, i) =>
          isDeepStrictEqual(t, view.candidates[i]),
        );
      const degraded =
        ["auto-inplace", "auto-same", "auto-cross", "auto-multi"].includes(
          entry?.mode,
        ) &&
        ["card", "none"].includes(view.mode);
      // B2: the entry was written from the observation that never sees the
      // worker exclusions. When the lane's view narrows card or a wider
      // auto pool (auto-cross/auto-multi) ONLY by excluding known
      // orchestration workers — nothing vanished without being a worker,
      // every survivor's identity token unchanged — the narrowed mode
      // follows with its own stability window measured from the entry's
      // first observation (auto-same 120 s, the rest 10 s). A candidate
      // that is gone without being a worker stays superseded (R5), and a
      // survivor that restarted cannot inherit the window (R4).
      const narrowed =
        ["card", "auto-cross", "auto-multi"].includes(entry?.mode) &&
        entry.kind === view.kind &&
        ["auto-same", "auto-cross", "auto-multi", "none"].includes(
          view.mode,
        ) &&
        entry.tokens.every(
          (t) =>
            view.candidates.some((c) => c.handle === t.handle) ||
            workers.workerTerminals.has(t.handle),
        ) &&
        view.candidates.every((c) => {
          const t = entry.tokens.find((x) => x.handle === c.handle);
          return t !== undefined && isDeepStrictEqual(t, c);
        }) &&
        Number.isFinite(entry.firstAt) &&
        this.clock() - entry.firstAt >= bindingFollowStableMs(view.mode);
      if (
        !sameKind ||
        !sameTokens ||
        !(entry?.mode === view.mode || degraded || narrowed)
      )
        return { status: "superseded", reason: "observation-changed" };
    }
    if (view.mode === "none") {
      // Keep the debounce entry: a stable none stays a real verdict, so
      // every ready sweep re-answers (the wire dedupes via
      // noticeIntervalMs) instead of rotting into an observe-only rebuild.
      await this.#bindingFollowNoneNotice(id, view);
      return { status: "none" };
    }
    if (view.mode === "card") {
      this.bindingFollowObserved.delete(id);
      await this.#bindingFollowCard(id, view, {
        refresh: trigger === "command",
      });
      return { status: "card" };
    }
    const chosen = token ?? view.candidates[0];
    if (!chosen || !view.candidates.some((c) => isDeepStrictEqual(c, chosen)))
      return { status: "superseded", reason: "candidate-changed" };
    return this.#bindingFollowCommit(id, {
      trigger,
      kind: view.kind,
      mode: view.mode,
      token: chosen,
      card,
      event,
      view,
      rows,
      check,
    });
  }
  async #bindingFollowOwnerLive(id, trigger, { check, healthy = "plain" } = {}) {
    await this.#bindingFollowInvalidateCards(id);
    // R6: the recovery sentence is only for a real recovery. A repeat click
    // or a manual rebind answers through the card feedback instead — the
    // owner session never went away, so claiming it 「已恢复」 would lie.
    if (trigger !== "card" || healthy !== "owner-live") return;
    await this.change((s) => {
      const project = s.projects.find((x) => x.id === id);
      if (project)
        s.messages.push(
          this.#bindingFollowNoticeRow(
            project,
            "原负责人会话已恢复，未切换。【IDLE】",
            this.clock(),
          ),
        );
    });
    await this.flushMessagesNow({ projectId: id, check });
  }
  // S3 (§5.1): only reachable through /rebind. Clear the session anchor,
  // revision+1, handle and harness unchanged; no forward, no bootstrap.
  async #bindingFollowS3(id, { check } = {}) {
    return await this.change((s) => {
      check?.();
      const p = s.projects.find((x) => x.id === id);
      if (!p || p.status !== "active")
        return { status: "refused", code: "inactive" };
      if (p.ownerTerminalHandoff) return { status: "refused", code: "handoff" };
      if (managedLegacyBlocked(this, id, undefined))
        return { status: "refused", code: "legacy" };
      const refusal = this.#bindingFollowClaudeRefusal(id);
      if (refusal) return { status: "refused", code: refusal };
      if (
        !Number.isSafeInteger(p.bindingRevision ?? 0) ||
        (p.bindingRevision ?? 0) >= Number.MAX_SAFE_INTEGER
      )
        return { status: "superseded", reason: "revised" };
      if (p.nativeSessions) delete p.nativeSessions.owner;
      if (p.nativeResetFences) delete p.nativeResetFences.owner;
      p.bindingRevision = (p.bindingRevision ?? 0) + 1;
      const lane = {
        id: "owner",
        workspacePath: p.workspacePath,
        worktreeId: p.worktreeId,
        terminalHandle: p.terminalHandle,
        harness: p.harness,
      };
      const blocked = s.deliveries.filter(
        (d) =>
          d.projectId === id &&
          d.status === "blocked" &&
          ownerLane(d, lane),
      ).length;
      return { status: "session-unverified", blocked };
    });
  }
  async #bindingFollowNoneNotice(id, view) {
    const now = this.clock();
    const noticed = this.project(id).bindingFollowNoticeAt?.none;
    if (
      Number.isFinite(noticed) &&
      now - noticed < BINDING_FOLLOW_LIMITS.noticeIntervalMs
    )
      return;
    await this.change((s) => {
      const project = s.projects.find((x) => x.id === id);
      if (!project) return;
      const seen = project.bindingFollowNoticeAt?.none;
      if (
        Number.isFinite(seen) &&
        this.clock() - seen < BINDING_FOLLOW_LIMITS.noticeIntervalMs
      )
        return;
      project.bindingFollowNoticeAt = {
        ...(project.bindingFollowNoticeAt ?? {}),
        none: this.clock(),
      };
      s.messages.push(
        this.#bindingFollowNoticeRow(
          project,
          bindingFollowNoneNoticeText({
            name: project.name,
            from: bindingFollowName(project.harness),
            identityGone: view.kind === "S2",
            workspacePath: project.workspacePath,
            orchestrationOnly: view.orchestrationOnly ?? 0,
            autoAllowed: view.autoAllowed !== false,
          }),
          this.clock(),
        ),
      );
    });
    await this.flushMessagesNow({ projectId: id });
  }
  async #bindingFollowQuotaNotice(id) {
    const now = this.clock();
    const noticed = this.project(id).bindingFollowNoticeAt?.quota;
    if (
      Number.isFinite(noticed) &&
      now - noticed < BINDING_FOLLOW_LIMITS.noticeIntervalMs
    )
      return;
    await this.change((s) => {
      const project = s.projects.find((x) => x.id === id);
      if (!project) return;
      const seen = project.bindingFollowNoticeAt?.quota;
      if (
        Number.isFinite(seen) &&
        this.clock() - seen < BINDING_FOLLOW_LIMITS.noticeIntervalMs
      )
        return;
      project.bindingFollowNoticeAt = {
        ...(project.bindingFollowNoticeAt ?? {}),
        quota: this.clock(),
      };
      s.messages.push(
        this.#bindingFollowNoticeRow(
          project,
          bindingFollowQuotaNoticeText(),
          this.clock(),
        ),
      );
    });
    await this.flushMessagesNow({ projectId: id });
  }
  async #bindingFollowCard(id, view, { refresh = false } = {}) {
    const pending = this.store
      .snapshot()
      .decisions.find(
        (d) =>
          d.projectId === id &&
          d.kind === "binding-follow" &&
          d.status === "pending" &&
          d.expiresAt > this.clock(),
      );
    if (pending && !refresh) return;
    // R1: an explicit /rebind must answer on the wire with the currently
    // operable card, so a live pending card is retired and a fresh card is
    // issued against the current candidates ({status:"card"} stays
    // truthful). Re-sending the same decision would overwrite its
    // messageId and break clicks on copies of the old card.
    if (pending) await this.#bindingFollowInvalidateCards(id);
    const p = this.project(id);
    const now = this.clock();
    const d = {
      id: randomUUID(),
      projectId: id,
      kind: "binding-follow",
      title: BINDING_FOLLOW_CARD_TITLE,
      context: bindingFollowCardContext({
        name: p.name,
        from: bindingFollowName(p.harness),
        count: view.candidates.length,
      }),
      options: [
        ...view.candidateRows.map((row) => ({
          id: bindingFollowOptionId(row.handle),
          label: `${bindingFollowName(row.agentIdentity)} · ${row.title ?? row.handle}`,
        })),
        { id: BINDING_FOLLOW_NONE_OPTION_ID, label: "都不是，先不切换" },
      ],
      candidates: view.candidates,
      staleKind: view.kind,
      // R7/spec §5.2: the card is delivered to the owner's private chat
      // only (ownerChat rows carry no chatId → receiveId = ownerId), so the
      // chat class is p2p. cardAuthorized uses it to refuse callbacks that
      // claim any other chat.
      chatType: "p2p",
      version: 1,
      status: "pending",
      createdAt: now,
      expiresAt: now + BINDING_FOLLOW_LIMITS.cardExpiresHours * 3600_000,
    };
    await this.change((s) => {
      const project = s.projects.find((x) => x.id === id);
      if (project?.status !== "active") return;
      s.decisions.push(d);
      s.messages.push({
        id: randomUUID(),
        projectId: id,
        ownerId: project.ownerId,
        direction: "outbound",
        kind: "decision",
        purpose: "decision",
        decisionId: d.id,
        ownerChat: true,
        text: d.title,
        status: "queued",
        urgency: "normal",
        createdAt: this.clock(),
      });
    });
    await this.flushMessagesNow({ projectId: id });
  }
  async followFromCard(id, event, recorded, { check } = {}) {
    if (!this.cardAuthorized(this.project(id), event, recorded))
      return { status: "unauthorized" };
    // R-a: without the recorded send chat (old card, or a receipt that
    // carried no chat_id) there is no trusted source to compare the
    // callback's open_chat_id against — refuse the rebind; the card
    // reporter answers the owner with recovery instructions instead.
    if (!recorded.chatId) return { status: "unauthorized", reason: "no-chat-source" };
    if (recorded.expiresAt <= this.clock()) return { status: "expired" };
    const choice = event.value?.choice;
    if (choice === BINDING_FOLLOW_NONE_OPTION_ID) {
      // R3 (integrated-candidate ruling): a 「都不是」 click is honoured
      // only against the card the owner actually clicked, verified inside
      // the write transaction — the decision row must still exist for this
      // project, still be pending and unexpired, and still carry the card
      // version the click's value names. A retired copy refuses zero-write:
      // a newer pending card stays operable, no none-notice fires, and the
      // card reporter answers the stale click with the invalidated copy.
      const now = this.clock();
      const outcome = await this.change((s) => {
        check?.();
        const live = s.decisions.find(
          (d) => d.id === recorded.id && d.projectId === id,
        );
        if (
          !live ||
          live.status !== "pending" ||
          live.expiresAt <= now ||
          live.version !== event.value.version
        )
          return { status: "superseded", reason: "card" };
        live.status = "cancelled";
        // The refusal is an owner operation: the automatic lane must not
        // follow this pool behind the owner's back (the commit clears the
        // marker on the next manual binding, the window decays naturally).
        const project = s.projects.find((x) => x.id === id);
        if (project) project.bindingFollowNoneAt = this.clock();
        return { status: "cancelled" };
      });
      if (outcome.status !== "cancelled") return outcome;
      await this.#bindingFollowNoneNotice(id, {
        kind: recorded.staleKind ?? "S1",
      });
      return { status: "cancelled" };
    }
    const token = (recorded.candidates ?? []).find(
      (c) => bindingFollowOptionId(c.handle) === choice,
    );
    if (!token) return { status: "superseded" };
    const result = await this.resolveBindingFollow(id, {
      trigger: "card",
      kind: recorded.staleKind ?? "S1",
      mode: "card",
      token,
      card: recorded,
      event,
      check,
    });
    if (result.status === "followed") return { status: "applied" };
    return result;
  }
  async #bindingFollowCommit(id, args) {
    const { trigger, kind, mode, token, card, event, view, rows, check } = args;
    const now = this.clock();
    const eventId = randomUUID();
    const automatic = trigger === "auto";
    const owned = ownedRuntimes.get(this);
    const outcome = await this.change((s) => {
      check?.();
      const p = s.projects.find((x) => x.id === id);
      if (!p || p.status !== "active")
        return { status: "refused", code: "inactive" };
      if (p.ownerTerminalHandoff) return { status: "refused", code: "handoff" };
      if (managedLegacyBlocked(this, id, undefined))
        return { status: "refused", code: "legacy" };
      const refusal = this.#bindingFollowClaudeRefusal(id);
      if (refusal) return { status: "refused", code: refusal };
      if (
        s.projects.some(
          (x) => x.id !== id && x.terminalHandle === token.handle,
        )
      )
        return { status: "refused", code: "handle-owned" };
      // CAS: the lane read the project once, before the fetches; anything
      // that moved the committed binding since then supersedes zero-write.
      if (bindingFollowNativeBinding(p) !== view.binding)
        return { status: "superseded", reason: "revised" };
      if (
        !Number.isSafeInteger(p.bindingRevision ?? 0) ||
        (p.bindingRevision ?? 0) >= Number.MAX_SAFE_INTEGER
      )
        return { status: "superseded", reason: "revised" };
      // master-owner-follow: a Master-seat successor lives in another
      // workspace — the follow re-points the project row onto the chosen
      // candidate's own workspace so every later fetch, send and bootstrap
      // addresses it. The row lookup doubles as the event's title source.
      const successorRow = view.candidateRows.find(
        (r) => r.handle === token.handle,
      );
      const nextWorktreeId = successorRow?.worktreeId ?? p.worktreeId;
      const nextWorkspacePath = successorRow?.worktreePath ?? p.workspacePath;
      const wsChanged =
        nextWorktreeId !== p.worktreeId ||
        nextWorkspacePath !== p.workspacePath;
      const changed =
        !(
          token.handle === p.terminalHandle &&
          token.agentIdentity === p.harness
        ) || wsChanged;
      if (
        changed &&
        now - (p.bindingChangedAt ?? -Infinity) <
          BINDING_FOLLOW_LIMITS.minIntervalMs
      )
        return { status: "refused", code: "interval" };
      if (
        automatic &&
        s.events.filter(
          (e) =>
            e.projectId === id &&
            e.kind === "binding-followed" &&
            e.automatic === true &&
            e.createdAt > now - BINDING_FOLLOW_LIMITS.noticeIntervalMs,
        ).length >= BINDING_FOLLOW_LIMITS.maxAutoPerDay
      )
        return { status: "refused", code: "quota" };
      if (card) {
        const live = s.decisions.find(
          (d) => d.id === card.id && d.projectId === id,
        );
        if (
          !live ||
          live.status !== "pending" ||
          live.expiresAt <= now ||
          live.version !== event.value.version
        )
          return { status: "superseded", reason: "card" };
        if (
          !(live.candidates ?? []).some((c) => isDeepStrictEqual(c, token))
        )
          return { status: "superseded", reason: "candidate-changed" };
      }
      // ---- writes (spec §4.2 1-12) ----
      // Preserve only original, authorized ordinary owner texts already
      // validated and buffered by this exact live Feishu generation.
      const pending = !changed || runtimeManaged.get(this)?.consume ||
          this.claudeTargetHeld(id)
        ? []
        : (owned?.bindingFollowPendingMessages?.(id) ?? []).filter((source) => {
            if (
              source.chatType !== "p2p" ||
              source.messageType !== "text" ||
              !source.text?.trim() ||
              source.text.trim().startsWith("/") ||
              !incomingAuthorized(p, source) ||
              managedLegacyBlocked(this, id, source)
            ) return false;
            try {
              return this.selectedTarget(p, source.chatId) === null;
            } catch {
              return false;
            }
          });
      const old = {
        terminalHandle: p.terminalHandle,
        workspacePath: p.workspacePath,
        worktreeId: p.worktreeId,
        harness: p.harness,
        revision: p.bindingRevision ?? 0,
      };
      p.terminalHandle = token.handle;
      if (token.agentIdentity !== p.harness) p.harness = token.agentIdentity;
      if (wsChanged) {
        p.worktreeId = nextWorktreeId;
        p.workspacePath = nextWorkspacePath;
      }
      // The user's latest hand decision supersedes an earlier 「都不是」
      // hold: a fresh manual binding releases the automatic lane again.
      if (changed && p.bindingFollowNoneAt !== undefined)
        delete p.bindingFollowNoneAt;
      p.bindingRevision = old.revision + 1;
      if (changed) {
        p.bindingLineage = [
          ...(p.bindingLineage ?? []),
          {
            terminalHandle: old.terminalHandle,
            workspacePath: old.workspacePath,
            worktreeId: old.worktreeId,
            harness: old.harness,
            revision: old.revision,
            followedAt: now,
          },
        ].slice(-BINDING_FOLLOW_LIMITS.lineageMax);
        p.bindingChangedAt = now;
      }
      p.bindingFollow = { eventId, token, trigger, mode, at: now };
      // Preferred identity vs deputy (master-owner-follow): a manual commit
      // records the owner's latest explicit choice; an automatic commit
      // never touches the preference and records the deputy state when the
      // receiver stands in for it.
      const deputy = bindingFollowApplyPreferred(p, {
        automatic,
        changed,
        handle: token.handle,
        harness: p.harness,
        title: successorRow?.title ?? "",
        source: trigger,
        at: now,
      });
      const preferredPicked =
        automatic &&
        mode === "auto-multi" &&
        p.bindingFollowPreferred?.kind === "terminal" &&
        view.candidates[0]?.handle === p.bindingFollowPreferred.handle;
      if (p.nativeSessions) delete p.nativeSessions.owner;
      if (p.nativeResetFences) delete p.nativeResetFences.owner;
      const oldBinding = {
        id: "owner",
        workspacePath: old.workspacePath,
        worktreeId: old.worktreeId,
        terminalHandle: old.terminalHandle,
        harness: old.harness,
      };
      const deadTarget = (t) =>
        t.terminalHandle === old.terminalHandle &&
        t.workspacePath === old.workspacePath &&
        t.worktreeId === old.worktreeId &&
        t.harness === old.harness;
      let forwarded = 0;
      let resent = 0;
      let firstForwardIndex = -1;
      const held = { submitted: 0, revoked: 0, reset: 0, other: 0 };
      if (changed) {
        // routing rebuild (§4.2 6); Master-seat rows count as known too —
        // explicit targets in the successor's own workspace survive.
        const known = [...rows, ...(view.masterRows ?? [])];
        const gone = (t) =>
          deadTarget(t) || !known.some((r) => r.handle === t.handle);
        const removed = new Set(
          (p.targets ?? []).filter(gone).map((t) => t.id),
        );
        if (p.targets) p.targets = p.targets.filter((t) => !gone(t));
        for (const key of Object.keys(p.chatTargets ?? {}))
          if (removed.has(p.chatTargets[key])) delete p.chatTargets[key];
        if (p.defaultTarget && removed.has(p.defaultTarget))
          delete p.defaultTarget;
        // pending non-native decision re-pin (§4.2 7)
        for (const d of s.decisions)
          if (
            d.projectId === id &&
            d.status === "pending" &&
            !d.native &&
            d.target &&
            this.sameTarget(d.target, oldBinding)
          )
            d.target = this.pinTarget(p);
        // onboarding observation sync (§4.2 8)
        for (const o of s.onboardings ?? [])
          if (o.projectId === id && o.bindingObservation) {
            o.bindingObservation.terminalHandle = token.handle;
            o.bindingObservation.harness = p.harness;
            o.bindingFollowedAt = now;
          }
        // draft recompute of the owner lane (§4.2 9); old bootstrap rows are
        // neither forwarded nor counted.
        s.deliveries.forEach((d, index) => {
          if (d.projectId !== id || !ownerLane(d, oldBinding)) return;
          if (d.kind === "bootstrap") return;
          if (forwardable(d, oldBinding)) {
            if (firstForwardIndex < 0) firstForwardIndex = index;
            forwarded += 1;
            if (d.failureNoticeSent) resent += 1;
            d.target = this.pinTarget(p);
            for (const key of [
              "sessionAnchor",
              "error",
              "errorCode",
              "failureNoticeSent",
              "startedAt",
            ])
              if (key in d) delete d[key];
            d.status = "queued";
            d.followedFrom = {
              terminalHandle: old.terminalHandle,
              harness: old.harness,
              bindingRevision: old.revision,
              at: now,
              eventId,
            };
            if (["message", "decision"].includes(d.kind))
              d.text = FORWARD_PREFIX + d.text;
          } else if (
            d.requestId !== undefined ||
            ["sending", "input_accepted", "turn_started", "uncertain"].includes(
              d.status,
            )
          )
            held.submitted += 1;
          else if (
            d.status === "cancelled" ||
            d.errorCode === "group_authorization_revoked"
          )
            held.revoked += 1;
          else if (d.contextReset) held.reset += 1;
          else if (d.status === "blocked") held.other += 1;
        });
      }
      // bootstrap for the successor (§4.2 10), ahead of the first forward
      if (changed) {
        const bootstrapDelivery = this.queueBootstrap(s, p, now, {
          push: false,
        });
        const at = s.deliveries.findIndex(
          (d) => d.followedFrom?.eventId === eventId,
        );
        if (at >= 0) s.deliveries.splice(at, 0, bootstrapDelivery);
        else s.deliveries.push(bootstrapDelivery);
        p.bindingFollowBootstrap = { deliveryId: bootstrapDelivery.id, eventId };
      }
      // The original source and its dedupe key commit with the new owner;
      // the successor transport drains these rows after its bootstrap.
      for (const source of pending)
        this.#recordIncomingText(s, p, source, {
          target: null, pinned: this.pinTarget(p),
        });
      // event (§4.2 11); the ordered multi follow records the deterministic
      // order and the chosen rank so the takeover stays auditable.
      const chosenRank = view.candidates.findIndex(
        (c) => c.handle === token.handle,
      );
      s.events.push({
        id: eventId,
        projectId: id,
        kind: "binding-followed",
        targetId: "owner",
        from: { terminalHandle: old.terminalHandle, harness: old.harness },
        to: {
          terminalHandle: token.handle,
          harness: token.agentIdentity,
          ptyId: token.ptyId,
          incarnationId: token.incarnationId,
          title: (successorRow?.title ?? "").slice(0, 80),
        },
        reason: kind,
        mode,
        trigger,
        automatic,
        changed,
        ...(mode === "auto-multi"
          ? {
              order: {
                by: preferredPicked
                  ? BINDING_FOLLOW_PREFERRED_ORDER
                  : BINDING_FOLLOW_ORDER,
                rank: chosenRank,
              },
            }
          : {}),
        ...(deputy ? { deputy } : {}),
        ...(!automatic && p.bindingFollowPreferred
          ? {
              preferred: {
                kind: p.bindingFollowPreferred.kind,
                handle: p.bindingFollowPreferred.handle ?? null,
              },
            }
          : {}),
        forwarded,
        held: { ...held },
        bootstrap: changed ? "queued" : "skipped",
        createdAt: now,
      });
      // notice (§4.2 12), same transaction as the event
      if (changed) {
        const noticeMode =
          automatic ? mode : mode === "auto-same" ? "manual" : mode;
        s.messages.push(
          this.#bindingFollowNoticeRow(
            p,
            bindingFollowAutoNoticeText({
              name: p.name,
              from: bindingFollowName(old.harness),
              to: bindingFollowName(p.harness),
              title: successorRow?.title ?? "",
              mode: noticeMode,
              forwarded,
              resent,
              held,
              // The ordering sentence is an automatic-takeover audit line; a
              // manual choice speaks for itself.
              poolSize: automatic ? view.candidates.length : undefined,
              wsChanged,
              // The deputy disclosure rides only when the receiver stands in
              // for a still-standing preferred identity.
              deputy: deputy
                ? {
                    ...deputy,
                    label: bindingFollowPreferredLabel(
                      p.bindingFollowPreferred,
                    ),
                  }
                : undefined,
              preferredFirst: preferredPicked,
            }),
            now,
            eventId + ":notice",
          ),
        );
        // A trigger from an authorized group chat also gets the short form.
        if (event?.chatType === "group" && event.chatId)
          s.messages.push({
            ...this.#bindingFollowNoticeRow(
              p,
              bindingFollowGroupNoticeText({
                name: p.name,
                from: bindingFollowName(old.harness),
                to: bindingFollowName(p.harness),
                forwarded,
              }),
              now,
              eventId + ":notice-group",
            ),
            chatId: event.chatId,
            ownerChat: false,
          });
      }
      if (card) {
        const live = s.decisions.find(
          (d) => d.id === card.id && d.projectId === id,
        );
        live.status = "resolved";
        live.choice = event.value.choice;
        live.resolvedBy = event.actorId;
        live.resolvedAt = now;
      }
      return { status: "followed", eventId, changed };
    });
    if (outcome.status !== "followed") {
      this.bindingFollowObserved.delete(id);
      if (outcome.status === "refused" && outcome.code === "quota")
        await this.#bindingFollowQuotaNotice(id);
      return outcome;
    }
    this.bindingFollowObserved.delete(id);
    if (owned?.resumeBindingFollow) {
      // Authority retirement closes the old connection during the commit.
      // Keep the rows queued and return from the old source before flushing.
      this.unreadyProjects.add(id);
      owned.resumeBindingFollow(id, outcome.eventId, (assertAuthority) =>
        this.serial(async () => {
          const check = () => {
            assertAuthority();
            assertLegacyRuntime(this, id, undefined);
            if (this.#bindingFollowClaudeRefusal(id)) throw managedRouteError();
          };
          check();
          await this.writeConnection(this.project(id));
          await this.connectNow(id, { [transportOnly]: true, check });
          await this.flushNow({ projectId: id, check });
        }),
      );
    } else {
      await this.writeConnection(this.project(id));
      await this.flushNow();
    }
    return outcome;
  }
  // Bootstrap settlement (spec §4.3): a failed successor bootstrap speaks in
  // the same change that clears the marker; delivered only clears it.
  async #bindingFollowBootstrapSettled(p, delivery, result) {
    const marker = this.project(p.id).bindingFollowBootstrap;
    if (!marker || marker.deliveryId !== delivery.id) return;
    const delivered = ["input_accepted", "turn_started"].includes(
      result.status,
    );
    await this.change((s) => {
      const project = s.projects.find((x) => x.id === p.id);
      if (
        !project?.bindingFollowBootstrap ||
        project.bindingFollowBootstrap.deliveryId !== delivery.id
      )
        return;
      delete project.bindingFollowBootstrap;
      if (delivered) return;
      const now = this.clock();
      const seen = project.bindingFollowNoticeAt?.bootstrap;
      if (
        Number.isFinite(seen) &&
        now - seen < BINDING_FOLLOW_LIMITS.noticeIntervalMs
      )
        return;
      project.bindingFollowNoticeAt = {
        ...(project.bindingFollowNoticeAt ?? {}),
        bootstrap: now,
      };
      const reason =
        result.status === "uncertain"
          ? "结果不明"
          : (result.error ?? result.errorCode ?? "提交被拒");
      s.messages.push(
        this.#bindingFollowNoticeRow(
          project,
          bindingFollowBootstrapFailedText({
            name: project.name,
            to: bindingFollowName(project.harness),
            reason,
          }),
          now,
          marker.eventId + ":bootstrap-failed",
        ),
      );
    });
    if (!delivered) await this.flushMessagesNow({ projectId: p.id });
  }
  async rebind(id, terminalHandle, options = {}) {
    if (this.project(id).ownerTerminalHandoff)
      throw new Error("负责人交接已登记。");
    if (!ownedRuntimes.has(this))
      return this.serial(() => this.rebindNow(id, terminalHandle, options));
    retireForRebind(this, id, terminalHandle);
    return this.serial(() => this.#rebindNow(id, terminalHandle, options));
  }
  async rebindNow(id, terminalHandle, options = {}) {
    if (this.project(id).ownerTerminalHandoff)
      throw new Error("负责人交接已登记。");
    retireForRebind(this, id, terminalHandle);
    return this.#rebindNow(id, terminalHandle, options);
  }
  async #rebindNow(id, terminalHandle, options = {}) {
    nonempty(terminalHandle, "会话");
    if (options.follow)
      return this.resolveBindingFollow(id, {
        trigger: options.follow.trigger ?? "panel",
        token: options.follow.token,
        card: options.follow.card,
        event: options.follow.event,
        check: options.follow.check,
      });
    // Panel rebind (§5.3): the same unified preconditions as every other
    // entry, refusals surface as thrown errors for the plugin UI.
    const outcome = await this.change((s) => {
      const p = s.projects.find((x) => x.id === id);
      if (!p || p.status !== "active")
        return { status: "refused", code: "inactive" };
      if (p.ownerTerminalHandoff) return { status: "refused", code: "handoff" };
      if (managedLegacyBlocked(this, id, undefined))
        return { status: "refused", code: "legacy" };
      const refusal = this.#bindingFollowClaudeRefusal(id);
      if (refusal) return { status: "refused", code: refusal };
      if (
        s.projects.some(
          (x) => x.id !== id && x.terminalHandle === terminalHandle,
        )
      )
        return { status: "refused", code: "handle-owned" };
      if (
        !Number.isSafeInteger(p.bindingRevision ?? 0) ||
        (p.bindingRevision ?? 0) >= Number.MAX_SAFE_INTEGER
      )
        return { status: "superseded", reason: "revised" };
      const now = this.clock();
      const old = {
        terminalHandle: p.terminalHandle,
        workspacePath: p.workspacePath,
        worktreeId: p.worktreeId,
        harness: p.harness,
        revision: p.bindingRevision ?? 0,
      };
      const changed = !(
        terminalHandle === old.terminalHandle &&
        (options.harness ?? old.harness) === old.harness
      );
      if (
        changed &&
        now - (p.bindingChangedAt ?? -Infinity) <
          BINDING_FOLLOW_LIMITS.minIntervalMs
      )
        return { status: "refused", code: "interval" };
      p.terminalHandle = terminalHandle;
      if (options.harness && options.harness !== p.harness)
        p.harness = options.harness;
      p.bindingRevision = old.revision + 1;
      if (p.nativeSessions) delete p.nativeSessions.owner;
      if (p.nativeResetFences) delete p.nativeResetFences.owner;
      p.bindingFollow = {
        token: { handle: terminalHandle, agentIdentity: p.harness },
        trigger: "panel",
        mode: "panel",
        at: now,
      };
      // Panel rebind (master-owner-follow): a manual commit records the
      // owner's latest explicit choice as the preferred identity and clears
      // any standing deputy — the receiver and the preference align again.
      // Re-committing the SAME terminal is itself an explicit terminal
      // choice: it clears a session preference too (M5).
      const hadSessionPreference = p.bindingFollowPreferred?.kind === "session";
      if (changed)
        bindingFollowApplyPreferred(p, {
          automatic: false,
          changed,
          handle: terminalHandle,
          harness: p.harness,
          title: "",
          source: "panel",
          at: now,
        });
      else if (hadSessionPreference) {
        delete p.bindingFollowPreferred;
        delete p.bindingFollowDeputy;
      }
      if (hadSessionPreference) this.#sessionMailRevokeSelection(s, p);
      if (changed) {
        p.bindingLineage = [
          ...(p.bindingLineage ?? []),
          {
            terminalHandle: old.terminalHandle,
            workspacePath: old.workspacePath,
            worktreeId: old.worktreeId,
            harness: old.harness,
            revision: old.revision,
            followedAt: now,
          },
        ].slice(-BINDING_FOLLOW_LIMITS.lineageMax);
        p.bindingChangedAt = now;
        // §4.2 6 (dead old-binding targets only — no terminal fetch here)
        const deadTarget = (t) =>
          t.terminalHandle === old.terminalHandle &&
          t.workspacePath === old.workspacePath &&
          t.worktreeId === old.worktreeId &&
          t.harness === old.harness;
        const removed = new Set(
          (p.targets ?? []).filter(deadTarget).map((t) => t.id),
        );
        if (p.targets) p.targets = p.targets.filter((t) => !deadTarget(t));
        for (const key of Object.keys(p.chatTargets ?? {}))
          if (removed.has(p.chatTargets[key])) delete p.chatTargets[key];
        if (p.defaultTarget && removed.has(p.defaultTarget))
          delete p.defaultTarget;
        // §4.2 7 pending non-native decision re-pin
        const oldBinding = {
          id: "owner",
          workspacePath: old.workspacePath,
          worktreeId: old.worktreeId,
          terminalHandle: old.terminalHandle,
          harness: old.harness,
        };
        for (const d of s.decisions)
          if (
            d.projectId === id &&
            d.status === "pending" &&
            !d.native &&
            d.target &&
            this.sameTarget(d.target, oldBinding)
          )
            d.target = this.pinTarget(p);
        // §4.2 8 onboarding observation sync
        for (const o of s.onboardings ?? [])
          if (o.projectId === id && o.bindingObservation) {
            o.bindingObservation.terminalHandle = terminalHandle;
            o.bindingObservation.harness = p.harness;
            o.bindingFollowedAt = now;
          }
        // §4.4: forwardables re-pinned (no prefix line), the rest of the
        // blocked rows stay blocked — nothing is requeued here.
        s.deliveries.forEach((d) => {
          if (d.projectId !== id || !ownerLane(d, oldBinding)) return;
          if (d.kind === "bootstrap") return;
          if (!forwardable(d, oldBinding)) return;
          d.target = this.pinTarget(p);
          for (const key of [
            "sessionAnchor",
            "error",
            "errorCode",
            "failureNoticeSent",
            "startedAt",
          ])
            if (key in d) delete d[key];
          d.status = "queued";
          d.followedFrom = {
            terminalHandle: old.terminalHandle,
            harness: old.harness,
            bindingRevision: old.revision,
            at: now,
          };
        });
      }
      return { status: "ok", changed };
    });
    if (outcome.status !== "ok") {
      const sentences = {
        inactive: "项目未在运行，不能重新绑定。",
        handoff: "负责人交接已登记。",
        legacy: "该项目在托管保护围栏下，不能重新绑定。",
        managed: "该项目已由托管 Claude 路由接管，不能重新绑定。",
        "handle-owned": "该终端已被其它项目绑定。",
        interval: "刚刚才切换过负责人，请在 60 秒后再试。",
      };
      throw new Error(
        outcome.status === "superseded"
          ? "绑定状态已变化，请刷新后重试。"
          : (sentences[outcome.code] ?? "不能重新绑定。"),
      );
    }
    // An orchestration terminal is allowed for a human, but the panel says so.
    let warning;
    if (typeof this.orca.listWorkerTerminals === "function") {
      try {
        const workers = await this.orca.listWorkerTerminals();
        if (workers.workerTerminals.has(terminalHandle))
          warning = "注意：该终端是编排任务终端";
      } catch {
        // Worker pages unavailable: allow, just without the warning.
      }
    }
    await this.writeConnection(this.project(id));
    await this.ensureBootstrapNow(id, true);
    await this.flushNow();
    return { changed: outcome.changed, ...(warning ? { warning } : {}) };
  }
  async close() {
    stopRuntimeAttempts(this);
    const ownership = ownedRuntimes.get(this);
    if (ownership) return ownership.close();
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
        [...connections].map((c) =>
          Promise.resolve()
            .then(() => c.close())
            .then(() => this.connecting.delete(c)),
        ),
      );
      // Startup waits race the stop signal, but submitted network work must
      // persist its final receipt before the worker can release its lock.
      await this.tail;
      // No new or queued runtime write may outlive this lock-owning instance.
      // Admitted transactions finish before main releases the worker lock.
      this.writesClosed = true;
      await this.store.drain();
    })();
    await this.closing;
  }
}

const runtimeManaged = new WeakMap(),
  runtimeManagedSources = new WeakMap();
const managedCoreSnapshot = Store.prototype.snapshot,
  managedCoreTransact = Store.prototype.transact;
const managedRuntimeSource = Symbol("original registered Runtime source");
const managedRouteError = () =>
  Object.assign(new Error("Managed Runtime route unavailable"), {
    code: "managed_route_blocked",
  });
function assertRuntimeManagedStore(runtime, writing = true) {
  const state = runtimeManaged.get(runtime);
  if (!state || (!state.consume && !state.storage && !state.identityBroken)) return;
  state.storage?.assertIdentity();
  const descriptor = Object.getOwnPropertyDescriptor(runtime, "store");
  if (
    !descriptor ||
    !Object.hasOwn(descriptor, "value") ||
    descriptor.value !== state.store
  )
    state.identityBroken = true;
  if (state.identityBroken || (writing && state.writeRefused))
    throw managedRouteError();
}
function managedRuntimeSnapshot(runtime) {
  assertRuntimeManagedStore(runtime, false);
  const state = runtimeManaged.get(runtime);
  return runtimeApply(managedCoreSnapshot, state.storage?.store ?? state.store, []);
}
function managedRuntimeTransact(runtime, fn) {
  assertRuntimeManagedStore(runtime);
  const state = runtimeManaged.get(runtime);
  const guarded = (draft) => {
    assertRuntimeManagedStore(runtime);
    const result = fn(draft);
    assertRuntimeManagedStore(runtime);
    return result;
  };
  return state.storage
    ? state.storage.transact(guarded)
    : runtimeApply(managedCoreTransact, state.store, [guarded]);
}
function managedAudienceMatches(binding, id, source) {
  if (ownerApproval(binding.approvalId))
    return binding.scope.projectId === id && ownerPilotClaimsSource(binding, source);
  return (
    binding.scope.projectId === id &&
    (!source?.chatId || source.chatId === binding.sourceAudience.externalChatId)
  );
}
function managedLegacyBlocked(runtime, id, source) {
  if (source?.chatType === "group" && claimsManagedGroup(runtime, id, source.chatId))
    return true;
  if (claimsManagedClaude(runtime, id, source)) return true;
  const local = runtimeManaged.get(runtime);
  if (
    [...(local?.fences.values() ?? [])].some((b) =>
      managedAudienceMatches(b, id, source),
    )
  )
    return true;
  let snapshot;
  try {
    snapshot = managedRuntimeSnapshot(runtime);
  } catch {
    if (local?.consume || local?.storage || local?.identityBroken)
      throw managedRouteError();
    snapshot = runtime.store.snapshot();
  }
  return (
    managedProjectBlocked(snapshot, id) ||
    (snapshot.ownerPilotLedger?.projectId === id && ownerPilotCommand(source?.text)) ||
    (snapshot.managedRuntimeRoutes?.activations ?? []).some((b) =>
      managedAudienceMatches(b, id, source),
    )
  );
}
function assertLegacyRuntime(runtime, id, source) {
  if (managedLegacyBlocked(runtime, id, source)) throw managedRouteError();
}
function beginLegacyRuntime(runtime, id, source) {
  const state = runtimeManaged.get(runtime);
  assertLegacyRuntime(runtime, id, source);
  if (!ownedRuntimes.has(runtime)) return;
  if (state.operations.size >= 128) {
    state.allUnknown = true;
    return;
  }
  const token = { id, chatId: source?.chatId, chatType: source?.chatType };
  state.operations.add(token);
  return token;
}
async function trackLegacyRuntimeIO(
  runtime,
  id,
  source,
  invoke,
  confirmed = (result) => result?.status !== "uncertain",
) {
  const state = runtimeManaged.get(runtime),
    token = beginLegacyRuntime(runtime, id, source);
  if (!token) return await invoke();
  try {
    const original = invoke();
    token.original = original;
    if (!types.isPromise(original)) throw managedRouteError();
    const result = await original;
    if (confirmed(result)) state.operations.delete(token);
    return result;
  } catch (error) {
    // Failure/rejection is not a native/journal cleanup receipt. Keep resources.
    if (types.isPromise(token.original)) {
      try {
        runtimeApply(runtimeThen, token.original, [() => {}, () => {}]);
      } catch {}
    }
    throw error;
  }
}
function assertRuntimeManagedCheck(check) {
  let result;
  try {
    result = check?.();
  } catch (error) {
    try {
      runtimeApply(runtimeThen, error, [() => {}, () => {}]);
    } catch {}
    throw managedRouteError();
  }
  if (result !== undefined) {
    try {
      runtimeApply(runtimeThen, result, [() => {}, () => {}]);
    } catch {}
    throw managedRouteError();
  }
}
function copyRuntimeSource(value) {
  let nodes = 0,
    bytes = 0;
  const copy = (v, depth = 0) => {
    if (++nodes > 8192 || depth > 12) throw managedRouteError();
    if (
      v === null ||
      typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v))
    )
      return v;
    if (typeof v === "string") {
      bytes += Buffer.byteLength(v);
      if (
        bytes > 1048576 ||
        !v.isWellFormed() ||
        v.includes("\0") ||
        Buffer.byteLength(v) > 1048576
      )
        throw managedRouteError();
      return v;
    }
    if (!v || typeof v !== "object" || types.isProxy(v))
      throw managedRouteError();
    const array = Array.isArray(v);
    if (
      Object.getPrototypeOf(v) !== (array ? Array.prototype : Object.prototype)
    )
      throw managedRouteError();
    const keys = Reflect.ownKeys(v);
    if (keys.length > 1024) throw managedRouteError();
    const out = array ? [] : {};
    let i = 0;
    for (const key of keys) {
      if (array && key === "length") continue;
      const d = Object.getOwnPropertyDescriptor(v, key);
      if (
        typeof key !== "string" ||
        !d.enumerable ||
        !Object.hasOwn(d, "value") ||
        (array && key !== String(i++))
      )
        throw managedRouteError();
      Object.defineProperty(out, key, {
        value: copy(d.value, depth + 1),
        enumerable: true,
      });
    }
    if (array && i !== v.length) throw managedRouteError();
    return Object.freeze(out);
  };
  const out = copy(value);
  if (Buffer.byteLength(JSON.stringify(out)) > 1048576)
    throw managedRouteError();
  return out;
}
function issueRuntimeManagedSource(
  runtime,
  id,
  event,
  intent,
  connection,
  check,
  current,
  attempt,
  originalCheck,
  ingressCurrent,
) {
  if (!runtimeManaged.get(runtime)?.consume || !ownedRuntimes.has(runtime))
    return;
  try {
    const captured = copyRuntimeSource(event);
    if (!isCanonicalFeishuInbound(captured)) return;
    const proof = Object.freeze({});
    const assertCurrent = () => {
      assertRuntimeManagedStore(runtime);
      assertRuntimeIntent(runtime, intent);
      check?.();
      assertRuntimeManagedStore(runtime);
      assertRuntimeIntent(runtime, intent);
      if (
        runtime.closed ||
        runtime.connections.get(id) !== connection ||
        !current()
      )
        throw managedRouteError();
    };
    runtimeManagedSources.set(proof, {
      runtime,
      id,
      event: captured,
      intent,
      connection,
      connections: runtime.connections,
      attempt,
      originalCheck,
      ingressCurrent,
      assertCurrent,
    });
    try {
      assertCurrent();
    } catch (error) {
      runtimeManagedSources.delete(proof);
      throw error;
    }
    return proof;
  } catch {
    return;
  }
}
const runtimeConnectionGet = Map.prototype.get;
// INTERNAL association from the original Runtime callback and its local fence.
// The returned passive assertion does not call the callback or read the Store.
export function claimRuntimeManagedOutboundSource(input) {
  if (!pilotShape(input, ["runtime", "proof", "binding"]))
    throw managedRouteError();
  const { runtime, proof, binding } = input,
    saved = runtimeManagedSources.get(proof),
    state = runtimeManaged.get(runtime),
    fence = state?.outboundFences.get(binding);
  if (
    !saved ||
    saved.runtime !== runtime ||
    !state?.consume ||
    !saved.attempt ||
    typeof saved.originalCheck !== "function" ||
    types.isProxy(binding) ||
    !fence ||
    fence.intent !== saved.intent ||
    fence.connections !== saved.connections ||
    fence.connection !== saved.connection
  )
    throw managedRouteError();
  const assertLocallyCurrent = (expected) => {
    const connections = Object.getOwnPropertyDescriptor(runtime, "connections"),
      closed = Object.getOwnPropertyDescriptor(runtime, "closed");
    if (
      expected !== saved.connection ||
      state.identityBroken ||
      state.writeRefused ||
      state.fences.get(fence.key) !== binding ||
      !closed ||
      !Object.hasOwn(closed, "value") ||
      closed.value !== false ||
      !connections ||
      !Object.hasOwn(connections, "value") ||
      connections.value !== saved.connections ||
      runtimeApply(runtimeConnectionGet, saved.connections, [saved.id]) !==
        saved.connection ||
      !saved.ingressCurrent()
    )
      throw managedRouteError();
    assertRuntimeWsAttemptCurrent({ runtime, attempt: saved.attempt });
  };
  assertLocallyCurrent(saved.connection);
  return Object.freeze({
    attempt: saved.attempt,
    callbackCheck: saved.originalCheck,
    event: saved.event,
    assertCurrent: saved.assertCurrent,
    assertLocallyCurrent,
  });
}
// INTERNAL trusted constructor only. This does not assert provider/auth readiness.
export function claimRuntimeManagedRoute({ runtime, consume }) {
  const state = runtimeManaged.get(runtime);
  if (
    !state ||
    !ownedRuntimes.has(runtime) ||
    state.consume ||
    typeof consume !== "function" ||
    types.isProxy(consume)
  )
    throw managedRouteError();
  const store = state.store;
  const descriptor = Object.getOwnPropertyDescriptor(runtime, "store");
  if (
    !descriptor ||
    !Object.hasOwn(descriptor, "value") ||
    descriptor.value !== store
  ) {
    state.identityBroken = true;
    throw managedRouteError();
  }
  const port = Object.freeze({
    store,
    snapshot() {
      assertRuntimeManagedStore(runtime, false);
      return managedRuntimeSnapshot(runtime);
    },
    transact(fn) {
      assertRuntimeManagedStore(runtime);
      return managedRuntimeTransact(runtime, fn);
    },
    refuseWrites() {
      state.writeRefused = true;
    },
    fence(binding) {
      assertRuntimeManagedStore(runtime);
      if (runtime.closed || state.fences.size >= 64) throw managedRouteError();
      const key = JSON.stringify([
        binding.scope.projectId,
        binding.scope.channelId,
      ]);
      if (state.fences.has(key)) throw managedRouteError();
      const intent = runtimeAttempts
          .get(runtime)
          ?.intents.get(binding.scope.projectId),
        connections = runtime.connections,
        connection = connections.get(binding.scope.projectId);
      state.fences.set(key, binding); // Deny synchronous admission BEFORE any await.
      state.outboundFences.set(binding, { key, intent, connections, connection });
      return Object.freeze({
        assertCurrent() {
          assertRuntimeManagedStore(runtime);
          assertRuntimeIntent(runtime, intent);
          if (
            !connection ||
            intent.appId !== binding.endpoint.appId ||
            runtime.closed ||
            runtime.connections.get(binding.scope.projectId) !== connection ||
            state.fences.get(key) !== binding
          )
            throw managedRouteError();
        },
        assertNoLegacyWork() {
          if (
            state.allUnknown ||
            (state.operations.size &&
              [...state.operations].some(
                (t) =>
                  t.id === binding.scope.projectId &&
                  (!t.chatId || (!ownerApproval(binding.approvalId) &&
                    t.chatId === binding.sourceAudience.externalChatId)),
              ))
          )
            throw managedRouteError();
        },
        readSource(proof) {
          if (
            !connection ||
            runtime.connections.get(binding.scope.projectId) !== connection
          )
            throw managedRouteError();
          const saved = runtimeManagedSources.get(proof);
          if (!saved || saved.runtime !== runtime || saved.intent !== intent)
            throw managedRouteError();
          saved.assertCurrent();
          return Object.freeze({
            event: saved.event,
            assertCurrent: saved.assertCurrent,
          });
        },
      });
    },
  });
  state.consume = consume;
  return port;
}

const RuntimePromise = Promise,
  runtimeThen = Promise.prototype.then,
  runtimeApply = Reflect.apply;
const runtimeSpecies = Object.freeze(
  Object.defineProperty(Object.create(null), Symbol.species, {
    value: RuntimePromise,
  }),
);
const runtimeControlHandlers = Object.freeze({
  card: Runtime.prototype.card,
  comment: Runtime.prototype.comment,
});
const rawOwnedMethods = new WeakMap();
function observeRuntimeIncoming(
  runtime,
  id,
  event,
  check,
  after,
  failed,
  source,
  assertInitializationIngress,
) {
  let yes, no;
  const result = new RuntimePromise((a, b) => {
    yes = a;
    no = b;
  });
  Object.defineProperty(result, "constructor", { value: runtimeSpecies });
  runtimeApply(runtimeThen, result, [() => {}, () => {}]);
  const error = () =>
    Object.assign(new Error("Runtime callback unavailable"), {
      code: "runtime_callback_unavailable",
    });
  const retain = (original) =>
    ownedRuntimes.get(runtime).retainConnectionSource(original);
  let method;
  try {
    const d = Object.getOwnPropertyDescriptor(runtime, "incoming");
    if (
      !d ||
      !Object.hasOwn(d, "value") ||
      typeof d.value !== "function" ||
      types.isProxy(d.value)
    )
      throw error();
    const saved = rawOwnedMethods.get(d.value);
    method = saved?.runtime === runtime ? saved.fn : d.value;
    check?.();
  } catch {
    no(error());
    return result;
  }
  let original;
  try {
    original = runtimeApply(method, runtime, [
      id,
      event,
      {
        check,
        [managedRuntimeSource]: source,
        [initializationIngress]: assertInitializationIngress,
      },
    ]);
  } catch (e) {
    retain(e);
    no(error());
    return result;
  }
  if (!types.isPromise(original)) {
    retain(original);
    no(error());
    return result;
  }
  try {
    // Actual owned incoming is called directly under the fresh Main callback
    // job, avoiding generic run/async-return assimilation before this observer.
    // Its native source has a closed same-stack creation/observation interval.
    runtimeApply(runtimeThen, original, [
      (raw) => {
        let safe;
        try {
          if (
            !raw ||
            types.isProxy(raw) ||
            Object.getPrototypeOf(raw) !== Object.prototype
          )
            throw error();
          const fields = Object.getOwnPropertyDescriptors(raw),
            status = fields.status;
          if (!status || !Object.hasOwn(status, "value")) throw error();
          const keys = Reflect.ownKeys(fields);
          if (
            ["received", "duplicate", "ignored"].includes(status.value) &&
            keys.length === 1
          )
            safe = { status: status.value };
          else if (
            status.value === "unsupported" &&
            keys.length === 2 &&
            fields.messageId &&
            Object.hasOwn(fields.messageId, "value") &&
            typeof fields.messageId.value === "string" &&
            fields.messageId.value.trim() &&
            fields.messageId.value.isWellFormed() &&
            !fields.messageId.value.includes("\0") &&
            Buffer.byteLength(fields.messageId.value) <= 512
          )
            safe = { status: "unsupported", messageId: fields.messageId.value };
          else throw error();
          const completion = after(safe);
          runtimeApply(runtimeThen, completion, [
            () => yes(safe),
            () => no(error()),
          ]);
        } catch {
          no(error());
        }
      },
      () => {
        try {
          check?.();
          const pending = failed();
          runtimeApply(runtimeThen, pending, [
            () => no(error()),
            () => no(error()),
          ]);
        } catch {
          no(error());
        }
      },
    ]);
  } catch {
    retain(original);
    no(error());
  }
  return result;
}
const ownedRuntimes = new WeakMap();
const runtimeAttempts = new WeakMap(),
  issuedAttempts = new WeakMap();
const connectionIntent = Symbol("owned connection intent");
const transportOnly = Symbol("transport-only replacement");
const noBusinessResume = Symbol("no business resume");
const pickerContinuation = Symbol("original picker continuation");
const connectPickerRuntime = Runtime.prototype.connectNow;
const attemptUnavailable = () =>
  Object.assign(new Error("Transport attempt unavailable"), {
    code: "transport_attempt_unavailable",
  });
function retireRuntimeIntent(state, id) {
  // Empty is not a stable identity: later valid operations must also revoke
  // failure/finalization projections whose live intent has already been removed.
  const epoch = Symbol();
  state.retirements.set(id, epoch);
  const intent = state.intents.get(id);
  if (intent) intent.cancelled = true;
  state.intents.delete(id);
  try {
    state.retireConnection?.(id);
  } catch {
    state.broken = true;
    throw attemptUnavailable();
  }
  return epoch;
}
function stopRuntimeAttempts(runtime) {
  const state = runtimeAttempts.get(runtime);
  if (!state || state.closed) return;
  state.closed = true;
  for (const id of state.intents.keys()) retireRuntimeIntent(state, id);
  state.unsubscribe?.();
}
function observeRuntimeGenerations(state, snapshot) {
  // Observe committed transport identity only. Owner/status/group/binding policy
  // remains the shared AuthorityTracker's responsibility, not this projection's.
  try {
    const projects = new Map();
    for (const p of snapshot().projects) {
      const generation = p.componentHealth?.transport?.generation ?? 0;
      if (
        typeof p.id !== "string" ||
        typeof p.appId !== "string" ||
        !Number.isSafeInteger(generation) ||
        generation < 0 ||
        projects.has(p.id)
      )
        throw attemptUnavailable();
      const previous = state.projects.get(p.id);
      const next =
        previous?.generation === generation && previous.appId === p.appId
          ? previous
          : { appId: p.appId, generation };
        next.connected = p.status === "active" && p.connectionStatus === "connected" &&
          p.componentHealth?.transport?.state === "connected";
      projects.set(p.id, next);
      if (next !== previous) {
        const intent = state.intents.get(p.id);
        // Only our exact pending Store mutation may advance its own projection.
        // External generation/app ABA retires it, even when final bytes match.
        if (
          intent &&
          intent.appId === p.appId &&
          ((intent.publishing === "initial" && !previous && generation === 0) ||
            (intent.publishing === "generation" &&
              previous === intent.observed &&
              generation === intent.generation))
        ) {
          intent.observed = next;
          intent.unpublished = false;
        } else retireRuntimeIntent(state, p.id);
      }
    }
    for (const id of state.projects.keys())
      if (!projects.has(id)) retireRuntimeIntent(state, id);
    state.projects = projects;
  } catch {
    state.broken = true;
    for (const id of state.intents.keys()) retireRuntimeIntent(state, id);
    state.projects.clear();
  }
}
function captureRuntimeIntent(runtime, id, initialProject) {
  if (!ownedRuntimes.has(runtime)) return;
  const state = runtimeAttempts.get(runtime),
    observed = state?.projects.get(id);
  if (!state || state.closed || state.broken) throw attemptUnavailable();
  if (!observed && !initialProject) throw new Error("项目不存在。");
  if (observed?.generation === Number.MAX_SAFE_INTEGER)
    throw attemptUnavailable();
  retireRuntimeIntent(state, id);
  const intent = {
    projectId: id,
    appId: observed?.appId ?? initialProject.appId,
    generation: (observed?.generation ?? 0) + 1,
    observed,
    unpublished: !observed,
    cancelled: false,
    publishing: null,
  };
  state.intents.set(id, intent);
  return intent;
}
function assertRuntimeIntent(runtime, intent) {
  // Passive private records only: no public Runtime fields or trusted callbacks.
  if (!ownedRuntimes.has(runtime)) return;
  const state = runtimeAttempts.get(runtime);
  if (
    !state ||
    !state.attached ||
    state.closed ||
    state.broken ||
    !intent ||
    intent.cancelled ||
    state.intents.get(intent.projectId) !== intent ||
    (!intent.unpublished &&
      state.projects.get(intent.projectId) !== intent.observed)
  )
    throw attemptUnavailable();
}
function runtimeIntentCurrent(runtime, intent) {
  try {
    assertRuntimeIntent(runtime, intent);
    return true;
  } catch {
    return false;
  }
}
function startupIntents(runtime) {
  if (!ownedRuntimes.has(runtime)) return;
  const intents = new Map();
  for (const p of runtime.store.snapshot().projects)
    if (p.status === "active")
      intents.set(p.id, captureRuntimeIntent(runtime, p.id));
  return intents;
}
function statusIntent(runtime, id, status) {
  if (!ownedRuntimes.has(runtime)) return;
  if (!["active", "paused", "archived"].includes(status))
    throw new Error("无效状态。");
  const state = runtimeAttempts.get(runtime);
  if (!state?.projects.has(id)) throw new Error("项目不存在。");
  if (status === "active") return captureRuntimeIntent(runtime, id);
  retireRuntimeIntent(state, id);
}
function retireForRebind(runtime, id, terminalHandle) {
  if (!ownedRuntimes.has(runtime)) return;
  nonempty(terminalHandle, "会话");
  const state = runtimeAttempts.get(runtime);
  if (!state?.projects.has(id)) throw new Error("项目不存在。");
  retireRuntimeIntent(state, id);
}
function issueRuntimeAttempt(runtime, intent) {
  assertRuntimeIntent(runtime, intent);
  if (intent.unpublished || intent.observed.generation !== intent.generation)
    throw attemptUnavailable();
  const attempt = Object.freeze({});
  issuedAttempts.set(attempt, {
    runtime,
    intent,
    identity: Object.freeze({
      projectId: intent.projectId,
      appId: intent.appId,
      generation: intent.generation,
    }),
  });
  return attempt;
}
function runtimeAttempt(input) {
  if (
    !input ||
    types.isProxy(input) ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== 2
  )
    throw attemptUnavailable();
  const r = Object.getOwnPropertyDescriptor(input, "runtime"),
    a = Object.getOwnPropertyDescriptor(input, "attempt");
  if (!r || !Object.hasOwn(r, "value") || !a || !Object.hasOwn(a, "value"))
    throw attemptUnavailable();
  const saved = issuedAttempts.get(a.value);
  if (!saved || saved.runtime !== r.value || !ownedRuntimes.has(r.value))
    throw attemptUnavailable();
  assertRuntimeIntent(r.value, saved.intent);
  return saved;
}
// INTERNAL passive identity/current intent only, not an I/O or authority permit.
export function runtimeWsAttemptIdentity(input) {
  return runtimeAttempt(input).identity;
}
export function assertRuntimeWsAttemptCurrent(input) {
  runtimeAttempt(input);
}
// INTERNAL trusted composition. Ports stay in module-private closures; no flag,
// route field or public receipt/owner capability is added to Runtime.
export function attachRuntimeOwnership(runtime, ports) {
  const state = runtimeAttempts.get(runtime);
  if (!state) throw attemptUnavailable();
  if (ownedRuntimes.has(runtime))
    throw new Error("Runtime ownership already attached");
  if (!ports || types.isProxy(ports)) throw attemptUnavailable();
  const producer = Object.getOwnPropertyDescriptor(ports, "connectionFactory");
  let matchedProducer;
  if (producer) {
    const factory = Object.getOwnPropertyDescriptor(
      runtime,
      "connectionFactory",
    );
    if (
      !Object.hasOwn(producer, "value") ||
      typeof producer.value !== "function" ||
      types.isProxy(producer.value) ||
      !factory ||
      !Object.hasOwn(factory, "value") ||
      factory.value !== producer.value
    )
      throw attemptUnavailable();
    matchedProducer = producer.value;
  }
  // Capture once. A public constructor flag, later ports mutation or a copied
  // field cannot select a no-secret descriptor or a replacement factory.
  const publisher = Object.getOwnPropertyDescriptor(ports, "publishConnection");
  if (publisher) {
    if (
      !matchedProducer || !Object.hasOwn(publisher, "value") ||
      typeof publisher.value !== "function" || types.isProxy(publisher.value)
    )
      throw attemptUnavailable();
    state.publishConnection = publisher.value;
  }
  state.connectionProducer = matchedProducer;
  ownedRuntimes.set(runtime, ports);
  state.retireConnection = ports.retireConnection;
  state.attached = true;
  const snapshot = runtime.store.snapshot.bind(runtime.store);
  observeRuntimeGenerations(state, snapshot);
  try {
    state.unsubscribe = runtime.store.subscribeCommitted(() =>
      observeRuntimeGenerations(state, snapshot),
    );
  } catch {
    state.broken = true;
  }
  const assertOpen = runtime.assertOpen.bind(runtime),
    change = runtime.change.bind(runtime);
  runtime.assertOpen = () => {
    ports.assertAdmission();
    assertOpen();
  };
  for (const name of Object.getOwnPropertyNames(Runtime.prototype)) {
    if (["constructor", "close", "change"].includes(name)) continue;
    const fn = runtime[name];
    if (
      typeof fn !== "function" ||
      (fn.constructor.name !== "AsyncFunction" && name !== "serial")
    )
      continue;
    const wrapped = (...args) => ports.run(() => fn.apply(runtime, args));
    rawOwnedMethods.set(wrapped, { runtime, fn });
    runtime[name] = wrapped;
  }

  runtime.change = (fn) => ports.receipt(() => change(fn));
  runtime.close = () => {
    stopRuntimeAttempts(runtime);
    return ports.close();
  };
  return Object.freeze({
    // Only the original trusted ownership controller receives this capability.
    // Main binds before returning its Runtime; no public Runtime option/method
    // or later facade mutation can install or replace these captured operations.
    bindManagedStore(input) {
      const managed = runtimeManaged.get(runtime);
      if (!input || types.isProxy(input) ||
          Object.getPrototypeOf(input) !== Object.prototype ||
          Reflect.ownKeys(input).length !== 3 ||
          !["store", "transact", "assertIdentity"].every((k) => {
            const d = Object.getOwnPropertyDescriptor(input, k);
            return d && Object.hasOwn(d, "value");
          }) || managed.storage || managed.consume || state.closed ||
          runtime.store !== managed.store ||
          typeof input.transact !== "function" || types.isProxy(input.transact) ||
          typeof input.assertIdentity !== "function" || types.isProxy(input.assertIdentity) ||
          types.isProxy(input.store) ||
          (!types.isProxy(managed.store) && input.store !== managed.store))
        throw managedRouteError();
      const captured = Object.freeze({
        store: input.store, transact: input.transact, assertIdentity: input.assertIdentity,
      });
      runtimeApply(managedCoreSnapshot, captured.store, []); // Actual Core private brand.
      if (captured.assertIdentity() !== undefined || managed.storage || managed.consume ||
          state.closed || runtime.store !== managed.store)
        throw managedRouteError();
      managed.storage = captured;
      assertRuntimeManagedStore(runtime);
    },
    stop() {
      stopRuntimeAttempts(runtime);
      runtime.closed = true;
      runtime.signalStop();
    },
    async drain() {
      await runtime.tail;
      runtime.writesClosed = true;
      await runtime.store.drain();
    },
  });
}

async function writeConnectionFile(runtime, p) {
  if (!runtime.endpoint) throw new Error("本机通讯服务未启动。");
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
  // Inspect this workspace's metadata, not an inherited alternate repository,
  // index, discovery boundary, or config override. Keep the host env unchanged.
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.toUpperCase().startsWith("GIT_"),
    ),
  );
  gitEnv.LC_ALL = "C";
  let gitPath;
  try {
    const { stdout } = await execute(
      "git",
      ["rev-parse", "--git-path", "info/exclude"],
      {
        cwd: p.workspacePath,
        shell: false,
        env: gitEnv,
      },
    );
    gitPath = stdout.trim();
  } catch (error) {
    if (!(await isPlainFolder(error, p.workspacePath)))
      throw new Error("无法为连接凭证设置 Git 排除规则。");
  }
  if (gitPath !== undefined) {
    let tracked;
    try {
      // Ignore rules do not protect files already in this worktree's index.
      // A successful empty result means untracked; every Git error must block.
      const { stdout } = await execute(
        "git",
        [
          "--literal-pathspecs",
          "ls-files",
          "--cached",
          "-z",
          "--",
          ".cingcing/connection.json",
        ],
        {
          cwd: p.workspacePath,
          shell: false,
          env: gitEnv,
        },
      );
      tracked = stdout.length > 0;
    } catch {
      throw new Error("无法检查连接凭证的 Git 跟踪状态。");
    }
    if (tracked) throw new Error("连接凭证已被 Git 跟踪，拒绝写入。");
    try {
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
    } catch {
      throw new Error("无法为连接凭证设置 Git 排除规则。");
    }
  }
  await writeFile(
    file,
    JSON.stringify({
      endpoint: runtime.endpoint,
      projectId: p.id,
      token: runtime.tokens.get(p.id),
    }),
    { mode: 0o600 },
  );
  await chmod(file, 0o600);
  return file;
}
