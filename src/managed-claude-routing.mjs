// Trusted, opt-in composition for the Claude private-chat route. The owner
// pilot, group routing, desktop sessions and ordinary plugin activation keep
// their own paths; only the listed projects' owner private chats are claimed.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ConversationStore } from "./conversation-store.mjs";
import {
  claudeLedgerStructure,
  claudeLedgerTrust,
  claudeLedgerUntrusted,
  ensureClaudeLedger,
} from "./managed-claude-ledger.mjs";
// The ledger identity's typed refusals and its trust reader, for the host
// that isolates this route alone when it meets one.
export { isClaudeLedgerRefusal, claudeLedgerTrust } from "./managed-claude-ledger.mjs";
import { claudeLedgerHandoverProjects } from "./managed-claude-ledger-identity.mjs";
import { createContextService } from "./context-service.mjs";
import { isCanonicalFeishuInbound } from "./feishu-inbound.mjs";
import { classifyProjectCreateIntent } from "./claude-project-create-intent.mjs";
import { createManagedConversationExecutor } from "./managed-conversation-executor.mjs";
import { createManagedProcessRegistry } from "./managed-process-registry.mjs";
import { createManagedProviderConfig } from "./managed-provider-config.mjs";
import { buildCodexInput } from "./codex-managed.mjs";
import { claudeCredentialRef, openClaudeSession } from "./claude-managed.mjs";
import { withStatusTag } from "./status-tag.mjs";
import { managedProjectBlocked } from "./authority-tracker.mjs";
import { ownerPilotCommand } from "./managed-owner-pilot-contract.mjs";
import {
  handoverDigest,
  ownerPilotHandoverInEffect,
  projectActivations,
} from "./managed-owner-pilot-handover.mjs";

export const claudeRuntimeOwner = "claude-dm-a";
export const claudeAgentId = "claude";
const key = (...parts) => JSON.stringify(parts);
// The identity shape every binding, profile and owner field must have.
export const isClaudeIdentity = (value) =>
  typeof value === "string" &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
const denied = () =>
  Object.assign(new Error("Claude private-chat authorization unavailable"), {
    code: "authorization_revoked",
  });
// A turn that settled without a model reply still owes the owner one Feishu
// sentence: the fixed notice for its settled code or state. The wording is a
// fixed table — never a path, an id or a stack.
export const claudeFailureNoticeText = (settled) => {
  const { code, state, outcome } = settled ?? {};
  if (state === "blocked" && code === "unsupported_version" && outcome === "not_submitted")
    return "【阻塞】当前 Claude Code 版本不受支持（unsupported_version）。这条消息未提交给模型。请联系管理员恢复受支持版本后发送新消息。";
  switch (code === "session_conflict" || code === "waiting_credentials" ? code : state) {
    case "waiting_credentials":
      return "【阻塞】这条消息没有执行：负责人凭据未就位。请联系协调线重新录入凭据后重发。";
    case "session_conflict":
      return "【阻塞】这条消息没有执行：上一轮对话尚未结束。请稍后重新发送。";
    case "interrupted":
      return "【阻塞】处理被中断，结果未知。请核对后决定是否重发。";
    case "uncertain":
    case "submitting":
    case "accepted":
      return "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。";
    case "failed":
      return "【阻塞】处理失败。请稍后重发；持续失败请联系协调线。";
    default:
      return `【阻塞】这条消息没有执行（状态：${state ?? "unknown"}，代码：${code ?? "unknown"}）。`;
  }
};
// The dedupe key for this route's own notices: deterministic per source, so a
// retried notice for the same source stays the same Feishu message.
export const claudeNoticeUuid = (kind, projectId, sourceKey) =>
  createHash("sha256").update(`${kind}:${projectId}:${sourceKey}`).digest("hex").slice(0, 32);
// The owner's explicit creation request is answered by the route alone, in
// fixed sentences — never a path, a stack or model text. The creation runs
// through the Lifecycle under the source project's identity; the receipt
// names the record the owner can find in the panel.
export const claudeProjectCreateClarifyText =
  "我可以直接为你创建项目，但这条消息里没有可用的项目名称。请直接发送：创建一个叫「项目名」的项目（可附「目标：……」说明目标）。";
export const claudeProjectCreateReceiptText = ({ id, name }) =>
  `已收到创建请求，正在创建项目「${name}」（登记号 ${id.slice(0, 8)}）。授权链接会发到本会话，请打开链接授权新项目的独立机器人；授权后自动初始化工作区并绑定负责人。`;
// The same source again — redelivered, or resumed after a restart — finds the
// record bound to its own message and reports that record's own state.
// It never promises a new creation.
export const claudeProjectCreateReconcileText = ({ id, name, status }) => {
  const record = `项目「${name}」`;
  const tag = `（登记号 ${id.slice(0, 8)}）`;
  const prefix = "已收到创建请求；";
  const suffix = "，未重复创建。";
  if (status === "authorizing" || status === "creating")
    return `${prefix}${record}已在创建中${tag}${suffix}进度以面板为准。`;
  if (status === "verifying" || status === "complete")
    return `${prefix}${record}已创建并登记${tag}${suffix}请在面板核对初始化状态。`;
  return `${prefix}${record}此前的创建未完成（${status ?? "unknown"}）${tag}${suffix}请先在面板核对已有资源，再决定是否重新发起。`;
};
export const claudeProjectCreateRefusedText = ({ name, message }) =>
  `未能创建项目「${name}」：${message}。未重复登记。`;
// The production start-notice threshold: a turn silent this long owes the
// owner one fixed "received and processing" sentence while it is still
// running. The composition may override it; nothing reads user settings.
export const claudeStartNoticeMs = 15000;
// The option's own validated upper bound for startNoticeMs (100..this).
export const CLAUDE_START_NOTICE_MAX_MS = 900000;
export const claudeStartNoticeText = "【执行中】已收到，正在处理。";
// A withdrawal that cannot confirm the drain refuses with this code: the
// record is untouched and the held sources take the path they had.
const drainUnconfirmed = (message = "Claude private-chat drain unconfirmed") =>
  Object.assign(new Error(message), { code: "claude_handover_drain_unconfirmed" });
// The bound a withdrawal gives an in-flight turn to finish on its own: a reply
// the model is still writing is worth waiting for, but not past the callback
// deadline the transport keeps for the sources held behind the boundary.
const WITHDRAW_GRACE_MS = 30_000;
const within = (promise, ms) =>
  Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise((resolve) => {
      setTimeout(() => resolve(false), ms).unref?.();
    }),
  ]);

// Product assembly for the rollback shape where this round's target is absent
// from a residual selection but another independently authorized project keeps
// its route. The ordinary Runtime admits each private source through one route,
// so the retained route alone would leave the switched target's anchor chat on
// the ordinary path. The suspended route owns only the named target's durable
// fence and claims; every other project stays with the retained route. Claims
// are the union of both readers: an old claim stays denied even when it belongs
// to the project whose new route is gone. Neither route's new-source policy is
// widened: the fence changes only the named project, and only in its anchor
// chat, while its Core decision remains in effect.
export function composeManagedClaudeRouting({ routing, suspended, projects }) {
  if (!routing || !suspended) throw new Error("Claude route composition unavailable");
  const fenced = new Set(projects);
  const routeFor = (projectId) => (fenced.has(projectId) ? suspended : routing);
  let closing;
  return Object.freeze({
    claims(projectId, chatId, messageId, text) {
      return (
        routeFor(projectId).claims(projectId, chatId, messageId, text) === true ||
        (routeFor(projectId) === routing
          ? suspended.claims(projectId, chatId, messageId, text) === true
          : routing.claims(projectId, chatId, messageId, text) === true)
      );
    },
    receive(projectId, event, transport) {
      return routeFor(projectId).receive(projectId, event, transport);
    },
    stage(projectId, event, appId) {
      return routeFor(projectId).stage?.(projectId, event, appId);
    },
    resume(projectId, transport) {
      return routeFor(projectId).resume?.(projectId, transport);
    },
    status(projectId) {
      return routeFor(projectId).status(projectId);
    },
    unserved(projectId, event, reason) {
      const route = routeFor(projectId);
      return typeof route.unserved === "function"
        ? route.unserved(projectId, event, reason)
        : null;
    },
    withdraw(projectId) {
      return routeFor(projectId).withdraw?.(projectId);
    },
    assertLedger() {
      suspended.assertLedger?.();
      routing.assertLedger?.();
    },
    projects() {
      return [
        ...new Set([
          ...(routing.projects?.() ?? []),
          ...(suspended.projects?.() ?? []),
          ...fenced,
        ]),
      ];
    },
    close() {
      if (closing) return closing;
      closing = Promise.allSettled([
        routing.close?.(),
        suspended.close?.(),
      ]).then((results) => {
        const refused = results.find((result) => result.status === "rejected");
        if (refused) throw refused.reason;
      });
      return closing;
    },
  });
}

// What a withdrawal settles, and what it refuses, from the ledger alone, once
// the project's sessions are stopped:
//  - every launch of the project's conversations stopped and every turn's
//    writer released: otherwise nothing is settled (the drain is unconfirmed);
//  - a turn that never completed — interrupted or cut off by the stop, or
//    ended before it — has no reply to send (only a completion creates one):
//    settled as never answered. A turn that completed is judged by its reply;
//  - a reply is either sent, or provably never attempted — its delivery is
//    pending with no attempt, the attempt being written in the very transition
//    that leaves pending. The latter is settled as unsent. A reply whose send
//    began and ended unknown (sending, uncertain) is a refusal for the operator
//    to reconcile: never a settlement, never a resend. A refusal names what it
//    is about — every unknown reply and every turn it leaves unsettled.
// A turn an earlier withdrawal settled is neither counted again nor refused.
// With `write` false this is the read-only audit of the same rules: what
// would be settled and what refuses, from the ledger alone, nothing written.
// Every refusal names the turns it leaves as it found them (`unsettled`, with
// the status each has in the ledger): what a refusal before the stop leaves
// running is not "interrupted" — it is a turn still in flight.
export function settleWithdrawnClaudeTurns(store, projectId, { write = true } = {}) {
  const turns = store.claudeTurns(projectId),
    launches = store.claudeLaunchesNotStopped(projectId),
    writer = turns.filter((turn) => turn.writerHeld),
    known = new Set(store.claudeWithdrawnTurns(projectId).map((t) => t.turnId)),
    settled = [],
    // Every reply whose send began and ended unknown, named one by one: what
    // a refusal tells the operator to reconcile.
    unconfirmed = [];
  for (const turn of turns) {
    if (turn.status === "completed" || known.has(turn.id)) continue;
    settled.push({ turnId: turn.id, kind: "interrupted", sourceKey: turn.sourceKey, status: turn.status });
  }
  for (const reply of store.claudeReplyDeliveries(projectId)) {
    if (reply.state === "sent" || known.has(reply.turnId)) continue;
    if (reply.state === "pending" && reply.attemptId === null) {
      settled.push({ turnId: reply.turnId, kind: "unsent", sourceKey: reply.sourceKey, status: "completed" });
      continue;
    }
    unconfirmed.push({
      turnId: reply.turnId,
      outboxId: reply.outboxId,
      sourceKey: reply.sourceKey,
      attemptId: reply.attemptId,
      state: reply.state,
    });
  }
  if (launches.length || writer.length)
    return {
      settled: [],
      refused: {
        code: "claude_handover_drain_unconfirmed",
        launches: launches.length,
        writer: writer.length,
        unknown: unconfirmed.length,
        unconfirmed,
        unsettled: settled,
      },
    };
  if (unconfirmed.length)
    return {
      settled: [],
      refused: {
        code: "claude_handover_send_unconfirmed",
        unknown: unconfirmed.length,
        unconfirmed,
        // What this refusal leaves as it found it: the turns that would have
        // been settled as never answered — cut off by the stop, or ended
        // before it — unsettled, uncounted, and named here.
        unsettled: settled,
      },
    };
  if (write) store.settleClaudeWithdrawnTurns(projectId, settled, Date.now());
  return { settled, refused: null };
}
// A settlement's refusal as the route throws it: the typed code, and what it
// names (the unknown replies and the turns left unsettled).
const drainRefusal = (refused) =>
  Object.assign(
    new Error(
      refused.code === "claude_handover_send_unconfirmed"
        ? "Claude private-chat send unconfirmed"
        : "Claude private-chat drain unconfirmed",
    ),
    refused,
  );
// A pre-check's refusal: the unknown deliveries it hit on (a subset of the
// audit's), and the turns the audit leaves as it found them. The live launch
// and the turn in flight are not the reason — the unknown delivery is.
const unknownRefusal = (audit, hits) =>
  drainRefusal({
    code: "claude_handover_send_unconfirmed",
    unknown: hits.length,
    unconfirmed: hits,
    unsettled: audit.refused?.unsettled ?? audit.settled,
  });
const profileKeys = [
  "id", "provider", "mode", "executable", "model",
  "contractVersion", "contract", "endpoint",
];
// Owner-pilot handoff. Core keeps the pilot anchor (ownerPilotLedger) forever,
// so the anchor project never enters this route on the ordinary terms. It
// enters only when two things agree on every snapshot: the persistent handover
// record Core validated (ownerPilotClaudeHandover, written by the trusted
// entry, in effect) and the proof the sealed proposal carries (the same anchor
// and activation digests). Either one alone refuses. The audience is the
// anchor's own private chat: the binding's owner, application and chat are
// the anchor's (a proposal may name the chat only to agree with it), so no
// other private chat of the same owner is ever claimed and the anchor chat is
// never swallowed by a misaddressed proposal. While in effect, a source
// executes only if the authenticated event's own creation time is at or after
// the recorded notBefore; pilot commands, sources recorded before the handover
// and sources without a valid time are kept out of this route for good and
// never handed back to the ordinary path.
const handoffKeys = ["version", "anchorDigest", "activationsDigest"];
function pilotHandoff(input, snapshot) {
  const { projectId, handoff } = input;
  const anchor = snapshot.ownerPilotLedger;
  if (anchor?.projectId !== projectId) {
    if (handoff !== undefined)
      throw new Error("Claude handoff names a project without the owner pilot anchor");
    return null;
  }
  if (
    !handoff || typeof handoff !== "object" ||
    Reflect.ownKeys(handoff).some((k) => !handoffKeys.includes(k)) ||
    handoff.version !== 1 ||
    !["anchorDigest", "activationsDigest"].every((k) => /^[a-f0-9]{64}$/.test(handoff[k] ?? ""))
  )
    throw new Error("Owner pilot project requires an explicit Claude handoff record");
  // The audience comes from the trusted anchor, never from the proposal.
  if (input.ownerId !== anchor.ownerId || input.appId !== anchor.appId)
    throw new Error("Claude handoff binding differs from the owner pilot anchor");
  if (input.chatId !== undefined && input.chatId !== anchor.chatId)
    throw new Error("Claude handoff chat differs from the owner pilot anchor");
  const activations = projectActivations(snapshot, projectId);
  if (handoverDigest(anchor) !== handoff.anchorDigest)
    throw new Error("Claude handoff anchor changed");
  if (handoverDigest(activations) !== handoff.activationsDigest)
    throw new Error("Owner pilot route is not formally closed as recorded");
  const live = ownerPilotHandoverInEffect(snapshot, projectId);
  if (!live) throw new Error("Owner pilot Claude handover is not in effect");
  if (live.anchorDigest !== handoff.anchorDigest || live.activationsDigest !== handoff.activationsDigest)
    throw new Error("Claude handoff differs from the persistent handover");
  return {
    projectId,
    chatId: anchor.chatId,
    ownerId: anchor.ownerId,
    appId: anchor.appId,
    anchorDigest: handoff.anchorDigest,
    activationsDigest: handoff.activationsDigest,
    notBefore: live.notBefore,
  };
}
// Sources the pilot recorded (activation sources) and sources Core recorded
// for the owner's private chat before the handoff (messages and ingress events).
function sealedSources(snapshot, projectId) {
  const fence = new Set();
  for (const activation of projectActivations(snapshot, projectId))
    for (const s of activation.sources ?? []) {
      if (isClaudeIdentity(s.sourceKey)) fence.add(s.sourceKey);
      if (isClaudeIdentity(s.eventId)) fence.add(s.eventId);
    }
  for (const m of snapshot.messages ?? [])
    if (m.projectId === projectId && m.direction === "inbound" && m.source?.chatType === "p2p") {
      if (isClaudeIdentity(m.source.messageId)) fence.add(m.source.messageId);
      if (isClaudeIdentity(m.source.eventId)) fence.add(m.source.eventId);
    }
  for (const e of snapshot.events ?? [])
    if (e.projectId === projectId && e.source?.chatType === "p2p") {
      if (isClaudeIdentity(e.source.messageId)) fence.add(e.source.messageId);
      if (isClaudeIdentity(e.source.eventId)) fence.add(e.source.eventId);
    }
  return fence;
}
const handoffCurrent = (handoff, snapshot) => {
  const live = ownerPilotHandoverInEffect(snapshot, handoff.projectId);
  return (
    live &&
    live.anchorDigest === handoff.anchorDigest &&
    live.activationsDigest === handoff.activationsDigest &&
    handoverDigest(snapshot.ownerPilotLedger) === handoff.anchorDigest &&
    handoverDigest(projectActivations(snapshot, handoff.projectId)) === handoff.activationsDigest
  );
};
// Why a handoff binding keeps a source out without executing it.
const fencedReason = (binding, event) =>
  binding.fence.has(event.messageId) || binding.fence.has(event.eventId)
    ? "sealed_source"
    : !Number.isSafeInteger(event.createdAt) || event.createdAt < 1
      ? "missing_time"
      : event.createdAt < binding.handoff.notBefore
        ? "before_handover"
        : null;

// Explicit selection: one private chat per project, bound to the project's
// owner and application. The workspace comes from the core project record.
function bindings(projects, profile, snapshot) {
  if (
    !profile || Reflect.ownKeys(profile).some((k) => !profileKeys.includes(k)) ||
    profile.provider !== "claude" ||
    !isClaudeIdentity(profile.id)
  )
    throw new Error("A Claude provider profile is required");
  // Composition-time: the executable must be openable before any ledger opens
  // or any source is claimed.
  try {
    if (!statSync(realpathSync(profile.executable)).isFile()) throw Error();
  } catch {
    throw new Error("Claude executable unavailable");
  }
  if (!Array.isArray(projects) || !projects.length || projects.length > 8)
    throw new Error("Claude private-chat bindings required");
  const byProject = new Map(),
    workspaces = new Set();
  for (const input of structuredClone(projects)) {
    const { projectId, ownerId, appId, chatId } = input;
    if (
      Reflect.ownKeys(input).some((k) => !["projectId", "ownerId", "appId", "chatId", "handoff"].includes(k)) ||
      ![projectId, ownerId, appId].every(isClaudeIdentity) ||
      (chatId !== undefined && !isClaudeIdentity(chatId)) ||
      byProject.has(projectId)
    )
      throw new Error("Invalid Claude private-chat binding");
    const project = snapshot.projects.find((p) => p.id === projectId);
    if (
      !project ||
      project.status !== "active" ||
      project.ownerId !== ownerId ||
      project.appId !== appId ||
      (project.brand ?? "feishu") !== "feishu" ||
      typeof project.workspacePath !== "string" ||
      !isAbsolute(project.workspacePath)
    )
      throw new Error("Claude private-chat binding does not match the project");
    let workspacePath;
    try {
      workspacePath = realpathSync(project.workspacePath);
      if (!statSync(workspacePath).isDirectory()) throw Error();
    } catch {
      throw new Error("Claude private-chat workspace unavailable");
    }
    if (workspaces.has(workspacePath))
      throw new Error("Each Claude private chat requires a distinct workspace");
    workspaces.add(workspacePath);
    const handoff = pilotHandoff(input, snapshot);
    // A handoff binding is pinned to the anchor's chat from the start; an
    // ordinary binding is pinned by its proposal, or by its first source.
    const boundChatId = handoff ? handoff.chatId : (chatId ?? null);
    const channelId = "dm:" + (boundChatId ?? ownerId);
    byProject.set(projectId, {
      projectId,
      channelId,
      chatId: boundChatId,
      ownerId,
      appId,
      workspacePath,
      approvalId:
        "claude-dm:" +
        createHash("sha256")
          .update(key(profile.id, projectId, channelId, ownerId, appId))
          .digest("hex"),
      ...(handoff && { handoff, fence: sealedSources(snapshot, projectId) }),
      enrollments: new Set(),
      jobs: new Map(),
      // Turns of one private chat are sequential: the next source is only
      // dispatched after the previous turn reached a terminal state and its
      // reply, if any, has a send receipt.
      chain: Promise.resolve(),
      authorized: false,
      retired: false,
      drained: false,
    });
  }
  return { byProject, workspaces };
}

/**
 * The service mode follows the profile: a fixture profile (the isolated
 * loopback model) runs as before, without any credential; the one live
 * exception is a Claude profile qualified by the provider config against the
 * reviewed gateway, whose project-bound credential the CLI adapter reads at
 * open time through `credentials.get` — never here, never at composition.
 */
export async function startManagedClaudeRouting(options) {
  if (
    !options ||
    Reflect.ownKeys(options).some(
      (k) =>
        !["file", "core", "projects", "profile", "observe", "turnTimeoutMs", "credentials", "startNoticeMs", "createFromChat", "assertExecutable"].includes(k),
    ) ||
    (options.observe !== undefined && typeof options.observe !== "function") ||
    (options.createFromChat !== undefined && typeof options.createFromChat !== "function") ||
    (options.assertExecutable !== undefined && typeof options.assertExecutable !== "function") ||
    (options.credentials !== undefined &&
      (typeof options.credentials !== "object" ||
        options.credentials === null ||
        typeof options.credentials.get !== "function")) ||
    (options.startNoticeMs !== undefined &&
      (!Number.isSafeInteger(options.startNoticeMs) ||
        options.startNoticeMs < 100 ||
        options.startNoticeMs > CLAUDE_START_NOTICE_MAX_MS))
  )
    throw new Error("Invalid Claude routing options");
  const { file, core, projects, profile, observe, turnTimeoutMs, credentials } = options;
  // The owner's explicit creation request is served by the route itself —
  // composed by the host with its own `createFromChat` (the Lifecycle under
  // the source project's identity); a composition without one keeps every
  // source on the model turn, exactly as before.
  const createFromChat = options.createFromChat ?? null;
  // The in-flight start notice threshold: how long a turn may stay silent
  // before the owner hears one fixed "received and processing" sentence.
  const startNoticeMs = options.startNoticeMs ?? claudeStartNoticeMs;
  const { byProject, workspaces } = bindings(projects, profile, core.snapshot());
  const live = profile.mode === "live";
  // A live profile can only launch through a credentials reader; without one
  // nothing is composed (never a route whose every launch would fail).
  if (live && !credentials) throw new Error("A credentials reader is required for a live Claude profile");
  // Every live launch derives its fixed credential reference from its project
  // and this profile; a binding whose ids cannot form one (a colon is the
  // reference's separator) would compose but fail every launch at open, so it
  // is refused here, before any ledger opens.
  if (live && [...byProject.values()].some((b) => !claudeCredentialRef(b.projectId, profile.id)))
    throw new Error("A live Claude profile needs a credential reference for every binding");
  const providerConfig = createManagedProviderConfig({
    mode: live ? "live" : "fixture",
    profiles: [profile],
    authorizedWorkspaces: [...workspaces],
    buildCodexInput,
  });
  // The ledger's identity comes first. Core's record and the file at the path
  // must agree before any route opens the file: the handover's composition
  // creates the ledger under a persisted intent (nothing at the path), or
  // verifies the fixed identity; any other composition verifies alone. A path
  // holding anything Core never recorded is refused with a typed refusal —
  // the caller isolates this route alone, never another project. Only after
  // that is the file opened for writing, and the opened file is compared with
  // the identity Core fixed.
  const handover =
    [...byProject.values()].find((b) => b.handoff)?.handoff.projectId ?? null;
  const trust = await ensureClaudeLedger({ file, core, handover });
  const store = new ConversationStore(file, { claudeRouting: true });
  if (trust.fileId && store.ledgerFileId !== trust.fileId) {
    store.close();
    throw Object.assign(
      new Error("The Claude ledger opened is not the file Core fixed"),
      { code: "claude_handover_ledger_replaced", detail: { fileId: trust.fileId } },
    );
  }
  const assertLedgerFile = () => {
    try {
      store.assertLedgerFile();
      // The record must still name this very file.
      if (trust.fileId && claudeLedgerTrust(core.snapshot(), file).fileId !== trust.fileId)
        throw Error();
    } catch {
      throw drainUnconfirmed("Claude private-chat ledger replaced");
    }
  };
  let contextService, controller;
  try {
    for (const binding of byProject.values()) {
      providerConfig.resolve({
        providerProfileId: profile.id,
        workspacePath: binding.workspacePath,
      });
      store.registerAgent({ projectId: binding.projectId, agentId: claudeAgentId });
      store.registerChannel({
        projectId: binding.projectId,
        channelId: binding.channelId,
        kind: "private",
        mainAgentId: claudeAgentId,
      });
    }
    contextService = await createContextService({ store });
    controller = createManagedConversationExecutor({
      store,
      contextService,
      providerConfig,
      runtimeOwner: claudeRuntimeOwner,
      providerFactory: (options) => {
        if (!live)
          return openClaudeSession({
            ...options,
            endpoint: profile.endpoint,
            observe,
            turnTimeoutMs,
          });
        // A live launch is bound to the one project whose workspace it runs
        // in (bindings require distinct workspaces): the adapter derives the
        // fixed credential reference from that project and this profile and
        // reads the value itself, once per launch.
        const binding = [...byProject.values()].find(
          (b) => b.workspacePath === options.cwd,
        );
        // Refused before the adapter is asked: nothing was started (the
        // executor releases such a launch only with the registry's proof too).
        if (!binding)
          throw Object.assign(new Error("Claude live launch outside its binding"), {
            code: "waiting_credentials",
            neverStarted: true,
          });
        return openClaudeSession({
          ...options,
          endpoint: profile.endpoint,
          observe,
          turnTimeoutMs,
          assertExecutable: options.assertExecutable,
          credential: {
            projectId: binding.projectId,
            profileId: profile.id,
            get: (key) => credentials.get(key),
          },
        });
      },
      processRegistry: createManagedProcessRegistry,
      retainGenericEnrollments: true,
      policy: {
        check({ scope, approvalId, sourceKey, actorId }) {
          const binding = byProject.get(scope.projectId);
          if (
            !binding ||
            scope.agentId !== claudeAgentId ||
            binding.approvalId !== approvalId
          )
            throw denied();
          if (sourceKey === undefined) return checkBinding(binding);
          const job = binding.jobs.get(sourceKey);
          if (!job || actorId !== binding.ownerId) throw denied();
          job.check();
        },
      },
    });
  } catch (error) {
    try {
      await contextService?.close();
    } finally {
      store.close();
    }
    throw error;
  }
  const outbox = store.managedOutboundState({ runtimeOwner: claudeRuntimeOwner });
  let closed = false,
    closing;
  const operations = new Set(),
    drainings = new Set();
  // A project stays claimed while active or draining; a claimed source stays
  // attributed to this route forever through its durable claim.
  // The core record may name the workspace through a symlinked temporary
  // path; the binding holds its real path, so compare canonical forms.
  const canonical = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  };
  const allowed = (binding, snapshot) =>
    !managedProjectBlocked(snapshot, binding.projectId) &&
    // The anchor project is eligible only through a current handoff record;
    // every other project must stay clear of the anchor and of every pilot
    // or managed activation.
    (binding.handoff
      ? handoffCurrent(binding.handoff, snapshot)
      : snapshot.ownerPilotLedger?.projectId !== binding.projectId &&
        !(snapshot.managedRuntimeRoutes?.activations ?? []).some(
          (b) => b.scope?.projectId === binding.projectId,
        )) &&
    snapshot.projects.some(
      (p) =>
        p.id === binding.projectId &&
        p.status === "active" &&
        p.appId === binding.appId &&
        p.ownerId === binding.ownerId &&
        (p.brand ?? "feishu") === "feishu" &&
        canonical(p.workspacePath) === binding.workspacePath,
    );
  const checkBinding = (binding) => {
    if (closed || binding.retired || !allowed(binding, core.snapshot()))
      throw denied();
  };
  // Stop the binding's sessions, keeping the enrollment: a later decision of
  // the same project binds the same conversation, and an enrollment revoked
  // here would make that route claim every new source and then refuse it.
  // One stop in flight at a time; a settled stop stops nothing that opened
  // since (a session of a binding whose withdrawal refused serves on), so
  // each call stops what runs then. Nothing else of the binding changes here
  // — whether it still serves is its retired flag alone. A stop the
  // controller cannot confirm is remembered, so a withdrawal that asked for
  // it refuses.
  const stopBinding = (binding) => {
    if (binding.stopping) return binding.stopping;
    const stopping = Promise.allSettled(
      [...binding.enrollments].map((enrollmentId) =>
        controller.stop({ enrollmentId, reason: "revoked" }, true),
      ),
    ).then((results) => {
      if (
        results.some((r) => r.status === "rejected" || r.value?.state === "orphaned")
      )
        binding.unconfirmed = true;
      drainings.delete(stopping);
      binding.stopping = null;
    });
    binding.stopping = stopping;
    drainings.add(stopping);
    void stopping.catch(() => {});
    return stopping;
  };
  // Stop new managed inbound, then drain or seal every in-flight session. Only
  // after that may a new source take the ordinary path; old claimed sources
  // never do. The retired binding itself is fenced by its own state and the
  // policy check; the enrollment stays (see stopBinding).
  const retire = (binding) => {
    if (binding.retired) return binding.draining ?? Promise.resolve();
    binding.retired = true;
    contextService.revokeChannel(binding);
    binding.draining = stopBinding(binding).then(() => {
      binding.drained = true;
    });
    return binding.draining;
  };
  const unsubscribe = core.subscribeCommitted(() => {
    const snapshot = core.snapshot();
    for (const binding of byProject.values()) {
      const authorized = allowed(binding, snapshot);
      if (binding.authorized && !authorized && !binding.retired) retire(binding);
      binding.authorized = authorized;
    }
  });
  const initial = core.snapshot();
  for (const binding of byProject.values()) binding.authorized = allowed(binding, initial);
  // A binding that is not authorized at composition never claims anything:
  // its sources stay with the ordinary path (and that path's own denials),
  // exactly as before the route was composed.
  for (const binding of byProject.values()) if (!binding.authorized) retire(binding);

  async function deliver(outboxId, binding, event, send, check) {
    check();
    const row = outbox.readStatus({ outboxId });
    const target = row.target;
    if (
      !target ||
      target.projectId !== binding.projectId ||
      target.channelId !== binding.channelId ||
      target.agentId !== claudeAgentId ||
      target.chatType !== "p2p" ||
      target.externalChatId !== event.chatId ||
      target.appId !== binding.appId ||
      target.endpointId !== binding.appId ||
      target.ownerId !== binding.ownerId ||
      target.bindingRevision !== 0 ||
      target.approvalId !== binding.approvalId ||
      target.actorId !== binding.ownerId ||
      // The outbound row names its canonical source key; sourceMessageId is
      // the ledger's own message identity, not the Feishu id.
      target.sourceKey !== event.messageId ||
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
      // The ledger's outbox row keeps the model's own text; the Feishu wire
      // alone carries the normalized tag. A finished turn can never stay
      // honestly 【执行中】.
      const { messageId } = await send(
        withStatusTag(row.result.text, { managedTurnComplete: true }),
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

  // The claim and the canonical event that must survive a transport loss are
  // one row, one write: the receipt the ingress callback settles on carries
  // the turn's own source with it. Over-cap payloads claim without one — the
  // receipt still stands, the resume strands visibly, nothing is guessed.
  const pendingPayload = (binding, event) => {
    try {
      const payload = JSON.stringify({ v: 1, approvalId: binding.approvalId, event });
      return Buffer.byteLength(payload) <= 262144 ? payload : null;
    } catch {
      return null;
    }
  };
  // The pending payload a claim carries, if this binding may still serve it:
  // the same audience checks the live path applies, plus the claim row's own
  // identity (channel, actor, both ids). Null means stranded — visible in the
  // ledger and the status counts, never replayed.
  const pendingEvent = (binding, source) => {
    let payload = null;
    try {
      payload =
        typeof source.pending_event === "string" ? JSON.parse(source.pending_event) : null;
    } catch {
      payload = null;
    }
    const event =
      payload?.v === 1 && payload.approvalId === binding.approvalId ? payload.event : null;
    if (
      !event ||
      source.channel !== binding.channelId ||
      source.actor_id !== binding.ownerId ||
      !isCanonicalFeishuInbound(event) ||
      event.chatType !== "p2p" ||
      event.messageType !== "text" ||
      event.messageId !== source.message_id ||
      event.eventId !== source.event_id ||
      event.actorId !== binding.ownerId ||
      (binding.chatId !== null && event.chatId !== binding.chatId) ||
      (binding.fence && (ownerPilotCommand(event.text) || fencedReason(binding, event)))
    )
      return null;
    return event;
  };
  // What a withdrawal's stop disposes, read from the ledger alone: the turns
  // a stop cut off that no settlement accounts yet, the sources the executor
  // refused before any launch with the session a cut or timed-out turn left
  // blocked (fenced with that code at the turn's own settlement, or still
  // carrying the dispatch refusal), the sources a withdrawal marked never
  // served, and the claims that were served through to an answer anyway.
  const lifetimeDispositions = (projectId) => ({
    interrupted: store.claudeInterruptedTurns(projectId),
    refused:
      store.claudeFencedSources(projectId).filter((r) => r.reason === "session_conflict")
        .length +
      store
        .claudeClaimedNeverStarted(projectId)
        .filter((r) => r.code === "session_conflict").length,
    neverServed: store.claudeWithdrawnBeforeTurn(projectId).length,
    drained: store.claudeTurns(projectId).filter((t) => t.status === "completed").length,
  });
  // The stop's OWN work, not the project's lifetime: the withdrawal
  // snapshots the ledger before its stop runs, and the counts are the
  // differences against that snapshot — an earlier stop or timeout keeps
  // what it cut, refused and served, and a later withdrawal re-snapshots.
  // neverServed is the withdrawal record's own count (the rows a withdrawal
  // marked), standing whatever binding reads it, across restarts too. A
  // route that never withdrew has no stop to name: interrupted, refused and
  // drained read zero. A refused withdrawal's stop has done its work before
  // it refuses, so both its refusal and status() name the same facts until
  // a later withdrawal settles them.
  const dispositions = (binding, projectId) => {
    const neverServed = store.claudeWithdrawnBeforeTurn(projectId).length;
    const pre = binding.preStop;
    if (!pre) return { interrupted: 0, refused: 0, neverServed, drained: 0 };
    const live = lifetimeDispositions(projectId);
    return {
      interrupted: live.interrupted.filter((turn) => !pre.interruptedIds.has(turn.id)).length,
      refused: Math.max(0, live.refused - pre.refused),
      neverServed,
      drained: Math.max(0, live.drained - pre.drained),
    };
  };
  // The withdrawal's own resolution. While it runs, the binding carries the
  // withdrawing flag, and the routing's session_conflict fence stays out of
  // that lane: a source refused behind the stop is recorded by the
  // withdrawal itself (withdrawn_before_turn), never fenced
  // session_conflict by the turn path — the two markings name different
  // deaths, and the withdrawal's ledger reads go by reason.
  const withdrawBinding = async (binding, projectId) => {
    assertLedgerFile();
    // Read-only, at once: a send that already ended unknown is a hit
    // whatever the chain does.
    const stood = settleWithdrawnClaudeTurns(store, projectId, { write: false });
    const ended = stood.refused?.unconfirmed?.filter((r) => r.state === "uncertain") ?? [];
    if (ended.length) throw unknownRefusal(stood, ended);
    const quiet = await within(binding.chain, WITHDRAW_GRACE_MS);
    // Read-only again, before anything is stopped. A send still in flight
    // may still end well, so with the bound expired and a turn running only
    // a send that ended unknown is a hit; with the chain quiet (no live send
    // left) a send still marked sending is one too: it ended without its
    // result.
    const pre = settleWithdrawnClaudeTurns(store, projectId, { write: false });
    const hits = pre.refused?.unconfirmed?.filter((r) => quiet || r.state === "uncertain") ?? [];
    if (hits.length) throw unknownRefusal(pre, hits);
    // Snapshot before the stop runs: whatever the ledger already disposed is
    // an earlier stop's or timeout's work, never this stop's own.
    const before = lifetimeDispositions(projectId);
    binding.preStop = {
      interruptedIds: new Set(before.interrupted.map((turn) => turn.id)),
      refused: before.refused,
      drained: before.drained,
    };
    await stopBinding(binding);
    // The stop settles the turns it cut off. What remains of the chain gets
    // the same bound to go quiet: a send in flight, ending within its own
    // timeout; a source already queued behind the cut-off turns, dispatched
    // after the stop on the controller's own terms (a new session once the
    // stop released the fenced one, otherwise session_conflict and no turn).
    // Still busy past it: refused, nothing settled. The refusal is not a
    // no-op: the stop above has already cut the turns that were in flight
    // and let the executor dispose of the sources queued behind them. It
    // names what was lost the way status() keeps naming it — the cut
    // turns, the sources refused before any launch, the sources marked
    // never served, the claims served through anyway — so the operator
    // reconciles from the dispositions, not from silence.
    if (!(await within(binding.chain, WITHDRAW_GRACE_MS)))
      throw Object.assign(new Error("Claude private-chat turn still in flight"), {
        code: "claude_handover_turn_in_flight",
        ...dispositions(binding, projectId),
      });
    assertLedgerFile();
    // A source the route claimed that provably never started — one that
    // reached the route behind a turn the stop cut off: its claim was
    // written at receipt (a source queues with its claim, never at turn
    // start), and its dispatch was refused before any launch (or never
    // made): no model request, no reply, no turn. Marked as never served,
    // durably and visibly, before the settlement reads the ledger.
    // Its claim stands: the source stays deduped (a redelivery is a
    // duplicate, never a replay), and stays off the ordinary path.
    const neverStarted = store.claudeClaimedNeverStarted(projectId);
    for (const source of neverStarted)
      store.fenceClaudeSource({
        projectId,
        channelId: binding.channelId,
        messageId: source.message_id,
        eventId: source.event_id,
        reason: "withdrawn_before_turn",
        fencedAt: Date.now(),
      });
    if (binding.unconfirmed) throw drainUnconfirmed();
    const drained = settleWithdrawnClaudeTurns(store, projectId);
    if (drained.refused) throw drainRefusal(drained.refused);
    // Audited again, read-only: the settlement left nothing to settle and
    // nothing unknown.
    const again = settleWithdrawnClaudeTurns(store, projectId, { write: false });
    if (again.refused || again.settled.length)
      throw drainUnconfirmed("Claude private-chat settlement unconfirmed after writing");
    await retire(binding);
    assertLedgerFile();
    return { abandoned: drained.settled.length, neverServed: neverStarted.length };
  };
  // One claimed source, queued in the binding's turn order. A rejected turn
  // is its caller's result, never the next source's start.
  const enqueue = (binding, event, transport) => {
    const previous = binding.chain;
    const run = previous.then(
      () => turn(binding, event, transport),
      () => turn(binding, event, transport),
    );
    binding.chain = run.catch(() => {});
    return run;
  };
  // A background turn: tracked for close(), observed when it settles. The
  // ingress callback has long returned by then — the settled turn is an
  // observation for the owner's measurements, never a business receipt.
  const track = (projectId, messageId, run) => {
    const operation = run.catch((error) => {
      if (error?.code === "authorization_revoked") return { status: "ignored" };
      throw error;
    });
    operations.add(operation);
    operation.finally(() => operations.delete(operation)).catch(() => {});
    if (observe)
      operation.then((settled) => {
        try {
          observe(
            Object.freeze({
              kind: "settled",
              projectId,
              messageId,
              ...settled,
            }),
          );
        } catch {}
      });
  };

  function route(binding, event, transport, defer = false) {
    if (closed || binding.retired || !binding.authorized) return { status: "ignored" };
    if (
      !isCanonicalFeishuInbound(event) ||
      event.chatType !== "p2p" ||
      event.messageType !== "text" ||
      event.actorId !== binding.ownerId ||
      (binding.chatId !== null && event.chatId !== binding.chatId) ||
      transport.appId !== binding.appId
    )
      return { status: "ignored" };
    // A handoff binding keeps pilot commands, every source sealed before the
    // handover and every source without a valid time at or after notBefore
    // out of this route for good, and never hands them to the ordinary path.
    if (binding.fence) {
      if (ownerPilotCommand(event.text)) return { status: "ignored" };
      const reason = fencedReason(binding, event);
      if (reason) {
        store.fenceClaudeSource({
          projectId: binding.projectId,
          channelId: binding.channelId,
          messageId: event.messageId,
          eventId: event.eventId,
          reason,
          fencedAt: Date.now(),
        });
        return { status: "ignored" };
      }
    }
    // The claim is durable and ordered ahead of the turn it authorizes, so a
    // redelivered source is a duplicate even while the first copy is queued.
    // The receipt is written HERE — synchronously, with the event it must
    // carry — so the ingress callback settles before any turn runs and the
    // host's callback deadline never waits behind a model. The turn is the
    // claim's consequence, run in the background on the binding's order.
    const sourceKey = event.messageId;
    if (binding.jobs.has(sourceKey) || store.hasClaudeSource(binding.projectId, sourceKey))
      return { status: "duplicate" };
    const pendingEvent = pendingPayload(binding, event);
    if (defer && pendingEvent === null) return { status: "ignored" };
    const claimed = store.claimClaudeSource({
      projectId: binding.projectId,
      channelId: binding.channelId,
      messageId: sourceKey,
      eventId: event.eventId,
      actorId: event.actorId,
      claimedAt: Date.now(),
      pendingEvent,
    });
    if (!claimed) return { status: "duplicate" };
    if (defer) return { status: "received" };
    binding.jobs.set(sourceKey, { check: null });
    const run = enqueue(binding, event, transport);
    return { status: "received", run };
  }

  // The owner's explicit creation request (classifyProjectCreateIntent on the
  // stored canonical event — the same decision for a live, a resumed and a
  // redelivered copy), served by the route alone: no enrollment, no dispatch,
  // no model turn, no tool for the session. Who consumes the raw source and
  // where it is recorded: route() claimed it (claude_dm_sources, with the
  // event), the onboarding row carries sourceMessageId = this message, and
  // the fence (claude_fenced_sources) is written only after the owner was
  // told. A turn that dies between the creation and the fence leaves the
  // claim resumable: the next live transport finds the row by its message
  // and only reconciles — a source creates at most once, whatever the
  // retries, the redeliveries and the restarts. Fenced, the source leaves
  // resume/resumable for good; a redelivery is a duplicate through its claim.
  async function projectCreate(binding, event, intent, send, check) {
    const sourceKey = event.messageId;
    let text, reason, creation;
    if (intent.kind === "clarify") {
      text = claudeProjectCreateClarifyText;
      reason = "project_create_clarify";
      creation = "clarify";
    } else {
      const existing = core
        .snapshot()
        .onboardings?.find(
          (row) =>
            row.sourceProjectId === binding.projectId && row.sourceMessageId === sourceKey,
        );
      if (existing) {
        text = claudeProjectCreateReconcileText({
          id: existing.id,
          name: existing.name,
          status: existing.status,
        });
        reason = "project_create";
        creation = "existing";
      } else {
        check();
        try {
          const row = await createFromChat(binding.projectId, {
            name: intent.name,
            brief: intent.brief,
            sourceMessageId: sourceKey,
          });
          text = claudeProjectCreateReceiptText({ id: row.id, name: intent.name });
          reason = "project_create";
          creation = "created";
        } catch (error) {
          // The Lifecycle's own refusal (same name, invalid input, source
          // not active): nothing was registered, the owner hears why. The
          // Lifecycle raises it after its transaction, so the refusal leaves
          // the host's write gate intact.
          text = claudeProjectCreateRefusedText({
            name: intent.name,
            message:
              typeof error?.message === "string" && error.message.length <= 200
                ? error.message
                : "创建未开始",
          });
          reason = "project_create_refused";
          creation = "refused";
        }
      }
    }
    let notice = "failed";
    try {
      check();
      await send(
        text,
        claudeNoticeUuid(`claude-project-create-${creation}`, binding.projectId, sourceKey),
      );
      notice = "sent";
    } catch (error) {
      if (error?.code === "authorization_revoked") throw error;
    }
    if (notice === "sent")
      store.fenceClaudeSource({
        projectId: binding.projectId,
        channelId: binding.channelId,
        messageId: sourceKey,
        eventId: event.eventId,
        reason,
        fencedAt: Date.now(),
      });
    return { status: "received", delivery: "none", creation, notice, startNotice: "skipped" };
  }

  // One claimed source, executed in the binding's turn order. Its claim was
  // written when the source was received — by route() for a live delivery,
  // or before this process ever ran for a resumed one.
  async function turn(binding, event, transport) {
    const check = () => {
      transport.check();
      checkBinding(binding);
    };
    const sourceKey = event.messageId;
    if (closed || binding.retired || !binding.authorized) return { status: "ignored" };
    check();
    binding.chatId ??= event.chatId;
    const send = (text, uuid) =>
      transport.sendText({
        receiveId: event.chatId,
        receiveIdType: "chat_id",
        text,
        uuid,
      }, check);
    binding.jobs.set(sourceKey, { check });
    try {
      // An explicit creation request is this route's own, decided on the
      // stored event before any session opens (see projectCreate).
      if (createFromChat) {
        const intent = classifyProjectCreateIntent(event);
        if (intent.kind !== "conversation")
          return await projectCreate(binding, event, intent, send, check);
      }
      let admission;
      try {
        const { enrollmentId } = await controller.enroll({
          scope: { projectId: binding.projectId, channelId: binding.channelId, agentId: claudeAgentId },
          approvalId: binding.approvalId,
          authorizationVersion: 1,
          workspacePath: binding.workspacePath,
          providerProfileId: profile.id,
          origin: "new-owned",
          accessMode: "read-only",
          audience: "new",
        });
        binding.enrollments.add(enrollmentId);
        check();
        admission = await controller.dispatch({
          enrollmentId,
          authorizationVersion: 1,
          sourceKey,
          actorId: binding.ownerId,
          body: event.text,
          references: [],
          target: { ownerId: binding.ownerId, endpointId: binding.appId },
          sendTarget: {
            approvalId: binding.approvalId,
            approvalRevision: 1,
            bindingRevision: 0,
            appId: binding.appId,
            brand: "feishu",
            externalChatId: event.chatId,
            chatType: "p2p",
            targetId: event.chatId,
          },
        });
      } catch (error) {
        // The claim is durable but nothing was enrolled, dispatched, launched
        // or submitted: this source owes the owner the same single fixed
        // blocked sentence as any other settle without a reply — through the
        // same notice path, never silence. The turn stays out of the ledger.
        let notice = "skipped";
        try {
          check();
          await send(
            claudeFailureNoticeText({ state: "blocked", code: error.code }),
            claudeNoticeUuid("claude-failure-notice", binding.projectId, sourceKey),
          );
          notice = "sent";
        } catch {
          notice = "failed";
        }
        return {
          status: "received",
          delivery: "none",
          state: "blocked",
          code: error.code,
          notice,
          // The start-notice threshold was never armed on this path.
          startNotice: "skipped",
        };
      }
      if (admission.state === "duplicate") return { status: "duplicate" };
      // One fixed "received and processing" notice while the turn is still in
      // flight: armed after a non-duplicate admission, fired only before the
      // settle (cleared in the same breath the wait resolves, so it can never
      // follow the outcome), no outbox row is written for it. The send stays
      // in flight on its own promise — never an unhandled rejection — and the
      // turn awaits that promise after the settle, so the owner reads the
      // verdict only after the in-flight sentence resolved, in wire order.
      // Its result is observed on the record as sent | failed, skipped when
      // the threshold never fired.
      let startNotice = "skipped";
      let startNoticeInFlight = null;
      const startTimer = setTimeout(() => {
        startNoticeInFlight = send(
          claudeStartNoticeText,
          claudeNoticeUuid("claude-start-notice", binding.projectId, sourceKey),
        ).then(
          () => {
            startNotice = "sent";
          },
          () => {
            startNotice = "failed";
          },
        );
      }, startNoticeMs);
      startTimer.unref?.();
      let settled;
      try {
        settled = await controller.wait({ dispatchId: admission.dispatchId });
      } finally {
        clearTimeout(startTimer);
      }
      await startNoticeInFlight;
      if (settled.outboxId) {
        const delivery = await deliver(settled.outboxId, binding, event, send, check);
        return {
          status: "received",
          delivery,
          dispatchId: admission.dispatchId,
          startNotice,
        };
      }
      // A dispatch the executor refused before any launch or turn — the
      // session a timed-out or cut-off turn left blocked is this source's
      // verdict. The durable claim plus the enrollment's dedup make every
      // later attempt a duplicate for good, so this source will never be
      // served on this binding and must never count resumable. Fenced with
      // the refusal's own code: kept out without a turn, durable and
      // visible, never replayed — the owner's resend is a new message.
      // A withdrawal being resolved marks its own never-started sources
      // (withdrawn_before_turn), so while binding.withdrawing this fence
      // stays out of that lane.
      if (
        settled.code === "session_conflict" &&
        !settled.turnId &&
        !settled.outboxId &&
        !binding.withdrawing
      )
        store.fenceClaudeSource({
          projectId: binding.projectId,
          channelId: binding.channelId,
          messageId: sourceKey,
          eventId: event.eventId,
          reason: "session_conflict",
          fencedAt: Date.now(),
        });
      // No model reply to send: report the durable state, never invent text —
      // the notice is the one fixed sentence for this settled code/state, so
      // the owner hears about the failure instead of silence. The fence above
      // is written before any notice, and a notice that cannot be sent leaves
      // the return untouched.
      let notice = "skipped";
      try {
        check();
        await send(
          claudeFailureNoticeText(settled),
          claudeNoticeUuid("claude-failure-notice", binding.projectId, sourceKey),
        );
        notice = "sent";
      } catch {
        notice = "failed";
      }
      return {
        status: "received",
        delivery: "none",
        state: settled.state,
        code: settled.code,
        ...(settled.outcome ? { outcome: settled.outcome } : {}),
        dispatchId: admission.dispatchId,
        notice,
        startNotice,
      };
    } finally {
      binding.jobs.delete(sourceKey);
    }
  }

  const service = Object.freeze({
    projects() {
      if (closed) return [];
      // Keep the anchor fenced between drain and durable withdrawal.
      // An unconfirmed drain still holds the binding.
      return [...byProject.values()]
        .filter((binding) =>
          !binding.drained ||
          binding.unconfirmed ||
          (binding.handoff &&
            ownerPilotHandoverInEffect(core.snapshot(), binding.projectId)),
        )
        .map((binding) => binding.projectId);
    },
    // Synchronous audience test for the ordinary path's deny gate. Pilot
    // commands answer false so the ordinary path denies them exactly as it
    // did before the handover; every other private source of an authorized,
    // undrained binding is this route's to admit or to fence. A pinned
    // binding claims only its own chat: another private chat of the same
    // owner stays with the ordinary path instead of being swallowed here.
    claims(projectId, chatId, messageId, text) {
      if (closed) return false;
      if (store.hasClaudeSource(projectId, messageId)) return true;
      const binding = byProject.get(projectId);
      if (!binding || binding.drained) return false;
      if (binding.chatId !== null && chatId !== binding.chatId) return false;
      return !ownerPilotCommand(text);
    },
    // A private-chat source that waited at the handover boundary on a transport
    // which terminated or was replaced before the route attached never re-enters:
    // the route records it as kept out without a turn. A source the binding
    // would have sealed keeps its seal reason; any other is the unserved record
    // — correlatable, visible, and never a claim, so a redelivery on a healthy
    // transport is still its one service. Null when this route cannot vouch for
    // the source: nothing is recorded and its receipt stays unconfirmed.
    unserved(projectId, event, reason) {
      const binding = byProject.get(projectId);
      if (closed || !binding || binding.retired || !binding.authorized) return null;
      if (
        !isCanonicalFeishuInbound(event) ||
        event.chatType !== "p2p" ||
        event.messageType !== "text" ||
        event.actorId !== binding.ownerId ||
        (binding.chatId !== null && event.chatId !== binding.chatId) ||
        // A pilot command is never this route's.
        ownerPilotCommand(event.text)
      )
        return null;
      // Another copy already claimed the source on a healthy transport.
      if (binding.jobs.has(event.messageId) || store.hasClaudeSource(projectId, event.messageId))
        return { status: "duplicate" };
      store.fenceClaudeSource({
        projectId,
        channelId: binding.channelId,
        messageId: event.messageId,
        eventId: event.eventId,
        reason: binding.fence ? (fencedReason(binding, event) ?? reason) : reason,
        fencedAt: Date.now(),
      });
      return { status: "ignored" };
    },
    receive(projectId, event, transport) {
      if (closed) return Promise.resolve({ status: "ignored" });
      const binding = byProject.get(projectId);
      if (!binding) return Promise.resolve({ status: "ignored" });
      // The ingress callback result is the protocol disposition only: the
      // owned Feishu callback admits exactly { status }, and it settles on
      // the durable receipt route() wrote — never behind the model turn,
      // which runs in the background, tracked for close() and observed when
      // it settles.
      let settled;
      try {
        settled = route(binding, event, transport);
      } catch (error) {
        if (error?.code === "authorization_revoked") return Promise.resolve({ status: "ignored" });
        return Promise.reject(error);
      }
      if (settled.run) track(projectId, event.messageId, settled.run);
      return Promise.resolve({ status: settled.status });
    },
    stage(projectId, event, appId) {
      const binding = byProject.get(projectId);
      if (!binding || closed || binding.retired || !binding.authorized ||
        !isCanonicalFeishuInbound(event) || event.messageType !== "text" ||
        event.text.trim().startsWith("/"))
        return { status: "ignored" };
      try {
        checkBinding(binding);
      } catch (error) {
        if (error?.code === "authorization_revoked") return { status: "ignored" };
        throw error;
      }
      assertLedgerFile();
      return route(binding, event, { appId }, true);
    },
    // One fresh transport, one pass over the claims that provably never
    // started: the ledger's positive proof decides (no dispatch row, or one
    // refused before any launch — never a conclusion from a missing row
    // alone), and the pending payload must still agree with this binding
    // (generation, channel, actor, ids, the same audience checks). Stranded
    // payloads stay visible and are never replayed; an in-flight turn holds
    // its source in jobs, a dispatched one left the proof, so this is
    // idempotent however often a transport connects.
    resume(projectId, transport) {
      if (closed) return;
      const binding = byProject.get(projectId);
      if (!binding || binding.retired || !binding.authorized) return;
      let candidates;
      try {
        candidates = store
          .claudeClaimedNeverStarted(projectId)
          // A source refused session_conflict before any launch was answered:
          // the dispatch refusal is the settled reply (F2), in the timeout
          // lane and in a withdrawal's lane alike — never replayed.
          .filter((source) => source.code !== "session_conflict");
      } catch {
        return;
      }
      for (const source of candidates) {
        const sourceKey = source.message_id;
        if (binding.jobs.has(sourceKey)) continue;
        const event = pendingEvent(binding, source);
        if (!event) continue;
        try {
          checkBinding(binding);
        } catch {
          continue;
        }
        binding.jobs.set(sourceKey, { check: null });
        track(projectId, sourceKey, enqueue(binding, event, transport));
      }
    },
    status(projectId) {
      const binding = byProject.get(projectId);
      if (closed || !binding) return { status: "unavailable" };
      // Claimed sources that provably never started, split by what a live
      // transport would still do: resumable (proof and payload agree) and
      // stranded (no usable payload) — both visible, neither replayed. A
      // source refused session_conflict before any launch is neither: the
      // dispatch refusal settled it (F2), in the timeout lane and in a
      // withdrawal's lane alike.
      const claimed = store
        .claudeClaimedNeverStarted(projectId)
        .filter((source) => source.code !== "session_conflict");
      const resumable = claimed.filter((source) => pendingEvent(binding, source) !== null).length;
      return {
        status: binding.retired ? (binding.drained ? "retired" : "draining") : binding.authorized ? "active" : "unauthorized",
        channelId: binding.channelId,
        pending: binding.jobs.size,
        // Sources kept out without a turn, correlatable through the ledger.
        fenced: store.claudeFencedSources(projectId).length,
        // Of those, the ones no healthy transport has served yet.
        unserved: store.claudeUnservedSources(projectId).length,
        // Of the claimed-but-never-started, what the next live transport
        // would resume, and what is stranded without a usable payload.
        resumable,
        stranded: claimed.length - resumable,
        // Turns a withdrawal settled as never answered (never completed, or a
        // reply it provably never tried to send).
        abandoned: store.claudeWithdrawnTurns(projectId).length,
        // What the stops already cut or refused and no withdrawal settled —
        // the turns cut off, the sources refused before any launch, the
        // sources marked never served, the claims served through anyway: the
        // same dispositions a refused withdrawal names, standing until a
        // later withdrawal accounts them.
        ...dispositions(binding, projectId),
        // Sources refused before any launch with the session a turn left
        // blocked, counted for their lifetime whatever binding reads them,
        // across restarts too: the timeout lane's fenced rows and the
        // withdrawal lane's still-unmarked claims. The latter leave the
        // count when the next successful withdrawal marks them
        // withdrawn_before_turn (neverServed taking them over); the fences
        // are never re-marked.
        refusedBeforeStart: lifetimeDispositions(projectId).refused,
        // Replies whose send began and ended unknown: what makes a withdrawal
        // refuse, visible until the operator reconciles it.
        unconfirmed: store
          .claudeReplyDeliveries(projectId)
          .filter((r) => r.state === "sending" || r.state === "uncertain").length,
      };
    },
    // Trusted withdrawal, in this order: the ledger this route opened is still
    // the file at its path; the binding's in-flight turns get a bound to finish
    // on their own; a read-only pre-check refuses a reply whose send already
    // ended unknown before anything is stopped — at once, before any wait, so
    // a turn in flight runs on — and a second one after the wait catches a
    // send that ended unknown during it (nothing is cut off, the binding
    // serves on); the sessions stop, the enrollment staying; the turns that
    // never completed and every reply are settled or refused from the ledger
    // (settleWithdrawnClaudeTurns) and the settlement is audited again,
    // read-only; and only then is the binding retired, so the record may
    // change after it. A refusal anywhere leaves the record untouched, and
    // names the unknown deliveries and the turns left as they are.
    async withdraw(projectId) {
      const binding = byProject.get(projectId);
      if (closed || !binding) throw new Error("Claude private-chat binding unavailable");
      binding.withdrawing = true;
      try {
        return await withdrawBinding(binding, projectId);
      } finally {
        binding.withdrawing = false;
      }
    },
    // The ledger this route opened is still the file at its path and Core's
    // record still names it: what the withdrawal's record change re-checks
    // inside its own transaction.
    assertLedger: assertLedgerFile,
    close() {
      if (closing) return closing;
      closed = true;
      unsubscribe();
      closing = (async () => {
        try {
          const [stops] = await Promise.all([
            Promise.allSettled([controller.close(), ...drainings]),
            Promise.allSettled(operations),
          ]);
          if (stops.some((r) => r.status === "rejected" || r.value?.state === "orphaned"))
            throw new Error("Claude private-chat shutdown unconfirmed");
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

// Residual guard after the selection loses a project or the plugin restarts
// without one: previously claimed sources stay denied to the ordinary path.
// What it may trust comes from Core, and Core's record decides before the
// path's existence does: a site Core holds a record for (fixed, blocked, or
// an intent in progress) is never read as a site without a ledger — an absent
// path is no evidence that no source was ever claimed (a run, a shutdown and
// a deleted ledger look exactly like a path that never held one), and under
// an intent the handover's project is already this route's to fence. So a
// registered path holding nothing, anything else, or the fixed file no longer
// holding a ledger opens no reader: the claims it may hold cannot be read, so
// they cannot be told apart from a source never claimed, and the bindings
// Core's record names keep every private source of theirs off the ordinary
// path on the record alone (said once, with Core's code), while every other
// project reads as before.
// The file Core fixed — checked read only to still hold a ledger — is read
// read-only (no schema creation, no migration, not a byte written). A site
// Core knows no ledger at reads as before, and an unregistered site without a
// file has nothing to guard.
export function openManagedClaudeClaims({ file, core }) {
  if (typeof file !== "string" || !isAbsolute(file)) return null;
  const trust = core
    ? claudeLedgerTrust(core.snapshot(), file)
    : { phase: "unregistered", fileId: null, code: null };
  if (trust.code) return recordOnlyResidual(core, trust.code);
  if (!existsSync(file)) return null;
  // The file Core fixed, read only, must still hold a ledger before any
  // reader opens it (`claudeLedgerStructure`): the same file emptied or
  // overwritten in place keeps its identity and nothing else, and a reader
  // over it would find no claim to deny — so nothing opens, and the record
  // alone fences the bindings Core names. A read-only open that fails anyway
  // (the file changed under the check) is the same refusal, never a failed
  // activation of everything else.
  let store;
  try {
    if (trust.fileId) claudeLedgerStructure(file);
    store = trust.fileId
      ? new ConversationStore(file, { claudeRouting: true, readOnly: true })
      : new ConversationStore(file, { claudeRouting: true });
  } catch (error) {
    if (!trust.fileId) throw error;
    return recordOnlyResidual(core, error?.code ?? "claude_handover_ledger_damaged");
  }
  return Object.freeze({
    trust: Object.freeze({ phase: trust.phase, fileId: trust.fileId }),
    claims(projectId, chatId, messageId) {
      return store.hasClaudeSource(projectId, messageId);
    },
    projects() {
      return store.claudeSourceProjects();
    },
    // Whether the route ever wrote a row for the project: a claim or a fenced
    // source. Such a project was occupied by this route.
    retained(projectId) {
      return (
        store.claudeSourceProjects().includes(projectId) ||
        store.claudeFencedSources(projectId).length > 0
      );
    },
    // What a withdrawal without a composed route confirms its drain from: that
    // the ledger this residual opened is still the file at its path ...
    assertLedgerFile() {
      store.assertLedgerFile();
    },
    // ... and the same settlement a composed route makes once its sessions
    // stopped, from the readable original ledger alone: nothing is in flight
    // here, so a launch not stopped or a turn still holding its writer is a
    // refusal, never something this reader could stop. The audit is read-only
    // (write false: what would be settled, nothing written). The settlement
    // itself writes only when the audit found rows to settle, only into the
    // file Core fixed — opened for writing only then, one transaction — and
    // is verified by a second read-only audit on the same file afterwards.
    // A ledger Core never fixed is never written: an unregistered path is
    // refused as untrusted.
    settle(projectId, { write = true } = {}) {
      const audit = settleWithdrawnClaudeTurns(store, projectId, { write: false });
      if (!write || audit.refused || !audit.settled.length) return audit;
      if (!trust.fileId) throw claudeLedgerUntrusted({ phase: trust.phase });
      store.assertLedgerFile();
      // The writer opens only a file that still holds a ledger, checked read
      // only first: the read-write constructor would initialize an emptied
      // file in place. The refusal is the ledger's own (typed), so the
      // withdrawal names it and touches no record.
      claudeLedgerStructure(file);
      const writer = new ConversationStore(file, { claudeRouting: true });
      let written;
      try {
        if (writer.ledgerFileId !== trust.fileId)
          throw Object.assign(new Error("The Claude ledger opened for settlement is not the file Core fixed"), {
            code: "claude_handover_ledger_replaced",
            detail: { fileId: trust.fileId },
          });
        written = settleWithdrawnClaudeTurns(writer, projectId);
        writer.assertLedgerFile();
      } finally {
        writer.close();
      }
      if (written.refused) return written;
      const again = settleWithdrawnClaudeTurns(store, projectId, { write: false });
      if (again.refused || again.settled.length)
        throw drainUnconfirmed("Claude private-chat settlement unconfirmed after writing");
      return written;
    },
    receive() {
      return Promise.resolve({ status: "ignored" });
    },
    status() {
      return { status: "residual" };
    },
    close() {
      store.close();
    },
  });
}

// The residual of a registered path no reader may open (blocked, pending, or
// not the file Core fixed): nothing is read, so nothing is known claim by
// claim — and a source that may have been claimed is not let to the ordinary
// path as if it never was. The bindings Core's record names (the handover
// projects of its entries, and any project whose handover decision is in
// effect) keep every private source of theirs off the ordinary path, on the
// record alone; every other project reads as before. No receive: the gate
// answers ignored, and nothing is claimed, replayed or fenced here. The
// record's code is what the host says, once.
function recordOnlyResidual(core, code) {
  const named = (projectId) => {
    if (!core) return false;
    const state = core.snapshot();
    return (
      claudeLedgerHandoverProjects(state).includes(projectId) ||
      Boolean(ownerPilotHandoverInEffect(state, projectId))
    );
  };
  return Object.freeze({
    trust: Object.freeze({ phase: "record-only", fileId: null, code }),
    // Read on the record alone: nothing distinguishes a claimed source from
    // one never claimed, so every private source of a named project is
    // kept from the ordinary path.
    claims(projectId, chatId, messageId) {
      return named(projectId);
    },
    projects() {
      return core ? claudeLedgerHandoverProjects(core.snapshot()) : [];
    },
    retained(projectId) {
      return named(projectId);
    },
    // Nothing to assert a drain from, and nothing to settle: a withdrawal
    // over this residual is refused on the record's code.
    assertLedgerFile() {
      throw claudeLedgerUntrusted({ phase: "record-only", code });
    },
    settle(projectId, { write = true } = {}) {
      return {
        settled: [],
        refused: {
          code: "claude_handover_ledger_untrusted",
          unknown: 0,
          unconfirmed: [],
          unsettled: [],
          ledger: code,
        },
      };
    },
    receive() {
      return Promise.resolve({ status: "ignored" });
    },
    status() {
      return { status: "record-only", code };
    },
    close() {},
  });
}
