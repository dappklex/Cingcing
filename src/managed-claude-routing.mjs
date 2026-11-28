// Trusted, opt-in composition for the Claude private-chat route. The owner
// pilot, group routing, desktop sessions and ordinary plugin activation keep
// their own paths; only the listed projects' owner private chats are claimed.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ConversationStore } from "./conversation-store.mjs";
import { createContextService } from "./context-service.mjs";
import { isCanonicalFeishuInbound } from "./feishu-inbound.mjs";
import { createManagedConversationExecutor } from "./managed-conversation-executor.mjs";
import { createManagedProcessRegistry } from "./managed-process-registry.mjs";
import { createManagedProviderConfig } from "./managed-provider-config.mjs";
import { buildCodexInput } from "./codex-managed.mjs";
import { claudeCredentialRef, openClaudeSession } from "./claude-managed.mjs";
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
//    to reconcile: never a settlement, never a resend.
// A turn an earlier withdrawal settled is neither counted again nor refused.
export function settleWithdrawnClaudeTurns(store, projectId) {
  const turns = store.claudeTurns(projectId),
    launches = store.claudeLaunchesNotStopped(projectId),
    writer = turns.filter((turn) => turn.writerHeld),
    known = new Set(store.claudeWithdrawnTurns(projectId).map((t) => t.turnId)),
    settled = [];
  let unknown = 0;
  for (const turn of turns) {
    if (turn.status === "completed" || known.has(turn.id)) continue;
    settled.push({ turnId: turn.id, kind: "interrupted", sourceKey: turn.sourceKey });
  }
  for (const reply of store.claudeReplyDeliveries(projectId)) {
    if (reply.state === "sent" || known.has(reply.turnId)) continue;
    if (reply.state === "pending" && reply.attemptId === null) {
      settled.push({ turnId: reply.turnId, kind: "unsent", sourceKey: reply.sourceKey });
      continue;
    }
    unknown++;
  }
  if (launches.length || writer.length)
    return {
      settled: [],
      refused: { code: "claude_handover_drain_unconfirmed", launches: launches.length, writer: writer.length, unknown },
    };
  if (unknown)
    return { settled: [], refused: { code: "claude_handover_send_unconfirmed", unknown } };
  store.settleClaudeWithdrawnTurns(projectId, settled, Date.now());
  return { settled, refused: null };
}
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
        !["file", "core", "projects", "profile", "observe", "turnTimeoutMs", "credentials"].includes(k),
    ) ||
    (options.observe !== undefined && typeof options.observe !== "function") ||
    (options.credentials !== undefined &&
      (typeof options.credentials !== "object" ||
        options.credentials === null ||
        typeof options.credentials.get !== "function"))
  )
    throw new Error("Invalid Claude routing options");
  const { file, core, projects, profile, observe, turnTimeoutMs, credentials } = options;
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
  const store = new ConversationStore(file, { claudeRouting: true });
  const assertLedgerFile = () => {
    try {
      store.assertLedgerFile();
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
      const { messageId } = await send(row.result.text, attemptId);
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

  async function route(binding, event, transport) {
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
    const sourceKey = event.messageId;
    if (binding.jobs.has(sourceKey) || store.hasClaudeSource(binding.projectId, sourceKey))
      return { status: "duplicate" };
    binding.jobs.set(sourceKey, { check: null });
    const previous = binding.chain;
    const run = previous.then(
      () => turn(binding, event, transport),
      () => turn(binding, event, transport),
    );
    // A rejected turn is this caller's result, never the next source's.
    binding.chain = run.catch(() => {});
    return run;
  }

  // One claimed source, executed in the binding's turn order.
  async function turn(binding, event, transport) {
    const check = () => {
      transport.check();
      checkBinding(binding);
    };
    const sourceKey = event.messageId;
    if (closed || binding.retired || !binding.authorized) return { status: "ignored" };
    check();
    if (
      !store.claimClaudeSource({
        projectId: binding.projectId,
        channelId: binding.channelId,
        messageId: sourceKey,
        eventId: event.eventId,
        actorId: event.actorId,
        claimedAt: Date.now(),
      })
    )
      return { status: "duplicate" };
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
      const admission = await controller.dispatch({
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
      if (admission.state === "duplicate") return { status: "duplicate" };
      const settled = await controller.wait({ dispatchId: admission.dispatchId });
      if (settled.outboxId) {
        const delivery = await deliver(settled.outboxId, binding, event, send, check);
        return { status: "received", delivery, dispatchId: admission.dispatchId };
      }
      // No model reply to send: report the durable state, never invent text.
      return {
        status: "received",
        delivery: "none",
        state: settled.state,
        code: settled.code,
        dispatchId: admission.dispatchId,
      };
    } finally {
      binding.jobs.delete(sourceKey);
    }
  }

  const service = Object.freeze({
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
      const operation = route(binding, event, transport).catch((error) => {
        if (error?.code === "authorization_revoked") return { status: "ignored" };
        throw error;
      });
      operations.add(operation);
      operation.finally(() => operations.delete(operation)).catch(() => {});
      // The ingress callback result is the protocol disposition only: the owned
      // Feishu callback admits exactly { status }. The settled turn is an
      // observation for the owner's measurements, never a business receipt.
      return operation.then((settled) => {
        if (observe) {
          try {
            observe(
              Object.freeze({
                kind: "settled",
                projectId,
                messageId: event.messageId,
                ...settled,
              }),
            );
          } catch {}
        }
        return { status: settled.status };
      });
    },
    status(projectId) {
      const binding = byProject.get(projectId);
      if (closed || !binding) return { status: "unavailable" };
      return {
        status: binding.retired ? (binding.drained ? "retired" : "draining") : binding.authorized ? "active" : "unauthorized",
        channelId: binding.channelId,
        pending: binding.jobs.size,
        // Sources kept out without a turn, correlatable through the ledger.
        fenced: store.claudeFencedSources(projectId).length,
        // Of those, the ones no healthy transport has served yet.
        unserved: store.claudeUnservedSources(projectId).length,
        // Turns a withdrawal settled as never answered (never completed, or a
        // reply it provably never tried to send).
        abandoned: store.claudeWithdrawnTurns(projectId).length,
        // Replies whose send began and ended unknown: what makes a withdrawal
        // refuse, visible until the operator reconciles it.
        unconfirmed: store
          .claudeReplyDeliveries(projectId)
          .filter((r) => r.state === "sending" || r.state === "uncertain").length,
      };
    },
    // Trusted withdrawal, in this order: the ledger this route opened is still
    // the file at its path; the binding's in-flight turns get a bound to finish
    // on their own; the sessions stop, the enrollment staying; the turns that
    // never completed and every reply are settled or refused from the ledger
    // (settleWithdrawnClaudeTurns); and only then is the binding retired, so
    // the record may change after it. A refusal anywhere leaves the binding
    // serving as it was and the record untouched.
    async withdraw(projectId) {
      const binding = byProject.get(projectId);
      if (closed || !binding) throw new Error("Claude private-chat binding unavailable");
      assertLedgerFile();
      await within(binding.chain, WITHDRAW_GRACE_MS);
      await stopBinding(binding);
      // The stop settles the turns it cut off; a source already queued behind
      // them runs on (a new session of the kept enrollment) within the same
      // bound, and a send in flight ends on its own, within its own timeout.
      if (!(await within(binding.chain, WITHDRAW_GRACE_MS)))
        throw Object.assign(new Error("Claude private-chat turn still in flight"), {
          code: "claude_handover_turn_in_flight",
        });
      assertLedgerFile();
      if (binding.unconfirmed) throw drainUnconfirmed();
      const drained = settleWithdrawnClaudeTurns(store, projectId);
      if (drained.refused)
        throw Object.assign(
          new Error(
            drained.refused.code === "claude_handover_send_unconfirmed"
              ? "Claude private-chat send unconfirmed"
              : "Claude private-chat drain unconfirmed",
          ),
          drained.refused,
        );
      await retire(binding);
      assertLedgerFile();
      return { abandoned: drained.settled.length };
    },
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
export function openManagedClaudeClaims({ file }) {
  if (typeof file !== "string" || !isAbsolute(file) || !existsSync(file))
    return null;
  const store = new ConversationStore(file, { claudeRouting: true });
  return Object.freeze({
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
    // refusal, never something this reader could stop.
    settle(projectId) {
      return settleWithdrawnClaudeTurns(store, projectId);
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
