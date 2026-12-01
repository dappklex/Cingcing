import { isCanonicalFeishuInbound } from "./feishu-inbound.mjs";
import { createFeishuEgressDiagnostic } from "./feishu-egress-diagnostics.mjs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { Store, createProject, communicationPolicy, decisionCard } from "./core.mjs";
import { Runtime } from "./runtime.mjs";
import { OrcaAdapter } from "./orca.mjs";
import {
  createProjectWorkerWatch,
  projectWorkerWatchView,
} from "./project-worker-watch.mjs";
import { FeishuConnection, registerProjectBot } from "./feishu.mjs";
import { createBridge } from "./server.mjs";
import { Lifecycle } from "./lifecycle.mjs";
import { observeOwnerCodexSelection, observeOwnerCodexAccount, ownerAccountBindingFailure } from "./owner-codex-account-observer.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as restrictedLaunch } from "./codex-restricted-app-server-profile.mjs";
import { NativeSessionAdapter, sameSessionAnchor } from "./native.mjs";
import { panelSnapshot } from "./panel-snapshot.mjs";
import {
  startContextProcess,
  claimContextAuthorityService,
  claimContextInteractiveAuthService,
  claimContextManagedRouteService,
  claimContextManagedOutboundSource,
  readContextManagedOutboundEnrollment,
  waitContextManagedOutboundReady,
} from "./context-process.mjs";
import {
  createManagedAuthorityRelayHook,
  createManagedAuthorityRelay,
  claimManagedAuthorityAttachment,
  claimManagedAuthorityInteractiveProfile,
  assertManagedAuthorityAttachmentStore,
} from "./managed-authority-relay.mjs";
import {
  claimManagedInteractiveAuthSource,
  snapshotManagedInteractiveStartupInputs,
  createManagedInteractiveAuthSource,
} from "./managed-interactive-auth-source.mjs";
import {
  claimIndependentReplyId,
  independentCommand,
  legacySuccessorId, scopedRenewalId, renewalScopeDigest, renewalScopeFromOperation, independentLoginCommand, independentLoginRenewal, isIndependentApproval,
  independentApproval,
  independentStartupSource,
  reconcileIndependentHistory,
  reconcileRetiredR8,
  reconcileRetiredOwnerTail,
  retiredOwnerTailRoute,
  ownerSettlementAuthorization,
  retiredR8Route,
  ownerChannel,
  ownerOperations,
  ownerApprovals,
  appendOwnerOperation,
  matchesOwnerHistory,
  successorOperationId,
  ownerPilotApprovalId,
  ownerPilotCommand,
  ownerPilotInput,
  ownerSuccessorCommand,
  ownerApproval,
  ownerPilotStartupFailureText,
  ownerPilotStartupNoticeId,
  ownerPilotStartupNoticeKind,
} from "./managed-owner-pilot-contract.mjs";
import {
  decideOwnerPilotHandover,
  ownerPilotHandoverDecisionRefusal,
  ownerPilotHandoverInEffect,
  ownerPilotHandoverProof,
  ownerPilotHandoverRefusal,
  ownerPilotHandoverWithdrawalRefusal,
  withdrawOwnerPilotHandover,
} from "./managed-owner-pilot-handover.mjs";
import { inspectOwnerPilotProject, resolveOwnerPilotApproval } from "./managed-owner-pilot-preflight.mjs";
import { createManagedPilotAuthority } from "./managed-pilot-authority.mjs";
import { pilotId, pilotShape, copyPilotData, isManagedCodexRestricted170Registry, createManagedCodexRestricted170PilotProfiles } from "./managed-pilot-profile.mjs";
import {
  createManagedRuntimeRoute,
  managedRuntimeSourceDigest,
  hasLegacyOwnerInput,
  MANAGED_CURRENT_BODY_MAX_BYTES,
} from "./managed-runtime-route.mjs";
import { createForkManagedOutboundSender } from "./managed-outbound-fork-sender.mjs";
import { ContextJournal } from "./context-journal.mjs";
import { createAuthorityTracker } from "./authority-tracker.mjs";
import { createInboxRecovery } from "./inbox-recovery.mjs";
import { BINDING_FOLLOW_OWNERSHIP_UNAVAILABLE } from "./binding-follow.mjs";
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import {
  claimIsolatedFeishuRestSource,
  claimIsolatedPickerSdkResult,
  createIsolatedFeishuAdapter,
  holdIsolatedFeishuIngress,
  assertIsolatedFeishuObservationPredispatchRefusal,
} from "./feishu-isolated.mjs";
import { assertFeishuRestPredispatchRefusal } from "./feishu-rest.mjs";
import { isPickerEffectClaimCurrent } from "./picker-effect-claim.mjs";
import { createDailyRetrospectiveJob } from "./daily-retrospective-job.mjs";
export { createIsolatedFeishuAdapter };
import { isDeepStrictEqual, types } from "node:util";
import {
  acquirePluginOwner,
  assertPluginOwnerDomainActive,
} from "./plugin-owner.mjs";
import { createPluginWriteGate } from "./plugin-write-gate.mjs";
import { createPluginWsRegistry } from "./plugin-ws-registry.mjs";
import { pendingFeishuWsMessages } from "./feishu-ws-host.mjs";
import { createCredentialCompletionScope } from "./credential-completion.mjs";
import { createCredentialJournal } from "./credential-journal.mjs";
import {
  assertTransportCredentialLeaseLocallyCurrent,
  createTransportCredentials,
} from "./transport-credentials.mjs";
import {
  attachRuntimeOwnership,
  claimRuntimeManagedOutboundSource,
  runtimeWsAttemptIdentity,
  assertRuntimeWsAttemptCurrent,
} from "./runtime.mjs";
import {
  assertAuthorityTrackerProofCurrent,
  assertAuthorityTrackerHealthy,
} from "./authority-tracker.mjs";
import { attachLifecycleOwnership } from "./lifecycle.mjs";
import { claudeLedgerPhase } from "./managed-claude-ledger-identity.mjs";
const CapturedPromise = Promise,
  capturedThen = Promise.prototype.then,
  capturedApply = Reflect.apply;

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

const atomicManagedRuntimes = new WeakMap();
// This checkpoint can open only the existing offline test provider. The
// worker verifies these executable bytes before process creation.
const managedFixtureExecutable = fileURLToPath(
  new URL("../test/fixtures/codex-interactive-app-server.mjs", import.meta.url),
);
const managedFixtureDigest =
  "38e07286112eef27efbd4880200ab34ef139f10eecaf78ef11438e0c9abdf91f";
const mainSessionProof = Runtime.prototype.sessionProof;
const mainStoreSnapshot = Store.prototype.snapshot,
  mainStoreTransact = Store.prototype.transact,
  mainStoreLoad = Store.prototype.load,
  mainStoreDrain = Store.prototype.drain,
  mainStoreSubscribe = Store.prototype.subscribeCommitted;
const managedCompositionError = () =>
  Object.assign(new Error("Atomic managed composition unavailable"), {
    code: "atomic_managed_unavailable",
  });
const managedOutboundSourceError = () =>
  Object.assign(new Error("Main outbound source unavailable"), {
    code: "managed_outbound_source_unavailable",
  });
const managedOutboundSources = new WeakMap();
// INTERNAL passive exact-source assertion. The independent target projection
// is metadata for comparing the child's outbox, never a delivery permit.
export function assertMainManagedOutboundSource(input) {
  if (!pilotShape(input, ["mainSource", "service", "source"]))
    throw managedOutboundSourceError();
  const { mainSource, service, source } = input,
    original = managedOutboundSources.get(mainSource);
  if (!original || original.service !== service || original.source !== source)
    throw managedOutboundSourceError();
  original.assertLocallyCurrent();
  return original.target;
}
// INTERNAL exact original Main association only. No raw Store/service, route,
// configuration selector, auth/operator permission or mutable proof is exposed.
export function claimAtomicManagedComposition(input) {
  if (!pilotShape(input, ["runtime", "store", "service"]))
    throw managedCompositionError();
  const record = atomicManagedRuntimes.get(input.runtime);
  if (!record) throw managedCompositionError();
  return record.claim(input.store, input.service);
}
// INTERNAL fixture composition. Keeps the four-method Main claim unchanged.
export function startAtomicManagedFixturePilot(input) {
  if (!pilotShape(input, ["runtime", "store", "service", "pilot"]))
    throw managedCompositionError();
  const record = atomicManagedRuntimes.get(input.runtime);
  if (!record) throw managedCompositionError();
  return record.startFixturePilot(input.store, input.service, input.pilot);
}
// Private continuation for the already declared original restricted source.
export function startAtomicOwnerPilotInputs(input) {
  if (!pilotShape(input, ["runtime", "store", "service", "pilot"])) throw managedCompositionError();
  const original = atomicManagedRuntimes.get(input.runtime);
  if (!original) throw managedCompositionError();
  return original.startOwnerInputs(input.store, input.service, input.pilot);
}
let active;
export { verifyWorkerOutboxState } from "./core.mjs";
// The normal package's trusted selection entry for the Claude private-chat
// route. Only the shape is checked here; the route module qualifies the
// bindings and profile. An absent file keeps the route uncomposed.
export async function readClaudeRoutingSelection(directory) {
  let raw;
  try {
    raw = await readFile(join(directory, "claude-routing.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  if (Buffer.byteLength(raw) > 65536) throw new Error("Claude 路由配置过大。");
  let selection;
  try {
    selection = JSON.parse(raw);
  } catch {
    throw new Error("Claude 路由配置不是合法 JSON。");
  }
  if (
    !selection ||
    Object.getPrototypeOf(selection) !== Object.prototype ||
    Reflect.ownKeys(selection).some((k) => !["projects", "profile"].includes(k)) ||
    !Array.isArray(selection.projects)
  )
    throw new Error("Claude 路由配置需要 projects 和 profile。");
  return selection;
}
export default async function activate(orca) {
  active = await activatePlugin(orca, { dailyRetrospective: true });
}
export async function deactivate() {
  await active?.close();
  active = null;
}

export async function activatePlugin(host, options = {}) {
  return composePlugin(host, options, null);
}
async function composePlugin(host, options, atomic) {
  if (atomic) atomic.assertAdmission();
  const supportsStatusBar = host.host.has("statusBar.update");
  if (atomic) atomic.assertAdmission();
  if (!supportsStatusBar)
    throw new Error("Cingcing 需要 Orca 1.4.248 或更新版本。");
  const directory =
    options.stateDirectory ?? join(homedir(), ".local", "share", "cingcing");
  let lock, lockPath;
  if (!atomic) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    lockPath = join(directory, "worker.lock");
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
  }
  const rawStore = new Store(
    join(directory, "state.json"),
    atomic ? { writeGate: atomic.gate, beforeCommit: createManagedAuthorityRelayHook() } : {},
  );
  const store = atomic ? atomic.attachStore(rawStore) : rawStore;
  let bridge,
    timer,
    nativeTimer,
    nativePoll,
    workerWatch,
    runtime,
    authority,
    lifecycle,
    contextProcess,
    groupRouting,
    groupStopping,
    claudeStopping,
    claudeRouting,
    dailyRetrospective,
    // How the Claude private-chat route of the anchor project stands in this
    // instance: composed, suspended (with its code), or unavailable.
    claudeRoutingStatus = { status: "unavailable" };
  let closed = false,
    closePromise,
    recovery = Promise.resolve(),
    candidateBusinessRecovery,
    startup = "recovering",
    healthJob,
    healthDirty = false;
  const disposables = [];
  const registerResource = (create) => {
    if (!atomic) {
      const resource = create();
      disposables.push(resource);
      return resource;
    }
    atomic.assertAdmission();
    const { resource, disposable } = atomic.registration(create);
    // stop() may have run synchronously inside the host registration. Retain
    // its late return before checking admission again; it still needs disposal.
    disposables.push(disposable);
    if (closed) atomic.dispose(disposable);
    atomic.assertAdmission();
    return resource;
  };
  const postChanged = () => {
    if (!atomic) return host.panels.post("changed", {});
    const result = atomic.run(() => host.panels.post("changed", {}));
    if (types.isPromise(result)) void result.catch(() => {});
    return result;
  };
  const callHost = async (name, params) => {
    if (atomic) return atomic.callHost(name, params);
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
    healthJob = atomic ? atomic.run(refreshHealthNow) : refreshHealthNow();
    function refreshHealthNow() {
      return Promise.resolve()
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
            if (changed && !closed) postChanged();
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
    }
    return healthJob;
  };
  const diagnostic = (code, message) =>
    closed
      ? Promise.resolve()
      : atomic
        ? atomic.run(() => diagnosticNow(code, message))
        : diagnosticNow(code, message);
  const diagnosticNow = async (code, message) => {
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
      if (!closed) postChanged();
    } catch {
      if (atomic) throw atomic.failure();
      console.error("[Cingcing] 无法保存后台诊断状态。");
    }
  };
  const release = () => {
    if (closePromise) return closePromise;
    if (atomic) return atomic.close();
    closed = true;
    // One shared diagnostic authority; fence every proof before async teardown.
    authority?.close();
    workerWatch?.stop();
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
        workerWatch?.drain(),
        groupRouting?.close(),
        claudeRouting?.close(),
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
  if (atomic)
    atomic.attachMain({
      stop() {
        closed = true;
        groupStopping = groupRouting?.close();
        void groupStopping?.catch(() => {});
        claudeStopping = claudeRouting?.close();
        void claudeStopping?.catch(() => {});
        authority?.close();
        workerWatch?.stop();
        clearInterval(timer);
        clearInterval(nativeTimer);
        for (const d of disposables) atomic.dispose(d);
      },
      async cleanup() {
        await (groupStopping ?? groupRouting?.close());
        await (claudeStopping ?? claudeRouting?.close());
        await recovery;
        await healthJob;
        await nativePoll;
        await workerWatch?.drain();
        await atomic.cleanup(bridge);
        await atomic.cleanup(contextProcess);
      },
      finalize() {
        return { startup: startup === "recovering" ? "interrupted" : startup };
      },
    });
  try {
    if (atomic) atomic.assertAdmission();
    if (atomic) atomic.stage("store-load");
    await store.load();
    if (atomic) atomic.storeLoaded();
    if (atomic) atomic.assertAdmission();
    // Shared by read diagnostics; committed epochs survive authorization ABA.
    authority = createAuthorityTracker(store);
    const publishProjectStatus = () => {
      if (closed) return;
      const snapshot = store.snapshot();
      const projects = snapshot.projects.filter((p) => p.status === "active");
      const pending = snapshot.decisions.filter(
        (d) => d.status === "pending",
      ).length;
      const workerAlerts = projects.filter((p) => {
        const watch = projectWorkerWatchView(snapshot, p);
        return [
          "provider_response_failed",
          "previous_failure_unresolved",
        ].includes(watch?.status);
      }).length;
      postChanged();
      callHost("statusBar.update", {
        id: "cingcing-status",
        text: `Cingcing · ${projects.length} 项目`,
        tooltip: `${pending} 项待决策${workerAlerts ? ` · ${workerAlerts} 个子任务故障待核对` : ""}`,
        tone: pending || workerAlerts ? "accent" : "neutral",
      }).catch(() => {
        if (!closed)
          return diagnostic(
            "status_bar_update_failed",
            "状态栏更新失败，请检查宿主能力。",
          );
      });
    };
    const adapter = options.orca ?? new OrcaAdapter();
    const orca = atomic ? atomic.port(adapter, "orca") : adapter;
    // Pin orchestration queries to this host even with inherited remote settings.
    workerWatch = createProjectWorkerWatch({
      store,
      authority,
      adapter: {
        call: (args, cwd, signal) =>
          orca.call(
            args[0] === "orchestration"
              ? [...args, "--environment", "local"]
              : args,
            cwd,
            signal,
          ),
      },
      onChange: publishProjectStatus,
      pinTarget: (project) => runtime.pinTarget(project),
      sendNotices: (scope) => runtime.flushWorkerFaultNotices(scope),
    });
    const secrets = atomic
      ? atomic.credentials(authority)
      : {
          get: async (key) => (await callHost("secrets.get", { key })).value,
          set: async (key, value) => {
            await callHost("secrets.set", { key, value });
          },
        };
    if (options.groupRouting !== undefined || atomic?.managedGroupRouting) {
      if (atomic && options.groupRouting !== undefined)
        throw new Error("Fixture group routing requires the standalone plugin entry.");
      // Keep SQLite and the provider adapter out of the default plugin bundle.
      const groupModule = new URL("./managed-group-routing.mjs", import.meta.url);
      const { startManagedGroupRouting } = await import(groupModule.href);
      groupRouting = await startManagedGroupRouting({
        groups: atomic?.managedGroupRouting?.groups ?? options.groupRouting.groups,
        ...(atomic?.managedGroupRouting ? {
          live: {
            accountWitness: atomic.managedGroupRouting.accountWitness,
            assertBinding: atomic.assertManagedGroupBinding,
          },
        } : { profile: options.groupRouting.profile }),
        file: join(directory, "managed-groups.sqlite"),
        core: store,
      });
    }
    // Trusted Claude private-chat selection. The normal package has no host
    // option channel, so it reads the selection file in its own state
    // directory (mode 0700, same trust as state.json). Composing the route is
    // an activation-time fact: enabling, changing or disabling it requires a
    // plugin worker reload; nothing is hot-swapped.
    const claudeLedger = join(directory, "managed-claude.sqlite");
    // A proposal that cannot be composed is refused with a diagnostic. Only a
    // proposal whose bindings carry verifiable ownership (project, owner and
    // application identities) names the projects it may have targeted; one
    // that names none is refused as a whole. For a named project, what the
    // Claude route left behind decides:
    //  - a target the route occupied before (a handover in effect, or ledger
    //    rows the route wrote for it) is suspended visibly: its new private
    //    sources are fenced, never executed and never returned to the
    //    ordinary path — in the anchor's own private chat when the project
    //    has the trusted anchor (the handover's audience, read from the
    //    anchor; another private chat of that project keeps the ordinary
    //    path), or in the owner's private chat when it has none (the sender
    //    of a private source is the project's owner by the ingress rule, so
    //    that chat is the owner's own; never a chat the proposal names); its
    //    old claimed sources stay denied, whatever chat they are in; the
    //    owner is told once per worker lifetime, the fence is diagnosed once
    //    per target, and the host can read the suspension;
    //  - a target proven free of old occupation takes the ordinary path
    //    exactly as before the proposal.
    // Pilot commands are never claimed by a suspension: an unauthorized
    // proposal never truncates the running pilot. Projects the proposal does
    // not name are never suspended.
    // Projects a proposal names with verifiable ownership identities (the
    // route's own identity shape, so the two never disagree).
    const claudeNamedProjects = (isIdentity, projects) =>
      new Set(
        (Array.isArray(projects) ? projects : [])
          .filter(
            (input) =>
              input &&
              isIdentity(input.projectId) &&
              isIdentity(input.ownerId) &&
              isIdentity(input.appId) &&
              (input.chatId === undefined || isIdentity(input.chatId)),
          )
          .map((input) => input.projectId),
      );
    // What a refused withdrawal names for the operator, after its code: the
    // stop's own dispositions (the turns this stop cut, the sources refused
    // after it, the ones marked never served and the claims served through —
    // present when the refusal is the bound's own), the replies whose send
    // began and ended unknown (source, attempt, state) and the turns the
    // refusal leaves unsettled — never a count alone. The exit for an
    // unknown reply is the operator's, by authoritative receipt for that very
    // source and attempt (the release notes): never a resend, a forced status
    // or a deleted ledger.
    const claudeWithdrawalRefusalDetail = (error) => (
      (Number.isFinite(error?.interrupted)
        ? `；本次停止：切断 ${error.interrupted} 回合，其后拒答 ${error.refused} 来源，经排空送达 ${error.drained}；累计标为未服务 ${error.neverServed} 来源（含此前撤回）`
        : "") +
      (Array.isArray(error?.unconfirmed) && error.unconfirmed.length
        ? `；未知投递 ${error.unconfirmed.length}：${error.unconfirmed
            .map((r) => `来源 ${r.sourceKey ?? r.turnId}（尝试 ${r.attemptId ?? "无"}，状态 ${r.state}）`)
            .join("、")}；仅接受可关联该来源与投递的权威回执，禁止重发、强标状态或删除账本`
        : "") +
      (Array.isArray(error?.unsettled) && error.unsettled.length
        ? `；本次未结清轮次 ${error.unsettled.length}：${error.unsettled
            .map((t) => `${t.sourceKey ?? t.turnId}（轮次状态 ${t.status ?? "未知"}）`)
            .join("、")}，保持保护直到对账`
        : "")
    );
    // `claude` is the route module: its residual reader and its ledger-trust
    // reader. The residual is what Core lets a reader trust — the file Core
    // fixed, read-only — so a registered path holding anything else, or
    // holding nothing at all (Core's record decides before the path's
    // existence does), leaves none of it readable, exactly like a ledger that
    // cannot be opened.
    const suspendedClaudeRouting = (named, code, claude) => {
      const listed = new Set(named);
      // The route's durable residue: old claims and fenced sources. A ledger
      // that cannot be opened or read leaves none of it readable: the fence
      // below then stands on the record alone (logged, never a failed
      // composition; the decision's record is already durable at that point).
      let residual = null;
      let residualOpenError;
      try {
        residual = claude.openManagedClaudeClaims({ file: claudeLedger, core: store });
      } catch (error) {
        residualOpenError = error;
        console.error(
          "[Cingcing] Claude 私聊账本无法打开，挂起的路由只以交接记录围栏；账本不可读期间旧 claim 无法拒绝普通路径。",
          error?.message ?? error,
        );
      }
      // Occupation is read from the durable facts whenever asked — the route's
      // own residue, or a decision in effect — never once at composition: a
      // decision that comes into effect (or ends) after this route was built
      // fences (or releases) its target at once.
      const occupied = (projectId, requireReadable = false) => {
        if (!listed.has(projectId)) return false;
        let retained = false;
        try {
          retained = residual?.retained(projectId) === true;
        } catch (error) {
          if (requireReadable) throw error;
          console.error(
            "[Cingcing] Claude 私聊账本无法读取，挂起的路由只以交接记录围栏。",
            error?.message ?? error,
          );
        }
        return (
          retained || Boolean(ownerPilotHandoverInEffect(store.snapshot(), projectId))
        );
      };
      // The anchor's own private chat, read from the trusted anchor whenever
      // asked (the same audience a handoff binding is pinned to: the anchor,
      // never the proposal). A project with the anchor is fenced in that chat
      // alone; a project without one — its occupation is the route's own
      // durable residue — is fenced in the owner's private chat, which is
      // every private source of that project (the ingress admits only the
      // owner's) and never a chat the proposal names.
      const anchorChat = (projectId) => {
        const anchor = store.snapshot().ownerPilotLedger;
        return anchor?.projectId === projectId ? anchor.chatId : undefined;
      };
      const notified = new Set();
      return Object.freeze({
        projects() {
          // A failed ledger read cannot prove that a project is unoccupied.
          try {
            if (residualOpenError) throw residualOpenError;
            const retained = residual ? residual.projects() : [];
            return [...new Set([
              ...retained,
              ...[...listed].filter((projectId) => occupied(projectId, true)),
            ])];
          } catch (cause) {
            throw Object.assign(new Error("Claude owner occupancy unavailable", { cause }), {
              code: BINDING_FOLLOW_OWNERSHIP_UNAVAILABLE,
            });
          }
        },
        // A source the route claimed earlier stays denied whatever chat it is
        // in; the suspension itself fences the anchor chat alone, or the
        // owner's chat for a target without an anchor. Pilot commands are
        // never claimed by a suspension: the pilot's own entries refuse them
        // under the handover.
        claims(projectId, chatId, messageId, text) {
          let claimed = false;
          try {
            claimed = residual?.claims(projectId, chatId, messageId) === true;
          } catch (error) {
            console.error(
              "[Cingcing] Claude 私聊账本无法读取，挂起的路由只以交接记录围栏。",
              error?.message ?? error,
            );
          }
          if (claimed) return true;
          const anchor = anchorChat(projectId);
          return (
            occupied(projectId) &&
            (anchor === undefined || chatId === anchor) &&
            !ownerPilotCommand(text)
          );
        },
        // A withdrawal of this route has no composed route to drain: nothing
        // is in flight here, so its drain is the settlement the readable
        // original ledger alone allows (settleWithdrawnClaudeTurns), written
        // before the record is touched — the residual's ledger is still the
        // file at its path, no launch of the project's conversations is left
        // unstopped and no turn holds its writer, and every reply is either
        // sent or provably never attempted. The ledger is Core's: only the
        // file Core fixed is read for the audit (read-only), and written only
        // when the audit found rows to settle — into that same file, in one
        // transaction, verified again afterwards. Without a fixed ledger
        // nothing can be confirmed, whether the path holds a ledger Core never
        // verified, holds something else, or holds nothing at all: an absent
        // path is no evidence (a run, a shutdown and a deleted ledger look
        // exactly like a path that never held one). The record and its fence
        // stay until a resumed decision composes and the composed route's
        // withdrawal drains.
        withdraw(projectId) {
          const unconfirmed = (cause) =>
            Object.assign(
              new Error("Claude private-chat drain unconfirmed", cause ? { cause } : undefined),
              { code: "claude_handover_drain_unconfirmed" },
            );
          if (!residual || !residual.trust.fileId) {
            // A registered path names its refusal — the residual's own code
            // when it opened nothing (the fixed file no longer holds a
            // ledger), else Core's record read now; an unregistered site keeps
            // the one refusal it always had, unless a file Core never verified
            // sits at the path.
            const trust = claude.claudeLedgerTrust(store.snapshot(), claudeLedger);
            const code =
              residual?.trust.code ??
              trust.code ??
              (residual ? "claude_handover_ledger_untrusted" : "claude_handover_drain_unconfirmed");
            throw Object.assign(new Error("Claude private-chat drain unconfirmed"), {
              code,
              // The record's phase, whichever of the two named the code.
              detail: residual?.trust.code || trust.code ? { phase: trust.phase } : undefined,
            });
          }
          let drained;
          try {
            residual.assertLedgerFile();
            drained = residual.settle(projectId);
          } catch (error) {
            if (claude.isClaudeLedgerRefusal(error)) throw error;
            throw unconfirmed(error);
          }
          if (drained.refused)
            throw Object.assign(
              new Error(
                drained.refused.code === "claude_handover_send_unconfirmed"
                  ? "Claude private-chat send unconfirmed"
                  : "Claude private-chat drain unconfirmed",
              ),
              drained.refused,
            );
          return { abandoned: drained.settled.length };
        },
        // Hands the residual to the withdrawal's swap — the route it leaves is
        // the one whose ledger was just confirmed — so that this route keeps
        // nothing to close afterwards.
        takeResidual() {
          const kept = residual;
          residual = null;
          return kept;
        },
        // What the withdrawal's record change re-checks inside its own
        // transaction: the ledger the drain was confirmed on is still the file
        // at its path. A route without a residual confirmed nothing and refused
        // before; this asserts nothing it could not.
        assertLedger() {
          residual?.assertLedgerFile();
        },
        // One visible notice per occupied target, sent only to the project
        // owner's own private chat; the fenced source itself is never executed.
        async receive(projectId, event, transport) {
          if (!occupied(projectId) || notified.has(projectId))
            return { status: "ignored" };
          const owner = store.snapshot().projects.find((p) => p.id === projectId)?.ownerId;
          if (event?.actorId !== owner || typeof transport?.sendText !== "function")
            return { status: "ignored" };
          notified.add(projectId);
          // Diagnosed once per target, like the notice: the fence is visible
          // in the log even where the panel shows no route state (a target
          // without an anchor).
          console.error(
            `[Cingcing] Claude 私聊路由挂起（${code}）：被占用目标 ${projectId} 的新私聊已围栏（${
              anchorChat(projectId) === undefined ? "无锚：项目 owner 的私聊" : "锚私聊"
            }），owner 已通知一次；其他项目不受影响。`,
          );
          try {
            await transport.sendText(
              {
                receiveId: event.chatId,
                receiveIdType: "chat_id",
                text: `Claude 私聊路由已暂停（${code}）：本项目的私聊消息暂不处理，已交接的旧来源与试运行指令不受影响。`,
                uuid: randomUUID(),
              },
              transport.check,
            );
          } catch {
            // Undelivered: the owner's next fenced source tries again.
            notified.delete(projectId);
          }
          return { status: "ignored" };
        },
        status(projectId) {
          return listed.has(projectId)
            ? { status: "suspended", code, fenced: occupied(projectId) }
            : { status: "unavailable" };
        },
        close() {
          residual?.close();
        },
      });
    };
    // The trusted secrets reader for a live Claude profile: the CLI adapter
    // reads the project-bound credential through it once per launch (never at
    // composition); a fixture profile never asks.
    const claudeCredentials = { get: (key) => secrets.get(key) };
    // Whether anything at the ledger path is to be guarded at all: a file, or
    // Core's record of one. Core's record decides before the path's existence
    // does — a registered path left empty is fenced on the record alone, never
    // read as a site that never had a ledger — so the route module is loaded
    // for either; an unregistered site without a file keeps it unloaded.
    const claudeLedgerGuarded = () =>
      existsSync(claudeLedger) || claudeLedgerPhase(store.snapshot()) !== "unregistered";
    if (!atomic) {
      // An audited caller may disable the selection file explicitly (the
      // rollback entry does): a residual claude-routing.json then never
      // re-composes a route, and old claims stay denied by the ledger below.
      const selection =
        options.claudeRouting ??
        (options.claudeSelectionFile === false
          ? null
          : await readClaudeRoutingSelection(directory));
      // A handover in effect with no route composed here (that switch, or no
      // proposal at all): the record alone fences the anchor project's private
      // chat — visibly, telling the owner once, as a refused proposal does —
      // instead of leaving it to the ordinary path. The old claims stay denied
      // by the same route's residue.
      const anchorProject = store.snapshot().ownerPilotLedger?.projectId;
      const anchorHandedOver =
        anchorProject &&
        ownerPilotHandoverInEffect(store.snapshot(), anchorProject);
      if (selection) {
        // Keep SQLite and the provider adapter out of the default plugin bundle.
        const claudeModule = new URL("./managed-claude-routing.mjs", import.meta.url);
        const claude = await import(claudeModule.href);
        try {
          claudeRouting = await claude.startManagedClaudeRouting({
            ...selection,
            file: claudeLedger,
            core: store,
            credentials: claudeCredentials,
            // The owner's explicit creation request is served by the route
            // through the Lifecycle, under the source project's identity.
            createFromChat: (sourceProjectId, input) =>
              runtime.createFromChat(sourceProjectId, input),
          });
          // A retained independent route must not erase the target's durable
          // handover fence. When the selection no longer names the anchor, the
          // retained route keeps serving its own projects through this same
          // Runtime, while a read-only suspended route owns the anchor chat and
          // its old claims. The record is still the source of that fence.
          if (
            anchorHandedOver &&
            !selection.projects.some(
              (entry) => entry?.projectId === anchorProject,
            )
          ) {
            claudeRouting = claude.composeManagedClaudeRouting({
              routing: claudeRouting,
              suspended: suspendedClaudeRouting(
                [anchorProject],
                "claude_handover_without_route",
                claude,
              ),
              projects: [anchorProject],
            });
            claudeRoutingStatus = {
              status: "suspended",
              code: "claude_handover_without_route",
            };
          }
        } catch (error) {
          // The ledger's identity refused this composition (Core holds a
          // ledger identity, a creation intent or a block at the path, and the
          // path holds anything but the fixed file): this route alone is
          // isolated — its verifiable targets fenced, the owner told once —
          // and every other project serves and writes as before. Any other
          // composition failure is the worker's, as before.
          if (!claude.isClaudeLedgerRefusal(error)) throw error;
          const named = claudeNamedProjects(claude.isClaudeIdentity, selection.projects);
          if (anchorHandedOver) named.add(anchorProject);
          claudeRouting = suspendedClaudeRouting(named, error.code, claude);
          claudeRoutingStatus = { status: "suspended", code: error.code };
          console.error(
            `[Cingcing] Claude 私聊路由未装配（${error.code}），仅隔离提案中归属可验证的项目 ${[...named].join(", ")}；账本身份以 Core 记录为准，路径上的文件未被修改；其他项目不受影响。`,
            error?.message ?? error,
          );
        }
      } else if (anchorHandedOver) {
        const claudeModule = new URL("./managed-claude-routing.mjs", import.meta.url);
        const claude = await import(claudeModule.href);
        claudeRouting = suspendedClaudeRouting(
          [anchorProject],
          "claude_handover_without_route",
          claude,
        );
        claudeRoutingStatus = { status: "suspended", code: "claude_handover_without_route" };
      } else if (claudeLedgerGuarded()) {
        // Residual claims: sources claimed earlier stay denied to the ordinary
        // path after the selection lost a project or disappeared. A path Core
        // registered but does not let a reader trust (blocked, pending, a
        // file that is not the one Core fixed — or no file at all: the record
        // decides before the path's existence does) is not opened: the
        // bindings Core's record names keep every private source of theirs
        // off the ordinary path on the record alone — said once, with Core's
        // own code; every other project serves as before.
        const claudeModule = new URL("./managed-claude-routing.mjs", import.meta.url);
        const claude = await import(claudeModule.href);
        claudeRouting = claude.openManagedClaudeClaims({ file: claudeLedger, core: store });
        if (claudeRouting?.trust.phase === "record-only")
          console.error(
            `[Cingcing] Claude 私聊账本未被打开（${claudeRouting.trust.code}）：账本身份以 Core 记录为准，路径上的文件未被修改；Core 记录点名的项目（${claudeRouting.projects().join(", ")}）的私聊暂不走普通路径，其他项目照常。`,
          );
      }
    } else if (atomic.managedClaudeRouting) {
      const claudeModule = new URL("./managed-claude-routing.mjs", import.meta.url);
      const claude = await import(claudeModule.href);
      const { projects, profile } = atomic.managedClaudeRouting;
      const selection = {
        projects,
        profile,
        file: claudeLedger,
        core: store,
        credentials: claudeCredentials,
        assertExecutable: atomic.assertManagedClaudeExecutable,
        createFromChat: (sourceProjectId, input) =>
          runtime.createFromChat(sourceProjectId, input),
      };
      try {
        // The same validation as the ordinary entry: an invalid binding or
        // profile throws here and suspends only the listed projects.
        claudeRouting = await claude.startManagedClaudeRouting(selection);
        claudeRoutingStatus = { status: "composed" };
      } catch (error) {
        const named = claudeNamedProjects(claude.isClaudeIdentity, projects);
        const code = error?.code ?? "managed_claude_unavailable";
        claudeRouting = suspendedClaudeRouting(named, code, claude);
        claudeRoutingStatus = { status: "suspended", code };
        // Composition-stage fact: logged, never a worker fault. A proposal
        // naming no verifiable target is refused as a whole (only its old
        // claims stay denied); one naming targets suspends exactly those.
        console.error(
          named.size
            ? `[Cingcing] Claude 私聊路由未装配（${code}），仅挂起提案中归属可验证的项目 ${[...named].join(", ")}；其他项目不受影响。`
            : `[Cingcing] Claude 私聊选择无法读取出可信目标（${code}），该路由整体未装配，旧 claim 保持拒绝；其他项目不受影响。`,
          error?.message ?? error,
        );
      }
    } else if (claudeLedgerGuarded()) {
      // Same ledger without a Claude proposal: residual claims only, under the
      // same trust decision (a registered path Core does not let a reader
      // trust — or that holds no file at all — is not opened; its
      // record-named bindings keep their private sources off the ordinary
      // path — said once, with Core's own code).
      const claudeModule = new URL("./managed-claude-routing.mjs", import.meta.url);
      const claude = await import(claudeModule.href);
      claudeRouting = claude.openManagedClaudeClaims({ file: claudeLedger, core: store });
      if (claudeRouting?.trust.phase === "record-only")
        console.error(
          `[Cingcing] Claude 私聊账本未被打开（${claudeRouting.trust.code}）：账本身份以 Core 记录为准，路径上的文件未被修改；Core 记录点名的项目（${claudeRouting.projects().join(", ")}）的私聊暂不走普通路径，其他项目照常。`,
        );
    }
    if (atomic) atomic.attachClaudeRouting(claudeRouting);
    if (options.dailyRetrospective) {
      const config =
        options.dailyRetrospective === true
          ? {}
          : options.dailyRetrospective;
      try {
        dailyRetrospective = createDailyRetrospectiveJob({
          ...config,
          stateDirectory: directory,
          timezone:
            config.timezone ??
            (() => store.snapshot().settings?.timezone ?? "UTC"),
        });
      } catch (error) {
        // 日报失败不能影响建项、消息收发，更不能阻止插件加载：构造失败只
        // 降级为本代不生成日报（不写任何日报状态），错误必须响亮。
        console.error(
          `[Cingcing] 私有日报任务构造失败（${error?.code ?? error?.message ?? "unknown"}），本代降级为不生成日报。`,
        );
      }
    }
    if (atomic) atomic.stage("runtime");
    runtime = new Runtime({
      store,
      groupRouting,
      claudeRouting,
      dailyRetrospective,
      groupAudiences: store.snapshot().managedGroupAudiences,
      groupBotOpenId: atomic?.groupBotOpenId,
      candidatePending: atomic?.candidatePending,
      secrets,
      orca,
      // A caller supplying a custom Orca transport must explicitly supply its
      // matching history adapter too; never read a different local host.
      native: Object.hasOwn(options, "native")
        ? atomic && options.native
          ? atomic.port(options.native, "native")
          : options.native
        : options.orca
          ? undefined
          : atomic
            ? atomic.port(new NativeSessionAdapter(), "native")
            : new NativeSessionAdapter(),
      cliPath: join(dirname(fileURLToPath(import.meta.url)), "cli.mjs"),
      connectionFactory: atomic
        ? atomic.connectionFactory
        : (options.connectionFactory ??
          ((config) => new FeishuConnection(config))),
      onChange: () => {
        if (closed) return;
        void refreshHealth();
        publishProjectStatus();
      },
    });
    if (atomic) atomic.attachRuntime(runtime);
    if (atomic) atomic.stage("bridge");
    bridge = await (atomic
      ? atomic.run(() => createBridge(runtime, atomic.candidatePending))
      : createBridge(runtime));
    if (atomic) atomic.assertAdmission();
    runtime.endpoint = bridge.endpoint;
    if (atomic) atomic.stage("lifecycle");
    lifecycle = new Lifecycle({
      runtime,
      registerBot: atomic
        ? atomic.critical(options.registerBot ?? registerProjectBot)
        : (options.registerBot ?? registerProjectBot),
      baseDir: atomic
        ? atomic.projectBaseDirectory
        : join(homedir(), "orca", "projects"),
    });
    if (atomic) atomic.attachLifecycle(lifecycle);
    runtime.createFromChat = (sourceProjectId, input) =>
      lifecycle.start({ ...input, sourceProjectId });
    if (atomic) atomic.stage("initial-state");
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
    if (atomic) atomic.assertAdmission();
    if (atomic) atomic.stage("routes");
    const handle = (name, fn) => {
      const panels = host.panels,
        register = panels.handle;
      return registerResource(() =>
        Reflect.apply(register, panels, [
          name,
          (input) => {
            if (closed) throw new Error("Cingcing 已关闭。");
            return atomic
              ? atomic.run(async () => {
                  if (atomic.candidatePending() && !["snapshot", "admit-candidate"].includes(name))
                    throw Error("candidate_admission_pending");
                  const result = await fn(input);
                  atomic.assertAdmission();
                  return result;
                })
              : fn(input);
          },
        ]),
      );
    };
    const startContextNow = async (config) => {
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
      if (atomic) await atomic.cleanup(contextProcess);
      else await contextProcess?.close();
      contextProcess = null;
      try {
        const args = {
          databasePath: join(directory, "conversations.sqlite"),
          nodeExecutable,
        };
        const service = await (atomic
          ? atomic.startContext(
              options.contextFactory ?? startContextProcess,
              args,
            )
          : (options.contextFactory ?? startContextProcess)(args));
        if (closed) {
          if (atomic) await atomic.cleanup(service);
          else await service.close();
          return;
        }
        contextProcess = service;
        runtime.contextJournal = new ContextJournal(
          atomic ? atomic.port(service, "context") : service,
          projectIds,
        );
        await store.transact((s) => {
          s.contextService = { nodeExecutable, projectIds, status: "ready" };
        });
      } catch (error) {
        if (atomic && closed) throw error;
        await store.transact((s) => {
          s.contextService = { nodeExecutable, projectIds, status: "blocked" };
        });
        throw new Error("会话服务无法启动；请检查 Node >=24 和服务进程状态。");
      }
    };
    const startContext = (config) =>
      atomic
        ? atomic.run(() => startContextNow(config))
        : startContextNow(config);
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
      if (closed || atomic?.candidatePending() || !runtime.native) return Promise.resolve();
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
    handle("snapshot", () => {
      const state = runtime.healthSnapshot(store.snapshot());
      const snapshot = panelSnapshot({ ...state, worker: workerHealth(state, startup) });
      if (atomic?.stagedCandidate)
        snapshot.candidateAdmission = {
          state: atomic.candidatePending() ? "pending" : "open",
          unserved: state.events.filter((event) => event.kind === "candidate_ingress_unserved").length,
        };
      const handover = atomic?.ownerPilotConfigured
        ? ownerPilotHandoverInEffect(state, state.ownerPilotLedger?.projectId)
        : null;
      // Sources a terminated transport left unserved while the decision held
      // the target, which no healthy transport has served since.
      const route = claudeRouting?.status?.(state.ownerPilotLedger?.projectId);
      const unserved = route?.unserved;
      if (!atomic)
        // The ordinary entry composes no route for a decision in effect (the
        // rollback entry's switch): the record fences the target, and that is
        // its visible state on the panel.
        return claudeRoutingStatus.status === "suspended" && state.ownerPilotLedger
          ? {
              ...snapshot,
              ownerPilotClaudeRouting: {
                projectId: state.ownerPilotLedger.projectId,
                ...claudeRoutingStatus,
                fenced: claudeRouting?.status?.(state.ownerPilotLedger.projectId)?.fenced === true,
              },
            }
          : snapshot;
      return atomic ? { ...snapshot, ownerPilotInspection: true,
        ...(atomic.managedGroupRouting ? { managedGroupProjects: atomic.managedGroupRouting.groups.map(g => g.projectId) } : {}),
        ...(handover ? { ownerPilotClaudeHandover: { projectId: state.ownerPilotLedger.projectId,
          decidedAt: handover.decidedAt, notBefore: handover.notBefore } } : {}),
        // Target-level visible state of the route this instance holds for the
        // anchor project: composed; or suspended with its code and whether it
        // fences the target (a decision is in effect but its route is not).
        // What a withdrawal settled as never answered, and the replies that
        // make it refuse, show only when there are any.
        ...(atomic.ownerPilotConfigured && atomic.managedClaudeRouting && state.ownerPilotLedger
          ? { ownerPilotClaudeRouting: {
              projectId: state.ownerPilotLedger.projectId,
              ...claudeRoutingStatus,
              ...(claudeRoutingStatus.status === "suspended"
                ? { fenced: claudeRouting?.status?.(state.ownerPilotLedger.projectId)?.fenced === true }
                : {}),
              ...(unserved ? { unserved } : {}),
              ...(route?.abandoned ? { abandoned: route.abandoned } : {}),
              // Sources claimed but provably never started, marked so at a
              // withdrawal: deduped still, never replayed.
              ...(route?.neverServed ? { neverServed: route.neverServed } : {}),
              // Sources refused before any launch, either lane, counted for
              // their lifetime across restarts: a withdrawal's marking moves
              // its lane's entries to neverServed.
              ...(route?.refusedBeforeStart ? { refusedBeforeStart: route.refusedBeforeStart } : {}),
              // What this binding's last withdrawal named as its stop's own
              // work, standing until a later withdrawal re-snapshots: the
              // turns it cut, the sources refused behind it, the claims
              // served through it — drained keeps growing while the refused
              // binding serves on.
              ...(route?.interrupted ? { interrupted: route.interrupted } : {}),
              ...(route?.refused ? { refused: route.refused } : {}),
              ...(route?.drained ? { drained: route.drained } : {}),
              ...(route?.unconfirmed ? { unconfirmed: route.unconfirmed } : {}),
            } }
          : {}),
        ...(atomic.ownerPilotConfigured && state.ownerIndependentTrial && !state.ownerIndependentLoginRenewal &&
          state.ownerIndependentTrial.operationId === atomic.recoveredOwnerOperationId
          ? {ownerIndependentRenewalProjectId:state.ownerPilotLedger.projectId} : {}),
        ...(atomic.ownerPilotConfigured && state.ownerPilotLedger && !state.ownerIndependentTrial &&
          ownerOperations(state).length === 3 && ownerOperations(state).at(-1).operationId === atomic.recoveredOwnerOperationId
          ? {ownerIndependentProjectId:state.ownerPilotLedger.projectId} : {}),
        ...(atomic.ownerPilotConfigured && !state.ownerIndependentTrial && state.ownerPilotLedger && ownerOperations(state).length+1 < ownerApprovals.length &&
          (retiredR8Route(state,atomic.recoveredOwnerOperationId) || state.managedRuntimeRoutes?.activations.some(r=>r.approvalId===(ownerOperations(state).at(-1)?.approvalId ?? ownerPilotApprovalId) && r.code==="closed" && r.state==="blocked"))
          ? {ownerPilotSuccessorProjectId: state.ownerPilotLedger.projectId} : {}),
        // While the anchor project's Claude handover is in effect, no pilot
        // start is available until the trusted withdrawal.
        ...(atomic.ownerPilotConfigured ? { ownerPilotStartAvailable: !handover } : {}) } : snapshot;
    });
    if (atomic) handle("inspect-owner-pilot", (selection) =>
      inspectOwnerPilotProject({
        runtime, store, service: runtime.contextJournal?.service, selection,
      }),
    );
    if (atomic) {
      if (atomic.ownerPilotConfigured) handle("prepare-independent-owner-pilot", input =>
        atomic.prepareSuccessor(input, runtime.contextJournal?.service, true));
      if (atomic.ownerPilotConfigured) handle("prepare-owner-pilot-successor", input =>
        atomic.prepareSuccessor(input, runtime.contextJournal?.service));
      if (atomic.ownerPilotConfigured) handle("close-owner-pilot", (input) =>
        atomic.closeRetiredOwnerPilot(input, runtime.contextJournal?.service));
      if (atomic.ownerPilotConfigured) handle("start-owner-pilot", (input) =>
        atomic.startObservedOwnerPilot(input, runtime.contextJournal?.service));
      // Trusted handover decisions. The store queues writes, so a decision or
      // withdrawal is re-checked on its own draft inside the transaction; a
      // normal conflict (a double click, a decision and a withdrawal crossing,
      // a history that changed meanwhile) leaves the draft untouched and is
      // returned as an ordinary refusal, never a failed write. The decision
      // appends the persistent record Core validates with the digests of that
      // very draft; the withdrawal drains the Claude route first. A
      // transaction's result is copied, so a conflict travels as plain data.
      const conflictOf = (check, input, apply) =>
        store.transact((state) => {
          const conflict = check(state, input.projectId);
          return conflict
            ? { conflict: { code: conflict.code, message: conflict.message } }
            : { entry: apply(state) };
        }).then((outcome) => {
          // A transaction the shutdown fenced resolves without an outcome: the
          // write did not happen, and the caller learns it as the typed refusal
          // of a closing plugin — never as a decision.
          if (!outcome) atomic.assertAdmission();
          if (outcome.conflict)
            throw Object.assign(new Error(outcome.conflict.message), { code: outcome.conflict.code });
          return outcome.entry;
        });
      if (atomic.ownerPilotConfigured) {
        // The same instance composes the route for its own decision. The record
        // is persisted first — it is the exclusion — then the route is composed
        // against it and attached. From the moment the decision starts, the
        // target's private-chat sources wait at the runtime's handover boundary
        // instead of falling to the ordinary path; a refused decision changes
        // nothing. A composition that fails once the record is durable leaves a
        // suspended route that fences the target and tells the owner; the same
        // decision is then resumed — composed again, never decided again, and
        // nothing is re-sent.
        const carriedHandoff = (projectId) =>
          atomic.managedClaudeRouting?.projects.find(
            (p) => p.projectId === projectId,
          )?.handoff;
        // Composes the route for the persisted decision. A failed composition
        // leaves a suspended route that fences the target and tells the owner
        // once; a resumed decision that fails again keeps that same route (no
        // second notice).
        const composeClaudeRoute = async ({ resuming } = {}) => {
          const { projects, profile } = atomic.managedClaudeRouting;
          const claudeModule = new URL("./managed-claude-routing.mjs", import.meta.url);
          const claude = await import(claudeModule.href);
          const named = claudeNamedProjects(claude.isClaudeIdentity, projects);
          // Nothing composes once the shutdown began: a route attached to a
          // closing instance would never be closed. The refusal is the typed one;
          // the durable record stays and the same decision is resumed later.
          atomic.assertAdmission();
          try {
            const route = await claude.startManagedClaudeRouting({
              projects,
              profile,
              file: claudeLedger,
              core: store,
              credentials: claudeCredentials,
              assertExecutable: atomic.assertManagedClaudeExecutable,
              createFromChat: (sourceProjectId, input) =>
                runtime.createFromChat(sourceProjectId, input),
            });
            return { route, routing: { status: "composed" } };
          } catch (error) {
            const code = error?.code ?? "managed_claude_unavailable";
            console.error(
              `[Cingcing] Claude 私聊路由在交接决定后未装配（${code}），目标保持围栏直至同一决定恢复装配；其他项目不受影响。`,
              error?.message ?? error,
            );
            if (resuming && claudeRoutingStatus.status === "suspended" && claudeRouting)
              return { route: claudeRouting, routing: claudeRoutingStatus };
            return {
              route: suspendedClaudeRouting(named, code, claude),
              routing: { status: "suspended", code },
            };
          }
        };
        handle("decide-owner-pilot-claude-handover", async (input) => {
          atomic.assertManagedOperator();
          if (!pilotShape(input, ["projectId"])) throw managedCompositionError();
          const { projectId } = input;
          let entry = ownerPilotHandoverInEffect(store.snapshot(), projectId);
          if (entry) {
            // Resumption: only the decision this candidate carries (identical
            // digests) is composed again; any other is refused as before.
            const handoff = carriedHandoff(projectId);
            if (
              !handoff ||
              entry.anchorDigest !== handoff.anchorDigest ||
              entry.activationsDigest !== handoff.activationsDigest
            )
              throw ownerPilotHandoverDecisionRefusal(store.snapshot(), projectId);
          } else {
            const refused = ownerPilotHandoverDecisionRefusal(store.snapshot(), projectId);
            if (refused) throw refused;
            // Read-only pre-checks before anything is held or written: the
            // candidate carries the proposal, the sealed proof still fits
            // Core, and the old path is at rest.
            const handoff = carriedHandoff(projectId);
            if (!handoff)
              throw Object.assign(
                new Error("This candidate carries no Claude handoff for the project"),
                { code: "OWNER_PILOT_HANDOVER_NOT_CARRIED" },
              );
            const proof = ownerPilotHandoverProof(store.snapshot(), projectId);
            if (
              proof.anchorDigest !== handoff.anchorDigest ||
              proof.activationsDigest !== handoff.activationsDigest
            )
              throw Object.assign(
                new Error("The sealed handoff no longer matches the project's history"),
                { code: "CLAUDE_HANDOVER_BINDING" },
              );
            const inFlight = store
              .snapshot()
              .deliveries.filter(
                (d) =>
                  d.projectId === projectId &&
                  ["queued", "sending"].includes(d.status),
              );
            if (inFlight.length)
              throw Object.assign(
                new Error(
                  `The project still has ${inFlight.length} delivery(ies) in flight on the ordinary path`,
                ),
                { code: "OWNER_PILOT_HANDOVER_IN_FLIGHT" },
              );
          }
          const resuming = Boolean(entry);
          if (resuming && claudeRoutingStatus.status === "composed")
            return { ...entry, routing: claudeRoutingStatus };
          // The boundary: held sources resume through whichever route results.
          runtime.holdClaudeTarget(projectId);
          let composed;
          try {
            if (!resuming) {
              const decidedAt = Date.now();
              entry = await conflictOf(
                ownerPilotHandoverDecisionRefusal,
                input,
                (state) =>
                  decideOwnerPilotHandover(state, {
                    projectId,
                    decidedAt,
                    notBefore: decidedAt,
                  }),
              );
            }
            composed = await composeClaudeRoute({ resuming });
          } catch (error) {
            // A refused decision changed nothing durable: the old route keeps
            // serving the held sources.
            runtime.releaseClaudeTarget(projectId, null);
            throw error;
          }
          const previous = claudeRouting;
          claudeRouting = composed.route;
          claudeRoutingStatus = composed.routing;
          atomic.attachClaudeRouting(composed.route);
          runtime.releaseClaudeTarget(projectId, composed.route);
          // A resumed decision that failed again keeps its suspended route: the
          // previous route is closed only when it is another one.
          if (previous !== composed.route) await previous?.close?.();
          return { ...entry, routing: composed.routing };
        });
        handle("withdraw-owner-pilot-claude-handover", async (input) => {
          atomic.assertManagedOperator();
          if (!pilotShape(input, ["projectId"])) throw managedCompositionError();
          const { projectId } = input;
          const refused = ownerPilotHandoverWithdrawalRefusal(store.snapshot(), projectId);
          if (refused) throw refused;
          // The same per-project boundary as the decision: a withdrawal and a
          // decision of one project never cross, and the target's private-chat
          // sources wait while its record and its route change together.
          runtime.holdClaudeTarget(projectId);
          let withdrawn, drained;
          try {
            drained = await claudeRouting?.withdraw?.(projectId);
            withdrawn = await conflictOf(
              ownerPilotHandoverWithdrawalRefusal,
              input,
              (state) => {
                // Inside the record's own transaction: the ledger the drain
                // was confirmed on is still the file at its path (and, for a
                // composed route, still the file Core fixed). A ledger that
                // changed underneath leaves the record as it was.
                claudeRouting?.assertLedger?.();
                return withdrawOwnerPilotHandover(state, projectId, Date.now());
              },
            );
            // A suspended route fenced the target when it was built and keeps
            // that fence for its lifetime: the same instance releases it with the
            // record. Its withdrawal (above) settled the drain from the
            // readable original ledger, or refused before the record changed;
            // the residual it confirmed is the route the withdrawal leaves —
            // keeping only the sources the route claimed (they stay denied to
            // the ordinary path) — and nothing is reopened between the proof
            // and the swap. A route without a residual refused above: there
            // is nothing it could confirm a drain from.
            if (claudeRoutingStatus.status === "suspended") {
              const previous = claudeRouting;
              claudeRouting = previous.takeResidual();
              claudeRoutingStatus = { status: "unavailable" };
              atomic.attachClaudeRouting(claudeRouting);
              await previous.close();
            }
            // Turns the withdrawal settled as never answered (interrupted by
            // its stop, or a reply it provably never tried to send) are in the
            // ledger under their sources; the record stays the handler's answer.
            if (drained?.abandoned)
              console.error(
                `[Cingcing] Claude 私聊撤回：项目 ${projectId} 有 ${drained.abandoned} 个轮次结清为未回答（已中断或未尝试发送），来源见账本 claude_withdrawn_turns；其余回复均已送达。`,
              );
            // Sources the route claimed that provably never started (queued
            // behind a cut-off turn, then never dispatched or refused before
            // any launch): marked never served in the ledger, still deduped,
            // never replayed.
            if (drained?.neverServed)
              console.error(
                `[Cingcing] Claude 私聊撤回：项目 ${projectId} 有 ${drained.neverServed} 个已认领但从未启动的来源标为未服务（claude_fenced_sources，原因 withdrawn_before_turn）；保持去重，不重放。`,
              );
          } catch (error) {
            // A route's refusal changed nothing: the held sources take the path
            // they had, the binding stays as it was. Only a failed record change
            // comes after a drained route; the record and its fence stay.
            console.error(
              drained
                ? `[Cingcing] Claude 私聊撤回：项目 ${projectId} 的路由已排空，但交接记录撤回失败（${error?.code ?? error?.message ?? "unknown"}）；记录与其围栏保持。`
                : `[Cingcing] Claude 私聊撤回被拒（${error?.code ?? error?.message ?? "unknown"}）：项目 ${projectId} 的路由与交接记录未变，被持有的私聊来源按原路径处理${claudeWithdrawalRefusalDetail(error)}。`,
            );
            runtime.releaseClaudeTarget(projectId, null);
            throw error;
          }
          // The held sources resume through the route the withdrawal left.
          runtime.attachClaudeRouting(claudeRouting);
          runtime.releaseClaudeTarget(projectId);
          return withdrawn;
        });
      }
      handle("owner-pilot-input", (input) => atomic.ownerInputControl(input, false));
      handle("end-owner-pilot-input", (input) => atomic.ownerInputControl(input, true));
      if (atomic.managedGroupRouting) {
        handle("managed-group-status", ({ projectId }) => groupRouting.control(projectId, "status"));
        handle("approve-managed-group", ({ projectId, proposalId }) => {
          atomic.assertManagedGroupOperator();
          return groupRouting.control(projectId, "approve", proposalId);
        });
        handle("revoke-managed-group", ({ projectId, proposalId }) =>
          groupRouting.control(projectId, "revoke", proposalId));
      }
    }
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
    const inbox = registerResource(() =>
      createInboxRecovery({ runtime, store, authority }),
    );
    handle("inspect-inbox", (input) => inbox.inspect(input));
    handle("inspect-legacy-inbox", (input) => inbox.inspectLegacy(input));
    handle("recover-inbox", (input) => inbox.recover(input));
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
    // NEW candidate capability (scoped-transport-recovery): single-project
    // transport-only recovery. It exists only in compositions carrying this
    // action — an already-deployed P3 has no such panel action and no such
    // runtime method, so an old release cannot invoke it. It replaces only the
    // named project's failed transport slot: no global flush, no bootstrap, no
    // business model, no duplicate delivery; the project, its bound app and the
    // caller's observed transport generation are all re-verified before any
    // replacement starts.
    handle("repair-transport", async (input) => {
      if (
        !input ||
        Object.getPrototypeOf(input) !== Object.prototype ||
        Reflect.ownKeys(input).length !== 3 ||
        !["id", "appId", "generation"].every((k) =>
          Reflect.ownKeys(input).includes(k),
        )
      )
        throw new Error(
          "repair-transport 需要恰好 id、appId、generation 三个字段。",
        );
      const result = await runtime.repairTransport(input.id, {
        appId: input.appId,
        generation: input.generation,
      });
      await refreshHealth();
      return result;
    });
    // Sole entry face for the credential the live gateway launch reads
    // (claude-managed.mjs's `claude:<projectId>:<profileId>` read point) —
    // this is the owner typing the secret once, not a model mapping.
    handle("set-claude-credential", async (input) => {
      if (
        !input ||
        Object.getPrototypeOf(input) !== Object.prototype ||
        Reflect.ownKeys(input).length !== 3 ||
        !["projectId", "profileId", "value"].every((k) =>
          Reflect.ownKeys(input).includes(k),
        )
      )
        throw new Error(
          "set-claude-credential 需要恰好 projectId、profileId、value 三个字段。",
        );
      // Same key derivation as the launch read point; null on ':' in either id.
      const claudeModule = new URL("./claude-managed.mjs", import.meta.url);
      const { claudeCredentialRef } = await import(claudeModule.href);
      const ref = claudeCredentialRef(input.projectId, input.profileId);
      if (typeof ref !== "string" || !ref)
        throw new Error(
          "projectId 与 profileId 必须是不含冒号的短标识符。",
        );
      const { value } = input;
      // Verbatim the launch read's acceptance test (claude-managed.mjs):
      // a value the read would refuse is never written.
      if (
        !(
          typeof value === "string" &&
          !!value.trim() &&
          !value.includes("\0") &&
          value.isWellFormed() &&
          Buffer.byteLength(value) <= 4096
        )
      )
        throw new Error(
          "value 必须是至多 4096 字节、无空字符且格式完好的非空字符串。",
        );
      await runtime.serial(() => secrets.set(ref, value));
      return { ok: true, credentialRef: ref };
    });
    // §5.3: cross-harness panel rebind — the harness follows the chosen
    // terminal's real agentIdentity; the runtime returns an orchestration
    // warning when the target is a worker terminal.
    handle("rebind", async ({ id, terminalHandle }) => {
      const p = runtime.project(id);
      // §5.3: the panel may follow a cross-kind successor — the harness is
      // the target terminal's real agentIdentity, so the project's current
      // harness must not leak into the validation as an identity fence.
      const binding = await validateBinding({
        ...p,
        terminalHandle,
        harness: undefined,
      });
      const result = await runtime.rebind(id, terminalHandle, {
        harness: binding.harness,
      });
      return { ok: true, ...(result?.warning ? { warning: result.warning } : {}) };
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
    handle("acknowledge", (input) => runtime.acknowledgeDelivery(input));
    handle("watch-worker", (input) => workerWatch.register(input));
    const checkProjects = async () => {
      if (atomic?.candidatePending()) throw Error("candidate_admission_pending");
      if (atomic && startup === "complete")
        await atomic.queueOwnerPilotStartupNotice(runtime.contextJournal?.service).catch(() => {});
      const [result] = await Promise.all([runtime.tick(), workerWatch.tick()]);
      return result;
    };
    handle("check", async () => {
      await checkProjects();
      return { ok: true };
    });
    if (atomic?.stagedCandidate) handle("admit-candidate", async (input) => {
      if (input !== null && input !== undefined) throw Error("candidate_admission_invalid_input");
      await store.drain();
      if (!candidateBusinessRecovery) {
        if (startup !== "complete") throw Error("candidate_transport_recovering");
        atomic.confirmCandidate(store.snapshot(), runtime.healthSnapshot());
        candidateBusinessRecovery = atomic.run(async () => {
          await runtime.resumeCandidateStartup();
          if (!closed) await startGroupEndpoints();
          if (!closed) void syncNative();
        });
        void candidateBusinessRecovery.catch(() => diagnostic(
          "candidate_business_recovery_failed",
          "候选已放行业务接纳，但积压恢复未完成，请检查后台状态。",
        )).catch(() => {});
      }
      return { state: "open" };
    });
    const commands = host.commands,
      registerCommand = commands.register;
    registerResource(() =>
      Reflect.apply(registerCommand, commands, [
        "cingcing.check",
        () => {
          if (closed) throw new Error("Cingcing 已关闭。");
          return checkProjects();
        },
      ]),
    );
    // Register all handlers before starting external connections. Orca's worker
    // ready timeout is shorter than recovering multiple project bots.
    if (atomic) atomic.assertAdmission();
    recovery = atomic ? atomic.run(() => recoverAll()) : recoverAll();
    async function startGroupEndpoints() {
      if (!groupRouting) return;
      const factory =
        options.connectionFactory ?? ((config) => new FeishuConnection(config));
      await groupRouting.startEndpoints(async (config) => {
        const appSecret = await secrets.get(`group-app:${config.appId}`);
        if (!appSecret) throw new Error("Group application credential unavailable");
        return factory({ ...config, appSecret });
      });
    }
    function recoverAll() {
      return Promise.resolve()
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
          if (!closed && !atomic?.candidatePending()) await startGroupEndpoints();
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
    }
    if (atomic) atomic.assertAdmission();
    timer = setInterval(() => {
      if (closed) return;
      if (atomic && startup === "complete")
        void runtime.recheckTransport().catch(() => {});
      if (atomic?.candidatePending()) return;
      checkProjects().catch(() =>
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
    if (atomic) atomic.assertAdmission();
    return { runtime, store, recovery, close: release };
  } catch (error) {
    if (!atomic) await release();
    throw error;
  }
}

// Trusted JS composition ONLY. Not selected by activatePlugin/options/env/routes.
// issueBootstrapProof runs after actual acquisition and must return the reviewed
// issuer's genuine one-use proof for that exact Owner; Journal checks provenance.
export function createAtomicPlugin(host, config, options = {}) {
  const required = [
    "domain",
    "qualification",
    "bootstrapIssuer",
    "issueBootstrapProof",
    "connectionFactory",
  ];
  if (
    !config ||
    types.isProxy(config) ||
    Object.getPrototypeOf(config) !== Object.prototype ||
    required.some(
      (k) =>
        !Object.hasOwn(
          Object.getOwnPropertyDescriptor(config, k) ?? {},
          "value",
        ),
    ) ||
    Reflect.ownKeys(config).some(
      (k) =>
        ![...required, "projectBaseDirectory", "ownerPilotStartupInputs", "assertOwnerPilotSiteCurrent", "recoveredOwnerOperationId", "managedGroupRouting", "managedClaudeRouting", "assertManagedClaudeExecutable", "ownerPilotSettlementSite", "confirmCandidateAdmission"].includes(k) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(config, k), "value"),
    ) ||
    (config.assertOwnerPilotSiteCurrent !== undefined && (types.isProxy(config.assertOwnerPilotSiteCurrent) || typeof config.assertOwnerPilotSiteCurrent !== "function")) ||
    (config.confirmCandidateAdmission !== undefined && (types.isProxy(config.confirmCandidateAdmission) || typeof config.confirmCandidateAdmission !== "function")) ||
    (config.assertManagedClaudeExecutable !== undefined && (types.isProxy(config.assertManagedClaudeExecutable) || typeof config.assertManagedClaudeExecutable !== "function")) ||
    (config.projectBaseDirectory !== undefined &&
      (typeof config.projectBaseDirectory !== "string" ||
        !isAbsolute(config.projectBaseDirectory)))
  ) {
    const ready = Promise.reject(
      Object.assign(new Error("Atomic composition unavailable"), {
        code: "atomic_capability_unavailable",
      }),
    );
    void ready.catch(() => {});
    return Object.freeze({ ready, close: () => ready });
  }
  config = Object.freeze(
    Object.fromEntries(
      Reflect.ownKeys(config).map((key) => [
        key,
        Object.getOwnPropertyDescriptor(config, key).value,
      ]),
    ),
  );
  let candidatePending = config.confirmCandidateAdmission !== undefined;
  // Only the trusted local composition supplies these deployment inputs.
  const ownerStartup = config.ownerPilotStartupInputs === undefined ? undefined :
    snapshotManagedInteractiveStartupInputs(config.ownerPilotStartupInputs, restrictedLaunch);
  if (config.recoveredOwnerOperationId !== undefined && (!ownerStartup ||
      typeof config.assertOwnerPilotSiteCurrent !== "function" || typeof config.recoveredOwnerOperationId !== "string" ||
      !(legacySuccessorId(config.recoveredOwnerOperationId) || scopedRenewalId(config.recoveredOwnerOperationId)))) throw managedCompositionError();
  // The retired tail's settlement authorization is the site's pinned fact, never
  // the caller's selection: the trusted composition pins the one Core message id
  // verified on site (with its original Feishu message id), the anchor project,
  // the owner and chat it was received on, the exact tail activation and the
  // anchor's physical ledger. The close entry only ever compares against this
  // pin; the same words in any other message neither invalidate it nor can be
  // substituted for it, and a site without a pin cannot settle at all.
  const settlementSite = config.ownerPilotSettlementSite === undefined ? undefined :
    Object.freeze({ ...config.ownerPilotSettlementSite });
  if (settlementSite && (!ownerStartup ||
      types.isProxy(config.ownerPilotSettlementSite) ||
      !pilotShape(settlementSite, [
        "projectId",
        "activationId",
        "ledgerFileId",
        "ownerId",
        "chatId",
        "messageId",
        "feishuMessageId",
      ]) ||
      !Object.values(settlementSite).every((value) => pilotId(value))))
    throw managedCompositionError();
  const managedGroupRouting = config.managedGroupRouting === undefined ? undefined :
    copyPilotData(config.managedGroupRouting, "managed_group_unavailable");
  if (managedGroupRouting && (
    !pilotShape(managedGroupRouting, ["groups", "accountWitness"]) ||
    !ownerStartup || typeof config.assertOwnerPilotSiteCurrent !== "function"
  ))
    throw new Error("Invalid managed group proposal");
  // A Claude private-chat selection is validated lazily by the route, so an
  // invalid proposal suspends only its own project; the rest of the site still
  // activates. Only the structural copy is made here.
  const managedClaudeRouting = config.managedClaudeRouting === undefined ? undefined :
    copyPilotData(config.managedClaudeRouting, "managed_claude_unavailable");
  const gate = createPluginWriteGate(),
    registry = createPluginWsRegistry(),
    jobs = new Set(),
    context = new AsyncLocalStorage(),
    mutation = new AsyncLocalStorage(),
    connections = new Set(),
    uses = new Set(),
    appKeys = new Map(),
    boundaryJobs = new Set(),
    unknownRuntimeSources = new Set(),
    managedServiceFacades = new WeakMap(),
    observedOwnerSources = new WeakMap(),
    outboundGroups = new WeakMap(),
    outboundDispatches = new WeakMap(),
    outboundRequests = new AsyncLocalStorage(),
    pickerRequests = new AsyncLocalStorage(),
    connectionGroups = new WeakMap(),
    pickerJobs = new Map();
  const monotonic = performance.now.bind(performance);
  const resource = context.exit(() =>
      mutation.exit(() => new AsyncResource("cingcing-owned-ws-parent")),
    ),
    resourceRun = AsyncResource.prototype.runInAsyncScope,
    resourceDestroy = AsyncResource.prototype.emitDestroy,
    privateSpecies = Object.freeze(
      Object.defineProperty(Object.create(null), Symbol.species, {
        value: CapturedPromise,
      }),
    );
  let resourceClosed = false,
    entryDepth = 0,
    actualRuntime,
    unsubscribeRetirement;
  function protectedPromise() {
    let resolve, reject;
    const promise = new CapturedPromise((a, b) => {
      resolve = a;
      reject = b;
    });
    Object.defineProperty(promise, "constructor", { value: privateSpecies });
    capturedApply(capturedThen, promise, [() => {}, () => {}]);
    return { promise, resolve, reject };
  }
  function inCleanContext(fn) {
    if (resourceClosed) throw failure();
    return Reflect.apply(resourceRun, resource, [
      () => {
        entryDepth++;
        try {
          return fn();
        } finally {
          entryDepth--;
        }
      },
    ]);
  }
  function enterParentCallback(fn) {
    return inCleanContext(() => {
      const value = fn();
      if (types.isPromise(value)) {
        const record = { original: value, done: protectedPromise() };
        boundaryJobs.add(record);
        try {
          Reflect.apply(Promise.prototype.then, value, [
            () =>
              inCleanContext(() => {
                boundaryJobs.delete(record);
                record.done.resolve();
              }),
            () =>
              inCleanContext(() => {
                boundaryJobs.delete(record);
                record.done.resolve();
              }),
          ]);
        } catch {
          fault = true;
          owner?.beginDrain();
          throw failure();
        }
      }
      return value;
    });
  }
  async function drainBoundaries() {
    while (boundaryJobs.size)
      await Promise.all([...boundaryJobs].map((r) => r.done.promise));
    if (fault || entryDepth) throw failure();
  }
  function retireUse(group) {
    if (group.retired) return;
    group.retired = true;
    if (group.close) {
      const p = inCleanContext(() => group.close());
      if (types.isPromise(p))
        void Reflect.apply(Promise.prototype.then, p, [() => {}, () => {}]);
    }
  }
  function retireProject(id) {
    for (const group of uses)
      if (group.identity.projectId === id) retireUse(group);
  }
  function pickerDecision(state, selection) {
    const decision = state.decisions.find(
      (d) => d.id === selection.decisionId && d.projectId === selection.projectId &&
        d.kind === "target-picker" && d.version === selection.version &&
        d.messageId === selection.messageId && d.chatId === selection.chatId &&
        d.resolvedBy === selection.actorId && d.choice === selection.choice &&
        (d.chatType ?? "group") === selection.chatType && d.status === "resolved",
    );
    const marker = decision?.pickerContinuation;
    if (marker && Object.keys(selection).every((key) => marker[key] === selection[key]))
      return decision;
  }
  function assertPickerProjection(state, entry) {
    const { selection, reserved } = entry;
    const project = state.projects.find((p) => p.id === selection.projectId);
    const decision = pickerDecision(state, selection);
    if (
      !project || !decision || reserved() ||
      state.managedRuntimeRoutes?.activations.some(
        (activation) =>
          !ownerApproval(activation.approvalId) &&
          activation.scope.projectId === selection.projectId &&
          activation.sourceAudience.externalChatId === selection.chatId,
      ) ||
      project.status !== "active" || project.appId !== selection.appId ||
      project.ownerId !== selection.actorId ||
      project.bindingRevision !== selection.bindingRevision ||
      project.chatTargets?.[selection.chatId] !== selection.targetId ||
      (selection.chatType === "group" && !project.allowedChatIds.includes(selection.chatId))
    )
      throw failure();
    return { decision, project };
  }
  function capturePickerPublications() {
    if (!pickerJobs.size) return;
    const state = apply(mainStoreSnapshot, rawStore, []);
    for (const entry of pickerJobs.values()) {
      const decision = pickerDecision(state, entry.selection);
      if (entry.observed || decision?.pickerContinuation.card !== "pending" ||
          decision.pickerContinuation.notice !== "pending") continue;
      entry.observed = true;
      try {
        assertPickerProjection(state, entry);
        entry.proof = authorityTracker.capture(entry.selection.projectId);
      } catch {
        // This first actual publication cannot be reconstructed from a later row.
      }
    }
  }
  function assertPickerCurrent(entry) {
    assertAdmission();
    if (entry.cancelled) throw failure();
    assertManagedIdentity();
    const projection = assertPickerProjection(apply(mainStoreSnapshot, rawStore, []), entry);
    assertAuthorityTrackerProofCurrent({
      tracker: authorityTracker, proof: entry.proof, projectId: entry.selection.projectId,
    });
    return projection;
  }
  function assertPickerConnection(entry, group) {
    const { selection } = entry;
    if (
      closed || requested || fault || entry.cancelled || !entry.original.closedProof ||
      group.retired || !group.lease
    )
      throw failure();
    const { decision, project } = assertPickerProjection(
      apply(mainStoreSnapshot, rawStore, []),
      entry,
    );
    if (
      project.componentHealth?.transport?.generation !== group.identity.generation ||
      group.identity.generation !== entry.original.identity.generation + 1
    ) throw failure();
    assertAuthorityTrackerProofCurrent({
      tracker: authorityTracker, proof: entry.proof, projectId: selection.projectId,
    });
    assertTransportCredentialLeaseLocallyCurrent({
      credentials, lease: group.lease, owner, projectId: selection.projectId,
    });
    assertRuntimeWsAttemptCurrent({ runtime: actualRuntime, attempt: group.attempt });
    return decision.pickerContinuation;
  }
  function registerPickerContinuation(original, job, event, deadline, reserved, selection, reconnect, check) {
    const key = JSON.stringify([selection.projectId, selection.decisionId]);
    if (
      closed || requested || !job.pending || !Number.isFinite(deadline) ||
      monotonic() >= deadline || pickerJobs.has(key) || pickerJobs.size >= 16 ||
      selection.projectId !== original.identity.projectId ||
      selection.appId !== original.identity.appId ||
      selection.actorId !== event.actorId || selection.eventId !== event.eventId ||
      selection.messageId !== event.messageId || selection.chatId !== event.chatId ||
      selection.decisionId !== event.value.decisionId ||
      selection.version !== event.value.version || selection.choice !== event.value.choice
    ) throw failure();
    const { projects, decisions } = apply(mainStoreSnapshot, rawStore, []);
    const project = projects.find((p) => p.id === selection.projectId);
    const decision = decisions.find((d) => d.id === selection.decisionId);
    if (
      !project || project.status !== "active" || project.ownerId !== selection.actorId ||
      project.appId !== selection.appId || (project.bindingRevision ?? 0) + 1 !== selection.bindingRevision ||
      !decision || decision.projectId !== selection.projectId || decision.kind !== "target-picker" ||
      decision.status !== "pending" || decision.pickerContinuation || decision.version !== selection.version ||
      decision.messageId !== selection.messageId || decision.chatId !== selection.chatId ||
      !decision.targets?.some((t) => t.id === selection.choice)
    ) throw failure();
    const entry = { selection, original, reserved, observed: false, acknowledged: false };
    pickerJobs.set(key, entry);
    try {
      check();
      entry.work = inCleanContext(() => run(async () => {
        await job.promise;
        await job.finished;
        if (!entry.acknowledged || !entry.proof) return;
        assertPickerCurrent(entry);
        const connection = await reconnect(() => { assertPickerCurrent(entry); });
        const group = connectionGroups.get(connection);
        if (
          !group || group === original ||
          group.identity.appId !== selection.appId ||
          group.identity.projectId !== selection.projectId
        ) throw failure();
        assertPickerConnection(entry, group);
        const { decision, project } = assertPickerCurrent(entry);
        const card = decisionCard(decision, project);
        const target = project.targets.find((t) => t.id === selection.choice);
        if (!target) throw failure();
        const time = await performPickerEffect(entry, group, "card", {
          messageId: selection.messageId, card,
        });
        if (time)
          await performPickerEffect(entry, group, "notice", {
            receiveId: selection.chatId, receiveIdType: "chat_id", uuid: selection.id,
            text: `已切换到【${target.label}】。后续消息及 /clear 发送给此会话；/sessions 可再次切换。`,
          });
      }));
      void apply(then, entry.work, [
        () => pickerJobs.delete(key),
        () => pickerJobs.delete(key),
      ]);
    } catch (error) {
      pickerJobs.delete(key);
      throw error;
    }
    let returned = false;
    return (commitId) => {
      if (returned) return;
      returned = true;
      if (
        commitId === selection.id && entry.proof &&
        !closed && !requested && monotonic() < deadline
      ) entry.acknowledged = true;
    };
  }
  async function performPickerEffect(entry, group, kind, payload) {
    const connection = group.outboundConnection;
    const method = kind === "card" ? connection.updateCard : connection.sendText;
    const operation = kind === "card" ? "update" : "send";
    const { selection } = entry;
    const committed = await storeTransaction((draft) => {
      try {
        assertPickerCurrent(entry);
        assertPickerConnection(entry, group);
        const marker = assertPickerProjection(draft, entry).decision.pickerContinuation;
        if (marker[kind] !== "pending" || (kind === "notice" && marker.card !== "sent"))
          return false;
        marker[kind] = "sending";
        marker[`${kind}Generation`] = group.identity.generation;
        return true;
      } catch {
        // Known predispatch refusal leaves the actual draft unchanged.
        return false;
      }
    });
    if (committed !== true) return false;

    const job = context.getStore();
    const step = { group, entry, kind, operation, done: protectedPromise(), open: true, source: null };
    const persist = (status, messageId) =>
      mutation.run(job, () => storeTransaction((draft) => {
        const marker = pickerDecision(draft, selection)?.pickerContinuation;
        if (
          !marker || marker[`${kind}Generation`] !== group.identity.generation ||
          (marker[kind] !== "sending" && !(marker[kind] === "uncertain" && status === "sent"))
        ) return;
        marker[kind] = status;
        if (kind === "notice" && status === "sent") marker.noticeMessageId = messageId;
      }));
    let timely = false, outcome;
    try {
      assertPickerCurrent(entry);
      assertPickerConnection(entry, group);
      await pickerRequests.run(step, () => apply(method, connection, [payload]));
      timely = true;
    } catch {
      if (step.source?.entered && !step.source.settled) await persist("uncertain");
    } finally {
      step.open = false;
      // Continue joining the original source even after the public REST deadline.
      if (step.source) outcome = await step.done.promise;
    }
    await persist(outcome?.status ?? "not_sent", outcome?.messageId);
    return timely && outcome?.status === "sent";
  }
  function settlePickerEffect(step, source, ok, raw) {
    if (!source.entered) {
      step.done.resolve({ status: "not_sent" });
      return;
    }
    const messageId = raw?.data?.message_id;
    const success = ok && raw && (raw.code === undefined || raw.code === 0);
    const valid = typeof messageId === "string" && messageId.trim() &&
      messageId.isWellFormed() && Buffer.byteLength(messageId) <= 512 &&
      !/[\x00-\x1f\x7f-\x9f]/u.test(messageId);
    if (success && (step.kind === "card" || valid))
      step.done.resolve({ status: "sent", messageId: step.kind === "notice" ? messageId : null });
    else step.done.resolve({ status: "uncertain" });
  }
  let owner,
    journal,
    credentials,
    scope,
    rawStore,
    storeFacade,
    storeTransaction,
    claudeRouting,
    currentManagedService,
    managedAssembly,
    managedIdentityBroken = false,
    storeLoaded = false,
    authorityTracker,
    main,
    runtimeControl,
    lifecycleControl,
    closed = false,
    sealed = false,
    requested = false,
    fault = false,
    handleClose,
    wsStopping,
    stage = "acquire";
  const failure = () =>
    Object.assign(new Error("Atomic plugin unavailable"), {
      code: "atomic_cleanup_unconfirmed",
      stage,
    });
  const assertAdmission = () => {
    if (closed || sealed || requested || fault) throw failure();
    gate.assertAdmission();
    assertPluginOwnerDomainActive({ owner, domain: config.domain });
    if (closed || sealed || requested || fault) throw failure();
    gate.assertAdmission();
  };
  const apply = Reflect.apply,
    then = Promise.prototype.then;
  function run(fn, { cleanup = false, critical = false, effect = false } = {}) {
    try {
      if (cleanup) {
        if (sealed) throw failure();
      } else assertAdmission();
    } catch (e) {
      const p = Promise.reject(failure());
      void p.catch(() => {});
      return p;
    }
    const caller = context.getStore(),
      record = {
        pending: true,
        receipts: 0,
        dispatchCheck: caller?.dispatchCheck,
      },
      outcome = {};
    let yes, no, finished;
    record.finished = new Promise((resolve) => {
      finished = resolve;
    });
    const protectedOutcome = protectedPromise();
    outcome.promise = protectedOutcome.promise;
    yes = protectedOutcome.resolve;
    no = protectedOutcome.reject;
    void outcome.promise.catch(() => {});
    record.promise = outcome.promise;
    jobs.add(record);
    // Retain until the returned outcome itself settles, including assimilation.
    void apply(then, outcome.promise, [
      () => finish(true),
      () => finish(false),
    ]);
    function finish(ok) {
      if (!ok && (cleanup || critical)) {
        fault = true;
        owner?.beginDrain();
      }
      record.pending = false;
      jobs.delete(record);
      finished();
      if (effect && caller?.pending) caller.receipts++;
    }
    try {
      const value = context.run(record, () =>
        critical ? gate.runWrite(fn) : fn(),
      );
      if (types.isPromise(value)) {
        try {
          void apply(then, value, [yes, no]);
        } catch {
          fault = true;
          no(failure());
        }
        return outcome.promise;
      }
      if (value && typeof value.then === "function") {
        fault = true;
        no(failure());
        return outcome.promise;
      }
      yes(value);
      return value;
    } catch (e) {
      no(failure());
      if (critical) fault = true;
      return outcome.promise;
    }
  }
  function receipt(fn) {
    if (!closed) return run(fn);
    const r = context.getStore();
    if (!sealed && r?.pending && mutation.getStore()?.pending) return fn();
    if (sealed || !r?.pending || r.receipts < 1) throw failure();
    r.receipts--;
    return mutation.run(r, fn);
  }
  async function drainJobs() {
    while (jobs.size) {
      // The observer resolves finished ONLY after the actual owned result has
      // settled (including any assimilation); failures latch separately. This
      // is not a race result or an allSettled-based cleanup success claim.
      await Promise.all([...jobs].map((r) => r.finished));
    }
    if (fault) throw failure();
  }
  function assertManagedIdentity() {
    const d = actualRuntime && Object.getOwnPropertyDescriptor(actualRuntime, "store");
    if (!d || !Object.hasOwn(d, "value") || d.value !== storeFacade ||
        !rawStore || !storeTransaction)
      managedIdentityBroken = true;
    if (managedIdentityBroken) throw managedCompositionError();
  }
  function assertManagedCurrent(service) {
    assertManagedIdentity();
    if (service !== currentManagedService || service.closed ||
        claimContextAuthorityService(service.raw).isCurrent() !== true)
      throw managedCompositionError();
    assertAdmission(); // May invoke trusted verifiers; compare again afterwards.
    assertManagedIdentity();
    if (service !== currentManagedService || service.closed || closed || requested ||
        claimContextAuthorityService(service.raw).isCurrent() !== true)
      throw managedCompositionError();
  }
  function captureManagedOutboundCheck(check) {
    return Object.freeze(() => {
      const result = apply(check, undefined, []);
      if (result === undefined) return;
      if (types.isPromise(result)) {
        try {
          void apply(then, result, [() => {}, () => {}]);
        } catch {}
      }
      throw managedOutboundSourceError();
    });
  }
  // The original route can associate a source with this group's transport.
  // Durable admission, delivery ownership, and rollout policy belong to its consumer.
  function claimManagedOutbound(service, claim, assertStore, input) {
    // The proof-only transport characterization has no fork sender brand.
    const branded = pilotShape(input, ["proof", "source"]);
    if (!branded && !pilotShape(input, ["proof"]))
      throw managedOutboundSourceError();
    const proof = input.proof,
      contextSource = branded ? input.source : undefined;
    let dispatch,
      claiming = false;
    try {
      const runtime = actualRuntime,
        binding = claim.binding,
        original = claimRuntimeManagedOutboundSource({
          runtime,
          proof,
          binding,
        }),
        group = outboundGroups.get(original.callbackCheck),
        issuedCredentials = credentials,
        issuedLease = group?.lease,
        issuedOwner = owner,
        projectId = binding.scope.projectId;
      if (
        !group ||
        !issuedLease ||
        group.attempt !== original.attempt ||
        group.identity.projectId !== projectId ||
        group.identity.appId !== binding.endpoint.appId ||
        binding.endpoint.brand !== "feishu" ||
        original.event.actorId !== binding.actorId ||
        original.event.chatId !== binding.sourceAudience.externalChatId ||
        original.event.chatType !== binding.sourceAudience.chatType
      )
        throw managedOutboundSourceError();
      let lineage, enrollment;
      if (branded) {
        dispatch = outboundDispatches.get(proof);
        if (
          !dispatch ||
          dispatch.service !== service ||
          dispatch.binding !== binding ||
          !dispatch.packet ||
          dispatch.sourceKey !== original.event.messageId
        )
          throw managedOutboundSourceError();
        if (dispatch.claiming) {
          dispatch.reentered = true;
          throw managedOutboundSourceError();
        }
        dispatch.claiming = claiming = true;
        lineage = Object.freeze({
          service: service.raw,
          source: contextSource,
          association: dispatch.association,
          binding,
          sourceKey: original.event.messageId,
          packet: dispatch.packet,
          check: dispatch.check,
        });
        enrollment = readContextManagedOutboundEnrollment(lineage);
        if (dispatch.mainSource) {
          dispatch.mainSource.assertCurrent(dispatch.mainSource.target);
          return dispatch.mainSource;
        }
      }
      const target = Object.freeze({
        approvalId: binding.approvalId,
        approvalRevision: binding.approvalRevision,
        appId: binding.endpoint.appId,
        brand: binding.endpoint.brand,
        externalChatId: binding.sourceAudience.externalChatId,
        chatType: binding.sourceAudience.chatType,
        targetId: binding.targetId,
        bindingRevision: binding.bindingRevision,
      });
      const fullTarget = lineage && Object.freeze({
        version: 1,
        projectId,
        channelId: binding.scope.channelId,
        agentId: binding.scope.agentId,
        conversationId: enrollment.conversationId,
        ownerId: binding.endpoint.ownerId,
        endpointId: binding.endpoint.endpointId,
        actorId: binding.actorId,
        sourceKey: original.event.messageId,
        authorizationVersion: binding.authorizationVersion,
        ...target,
      });
      const rest = claimIsolatedFeishuRestSource({
        connection: group.outboundRawConnection,
        use: group.outboundUse,
        request: group.outboundUse.request,
        receiveId: target.externalChatId,
      });
      const leaseInput = Object.freeze({
        credentials: issuedCredentials,
        lease: issuedLease,
        owner: issuedOwner,
        projectId,
      });
      let checking = false,
        reentered = false;
      function passive(candidate) {
        if (
          candidate !== target ||
          reentered ||
          closed ||
          sealed ||
          requested ||
          fault ||
          resourceClosed ||
          group.retired ||
          group.lease !== issuedLease ||
          credentials !== issuedCredentials ||
          owner !== issuedOwner ||
          actualRuntime !== runtime ||
          service !== currentManagedService ||
          service.closed
        )
          throw managedOutboundSourceError();
        gate.assertAdmission();
        managedAssembly?.pilot?.assertNativeEpoch?.();
        assertStore();
        original.assertLocallyCurrent(group.outboundConnection);
        rest.assertLocallyCurrent();
        if (
          lineage &&
          (dispatch.reentered ||
            readContextManagedOutboundEnrollment(lineage) !== enrollment)
        )
          throw managedOutboundSourceError();
        assertAuthorityTrackerProofCurrent({
          tracker: authorityTracker,
          proof: group.proof,
          projectId,
        });
        assertTransportCredentialLeaseLocallyCurrent(leaseInput);
      }
      function assertDispatchCurrent(candidate) {
        try {
          passive(candidate);
        } catch {
          throw managedOutboundSourceError();
        }
      }
      function assertCurrent(candidate) {
        if (checking) {
          reentered = true;
          throw managedOutboundSourceError();
        }
        checking = true;
        try {
          passive(candidate);
          claim.assertCurrent();
          if (lineage) lineage.check();
          original.assertCurrent(); // Includes callback-bearing Credentials guard.
          assertManagedCurrent(service);
          passive(candidate);
          const active = outboundRequests.getStore();
          if (active?.restSource === rest.source && active.prepared)
            active.checked = true;
        } catch {
          throw managedOutboundSourceError();
        } finally {
          checking = false;
        }
      }
      async function prepare(candidate) {
        const active = outboundRequests.getStore();
        if (
          candidate !== target ||
          active?.restSource !== rest.source ||
          !active.requestSeen ||
          active.preparing
        )
          throw managedOutboundSourceError();
        active.preparing = true;
        try {
          await issuedCredentials.withValue(issuedLease, () => {
            assertCurrent(target);
          });
          passive(target);
          active.prepared = true;
        } catch {
          throw managedOutboundSourceError();
        }
      }
      assertCurrent(target);
      const source = Object.freeze({
        target,
        assertCurrent(candidate) {
          if (this !== source) throw managedOutboundSourceError();
          assertCurrent(candidate);
        },
        assertDispatchCurrent(candidate) {
          if (this !== source) throw managedOutboundSourceError();
          assertDispatchCurrent(candidate);
        },
        prepare(candidate) {
          if (this !== source) throw managedOutboundSourceError();
          return prepare(candidate);
        },
        bind(input) {
          if (
            this !== source ||
            !pilotShape(input, ["ownRequest"]) ||
            typeof input.ownRequest !== "function" ||
            types.isProxy(input.ownRequest)
          )
            throw managedOutboundSourceError();
          const ownRequest = input.ownRequest,
            sendText = rest.sendText;
          const bound = Object.freeze({
            sendText(input) {
              if (
                this !== bound ||
                !pilotShape(input, ["target", "text", "uuid"]) ||
                typeof input.text !== "string" ||
                typeof input.uuid !== "string"
              )
                throw managedOutboundSourceError();
              const { target: candidate, text, uuid } = input;
              assertCurrent(candidate);
              const active = {
                group,
                restSource: rest.source,
                requestSeen: false,
                preparing: false,
                prepared: false,
                checked: false,
                handoff(invoke) {
                  let used = false,
                    knownRefusal = false;
                  const dispatch = () => {
                    if (used) throw managedOutboundSourceError();
                    used = true;
                    try {
                      if (!active.prepared || !active.checked)
                        throw managedOutboundSourceError();
                      assertDispatchCurrent(target);
                    } catch (error) {
                      knownRefusal = true;
                      throw error;
                    }
                    // Only this captured SDK invocation follows the passive check.
                    const response = apply(invoke, undefined, []);
                    if (!isIndependentApproval(binding.approvalId) || !branded) return response;
                    return apply(then, response, [async raw => {
                      // REST supplies its captured native fulfillment. Reserve
                      // its ID before the fork receives any completion metadata.
                      const externalId=raw?.data?.message_id;
                      if (raw?.code !== undefined && raw.code !== 0) return raw;
                      const held=await receipt(()=>storeTransaction(draft=>claimIndependentReplyId(draft,{
                        appId:target.appId,outboxId:uuid,externalId,
                      }),assertManagedIdentity));
                      if (held !== true) throw Object.assign(Error("Conflicting Feishu receipt"),{code:"INVALID_RESPONSE"});
                      return raw;
                    }]);
                  };
                  const assertPredispatchRefusal = () => {
                    if (!knownRefusal)
                      assertFeishuRestPredispatchRefusal({ invoke });
                  };
                  return apply(ownRequest, undefined, [
                    dispatch,
                    assertPredispatchRefusal,
                  ]);
                },
              };
              // The generated SDK can await a token between its method entry
              // and the message HTTP POST. Reuse the ordinary text guard there.
              const attempt = createFeishuEgressDiagnostic(uuid, () => {
                if (managedAssembly?.pilot?.ending) return false;
                assertDispatchCurrent(target);
                return true;
              });
              return run(
                () => outboundRequests.run(active, () => attempt.run(() => sendText(text, uuid))),
                { effect: true },
              );
            },
          });
          return bound;
        },
      });
      if (lineage) {
        managedOutboundSources.set(source, {
          service: lineage.service,
          source: contextSource,
          assertLocallyCurrent: () => assertDispatchCurrent(target),
          target: fullTarget,
        });
        dispatch.mainSource = source;
      }
      return source;
    } catch {
      throw managedOutboundSourceError();
    } finally {
      if (claiming) dispatch.claiming = false;
    }
  }
  function clearOwnerChallenge(pilot) {
    clearTimeout(pilot.challengeTimer);
    pilot.challenge = undefined;
    pilot.challengeDeadline = undefined;
    pilot.challengeTimer = undefined;
  }
  async function observeIndependentStartupFailure(projectId, facade) {
    const service = managedServiceFacades.get(facade);
    const selected = independentStartupSource(rawStore.snapshot(), projectId);
    if (!service || !selected) return;
    try {
      assertManagedCurrent(service);
      const { successor } = await inspectOwnerPilotProject({
        runtime: actualRuntime,
        store: storeFacade,
        service: facade,
        selection: { projectId },
      });
      assertManagedCurrent(service);
      const fault = successor?.startupFailure;
      const current = independentStartupSource(rawStore.snapshot(), projectId);
      if (
        !fault ||
        !current ||
        !["login_start","account_selection"].includes(fault.phase) ||
        successor.operationId !== current.trial.operationId ||
        fault.dispatchId !== current.source.dispatchId ||
        fault.sourceKey !== current.source.sourceKey ||
        fault.enrollmentId !== current.route.enrollmentId
      )
        return;
      const { trial, route, source } = current;
      if (
        !isDeepStrictEqual(fault.target, {
          version: 1,
          projectId,
          channelId: route.scope.channelId,
          agentId: "owner",
          conversationId: fault.target?.conversationId,
          ownerId: trial.ownerId,
          endpointId: trial.appId,
          actorId: trial.ownerId,
          sourceKey: source.sourceKey,
          authorizationVersion: 1,
          approvalId: trial.approvalId,
          approvalRevision: route.approvalRevision,
          appId: trial.appId,
          brand: "feishu",
          externalChatId: trial.chatId,
          chatType: "p2p",
          targetId: "owner",
          bindingRevision: trial.bindingRevision,
        })
      )
        return;
      return { trial, dispatchId: fault.dispatchId, phase: fault.phase, code:fault.code };
    } catch {
      // The original service may be unavailable or replaced while reading.
    }
  }
  function fenceManagedPilot(pilot) {
    if (!pilot || pilot.fenced) return;
    pilot.fenced = true;
    pilot.releaseNativeBinding?.();
    clearOwnerChallenge(pilot);
    pilot.active = false;
    if (pilot.declarationAttempted) pilot.authFork.revoke(pilot.source);
    else pilot.auth?.close();
  }
  function closeManagedSender(entry) {
    if (entry.draining) return entry.done.promise;
    entry.draining = true;
    try {
      const original = entry.sender.close();
      void apply(then, original, [
        (raw) => {
          if (raw === undefined) entry.done.resolve();
          else entry.done.reject(failure());
        },
        () => entry.done.reject(failure()),
      ]);
    } catch {
      entry.done.reject(failure());
    }
    return entry.done.promise;
  }
  function registerInputLimitNotice(
    a,
    service,
    claim,
    assertStore,
    { proof, activationId },
  ) {
    const binding = claim.binding;
    let event;
    try {
      if (!a.pilot?.active || a.outboundClosing || a.inputLimitNotices.size >= 2)
        return;
      event = claimRuntimeManagedOutboundSource({
        runtime: actualRuntime,
        proof,
        binding,
      }).event;
      if (
        event.source !== "feishu" ||
        event.senderType !== "user" ||
        event.actorId !== binding.actorId ||
        event.chatId !== binding.sourceAudience.externalChatId ||
        event.chatType !== binding.sourceAudience.chatType ||
        event.messageType !== "text" ||
        typeof event.text !== "string" ||
        Buffer.byteLength(event.text) <= MANAGED_CURRENT_BODY_MAX_BYTES ||
        /^\s*\//u.test(event.text) ||
        event.parentId ||
        event.rootId ||
        event.threadId
      )
        return;
    } catch {
      return;
    }
    const inputDigest = managedRuntimeSourceDigest(event);
    function find(state, requireEnabled = false) {
      const activation = state.managedRuntimeRoutes?.activations.find(
        (r) => r.activationId === activationId,
      );
      if (
        !activation ||
        (requireEnabled && activation.state !== "enabled") ||
        !Object.keys(binding).every(
          (key) =>
            key === "authorizationVersion" ||
            isDeepStrictEqual(activation[key], binding[key]),
        )
      )
        return;
      const source = activation.sources.find(
        (s) =>
          s.sourceKey === event.messageId &&
          s.eventId === (event.eventId ?? null) &&
          s.inputDigest === inputDigest &&
          s.route === "managed" &&
          s.state === "blocked" &&
          s.code === "input_limit" &&
          s.dispatchId === null,
      );
      if (source)
        return state.managedInputLimitNotices?.find(
          (notice) =>
            notice.activationId === activationId &&
            notice.sourceKey === source.sourceKey &&
            notice.inputDigest === inputDigest,
        );
    }
    const intent = find(apply(mainStoreSnapshot, rawStore, []), true);
    if (intent?.state !== "queued" || a.inputLimitNotices.has(intent.id)) return;
    const entry = {};
    a.inputLimitNotices.set(intent.id, entry);
    // Independent of the WS observation. Main's job owns the actual native
    // handoff and the final Core write, including after the REST decision times out.
    entry.work = run(async () => {
      const job = context.getStore();
      function finish(state, externalMessageId = null) {
        return mutation.run(job, () =>
          storeTransaction((draft) => {
            const notice = find(draft);
            if (notice?.id !== intent.id) return false;
            if (
              notice.state === "sending" ||
              (notice.state === "queued" && state === "not_sent") ||
              (notice.state === "uncertain" && state === "sent")
            )
              Object.assign(notice, { state, externalMessageId });
            return true;
          }),
        );
      }
      let source;
      try {
        source = claimManagedOutbound(service, claim, assertStore, { proof });
      } catch {
        await finish("not_sent");
        return;
      }
      const target = source.target;
      const committed = await storeTransaction((draft) => {
        const notice = find(draft, true);
        if (notice?.id !== intent.id || notice.state !== "queued") return false;
        try {
          source.assertCurrent(target);
        } catch {
          notice.state = "not_sent";
          return false;
        }
        notice.state = "sending";
        return true;
      }, assertManagedIdentity);
      if (committed !== true) return;
      let request;
      const bound = source.bind({
        ownRequest(invoke, refused) {
          if (request) throw managedOutboundSourceError();
          const done = protectedPromise();
          const handoff = protectedPromise();
          request = { invoke, done, entered: false, settled: false };
          entry.request = request;
          const settle = (state, externalMessageId = null, raw) => {
            request.settled = true;
            done.resolve({ state, externalMessageId });
            if (state === "sent") handoff.resolve(raw);
            else handoff.reject(managedOutboundSourceError());
          };
          const uncertainHandoff = (original) => {
            entry.unknown = original;
            fault = true;
            owner.beginDrain();
            settle("uncertain");
          };
          const prepare = source.prepare(target);
          request.prepare = prepare;
          void apply(then, prepare, [
            (raw) => {
              try {
                if (raw !== undefined) throw managedOutboundSourceError();
                source.assertCurrent(target);
                const armed = find(apply(mainStoreSnapshot, rawStore, []), true);
                if (armed?.id !== intent.id || armed.state !== "sending")
                  throw managedOutboundSourceError();
                source.assertDispatchCurrent(target);
              } catch {
                settle("not_sent");
                return;
              }
              try {
                request.entered = true;
                const original = apply(invoke, undefined, []);
                request.original = original;
                void apply(then, original, [
                  (response) => {
                    const id = response?.data?.message_id;
                    if (
                      (response?.code === undefined || response.code === 0) &&
                      typeof id === "string" &&
                      id.trim() &&
                      id.isWellFormed() &&
                      Buffer.byteLength(id) <= 512 &&
                      !/[\x00-\x1f\x7f-\x9f]/u.test(id)
                    )
                      settle("sent", id, response);
                    else settle("uncertain");
                  },
                  () => settle("uncertain"),
                ]);
              } catch (error) {
                try {
                  refused();
                  settle("not_sent");
                } catch {
                  uncertainHandoff(request.original ?? error);
                }
              }
            },
            () => settle("not_sent"),
          ]);
          return handoff.promise;
        },
      });
      let result;
      try {
        try {
          await bound.sendText({
            target,
            uuid: intent.id,
            text: "消息正文超过 128 KiB，未提交给 Agent。原文仍在飞书，Cingcing 未保存。请缩短后重新发送。",
          });
        } catch {
          if (request?.entered && !request.settled) await finish("uncertain");
        }
      } finally {
        // A failed uncertainty write still cannot release the original request.
        result = request && (await request.done.promise);
      }
      await finish(result?.state ?? "not_sent", result?.externalMessageId);
    });
  }
  function registerManagedOutbound(a, service, claim, proof, wait) {
    const current = () =>
      a === managedAssembly &&
      a.service === service &&
      service === currentManagedService &&
      a.pilot?.active && !a.pilot.ending &&
      !a.outboundClosing &&
      !service.closed &&
      !closed &&
      !requested &&
      !fault;
    const dispatch = outboundDispatches.get(proof);
    if (
      !current() ||
      dispatch?.service !== service ||
      dispatch.binding !== claim.binding ||
      !dispatch.packet ||
      a.outboundDeliveries.has(dispatch) ||
      a.outboundDeliveries.size >= 2
    )
      return;
    const entry = { done: protectedPromise() };
    a.outboundDeliveries.set(dispatch, entry);
    // Own the parent job before any source callback. Readiness and the SDK
    // continuation run independently of the old Runtime ingress job.
    try {
      inCleanContext(() => {
        const source = claimContextManagedOutboundSource({
          service: service.raw,
          routeAssociation: dispatch.association,
          sourceKey: dispatch.sourceKey,
        });
        entry.ready = wait({ proof, source });
        void apply(then, entry.ready, [
          (mainSource) => {
            if (!current()) {
              entry.done.resolve();
              return;
            }
            const installed = protectedPromise();
            entry.installing = installed.promise;
            try {
              entry.sender = createForkManagedOutboundSender({
                owner,
                domain: config.domain,
                service: service.raw,
                source,
                mainSource,
              });
              if (!current()) {
                closeManagedSender(entry);
                return;
              }
              // The sender owns its native result. Keep its original handle
              // until shutdown can join all work, including a late RPC ACK.
              entry.original = entry.sender.send();
              if (a.pilot.ownerInputs) void apply(then, entry.original, [(result) => {
                if (!current() || a.pilot.ending || result.status !== "sent") return;
                clearOwnerChallenge(a.pilot);
                a.pilot.sent = (a.pilot.sent ?? 0) + 1;
                if (a.pilot.sent === 1) {
                  a.pilot.round = 2;
                  a.pilot.marker = randomUUID();
                }
              }, () => {}]);
            } catch {
              entry.done.reject(failure());
            } finally {
              entry.installing = undefined;
              installed.resolve();
            }
          },
          () => entry.done.resolve(),
        ]);
      });
    } catch {
      if (entry.ready) entry.done.reject(failure());
      else entry.done.resolve();
    }
  }
  function drainInstalledSenders(entries) {
    return entries.flatMap((entry) => {
      if (entry.sender) return [closeManagedSender(entry)];
      if (entry.installing)
        return [
          entry.installing.then(() =>
            entry.sender ? closeManagedSender(entry) : entry.done.promise,
          ),
        ];
      return [];
    });
  }
  function stopManagedAssembly() {
    const a = managedAssembly;
    if (!a || a.stopping) return a?.stopping;
    const done = protectedPromise();
    a.stopping = done.promise; // Single-flight before any trusted callback.
    a.outboundClosing = true;
    try {
      fenceManagedPilot(a.pilot);
      const deliveries = [...a.outboundDeliveries.values()];
      const nativeStops = drainInstalledSenders(deliveries);
      // Join actual senders before closing the database they need for their
      // original receipts. Relay retirement then ends any readiness-only jobs.
      const stopRelay = () => a.relay?.close();
      const immediate = nativeStops.length
        ? Promise.all(nativeStops).then(stopRelay)
        : stopRelay();
      const joining = (async () => {
        await immediate;
        await a.construction.promise;
        await a.relay?.close();
        await Promise.all(deliveries.map((entry) => entry.done.promise));
        // The original relay's close is the physical worker stop. An explicit
        // route retirement would start a fresh Core write during write-gate drain.
        await a.pilot?.settled.promise;
        await a.pilot?.route?.drain();
        await a.approvals?.close();
      })();
      void apply(then, joining, [done.resolve, done.reject]);
    } catch (e) { done.reject(e); }
    return done.promise;
  }
  // Capture the actual published project WS slot and its installed REST sender.
  // This is a readiness check. Each selected message still needs its own
  // original Runtime callback proof and each send needs its own outbox attempt.
  function capturePilotFeishuPath({ projectId, appId, chatId, groupScope = false }) {
    const unavailable = () => Object.assign(
      new Error(groupScope ? "群聊机器人连接尚未确认。" : "试运行项目的飞书私聊连接不可用。"),
      { code: groupScope ? "authorization_revoked" : "pilot_feishu_unavailable" },
    );
    const connection = actualRuntime.connections.get(projectId);
    const group = connectionGroups.get(connection);
    if (!group?.assertIngressSlot || group.identity.projectId !== projectId ||
        group.identity.appId !== appId || !group.lease) throw unavailable();
    const lease = group.lease;
    const { assertLocallyCurrent } = claimIsolatedFeishuRestSource({
      connection: group.outboundRawConnection, use: group.outboundUse,
      request: group.outboundUse.request, receiveId: chatId,
    });
    const check = () => {
      const health = connection.getHealthSnapshot();
      if (group.retired || group.lease !== lease || health.state !== "connected" || health.sdkState !== "connected")
        throw unavailable();
      group.assertIngressSlot();
      assertRuntimeWsAttemptCurrent({ runtime: actualRuntime, attempt: group.attempt });
      assertAuthorityTrackerProofCurrent({ tracker: authorityTracker, proof: group.proof, projectId });
      assertTransportCredentialLeaseLocallyCurrent({ credentials, lease, owner, projectId });
      assertLocallyCurrent();
    };
    check();
    return check;
  }
  async function requireOwnerTerminal(projectId) {
    if (!await ownerTerminalAvailable(projectId))
      throw Object.assign(new Error("原负责人终端未连接或不可写，无法启动试运行。"), { code: "owner_terminal_unavailable" });
  }
  async function ownerTerminalAvailable(projectId) {
    const project = () => apply(mainStoreSnapshot, rawStore, []).projects.find((p) => p.id === projectId);
    try {
      const before = project();
      if (before?.status !== "active") return false;
      const rows = await actualRuntime.orca.terminals(before);
      const current = project();
      const fields = ["terminalHandle", "worktreeId", "workspacePath", "harness", "ownerId", "appId", "bindingRevision"];
      if (current?.status !== "active" || fields.some((k) => before[k] !== current[k])) return false;
      return rows.some((t) => t.handle === before.terminalHandle && t.worktreeId === before.worktreeId &&
        t.agentIdentity === before.harness && t.connected === true && t.writable === true && !t.orphaned);
    } catch { return false; }
  }
  function startManagedPilot(store, facade, input, selectedOwner = false) {
    const service = managedServiceFacades.get(facade);
    if (store !== storeFacade || !service) throw managedCompositionError();
    const exact = () => assertManagedCurrent(service);
    const fields = selectedOwner ? ["relay", "attachment", "source"] :
      ["relay", "attachment", "startupInputs", "accountPredicate", "onChallenge"];
    if (!pilotShape(input, fields)) throw managedCompositionError();
    const { relay, attachment, onChallenge, source: ownerSource } = input;
    if (!selectedOwner && (typeof onChallenge !== "function" || types.isProxy(onChallenge)))
      throw managedCompositionError();
    const startupInputs = !selectedOwner && copyPilotData(input.startupInputs, "atomic_managed_unavailable");
    const accountPredicate = !selectedOwner && copyPilotData(input.accountPredicate, "atomic_managed_unavailable");
    const a = managedAssembly;
    if (
      !a || a.failed || a.service !== service || a.pilot || !a.attached ||
      a.attached.relay !== relay || a.attached.attachment !== attachment
    )
      throw managedCompositionError();
    exact();
    const original = claimManagedAuthorityInteractiveProfile({
      relay, attachment, service: service.raw, owner, domain: config.domain,
    });
    exact();
    const executable = original.profile.executableIdentity;
    const binding = original.attachment.binding;
    const authFork = claimContextInteractiveAuthService(service.raw);
    if (selectedOwner) {
      if (!ownerApproval(binding.approvalId) || (ownerStartup && !observedOwnerSources.has(ownerSource)))
        throw managedCompositionError();
      authFork.assertDeclared(ownerSource, original.attachment.attachmentId);
    } else if (executable.realpath !== managedFixtureExecutable ||
        executable.sha256 !== managedFixtureDigest || original.profile.modelId !== "fixture-model-fixed")
      throw managedCompositionError();
    const observed = selectedOwner && observedOwnerSources.get(ownerSource);
    if (observed) observed.assertCurrent();
    if (selectedOwner && !observed) return requireOwnerTerminal(binding.scope.projectId).then(() => {
      exact();
      authFork.assertDeclared(ownerSource, original.attachment.attachmentId);
      return startRoute();
    });
    return startRoute();

    function startRoute() {
      if (a.pilot) throw managedCompositionError();
      const settled = protectedPromise();
      const pilot = { binding, settled };
      if (selectedOwner) {
        // Tokens exist only in this original Main. Persisted sources can deny
        // replay after restart, but cannot reconstruct a token or dispatch.
        pilot.authFork = authFork;
        pilot.source = ownerSource;
        pilot.declarationAttempted = true;
        const selected = new WeakMap();
        pilot.independentThread = !!observed;
        pilot.releaseNativeBinding = observed?.release;
        pilot.assertNativeEpoch = observed?.assertEpoch;
        const assertApproved = () => {
          observed?.assertCurrent();
          const candidate = resolveOwnerPilotApproval({ runtime: actualRuntime, store, service: facade,
            selection: { projectId: binding.scope.projectId } });
          if (candidate.status !== "matched" || candidate.anchor?.ledgerFileId !==
              claimContextAuthorityService(service.raw).ledgerFileId ||
              candidate.bindingRevision !== binding.bindingRevision || candidate.chatId !== binding.sourceAudience.externalChatId)
            throw managedCompositionError();
        };
        pilot.assertApproved = assertApproved;
        pilot.round = 1;
        const successor = observed?.successor;
        pilot.successor = successor;
        pilot.ownerInputs = Object.freeze({
          successorActivationId: successor?.operationId,
          nextBody(text, event) {
            if (!pilot.active || pilot.ending) return null;
            if (successor && pilot.round===1 && !(event?.messageId===successor.sourceKey &&
                event.eventId===successor.eventId && managedRuntimeSourceDigest(event)===successor.inputDigest)) return null;
            if (isIndependentApproval(successor?.approvalId) && pilot.round===2) {
              const state = rawStore.snapshot();
              if (hasLegacyOwnerInput(state,binding.scope.projectId,event) ||
                  state.managedRuntimeRoutes.activations.some(r=>r.scope.projectId===binding.scope.projectId &&
                    r.sources.some(s=>s.sourceKey===event.messageId || s.eventId===event.eventId))) return null;
            }
            return ownerPilotInput(text,pilot.marker);
          },
          select(proof) {
            assertApproved();
            const original = claimRuntimeManagedOutboundSource({ runtime: actualRuntime, proof, binding });
            if (!pilot.active || pilot.ending || !ownerPilotInput(original.event.text, pilot.marker))
              throw managedCompositionError();
            selected.set(proof, pilot.marker);
            pilot.marker = undefined;
          },
          bodyFor: (proof, text) => ownerPilotInput(text, selected.get(proof)),
        });
      }
      a.pilot = pilot;
      const start = run(async () => {
        try {
          exact();
          if (selectedOwner) {
            const { projectId, channelId, agentId } = binding.scope;
            pilot.assertApproved();
            await facade.control("registerAgent", { projectId, agentId });
            await facade.control("registerChannel", { projectId, channelId, mainAgentId: agentId, kind: "private" });
            authFork.assertDeclared(ownerSource, original.attachment.attachmentId);
          }
          pilot.source = selectedOwner ? ownerSource : createManagedInteractiveAuthSource({
            relay, attachment, service: service.raw, owner, domain: config.domain,
            startupInputs, accountPredicate, onChallenge,
          });
          pilot.auth = claimManagedInteractiveAuthSource({
            source: pilot.source, service: service.raw,
          });
          exact();
          pilot.authFork = claimContextInteractiveAuthService(service.raw);
          pilot.route = createManagedRuntimeRoute({
            runtime: actualRuntime, relay, attachment, service: facade,
          });
          await pilot.route.reserve();
          exact();
          pilot.auth.assertCurrent();
          exact();
          pilot.declarationAttempted = true;
          if (selectedOwner) authFork.assertDeclared(pilot.source, original.attachment.attachmentId);
          else await pilot.authFork.declare(pilot.source);
          exact();
          pilot.auth.assertCurrent();
          exact();
          const outcome = await pilot.route.activate();
          exact();
          pilot.auth.assertCurrent();
          exact();
          if (outcome.state === "enabled") {
            pilot.active = true;
            if (selectedOwner) pilot.marker = pilot.successor?.marker ?? randomUUID();
          } else fenceManagedPilot(pilot);
          return outcome;
        } catch (error) {
          fenceManagedPilot(pilot);
          // Source creation can return after a reentrant synchronous fence.
          pilot.auth?.close();
          throw error;
        }
      });
      void apply(then, start, [() => settled.resolve(), () => settled.resolve()]);
      return start;
    }
  }
  const assertSiteCurrent = config.assertOwnerPilotSiteCurrent;
  const preparationError = code => Object.assign(new Error(code), {code});
  const readinessReason = error => error?.code === "OWNER_ACCOUNT_FEISHU_CHANGED" ? "pilot_feishu_unavailable" :
    ["pilot_feishu_unavailable","pilot_site_identity_changed","pilot_handoff_unconfirmed","pilot_site_roster_changed",
     "pilot_predecessor_unconfirmed","pilot_approval_unconfirmed"].includes(error?.code) ? error.code : undefined;
  let observingOwner, successorChallenge, selectionChanged;
  function currentOwnerAnchor(project) {
    const anchor = apply(mainSessionProof, actualRuntime, [project]);
    if ((project.targetId && project.targetId !== "owner") || project.harness !== "codex" ||
        project.nativeResetFences?.owner || anchor?.providerKey !== "session_id")
      throw Object.assign(new Error("原负责人缺少可核对的 Codex 线程。"), {code:"owner_session_unavailable"});
    return anchor;
  }
  // Every old pilot prepare/authorize/start entry refuses while the project's
  // Claude handover is in effect, until the trusted withdrawal. The persistent
  // record is the exclusion (it survives restarts and holds during startup);
  // the live route's state is an additional guard only.
  const pilotEntryRefusal = (projectId) => {
    const handedOver = ownerPilotHandoverRefusal(rawStore.snapshot(), projectId);
    if (handedOver) return handedOver;
    if (claudeRouting?.status?.(projectId)?.status === "active")
      return Object.assign(
        new Error("Owner pilot handed over to the Claude private-chat route"),
        { code: "owner_pilot_handed_over", projectId },
      );
    return null;
  };
  async function prepareSuccessor(input, facade, independent = false) {
    if (
      !ownerStartup ||
      !pilotShape(input, ["projectId"]) ||
      managedAssembly ||
      observingOwner
    )
      throw managedCompositionError();
    assertSiteCurrent?.();
    const { projectId } = input;
    // The persistent record refuses before any service or live-route state.
    const handedOver = pilotEntryRefusal(projectId);
    if (handedOver) throw handedOver;
    const service = managedServiceFacades.get(facade);
    if (!service) throw managedCompositionError();
    const current = () =>
      resolveOwnerPilotApproval({
        runtime: actualRuntime,
        store: storeFacade,
        service: facade,
        selection: { projectId },
      });
    const initial = current();
    const renewal = independent && initial.operations?.at(-1)?.approvalId === independentApproval;
    const nextIndependent = renewal ? independentLoginRenewal : independentApproval;
    const predecessorAction = independent ? "inspectIndependentPredecessor" : "inspectOwnerSuccessorPredecessor";
    const readPredecessor = async args => {
      try { return await facade.control(predecessorAction,args); }
      catch { throw preparationError("pilot_predecessor_unconfirmed"); }
    };
    if (independent) {
      const ledgerFileId = claimContextAuthorityService(service.raw).ledgerFileId;
      if (initial.status !== "matched" || !initial.independentCard) throw preparationError("pilot_approval_unconfirmed");
      if (initial.anchor?.ledgerFileId !== ledgerFileId) throw preparationError("pilot_site_identity_changed");
      if (
          initial.operations.length !== (renewal ? 4 : 3) || initial.operations.at(-1).operationId !== config.recoveredOwnerOperationId ||
          (renewal && (initial.independentCard.messageId !== initial.operations.at(-1).decisionMessageId ||
            initial.independentCard.eventId !== initial.operations.at(-1).decisionEventId)))
        throw preparationError("pilot_predecessor_unconfirmed");
      const predecessor = await readPredecessor({projectId,ledgerFileId});
      await storeFacade.transact(state=>{
        assertSiteCurrent();
        if (managedAssembly || observingOwner || !current().independentCard ||
            state.ownerPilotLedger?.ledgerFileId !== ledgerFileId) throw managedCompositionError();
        if (predecessor.nextApproval !== nextIndependent) throw preparationError("pilot_predecessor_unconfirmed");
        try { reconcileIndependentHistory(state,config.recoveredOwnerOperationId,predecessor.history,nextIndependent); }
        catch { throw preparationError("pilot_predecessor_unconfirmed"); }
      });
    }
    if (!independent && initial.status === "matched" && retiredR8Route(rawStore.snapshot(),config.recoveredOwnerOperationId)) {
      const ledgerFileId = claimContextAuthorityService(service.raw).ledgerFileId;
      if (!initial.anchor || initial.anchor.ledgerFileId !== ledgerFileId) throw managedCompositionError();
      const old = await facade.control("inspectOwnerSuccessorPredecessor",{projectId,ledgerFileId});
      if (old.nextApproval !== ownerApprovals[3] || old.previousOperation !== config.recoveredOwnerOperationId)
        throw managedCompositionError();
      await storeFacade.transact(state => {
        assertSiteCurrent();
        if (managedAssembly || observingOwner || state.ownerPilotLedger?.projectId !== projectId ||
            state.ownerPilotLedger.ledgerFileId !== ledgerFileId) throw managedCompositionError();
        reconcileRetiredR8(state,config.recoveredOwnerOperationId,old.history);
      });
    }
    const prior = current(),
      r = prior.routes?.find(route=>route.approvalId===(prior.operations.at(-1)?.approvalId ?? ownerPilotApprovalId)),
      source = r?.sources[0];
    if (
      prior.status !== "matched" ||
      !prior.anchor ||
      r?.state !== "blocked" ||
      r.code !== "closed" ||
      r.sources.length !== 1 ||
      source.state !== "admitted" ||
      source.route !== "managed" ||
      source.code !== "managed_admitted" ||
      !source.eventId ||
      !source.dispatchId ||
      (!independent && isIndependentApproval(prior.operations.at(-1)?.approvalId)) || !ownerApprovals[prior.operations.length+1]
    )
      throw managedCompositionError();
    const ledgerFileId = claimContextAuthorityService(service.raw).ledgerFileId;
    if (ledgerFileId !== prior.anchor.ledgerFileId)
      throw managedCompositionError();
    let assertPath;
    try { assertPath = capturePilotFeishuPath(prior); }
    catch { throw preparationError("pilot_feishu_unavailable"); }
    const proof = authorityTracker.capture(projectId);
    const group = connectionGroups.get(actualRuntime.connections.get(projectId));
    const check = () => {
      assertManagedCurrent(service);
      assertAuthorityTrackerProofCurrent({
        tracker: authorityTracker,
        proof,
        projectId,
      });
      try { assertPath(); } catch { throw preparationError("pilot_feishu_unavailable"); }
      const now = current();
      const route = now.routes?.find(route=>route.activationId===r.activationId);
      if (
        now.status !== "matched" ||
        (independent && (!now.independentCard || now.independentCard.eventId !== initial.independentCard.eventId || now.independentCard.messageId !== initial.independentCard.messageId)) ||
        now.anchor?.ledgerFileId !== ledgerFileId ||
        route?.activationId !== r.activationId ||
        route.state !== "blocked" ||
        route.code !== "closed" ||
        route.sources.length !== 1 ||
        route.sources[0].dispatchId !== source.dispatchId
      )
        throw managedCompositionError();
    };
    check();
    const old = await readPredecessor({
      ledgerFileId,
      projectId,
    });
    check();
    if (
      old.nextApproval !== (independent ? nextIndependent : ownerApprovals[prior.operations.length+1]) ||
      !matchesOwnerHistory(prior.routes,prior.operations,old.history) ||
      old.previousOperation !== prior.operations.at(-1)?.operationId ||
      (prior.successor && (old.originalDispatchId !== prior.activation.sources[0].dispatchId ||
        old.originalSourceKey !== prior.activation.sources[0].sourceKey)) ||
      old.enrollmentId !== r.enrollmentId ||
      old.dispatchId !== source.dispatchId ||
      old.sourceKey !== source.sourceKey ||
      old.workspace !== r.workspaceRealpath ||
      old.profile !== r.profileId ||
      old.ownerId !== prior.ownerId ||
      old.appId !== prior.appId ||
      old.chatId !== prior.chatId ||
      old.bindingRevision !== prior.bindingRevision
    )
      throw preparationError("pilot_predecessor_unconfirmed");
    if (successorChallenge?.pending) throw managedCompositionError();
    let selected;
    if (renewal) {
      const previous = successorChallenge;
      const anchor = currentOwnerAnchor(authorityTracker.assertCurrent(proof));
      const assertBindingCurrent = () => {
        check();
        if (successorChallenge !== previous || previous?.pending || managedAssembly || observingOwner ||
            !sameSessionAnchor(currentOwnerAnchor(authorityTracker.assertCurrent(proof)),anchor))
          throw managedCompositionError();
      };
      try {
        assertSiteCurrent?.();
        selected = (await observeOwnerCodexSelection({assertBindingCurrent,threadId:anchor.providerId,
          workspacePath:anchor.workspacePath})).consume();
        assertBindingCurrent();
        assertSiteCurrent?.();
      } catch (error) {
        if (previous === successorChallenge && !previous?.pending) successorChallenge = undefined;
        throw error;
      }
    }
    if (
      !successorChallenge || !isDeepStrictEqual(selected,successorChallenge.selected) ||
      performance.now() >= successorChallenge.deadline ||
      successorChallenge.group !== group ||
      successorChallenge.predecessorAction !== predecessorAction ||
      successorChallenge.old.predecessor !== old.predecessor
    ) {
      const nonce = randomUUID();
      const scope = renewal ? {nonce, digest:renewalScopeDigest(nonce,projectId,old.predecessor,selected.witness)} : undefined;
      const hint = renewal ? (() => {
        const [local, domain] = selected.display.email.split("@");
        const initial = value => /^[a-z0-9]/i.test(value) ? value[0] : "*";
        const workspace = /^[a-z0-9-]{8,}$/i.test(selected.witness.workspaceId) ? "…" + selected.witness.workspaceId.slice(-4) : "见面板";
        return `账户 ${initial(local)}***@${initial(domain)}*** 工作区 ${workspace} 范围 ${scope.digest.slice(0,12)} `;
      })() : "";
      const marker = (independent ? (renewal ? independentLoginCommand : independentCommand).slice("/cingcing-pilot ".length) + " " :
        ownerSuccessorCommand.slice("/cingcing-pilot ".length) +
        (prior.successor ? " 授权再登录一次 同账户同工作区 " : " 开立后继 ")) +
        hint + old.dispatchId + " " + nonce;
      successorChallenge = {
        selected, scope, predecessorAction, group,
        marker,
        prior,
        old,
        check,
        facade,
        ledgerFileId,
        deadline: performance.now() + 120000,
        expiresAt: Date.now() + 120000,
      };
    }
    successorChallenge.check();
    selectionChanged = undefined;
    return {
      state: "ready",
      command: "/cingcing-pilot " + successorChallenge.marker,
      ...(renewal && {selection:{...selected.display, workspaceId:selected.witness.workspaceId,
        backendOrigin:selected.witness.backendOrigin, planType:selected.witness.planType,
        reference:successorChallenge.scope.digest.slice(0,12)}}),
      predecessorDispatchId: old.dispatchId,
      ...(prior.successor && {renewedLogin:true}),
      remainingLogins: 1,
      remainingModelSubmissions: 2,
      maximumNewInputs: 2,
      expiresInMs: Math.max(
        0,
        Math.floor(successorChallenge.deadline - performance.now()),
      ),
    };
  }
  // Trusted close of the retired owner-pilot tail: no new activation, no
  // restart. The owner's pinned authorization message, the anchor's physical
  // ledger identity, the whole six-row chain's physical evidence and the
  // enabled tail itself are all checked; the write is one Core transaction
  // whose refusals are decided by value and raised outside the write, so an
  // expected refusal never seals the composition's write gate.
  async function closeRetiredOwnerPilot(input, facade) {
    if (
      !ownerStartup ||
      !pilotShape(input, ["projectId", "activationId", "authorizationMessageId"]) ||
      managedAssembly ||
      observingOwner
    )
      throw managedCompositionError();
    assertSiteCurrent?.();
    const { projectId } = input;
    const service = managedServiceFacades.get(facade);
    if (!service) throw managedCompositionError();
    // The site pins the one verified authorization; the entry names a project,
    // tail and message only to compare against that pin. A pin-less site cannot
    // settle at all, and any other id the entry might name — however whole and
    // valid it looks, however identical its words — is refused before anything
    // is read: an old same-text message can no more settle than a foreign one.
    const site = settlementSite;
    if (!site) throw preparationError("pilot_settlement_unpinned");
    if (
      input.projectId !== site.projectId ||
      input.activationId !== site.activationId ||
      input.authorizationMessageId !== site.messageId
    )
      throw preparationError("pilot_settlement_mismatch");
    const raw = rawStore.snapshot();
    // Already settled: the repeat is the retained record, bound to the same
    // tail, the same authorized message and the anchor's physical ledger. A
    // different message id cannot substitute the authorization that settled.
    const settled = raw.ownerPilotSettlement;
    if (settled) {
      const ledgerFileId = claimContextAuthorityService(service.raw).ledgerFileId;
      if (
        settled.activationId === input.activationId &&
        settled.authorizationMessageId === input.authorizationMessageId &&
        settled.ledgerFileId === ledgerFileId &&
        raw.ownerPilotLedger?.projectId === projectId &&
        raw.ownerPilotLedger?.ledgerFileId === ledgerFileId
      )
        return { status: "settled", settlement: settled };
      throw preparationError("pilot_settlement_mismatch");
    }
    const route = retiredOwnerTailRoute(raw, site.activationId);
    if (!route || route.scope.projectId !== projectId)
      throw preparationError("pilot_predecessor_unconfirmed");
    // The authorization is the pinned message, verified whole — including the
    // original Feishu message id the site pinned — on the anchor's own owner
    // and chat.
    const authorization = ownerSettlementAuthorization(
      raw,
      site.projectId,
      site.messageId,
    );
    if (
      !authorization ||
      authorization.source?.messageId !== site.feishuMessageId ||
      raw.ownerPilotLedger?.ownerId !== site.ownerId ||
      raw.ownerPilotLedger?.chatId !== site.chatId
    )
      throw preparationError("pilot_approval_unconfirmed");
    const ledgerFileId = claimContextAuthorityService(service.raw).ledgerFileId;
    if (
      ledgerFileId !== raw.ownerPilotLedger?.ledgerFileId ||
      ledgerFileId !== site.ledgerFileId
    )
      throw managedCompositionError();
    let tail;
    try {
      tail = await facade.control("inspectRetiredOwnerPilot", {
        projectId,
        ledgerFileId,
      });
    } catch {
      throw preparationError("pilot_predecessor_unconfirmed");
    }
    // One Core transaction. The pre-transaction snapshot and the transaction's
    // draft are two structuredClone results, so the trusted facts — tail id
    // and state generation, authorization message, anchor's ledger identity —
    // are re-verified BY VALUE, never by object identity. Every refusal inside
    // the transaction is returned as an outcome and raised after the commit of
    // the untouched draft: the entry writes Core through a write gate that
    // seals the composition on any rejected write, so a conflict, a stale
    // site or a refusal of the reconciliation itself must surface as a normal
    // retryable error with nothing written, never as a rejected gate write.
    let outcome;
    await storeFacade.transact((state) => {
      try {
        assertSiteCurrent();
        if (managedAssembly || observingOwner) throw managedCompositionError();
        if (
          state.ownerPilotLedger?.projectId !== projectId ||
          state.ownerPilotLedger.ledgerFileId !== ledgerFileId ||
          state.ownerPilotLedger.ownerId !== site.ownerId ||
          state.ownerPilotLedger.chatId !== site.chatId ||
          !isDeepStrictEqual(
            ownerSettlementAuthorization(state, site.projectId, site.messageId),
            authorization,
          ) ||
          !isDeepStrictEqual(retiredOwnerTailRoute(state, site.activationId), route)
        ) {
          // Settled by another writer inside this window with the same three
          // facts: the idempotent answer is the retained record. Any other
          // mid-flight change is a retryable conflict. Either way the draft
          // is left untouched and nothing is written.
          const midflight = state.ownerPilotSettlement;
          outcome =
            midflight &&
            midflight.activationId === site.activationId &&
            midflight.authorizationMessageId === site.messageId &&
            midflight.ledgerFileId === ledgerFileId
              ? { settlement: midflight }
              : { conflict: true };
          return;
        }
        outcome = {
          settlement: reconcileRetiredOwnerTail(state, tail.history, {
            authorizationMessageId: site.messageId,
            ledgerFileId,
          }),
        };
      } catch (error) {
        outcome = { error };
      }
    });
    if (outcome.conflict) throw preparationError("pilot_settlement_conflict");
    if (outcome.error) throw outcome.error;
    return { status: "settled", settlement: outcome.settlement };
  }
  async function receiveSuccessor(event, group, forward) {
    const challenge = successorChallenge;
    if (
      !isCanonicalFeishuInbound(event) ||
      !challenge ||
      challenge.pending ||
      challenge.group !== group ||
      performance.now() >= challenge.deadline ||
      managedAssembly ||
      observingOwner
    )
      return { status: "ignored" };
    const { prior, old, check, facade, marker } = challenge;
    const body = ownerPilotInput(event.text, marker);
    if (
      !body ||
      Buffer.byteLength(body) > MANAGED_CURRENT_BODY_MAX_BYTES ||
      event.source !== "feishu" ||
      event.senderType !== "user" ||
      event.chatType !== "p2p" ||
      event.messageType !== "text" ||
      event.actorId !== prior.ownerId ||
      event.chatId !== prior.chatId ||
      event.rootId ||
      event.parentId ||
      event.threadId ||
      !event.messageId ||
      !event.eventId ||
      event.messageId === old.sourceKey ||
      event.eventId === prior.activation.sources[0].eventId
    )
      return { status: "ignored" };
    const state = rawStore.snapshot();
    if (
      hasLegacyOwnerInput(state, prior.projectId, event) ||
      state.managedRuntimeRoutes?.activations.some(
        (route) =>
          route.scope.projectId === prior.projectId &&
          route.sources.some(
            (src) =>
              src.sourceKey === event.messageId || src.eventId === event.eventId,
          ),
      )
    )
      return { status: "ignored" };
    try {
      assertSiteCurrent?.();
      check();
    } catch {
      return { status: "ignored" };
    }
    challenge.pending = true;
    const sameEvent = managedRuntimeSourceDigest(event);
    const successor = {
      operationId: successorOperationId(
        old.predecessor,
        event.messageId,
        body,
        challenge.expiresAt,
        old.nextApproval, challenge.scope,
      ),
      marker,
      sourceKey: event.messageId,
      eventId: event.eventId,
      inputDigest: sameEvent,
      predecessor: old.predecessor,
      predecessorDispatchId: old.dispatchId,
      predecessorEnrollmentId: old.enrollmentId,
      ...(challenge.scope && {confirmedAccountScope:challenge.scope.digest}),
      ...(old.nextApproval === independentApproval && {
        decisionMessageId: prior.independentCard.messageId, decisionEventId: prior.independentCard.eventId,
      }),
      originalApproval: ownerPilotApprovalId,
      approvalId: old.nextApproval,
      projectId: prior.projectId,
      chatId: prior.chatId,
      ownerId: prior.ownerId,
      appId: prior.appId,
      bindingRevision: prior.bindingRevision,
    };
    let forwarded = false;
    try {
      const again = await facade.control(challenge.predecessorAction, {
        ledgerFileId: challenge.ledgerFileId,
        projectId: prior.projectId,
      });
      check();
      if (
        again.predecessor !== old.predecessor ||
        performance.now() >= challenge.deadline ||
        successorChallenge !== challenge
      )
        return { status: "ignored" };
      const freshCheck = () => {
        check();
        if (
          !ownerOperations(rawStore.snapshot()).some(op=>op.operationId===successor.operationId) &&
          performance.now() >= challenge.deadline
        )
          throw managedCompositionError();
      };
      const receipt = await startObservedOwnerPilot(
        { projectId: prior.projectId },
        facade,
        successor,
        freshCheck, challenge.selected,
      );
      if (receipt?.state !== "enabled") return { status: "ignored" };
      check();
      forwarded = true;
      return await forward();
    } catch (error) {
      if (forwarded) throw error;
      if (challenge.selected && !managedAssembly)
        selectionChanged = {projectId:prior.projectId, predecessor:old.dispatchId, reason:readinessReason(error)};
      // The setup is one-use even on a lost handoff. Neither this command nor
      // its body may fall through to ordinary routing or enqueue a retry.
      return { status: "ignored" };
    } finally {
      if (successorChallenge === challenge) successorChallenge = undefined;
    }
  }
  async function startObservedOwnerPilot(input, facade, successor, ingressCheck, selected) {
    if (!ownerStartup || !pilotShape(input, ["projectId"])) throw managedCompositionError();
    const { projectId } = input;
    const handedOver = pilotEntryRefusal(projectId);
    if (handedOver) throw handedOver;
    const service = managedServiceFacades.get(facade);
    if (!service) throw managedCompositionError();
    const context = { runtime: actualRuntime, store: storeFacade, service: facade };
    const approved = () => resolveOwnerPilotApproval({ ...context, selection: { projectId } });
    const candidate = approved();
    if (candidate.status !== "matched")
      throw ownerAccountBindingFailure("OWNER_ACCOUNT_APPROVAL_CHANGED");
    if (Boolean(candidate.anchor) !== Boolean(successor) || managedAssembly) throw managedCompositionError();
    ingressCheck?.();
    const checkPilotPath = capturePilotFeishuPath(candidate);
    const proof = authorityTracker.capture(projectId);
    const project = authorityTracker.assertCurrent(proof);
    const anchor = currentOwnerAnchor(project);
    // The project tracker fences target/owner ABA. A native session may also
    // change on the same terminal without a binding revision.
    let changed;
    const inspectSession = (stage) => {
      let p;
      try { p = authorityTracker.assertCurrent(proof); }
      catch { throw ownerAccountBindingFailure("OWNER_ACCOUNT_PROJECT_CHANGED", stage); }
      if (p.nativeResetFences?.owner || !sameSessionAnchor(apply(mainSessionProof, actualRuntime, [p]), anchor))
        throw ownerAccountBindingFailure("OWNER_ACCOUNT_SESSION_CHANGED", stage);
    };
    const unsubscribe = apply(mainStoreSubscribe, rawStore, [() => {
      try { inspectSession(); }
      catch (error) { changed ??= error?.code ?? "OWNER_ACCOUNT_BINDING_CHANGED"; }
    }]);
    const assertEpoch = (stage) => { if (changed) throw ownerAccountBindingFailure(changed, stage); };
    const assertBindingCurrent = (stage = "before") => {
      assertEpoch(stage);
      ingressCheck?.();
      try {
        assertAuthorityTrackerProofCurrent({ tracker: authorityTracker, proof, projectId });
      } catch { throw ownerAccountBindingFailure("OWNER_ACCOUNT_PROJECT_CHANGED", stage); }
      try { checkPilotPath(); }
      catch { throw ownerAccountBindingFailure("OWNER_ACCOUNT_FEISHU_CHANGED", stage); }
      try { assertManagedCurrent(service); }
      catch { throw ownerAccountBindingFailure("OWNER_ACCOUNT_SERVICE_CHANGED", stage); }
      inspectSession(stage);
      const current = approved();
      if (current.status !== "matched" || current.chatId !== candidate.chatId ||
          current.bindingRevision !== candidate.bindingRevision ||
          current.approvalId !== candidate.approvalId ||
          current.approvalRevision !== candidate.approvalRevision)
        throw ownerAccountBindingFailure("OWNER_ACCOUNT_APPROVAL_CHANGED", stage);
    };
    let source, retained = false;
    const authFork = claimContextInteractiveAuthService(service.raw);
    try {
      assertBindingCurrent();
      const renewal = successor?.approvalId === independentLoginRenewal;
      const observe = renewal ? observeOwnerCodexSelection : observeOwnerCodexAccount;
      assertSiteCurrent?.();
      const witness = await observe({ assertBindingCurrent, threadId: anchor.providerId, workspacePath: anchor.workspacePath });
      assertBindingCurrent("after");
      if (renewal) {
        assertSiteCurrent?.();
        const confirmed = witness.consume();
        const scope = renewalScopeFromOperation(successor.operationId);
        if (!selected || !isDeepStrictEqual(confirmed,selected) ||
            scope.digest !== renewalScopeDigest(scope.nonce,projectId,successor.predecessor,selected.witness))
          throw managedCompositionError();
      }
      const approvalId = successor?.approvalId ?? candidate.approvalId;
      const profile = {
        profileId: "owner-current-subscription", revision: 1, provider: "codex",
        providerVersion: restrictedLaunch.providerVersion, executableIdentity: restrictedLaunch.executableIdentity,
        modelId: restrictedLaunch.modelId, contractVersion: "owner-readonly-v1",
        contract: "Read only the current authorized conversation.", accountRef: "owner-current-subscription",
        authMethodId: restrictedLaunch.authMethodId, costApprovalId: isIndependentApproval(approvalId) ? independentApproval : candidate.approvalId,
      };
      const record = {
        approvalId, approvalRevision: candidate.approvalRevision, decisionRef: successor?.operationId ?? approvalId, status: "approved",
        scope: { projectId, channelId: successor ? ownerChannel(successor.approvalId) : candidate.channelId, agentId: "owner" },
        sourceAudience: { externalChatId: candidate.chatId, chatType: "p2p" }, actorId: candidate.ownerId,
        endpoint: { endpointId: candidate.appId, appId: candidate.appId, brand: "feishu", ownerId: candidate.ownerId },
        targetId: "owner", bindingRevision: candidate.bindingRevision, workspaceRealpath: await realpath(anchor.workspacePath),
        profileId: profile.profileId, profileRevision: profile.revision, contractVersion: profile.contractVersion,
        costApprovalId: profile.costApprovalId, maximumExplicitSubmissions: 2,
      };
      const attached = await claimManaged(storeFacade, facade, assertBindingCurrent, successor).attachAuthority({
        profiles: createManagedCodexRestricted170PilotProfiles({ records: [profile] }),
        approvalId, approvedRecords: [record], authorizationVersion: 1,
      });
      assertBindingCurrent();
      source = createManagedInteractiveAuthSource({
        ...attached, service: service.raw, owner, domain: config.domain, startupInputs: ownerStartup,
        accountPredicate: renewal ? selected.witness : witness.consume(),
        onChallenge({ verificationUrl, userCode }) {
          const pilot = managedAssembly?.pilot;
          if (!pilot?.active || pilot.ending || pilot.source !== source) throw managedCompositionError();
          pilot.assertApproved();
          const deadline = pilot.auth.challengeDeadline();
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw managedCompositionError();
          pilot.challengeDeadline = deadline;
          pilot.challenge = Object.freeze({ verificationUrl, userCode });
          pilot.challengeTimer = setTimeout(() => clearOwnerChallenge(pilot), remaining);
          pilot.challengeTimer.unref();
        },
      }, anchor.providerId, renewal ? async () => {
        try {
          assertSiteCurrent?.();
          const now = (await observeOwnerCodexSelection({assertBindingCurrent,
            threadId:anchor.providerId,workspacePath:anchor.workspacePath})).consume();
          assertSiteCurrent?.();
          if (!isDeepStrictEqual(now, selected)) throw managedCompositionError();
        } catch (error) {
          selectionChanged = {projectId, operationId:successor.operationId, reason:readinessReason(error)};
          throw error;
        }
      } : undefined);
      // Route consumers keep their existing error contract after account observation.
      observedOwnerSources.set(source, {
        successor,
        assertCurrent() {
          try { assertBindingCurrent(); } catch { throw managedCompositionError(); }
        },
        assertEpoch() {
          if (changed) throw managedCompositionError();
        },
        release: unsubscribe,
      });
      await authFork.declare(source);
      assertBindingCurrent();
      const result = await startAtomicOwnerPilotInputs({ ...context, pilot: { ...attached, source } });
      retained = result.state === "enabled";
      return result;
    } catch (error) {
      if (source) authFork.revoke(source);
      throw error;
    } finally { if (!retained) unsubscribe(); }
  }
  function claimManaged(store, facade, assertObservedBinding, successor) {
    const service = managedServiceFacades.get(facade);
    if (store !== storeFacade || !service) throw managedCompositionError();
    assertManagedCurrent(service);
    // Facade shape is never used as an original-service proof.
    claimContextAuthorityService(service.raw);
    const routeFork = claimContextManagedRouteService(service.raw);
    assertManagedCurrent(service);
    const exact = () => assertManagedCurrent(service);
    const claimed = Object.freeze({
      snapshot() {
        exact();
        return apply(mainStoreSnapshot, rawStore, []);
      },
      transact(fn) {
        if (typeof fn !== "function" || types.isProxy(fn))
          throw managedCompositionError();
        exact();
        return storeTransaction(async (draft) => {
          exact();
          const value = await fn(draft);
          exact();
          return value;
        }, assertManagedIdentity);
      },
      attachAuthority(input) {
        if (!pilotShape(input, ["profiles", "approvedRecords", "approvalId", "authorizationVersion"]))
          throw managedCompositionError();
        const profiles = input.profiles,
          records = copyPilotData(input.approvedRecords, "PILOT_INVALID_APPROVAL"),
          approvalId = input.approvalId,
          authorizationVersion = input.authorizationVersion;
        // Only the stable reviewed pair may name a restricted enrollment in Main.
        // Fixture profiles keep their independently pinned offline entry.
        let ownerPilotAnchor;
        if (isManagedCodexRestricted170Registry(profiles)) {
          if (!Array.isArray(records) || records.length !== 1 || records[0]?.status !== "approved")
            throw managedCompositionError();
          const [record] = records;
          const projectId = record.scope?.projectId;
          const candidate = resolveOwnerPilotApproval({ runtime: actualRuntime,
            store, service: facade, selection: { projectId } });
          const { databasePath, ledgerFileId } = claimContextAuthorityService(service.raw);
          if (databasePath !== join(config.domain.actualRoot, "conversations.sqlite") ||
              typeof ledgerFileId !== "string" || !/^[a-f0-9]{64}$/.test(ledgerFileId) ||
              candidate.status !== "matched" || (Boolean(candidate.anchor && !managedAssembly) !== Boolean(successor)) ||
              (successor?.approvalId ?? candidate.approvalId) !== approvalId || record.approvalId !== approvalId ||
              record.decisionRef !== (successor?.operationId ?? candidate.approvalId) ||
              record.approvalRevision !== candidate.approvalRevision ||
              record.scope.channelId !== (successor ? ownerChannel(successor.approvalId) : candidate.channelId) || record.scope.agentId !== "owner" ||
              record.targetId !== "owner" || record.actorId !== candidate.ownerId ||
              record.endpoint?.appId !== candidate.appId ||
              record.bindingRevision !== candidate.bindingRevision)
            throw managedCompositionError();
          ownerPilotAnchor = {
            approvalId, projectId, ledgerFileId, appId: candidate.appId,
            ownerId: candidate.ownerId, chatId: candidate.chatId, bindingRevision: candidate.bindingRevision,
          };
        } else if (ownerApproval(approvalId) ||
            (Array.isArray(records) && records.some((r) => ownerApproval(r?.approvalId)))) {
          throw managedCompositionError();
        }
        if (ownerPilotAnchor && assertObservedBinding) assertObservedBinding();
        if (ownerPilotAnchor && !managedAssembly && !assertObservedBinding) return requireOwnerTerminal(ownerPilotAnchor.projectId).then(() => {
          exact();
          return attach();
        });
        return attach();

        function attach() {
          const identity = JSON.stringify([records, approvalId, authorizationVersion]);
          if (managedAssembly) {
            if (managedAssembly.service !== service || managedAssembly.profiles !== profiles ||
                managedAssembly.identity !== identity)
              throw managedCompositionError();
            assertManagedIdentity();
            if (service.closed || service !== currentManagedService || closed || requested || managedAssembly.failed)
              throw managedCompositionError();
            if (!managedAssembly.pending) {
              exact();
              managedAssembly.relay.assertCurrent(managedAssembly.attached.attachment);
              exact();
            }
            return managedAssembly.job;
          }
          const done = protectedPromise(),
            a = { service, profiles, identity, job: done.promise, pending: true,
              construction: protectedPromise(), outboundAssociations: new WeakMap(),
              outboundInspectChecks: new WeakMap(), outboundDeliveries: new Map(),
              inputLimitNotices: new Map() };
          managedAssembly = a; // Install BEFORE Owner/current callback reentry.
          const work = run(async () => {
            a.entered = true;
            try {
              exact();
              a.approvals = createManagedPilotAuthority({
                store: rawStore, tracker: authorityTracker, owner, domain: config.domain,
                profiles, approvedRecords: records,
                retire(projection, reason) {
                  return a.relay?.retireApproval({ approvalId: projection.approvalId, reason });
                },
              });
              exact();
              if (ownerPilotAnchor) {
                // First publication wins, including a lost ACK. A restart may
                // reconcile this approval on the original ledger, never reissue it.
                await claimed.transact((state) => {
                  const candidate = resolveOwnerPilotApproval({ runtime: actualRuntime,
                    store, service: facade, selection: { projectId: ownerPilotAnchor.projectId } });
                  if (successor) {
                    const prior = candidate.routes?.find(r=>r.enrollmentId===successor.predecessorEnrollmentId);
                    const operations = ownerOperations(state);
                    const expected = isIndependentApproval(successor.approvalId) && candidate.independentCard
                      ? (operations.length === 3 ? independentApproval :
                         operations.length === 4 && operations.at(-1).approvalId === independentApproval ? independentLoginRenewal : undefined)
                      : ownerApprovals[operations.length+1];
                    if (expected !== successor.approvalId || !state.ownerPilotLedger ||
                        state.ownerPilotLedger.ledgerFileId!==ownerPilotAnchor.ledgerFileId ||
                        candidate.status!=="matched" || prior?.sources[0]?.dispatchId!==successor.predecessorDispatchId)
                      throw managedCompositionError();
                    assertSiteCurrent?.();
                    assertObservedBinding();
                    const {marker, ...durable}=successor;
                    appendOwnerOperation(state,durable);
                    return;
                  }
                  if (state.ownerPilotLedger || candidate.status !== "matched" ||
                      candidate.chatId !== ownerPilotAnchor.chatId ||
                      candidate.bindingRevision !== ownerPilotAnchor.bindingRevision ||
                      candidate.ownerId !== ownerPilotAnchor.ownerId || candidate.appId !== ownerPilotAnchor.appId)
                    throw managedCompositionError();
                  assertObservedBinding?.();
                  state.ownerPilotLedger = ownerPilotAnchor;
                });
                exact();
              }
              a.relay = createManagedAuthorityRelay({
                store: rawStore, tracker: authorityTracker, owner, domain: config.domain,
                approvals: a.approvals, service: service.raw,
              });
              exact();
              const proof = a.approvals.capture({ approvalId });
              exact();
              const attachment = await a.relay.attach({ approvalProof: proof, authorizationVersion });
              exact();
              a.attached = Object.freeze({ relay: a.relay, attachment });
              a.construction.resolve();
              return a.attached;
            } catch (e) {
              // Failed construction is sticky. Join resources even if stop raced
              // a synchronous constructor and they appeared after stopAdmission.
              a.failed = true;
              a.construction.resolve();
              await stopManagedAssembly();
              throw e;
            }
          });
          a.work = work;
          void apply(then, work, [
            (value) => { a.pending = false; done.resolve(value); },
            (error) => {
              a.pending = false;
              a.failed = true;
              if (!a.entered) a.construction.resolve();
              done.reject(error);
            },
          ]);
          return done.promise;
        }
      },
      claimRoute(input) {
        if (!pilotShape(input, ["relay", "attachment"])) throw managedCompositionError();
        const { relay, attachment } = input;
        exact();
        const a = managedAssembly;
        if (!a || a.failed || a.service !== service || !a.attached ||
            a.attached.relay !== relay || a.attached.attachment !== attachment)
          throw managedCompositionError();
        const attachmentStore = Object.freeze({
          relay, attachment, service: service.raw, store: rawStore,
        });
        const claim = claimManagedAuthorityAttachment({
          relay, attachment, service: service.raw,
        });
        const assertStore = () => {
          assertManagedIdentity();
          assertManagedAuthorityAttachmentStore(attachmentStore);
        };
        assertStore();
        claim.assertCurrent();
        assertStore();
        exact();
        const fork = Object.freeze(Object.fromEntries(
          ["inspect", "enrollFresh", "dispatchPilot", "lookupPilotDispatch"].map((name) => [name, (...args) => {
            let dispatch;
            if (name === "inspect") {
              const [input, check] = args;
              if (
                !pilotShape(input, ["relay", "attachment", "activationId"]) ||
                input.relay !== relay ||
                input.attachment !== attachment ||
                typeof check !== "function" ||
                types.isProxy(check)
              )
                throw managedCompositionError();
              let originalCheck = a.outboundInspectChecks.get(check);
              if (!originalCheck) {
                originalCheck = captureManagedOutboundCheck(check);
                a.outboundInspectChecks.set(check, originalCheck);
              }
              args = [{ relay, attachment, activationId: input.activationId }, originalCheck];
            }
            if (ownerApproval(claim.binding.approvalId) && name === "dispatchPilot" &&
                args.length !== 4) throw managedOutboundSourceError();
            if (name === "dispatchPilot" && args.length === 4) {
              const [association, input, check, proof] = args,
                sources = a.outboundAssociations.get(association);
              if (
                !sources ||
                sources.size >= 2 ||
                outboundDispatches.has(proof) ||
                !pilotShape(input, ["sourceKey", "body", "references"]) ||
                typeof check !== "function" ||
                types.isProxy(check)
              )
                throw managedOutboundSourceError();
              if (a.pilot?.ownerInputs) a.pilot.assertApproved();
              const binding = claim.binding,
                original = claimRuntimeManagedOutboundSource({
                  runtime: actualRuntime, proof, binding,
                }),
                { sourceKey, body, references } = input;
              if (
                sourceKey !== original.event.messageId ||
                body !== (a.pilot?.ownerInputs
                  ? a.pilot.ownerInputs.bodyFor(proof, original.event.text) : original.event.text) ||
                original.event.actorId !== binding.actorId ||
                original.event.chatId !== binding.sourceAudience.externalChatId ||
                original.event.chatType !== binding.sourceAudience.chatType ||
                sources.has(sourceKey) ||
                types.isProxy(references) ||
                !Array.isArray(references) ||
                references.length !== 0 ||
                Reflect.ownKeys(references).length !== 1
              )
                throw managedOutboundSourceError();
              // A raw first dispatch may return the very same packet on
              // replay. Only this first registration can own this check.
              const registeredCheck = captureManagedOutboundCheck(check);
              dispatch = {
                service, binding, association, sourceKey, check: registeredCheck,
              };
              sources.set(sourceKey, dispatch);
              outboundDispatches.set(proof, dispatch);
              args = [association, { sourceKey, body, references: [] }, registeredCheck];
            }
            exact();
            assertStore();
            claim.assertCurrent();
            assertStore();
            exact();
            const packet = routeFork[name](...args);
            if (name === "inspect" && !a.outboundAssociations.has(packet.association))
              a.outboundAssociations.set(packet.association, new Map());
            if (dispatch) dispatch.packet = packet;
            // Retain the ORIGINAL admission receipt and count its actual
            // completion for the existing atomic late-receipt discipline.
            const caller = context.getStore();
            run(() => packet.completion);
            // Registered before the consumer observes this exact receipt, so
            // its admitted late fact already has its original completion slot.
            void apply(then, packet.completion, [
              () => { if (caller?.pending) caller.receipts++; }, () => {},
            ]);
            return packet;
          }]),
        ));
        function waitOutboundReady(input) {
          if (!pilotShape(input, ["proof", "source"]))
            throw managedOutboundSourceError();
          const { proof, source } = input;
          const mainSource = claimManagedOutbound(service, claim, assertStore, {
            proof,
            source,
          });
          const identity = { mainSource, service: service.raw, source };
          const pending = waitContextManagedOutboundReady({
            service: identity.service,
            source,
          });
          const ready = protectedPromise();
          void apply(then, pending, [
            () => {
              try {
                mainSource.assertCurrent(mainSource.target);
                assertMainManagedOutboundSource(identity);
                ready.resolve(mainSource);
              } catch {
                ready.reject(managedOutboundSourceError());
              }
            },
            () => ready.reject(managedOutboundSourceError()),
          ]);
          return ready.promise;
        }
        return Object.freeze({
          claim,
          fork,
          ownerInputs: a.pilot?.ownerInputs,
          assertStore,
          claimOutboundSource: (input) =>
            claimManagedOutbound(service, claim, assertStore, input),
          waitOutboundReady,
          registerInputLimitNotice(input) {
            if (!pilotShape(input, ["proof", "activationId"]))
              throw managedOutboundSourceError();
            registerInputLimitNotice(a, service, claim, assertStore, input);
          },
          registerOutbound(input) {
            if (!pilotShape(input, ["proof"])) throw managedOutboundSourceError();
            registerManagedOutbound(
              a, service, claim, input.proof, waitOutboundReady,
            );
          },
        });
      },
    });
    return claimed;
  }
  const atomic = {
    gate,
    run,
    stagedCandidate: candidatePending,
    candidatePending: () => candidatePending,
    confirmCandidate(state, live) {
      assertAdmission();
      if (!candidatePending) throw Error("candidate_admission_already_open");
      if (config.confirmCandidateAdmission(state, live) !== undefined)
        throw Error("candidate_admission_invalid_confirmation");
      candidatePending = false;
      for (const group of uses)
        if (!group.retired) group.releaseIngressAck?.();
    },
    stage(value) {
      stage = value;
    },
    projectBaseDirectory:
      config.projectBaseDirectory ?? join(homedir(), "orca", "projects"),
    assertAdmission,
    failure,
    critical:
      (fn) =>
      (...args) =>
        run(() => apply(fn, undefined, args), { critical: true, effect: true }),
    receipt,
    attachStore(store) {
      rawStore = store;
      storeTransaction = (fn, check) => {
        const r = mutation.getStore(), finalizing = r === atomic;
        const permitted = finalizing || r?.pending;
        if (!permitted) assertAdmission();
        return run(() => apply(mainStoreTransact, store, [async (draft) => {
          if (closed && !permitted) return;
          check?.();
          const value = await fn(draft);
          check?.();
          return value;
        }]), { cleanup: permitted });
      };
      // Never bind arbitrary properties/getters/prototype helpers to raw this.
      // load() internally calls this.snapshot(); pin that dispatch as well.
      const file = store.file;
      Object.defineProperty(store, "file", { value: file, writable: false, configurable: false });
      Object.defineProperty(store, "snapshot", {
        value: mainStoreSnapshot, writable: false, configurable: false,
      });
      const methods = Object.freeze(Object.assign(Object.create(null), {
        file,
        load: () => apply(mainStoreLoad, store, []),
        snapshot: () => apply(mainStoreSnapshot, store, []),
        subscribeCommitted: (listener) => apply(mainStoreSubscribe, store, [listener]),
        drain: () => apply(mainStoreDrain, store, []),
        transact: (fn) => storeTransaction(fn),
      }));
      storeFacade = new Proxy(methods, {
        set() { throw failure(); },
        defineProperty() { throw failure(); },
        deleteProperty() { throw failure(); },
        setPrototypeOf() { throw failure(); },
      });
      return storeFacade;
    },
    storeLoaded() {
      storeLoaded = true;
    },
    // The composition attaches the live Claude route once it exists; the
    // persistent handover record is the exclusion, the live route is only
    // additional protection.
    attachClaudeRouting(route) {
      claudeRouting = route;
    },
    attachMain(control) {
      main = control;
    },
    attachRuntime(runtime) {
      actualRuntime = runtime;
      runtimeControl = attachRuntimeOwnership(runtime, {
        connectionFactory: atomic.connectionFactory,
        publishConnection(connection, attempt, assertPublished, assertSlot) {
          const group = connectionGroups.get(connection);
          if (!group || group.attempt !== attempt || group.outboundConnection !== connection)
            throw failure();
          group.publishIngress?.(assertPublished, assertSlot);
        },
        retireConnection: retireProject,
        retainConnectionSource(original) {
          unknownRuntimeSources.add(original);
          fault = true;
          owner.beginDrain();
        },
        run,
        assertAdmission,
        receipt,
        bindingFollowPendingMessages(projectId) {
          assertAdmission();
          assertManagedIdentity();
          const connection = actualRuntime.connections.get(projectId);
          const group = connectionGroups.get(connection);
          if (!group || group.retired || group.identity.projectId !== projectId)
            return [];
          assertAuthorityTrackerProofCurrent({
            tracker: authorityTracker, proof: group.proof, projectId,
          });
          assertRuntimeWsAttemptCurrent({ runtime: actualRuntime, attempt: group.attempt });
          return pendingFeishuWsMessages(group.wsHost);
        },
        resumeBindingFollow(projectId, eventId, resume) {
          // The old ingress/transport proof was retired by the binding
          // commit. Start a new owned job against that committed binding.
          if (resourceClosed) return;
          const pending = inCleanContext(() => run(async () => {
            assertManagedIdentity();
            const project = apply(mainStoreSnapshot, rawStore, []).projects.find(
              (p) => p.id === projectId,
            );
            if (project?.bindingFollow?.eventId !== eventId) return;
            const proof = authorityTracker.capture(projectId);
            const check = () => {
              assertAdmission();
              assertManagedIdentity();
              assertAuthorityTrackerProofCurrent({
                tracker: authorityTracker, proof, projectId,
              });
            };
            await resume(check);
          }));
          void apply(then, pending, [() => {}, () => {}]);
        },
        write: (fn) => {
          assertAdmission();
          return run(() => gate.runWrite(fn));
        },
        close: () => atomic.close(),
      });
      runtimeControl.bindManagedStore({
        store: rawStore,
        assertIdentity: assertManagedIdentity,
        transact: (fn) => receipt(() => storeTransaction(fn, assertManagedIdentity)),
      });
      atomicManagedRuntimes.set(runtime, Object.freeze({
        claim: claimManaged,
        startFixturePilot: startManagedPilot,
        startOwnerInputs: (store, service, pilot) => startManagedPilot(store, service, pilot, true),
      }));
      // Registered AFTER the Tracker and Runtime generation observer. These
      // passive identities cannot re-enter Owner/Store or manufacture authority.
      try {
        unsubscribeRetirement = rawStore.subscribeCommitted(() => {
          try {
            assertAuthorityTrackerHealthy({ tracker: authorityTracker });
            capturePickerPublications();
            for (const group of uses) {
              if (group.retired) continue;
              try {
                assertAuthorityTrackerProofCurrent({
                  tracker: authorityTracker,
                  proof: group.proof,
                  projectId: group.identity.projectId,
                });
                assertRuntimeWsAttemptCurrent({
                  runtime,
                  attempt: group.attempt,
                });
              } catch {
                retireUse(group);
              }
            }
          } catch {
            fault = true;
            try {
              for (const group of uses) retireUse(group);
            } finally {
              owner.beginDrain();
            }
          }
        });
      } catch {
        fault = true;
        owner.beginDrain();
        throw failure();
      }
    },
    attachLifecycle(lifecycle) {
      lifecycleControl = attachLifecycleOwnership(lifecycle, {
        run,
        assertAdmission,
        receipt,
        critical: (fn) => run(() => gate.runWrite(fn), { effect: true }),
        operation: (fn) => run(() => gate.runWrite(fn)),
        hasReceipt: () => {
          const r = context.getStore();
          return !sealed && r?.pending && mutation.getStore()?.pending;
        },
        isDraining: () => closed,
        retain: (promise) => {
          const r = context.getStore();
          if (!r?.pending || sealed) throw failure();
          return run(() => gate.runWrite(() => promise), { cleanup: true });
        },
        close: () => atomic.close(),
      });
    },
    close() {
      return owner.close();
    },
    registration(create) {
      let resource;
      try {
        resource = create();
        const descriptor =
          resource &&
          !types.isProxy(resource) &&
          Object.getOwnPropertyDescriptor(resource, "dispose");
        if (
          !descriptor ||
          !Object.hasOwn(descriptor, "value") ||
          typeof descriptor.value !== "function" ||
          types.isPromise(resource)
        )
          throw failure();
        const dispose = descriptor.value;
        return {
          resource,
          disposable: Object.freeze({
            dispose: () => apply(dispose, resource, []),
          }),
        };
      } catch {
        if (types.isPromise(resource)) {
          try {
            void apply(then, resource, [() => {}, () => {}]);
          } catch {}
        }
        // Once a host registration was attempted, a missing/unsupported return
        // or a throw cannot attest that no resource was allocated.
        fault = true;
        owner.beginDrain();
        throw failure();
      }
    },
    ownerPilotConfigured: !!ownerStartup,
    recoveredOwnerOperationId: config.recoveredOwnerOperationId,
    managedGroupRouting,
    managedClaudeRouting,
    assertManagedClaudeExecutable: config.assertManagedClaudeExecutable,
    assertManagedGroupOperator() {
      assertAdmission();
      config.assertOwnerPilotSiteCurrent();
    },
    assertManagedOperator() {
      assertAdmission();
      config.assertOwnerPilotSiteCurrent();
    },
    groupBotOpenId(connection) {
      const group = connectionGroups.get(connection);
      return group && !group.retired ? group.botId : undefined;
    },
    assertManagedGroupBinding({ projectId, appId, chatId, botOpenId }) {
      assertAdmission();
      if (atomic.groupBotOpenId(actualRuntime.connections.get(projectId)) !== botOpenId)
        throw Object.assign(new Error("群聊机器人连接尚未确认。"), { code: "authorization_revoked" });
      capturePilotFeishuPath({ projectId, appId, chatId, groupScope: true });
    },
    prepareSuccessor,
    closeRetiredOwnerPilot,
    startObservedOwnerPilot(input, facade) {
      if (!pilotShape(input, ["projectId"]) || !ownerStartup) throw managedCompositionError();
      const handedOver = pilotEntryRefusal(input.projectId);
      if (handedOver) throw handedOver;
      const running = managedAssembly?.pilot;
      if (running?.ownerInputs && running.active && !running.ending &&
          running.binding.scope.projectId === input.projectId) {
        running.assertApproved();
        return Promise.resolve({ state: "enabled" });
      }
      if (observingOwner) {
        if (observingOwner.projectId !== input.projectId || observingOwner.facade !== facade) throw managedCompositionError();
        return observingOwner.promise;
      }
      const done = protectedPromise();
      observingOwner = { projectId: input.projectId, facade, promise: done.promise };
      void startObservedOwnerPilot(input, facade).then(
        (result) => { observingOwner = undefined; done.resolve(result); },
        (error) => { observingOwner = undefined; done.reject(error); },
      );
      return done.promise;
    },
    queueOwnerPilotStartupNotice(facade) {
      return run(async () => {
        const state = rawStore.snapshot();
        const projectId = state.ownerIndependentTrial?.projectId;
        const selected = independentStartupSource(state, projectId);
        if (!selected) return;
        const id = ownerPilotStartupNoticeId(selected.source.dispatchId);
        if (state.messages.some((m) => m.id === id)) return;
        const failure = await observeIndependentStartupFailure(
          projectId,
          facade,
        );
        if (!failure || failure.phase !== "login_start") return;
        const service = managedServiceFacades.get(facade);
        await storeTransaction(
          (draft) => {
            const current = independentStartupSource(draft, projectId);
            if (
              !current ||
              !isDeepStrictEqual(current.trial, failure.trial) ||
              current.source.dispatchId !== failure.dispatchId ||
              draft.messages.some((m) => m.id === id)
            )
              return;
            draft.messages.push({
              id,
              projectId,
              ownerId: current.trial.ownerId,
              chatId: current.trial.chatId,
              ownerChat: true,
              ownerPilotDispatchId: failure.dispatchId,
              direction: "outbound",
              kind: ownerPilotStartupNoticeKind,
              purpose: "reply",
              urgency: "normal",
              status: "queued",
              text: ownerPilotStartupFailureText,
              createdAt: Date.now(),
            });
          },
          () => assertManagedCurrent(service),
        );
      });
    },
    async ownerInputControl(input, end) {
      if (!pilotShape(input, ["projectId"])) throw managedCompositionError();
      const a = managedAssembly, pilot = a?.pilot;
      if (!end && selectionChanged?.projectId === input.projectId) {
        const preparation = selectionChanged.reason && {state:"preparation_failed", code:selectionChanged.reason};
        if (!selectionChanged.operationId) return preparation || {state:"selection_changed"};
        if (pilot?.active && pilot.successor?.operationId === selectionChanged.operationId) {
          clearOwnerChallenge(pilot);
          return {...(preparation || {state:"selection_stopped"}),canEnd:true};
        }
      }
      if (!end && !pilot?.ending && (!pilot?.active ||
          (pilot.independentThread && !pilot.marker && !pilot.sent))) {
        const failure = await observeIndependentStartupFailure(input.projectId, actualRuntime.contextJournal?.service);
        if (pilot?.ending) return pilot.ending;
        if (failure) {
          const canEnd = pilot?.active && pilot.successor?.operationId === failure.trial.operationId;
          if (canEnd) clearOwnerChallenge(pilot);
          if (failure.phase === "account_selection")
            return {state:"selection_stopped", ...(canEnd && {canEnd:true})};
          return {
            state: "startup_failed", round: 1, phase: failure.phase, code:failure.code,
            ...(failure.trial.approvalId === independentLoginRenewal && {additionalLoginSpent:true}),
            ordinaryReplyTarget: "original-owner", ...(canEnd && { canEnd: true }),
          };
        }
      }
      if (!pilot?.ownerInputs || pilot.binding.scope.projectId !== input.projectId)
        return { state: !end && observingOwner?.projectId === input.projectId ? "starting" : "inactive" };
      if (pilot.ending) return pilot.ending;
      if (!pilot.active) return { state: "inactive" };
      if (end) {
        pilot.marker = undefined;
        const done = protectedPromise();
        pilot.ending = done.promise;
        void (async () => {
          try {
            // Once ending is visible, a readiness-only callback cannot start a
            // sender. Already installed senders still own their original receipt.
            await Promise.all([pilot.route.close(), ...drainInstalledSenders([...a.outboundDeliveries.values()])]);
            await pilot.route.drain();
          } finally { fenceManagedPilot(pilot); }
          const ownerConnected = await ownerTerminalAvailable(input.projectId);
          try { pilot.assertApproved(); } catch { return { state: "ended", ownerConnected: false }; }
          return { state: "ended", ownerConnected };
        })().then(done.resolve, done.reject);
        return done.promise;
      }
      if (pilot.sent === 2) return { state: "delivered", sent: pilot.sent };
      // Reading a one-time marker or a device challenge for a dedicated
      // provider must not depend on an RPC to the ordinary owner terminal.
      const ordinaryOwner = pilot.independentThread ? { ordinaryReplyTarget: "original-owner" } : {};
      if (!pilot.independentThread && (pilot.marker || pilot.challenge) && !await ownerTerminalAvailable(input.projectId))
        return { state: "owner_unavailable" };
      if (pilot.ending) return pilot.ending;
      if (!pilot.marker) {
        if (pilot.challenge && Date.now() >= pilot.challengeDeadline) clearOwnerChallenge(pilot);
        if (pilot.challenge) {
          try {
            pilot.assertApproved();
            pilot.auth.assertCurrent();
            const expiresInMs = pilot.challengeDeadline - Date.now();
            if (expiresInMs > 0)
              return { state: "login", ...pilot.challenge, expiresAt: pilot.challengeDeadline, expiresInMs, ...ordinaryOwner };
            clearOwnerChallenge(pilot);
          } catch { clearOwnerChallenge(pilot); }
        }
        return { state: "awaiting_receipt", round: pilot.round };
      }
      pilot.assertApproved();
      a.relay.assertCurrent(a.attached.attachment);
      pilot.auth.assertCurrent();
      return { state: "ready", round: pilot.round, prefix: "/cingcing-pilot " + pilot.marker, ...ordinaryOwner };
    },
    startContext(factory, args) {
      return run(
        () =>
          new Promise((yes, no) => {
            try {
              const pending = apply(factory, undefined, [args]);
              void apply(then, pending, [
                (raw) => {
                  try {
                    if (
                      !raw ||
                      types.isProxy(raw) ||
                      Object.getPrototypeOf(raw) !== Object.prototype
                    )
                      throw failure();
                    const fields = Object.fromEntries(
                      ["endpoint", "control", "close"].map((key) => {
                        const descriptor = Object.getOwnPropertyDescriptor(
                          raw,
                          key,
                        );
                        if (!descriptor || !Object.hasOwn(descriptor, "value"))
                          throw failure();
                        return [key, descriptor.value];
                      }),
                    );
                    if (
                      typeof fields.endpoint !== "string" ||
                      !fields.endpoint ||
                      fields.endpoint.length > 4096 ||
                      typeof fields.control !== "function" ||
                      typeof fields.close !== "function"
                    )
                      throw failure();
                    // Validate inside the retained startup's FIRST native observer,
                    // before either Promise assimilation or optional cleanup. Keep
                    // exact methods, without forwarding a raw thenable service.
                    const source = { raw, closed: false };
                    const facade = Object.freeze({
                      endpoint: fields.endpoint,
                      control: (...a) => apply(fields.control, raw, a),
                      close() {
                        source.closed = true;
                        return apply(fields.close, raw, []);
                      },
                    });
                    managedServiceFacades.set(facade, source);
                    currentManagedService = source;
                    yes(facade);
                  } catch {
                    no(failure());
                  }
                },
                () => no(failure()),
              ]);
            } catch {
              no(failure());
            }
          }),
        { critical: true, effect: true },
      );
    },
    dispose(resource) {
      if (!resource) return;
      const result = run(
        () => {
          const value = resource.dispose();
          if (value === undefined) return;
          return new Promise((yes, no) => {
            try {
              void apply(then, value, [
                (raw) => (raw === undefined ? yes() : no(failure())),
                () => no(failure()),
              ]);
            } catch {
              no(failure());
            }
          });
        },
        { cleanup: true },
      );
      if (types.isPromise(result)) void result.catch(() => {});
    },
    cleanup(resource) {
      if (!resource) return Promise.resolve();
      return run(
        () =>
          new Promise((yes, no) => {
            try {
              const result = resource.close();
              void apply(then, result, [
                (raw) => (raw === undefined ? yes() : no(failure())),
                () => no(failure()),
              ]);
            } catch {
              no(failure());
            }
          }),
        { cleanup: true },
      );
    },
    callHost(name, params) {
      return run(() => apply(rawCall, rawHost, [name, params]));
    },
    credentials(authority) {
      authorityTracker = authority;
      credentials = createTransportCredentials({
        owner,
        journal,
        authority,
        hostSecrets: rawSecrets,
        completionScope: scope,
      });
      return Object.freeze({
        get: (key) => run(() => credentials.get(key)),
        set: (key, value) => {
          // Only the exact private app-key table is a retirement authority.
          // Invalid input cannot retire a live scope; no prefix/key inference.
          if (
            typeof value === "string" &&
            value.isWellFormed() &&
            Buffer.byteLength(value) <= 1048576
          ) {
            const groups = appKeys.get(key);
            if (groups) {
              for (const entry of pickerJobs.values())
                if (groups.has(entry.original)) entry.cancelled = true;
              for (const group of groups) retireUse(group);
            }
          }
          return run(() => credentials.set(key, value));
        },
      });
    },
    port(object, kind) {
      if (kind === "context") {
        // startContext validates and freezes this private canonical service. A
        // Proxy cannot replace its non-configurable methods without violating
        // native invariants; capture the exact methods in a literal facade.
        const control = object.control,
          close = object.close;
        const facade = Object.freeze({
          endpoint: object.endpoint,
          control: (...args) =>
            run(
              () => {
                context.getStore()?.dispatchCheck?.();
                return apply(control, object, args);
              },
              { effect: true },
            ),
          close: () =>
            atomic.cleanup({ close: () => apply(close, object, []) }),
        });
        const source = managedServiceFacades.get(object);
        if (source) managedServiceFacades.set(facade, source);
        return facade;
      }
      const cache = new WeakMap();
      const wrap = (target, path = []) => {
        if (!target || !["function", "object"].includes(typeof target))
          return target;
        if (cache.has(target)) return cache.get(target);
        const proxy = new Proxy(target, {
          get(t, key) {
            const value = Reflect.get(t, key, t);
            if (typeof value === "function")
              return (...args) => {
                if (key === "getHealthSnapshot") return apply(value, t, args);
                const cleanup = key === "close";
                const effect =
                  kind === "orca"
                    ? ["send", "command", "provision"].includes(key)
                    : kind === "connection"
                      ? /^(send|publish|finish|reply)/.test(String(key))
                      : kind === "context" && key === "control";
                return run(
                  () => {
                    if (effect && !cleanup)
                      context.getStore()?.dispatchCheck?.();
                    const result = apply(value, t, args);
                    if (!cleanup) return result;
                    return new Promise((yes, no) => {
                      try {
                        void apply(then, result, [
                          (raw) => (raw === undefined ? yes() : no(failure())),
                          () => no(failure()),
                        ]);
                      } catch {
                        no(failure());
                      }
                    });
                  },
                  { cleanup, effect },
                );
              };
            return wrap(value, [...path, key]);
          },
        });
        cache.set(target, proxy);
        return proxy;
      };
      return wrap(object);
    },
    connectionFactory(configured) {
      assertAdmission();
      const identity = runtimeWsAttemptIdentity({
        runtime: actualRuntime,
        attempt: configured.attempt,
      });
      if (identity.appId !== configured.appId) throw failure();
      // Keep the existing disabled composition's ambiguity refusal. An exact
      // project token identifies its owner; it does not authorize sharing one
      // active bot between unrelated project ingress destinations.
      let appProjects;
      try {
        appProjects = rawStore
          .snapshot()
          .projects.filter(
            (p) => p.status === "active" && p.appId === identity.appId,
          );
      } catch {
        throw failure();
      }
      if (appProjects.length !== 1 || appProjects[0].id !== identity.projectId)
        throw failure();
      const proof = authorityTracker.capture(identity.projectId);
      const group = {
        identity,
        proof,
        attempt: configured.attempt,
        retired: false,
        lease: null,
        preparing: false,
        starting: false,
        startAdmission: false,
        close: null,
        closedProof: false,
        sources: new Set(),
      };
      uses.add(group);
      const key = `app:${identity.projectId}`;
      if (!appKeys.has(key)) appKeys.set(key, new Set());
      appKeys.get(key).add(group);
      const local = () => {
        if (group.retired || resourceClosed) throw failure();
      };
      const guard = () => {
        assertAdmission();
        if (group.lease) credentials.assertCurrent(group.lease);
        local();
        assertRuntimeWsAttemptCurrent({
          runtime: actualRuntime,
          attempt: group.attempt,
        });
      };
      const retainCandidateIngress = (type, event, mayQueue = false) => {
        guard();
        const project = apply(mainStoreSnapshot, rawStore, []).projects.find(
          (item) => item.id === identity.projectId,
        );
        const sourceKey = type === "message" ? event.messageId : event.eventId;
        const id = JSON.stringify(["candidate_ingress_unserved", identity.projectId, identity.appId, type, sourceKey]);
        const source = Object.fromEntries(
          ["eventId", "messageId", "actorId", "chatId", "chatType", "commentId"]
            .filter((key) => Object.hasOwn(event, key))
            .map((key) => [key, event[key]]),
        );
        return storeTransaction((draft) => {
          const current = draft.projects.find((item) => item.id === identity.projectId);
          const sameBinding = current?.appId === identity.appId &&
            current.ownerId === project.ownerId &&
            (current.bindingRevision ?? 0) === (project.bindingRevision ?? 0) &&
            current.componentHealth?.transport?.generation === identity.generation;
          const result = mayQueue && sameBinding &&
            actualRuntime.recordCandidateText(draft, identity.projectId, event);
          if (result) return result;
          if (!draft.events.some((record) => record.id === id))
            draft.events.push({
              id,
              kind: "candidate_ingress_unserved",
              projectId: identity.projectId,
              appId: identity.appId,
              generation: identity.generation,
              ownerId: project.ownerId,
              bindingRevision: project.bindingRevision ?? 0,
              type,
              source,
              createdAt: Date.now(),
            });
          return "ignored";
        }).then((status) => ({ status }));
      };
      function nativeVoid(original, done, no) {
        if (!types.isPromise(original)) throw failure();
        Reflect.apply(then, original, [
          (raw) => {
            if (raw === undefined) done();
            else no(failure());
          },
          no,
        ]);
      }
      function failUnknown(source) {
        source.unknown = true;
        group.sources.add(source);
        fault = true;
        owner.beginDrain();
      }
      const callbackFns = Object.fromEntries(
        ["onMessage", "onHealth", "onError", "onCard", "onComment"].map((name) => {
          const d = Object.getOwnPropertyDescriptor(configured, name);
          if (
            !d ||
            !Object.hasOwn(d, "value") ||
            typeof d.value !== "function" ||
            types.isProxy(d.value)
          )
            throw failure();
          return [name, d.value];
        }),
      );
      let start,
        rawConnection,
        wsHost,
        factoryInvoked = false;
      const use = Object.freeze({
        enterParentCallback,
        assertCurrent: guard,
        beforeStartPost() {
          guard();
          if (!group.startAdmission || !group.starting || group.retired)
            throw failure();
          assertRuntimeWsAttemptCurrent({
            runtime: actualRuntime,
            attempt: group.attempt,
          });
        },
        prepareRest(install) {
          return run(async () => {
            guard();
            if (group.preparing || typeof install !== "function")
              throw failure();
            group.preparing = true;
            group.lease = await credentials.capture({
              projectId: identity.projectId,
              authorityProof: proof,
            });
            guard();
            await credentials.withValue(group.lease, (value) => {
              guard();
              if (
                typeof value !== "string" ||
                !value.trim() ||
                !value.isWellFormed() ||
                value.includes("\0") ||
                Buffer.byteLength(value) > 8192
              )
                throw failure();
              const source = { kind: "rest-construction", install };
              group.sources.add(source);
              try {
                const result = install(value);
                if (result !== undefined) {
                  source.original = result;
                  throw failure();
                }
                group.sources.delete(source);
              } catch (error) {
                source.original ??= error;
                failUnknown(source);
                throw failure();
              }
            });
            guard();
          });
        },
        startWs(botId) {
          return run(() => {
            const d = protectedPromise();
            const source = {
              kind: "start",
              original: null,
              entered: false,
              settled: false,
              admissionDone: false,
            };
            group.sources.add(source);
            let ready = false,
              error;
            const finish = () => {
              if (!source.settled || !source.admissionDone || source.unknown)
                return;
              group.sources.delete(source);
              if (!ready) {
                d.reject(error ?? failure());
                return;
              }
              try {
                guard();
                group.botId = botId;
                d.resolve();
              } catch {
                d.reject(failure());
              }
            };
            try {
              guard();
              if (group.starting) throw failure();
              group.starting = true;
              const admission = credentials.withValue(group.lease, (value) => {
                guard();
                group.startAdmission = true;
                source.entered = true;
                try {
                  const original = start({
                    appId: identity.appId,
                    appSecret: value,
                    botId,
                  });
                  source.original = original;
                  if (!types.isPromise(original)) throw failure();
                  Reflect.apply(then, original, [
                    () => {
                      ready = true;
                      source.settled = true;
                      finish();
                    },
                    () => {
                      source.settled = true;
                      finish();
                    },
                  ]);
                } catch {
                  failUnknown(source);
                  d.reject(failure());
                } finally {
                  group.startAdmission = false;
                }
              });
              nativeVoid(
                admission,
                () => {
                  source.admissionDone = true;
                  finish();
                },
                (e) => {
                  source.admissionDone = true;
                  error = e;
                  if (!source.entered) source.settled = true;
                  finish();
                },
              );
            } catch {
              source.admissionDone = true;
              if (!source.entered) source.settled = true;
              error = failure();
              finish();
            }
            return d.promise;
          });
        },
        request(invoke, restSource) {
          if (restSource !== undefined) {
            const active = outboundRequests.getStore();
            if (
              active?.restSource !== restSource ||
              active.group !== group ||
              active.requestSeen ||
              typeof invoke !== "function" ||
              types.isProxy(invoke)
            )
              throw managedOutboundSourceError();
            active.requestSeen = true;
            return active.handoff(invoke);
          }
          const picker = pickerRequests.getStore();
          if (picker && (picker.group !== group || picker.source || !picker.open))
            return Promise.reject(failure());
          const sourceCheck = context.getStore()?.dispatchCheck;
          const dispatchCurrent = () => {
            guard();
            if (sourceCheck && sourceCheck !== guard) sourceCheck();
            // The source guard can run trusted callbacks which retire this
            // destination. Couple both checks without another callback/await.
            local();
            if (picker) {
              if (!picker.open) throw failure();
              const marker = assertPickerConnection(picker.entry, group);
              const currentClaim = isPickerEffectClaimCurrent(
                marker, picker.kind, group.identity.generation,
              );
              if (!currentClaim) throw failure();
            }
            assertRuntimeWsAttemptCurrent({
              runtime: actualRuntime,
              attempt: group.attempt,
            });
          };
          return run(() => {
            const d = protectedPromise(),
              source = {
                kind: "request",
                invoke,
                entered: false,
                settled: false,
                admissionDone: false,
              };
            group.sources.add(source);
            if (picker) picker.source = source;
            let ok = false,
              result,
              error;
            const finish = () => {
              if (!source.admissionDone || !source.settled || source.unknown)
                return;
              group.sources.delete(source);
              if (picker) settlePickerEffect(picker, source, ok, result);
              if (ok) d.resolve(result);
              else d.reject(error ?? failure());
            };
            try {
              dispatchCurrent();
              const admission = credentials.withValue(group.lease, () => {
                dispatchCurrent();
                source.entered = true;
                try {
                  const original = invoke();
                  source.original = original;
                  if (!types.isPromise(original)) throw failure();
                  if (picker) source.sdk = claimIsolatedPickerSdkResult({
                    connection: rawConnection, use, observation: original,
                    operation: picker.operation,
                  });
                  Reflect.apply(then, original, [
                    (raw) => {
                      // Actual REST invoke returns its protected plain-data
                      // observation, never an arbitrary SDK original/raw receipt.
                      const descriptor =
                        raw && typeof raw === "object" && !types.isProxy(raw)
                          ? Object.getOwnPropertyDescriptor(raw, "then")
                          : null;
                      if (
                        types.isProxy(raw) ||
                        (descriptor &&
                          (!Object.hasOwn(descriptor, "value") ||
                            typeof descriptor.value === "function"))
                      ) {
                        failUnknown(source);
                        d.reject(failure());
                        return;
                      }
                      result = raw;
                      ok = true;
                      source.settled = true;
                      finish();
                    },
                    (e) => {
                      error = e;
                      source.settled = true;
                      finish();
                    },
                  ]);
                } catch (e) {
                  try {
                    assertFeishuRestPredispatchRefusal({ invoke });
                    error = e;
                    source.settled = true;
                  } catch {
                    failUnknown(source);
                    d.reject(failure());
                  }
                }
              });
              nativeVoid(
                admission,
                () => {
                  source.admissionDone = true;
                  finish();
                },
                (e) => {
                  source.admissionDone = true;
                  // Revocation after dispatch cannot discard an actual receipt.
                  if (!source.entered) {
                    source.settled = true;
                    error = e;
                  }
                  finish();
                },
              );
            } catch {
              source.admissionDone = true;
              if (!source.entered) source.settled = true;
              error = failure();
              finish();
            }
            return d.promise;
          });
        },
        observe(invoke) {
          return run(() => {
            // Inherit only this fresh notification's dispatch guard into nested
            // owned work. Already-entered effects keep their receipt credits.
            context.getStore().dispatchCheck = guard;
            const d = protectedPromise();
            const source = { kind: "notification", invoke, original: null };
            group.sources.add(source);
            const finish = (error) => {
              group.sources.delete(source);
              if (error) d.reject(error);
              else d.resolve();
            };
            try {
              guard();
              nativeVoid(
                credentials.verify(group.lease),
                () => {
                  try {
                    guard();
                  } catch {
                    finish(failure());
                    return;
                  }
                  try {
                    const original = invoke();
                    source.original = original;
                    nativeVoid(
                      original,
                      () => finish(),
                      (e) => finish(e),
                    );
                  } catch (error) {
                    source.original ??= error;
                    try {
                      assertIsolatedFeishuObservationPredispatchRefusal({
                        invoke,
                      });
                      // Only this exact thunk's Runtime normalizer was refused.
                      // Other guard jobs and adapter unknown remain separately
                      // retained; this does not acknowledge or clear them.
                      finish(failure());
                    } catch {
                      failUnknown(source);
                      d.reject(failure());
                    }
                  }
                },
                (e) => finish(e),
              );
            } catch {
              group.sources.delete(source);
              d.reject(failure());
            }
            return d.promise;
          });
        },
      });
      group.outboundUse = use;
      outboundGroups.set(guard, group);
      try {
        guard();
        factoryInvoked = true;
        const created = config.connectionFactory({
          appId: identity.appId,
          runId: randomUUID(),
          generation: identity.generation,
          ...(candidatePending && { holdIngressAck: true }),
          callbacks: {
            onMessage: (event) => {
              const pilot = managedAssembly?.pilot;
              const reserved = pilot && !pilot.ownerInputs && !pilot.active &&
                pilot.binding.scope.projectId === identity.projectId &&
                pilot.binding.sourceAudience.externalChatId === event?.chatId &&
                pilot.binding.sourceAudience.chatType === (event.chatType ?? "p2p");
              if (candidatePending) {
                guard();
                if (!reserved && claudeRouting?.stage && event?.chatType === "p2p") {
                  const receipt = claudeRouting.stage(identity.projectId, event, identity.appId);
                  if (receipt?.status === "received" || receipt?.status === "duplicate")
                    return Promise.resolve(receipt);
                }
                return retainCandidateIngress("message", event, !reserved);
              }
              if (typeof event?.text === "string" && (event.text.startsWith(ownerSuccessorCommand) || event.text.startsWith(independentCommand) || event.text.startsWith(independentLoginCommand)) && !managedAssembly?.pilot?.successor)
                return context.getStore()?.pending && context.getStore().dispatchCheck===guard
                  ? receiveSuccessor(event, group, () => apply(callbackFns.onMessage,undefined,[event,{check:guard}]))
                  : Promise.resolve({status:"ignored"});
              // This original ingress cannot enter legacy during declaration,
              // before Runtime can install its own managed activation fence.
              if (reserved) {
                guard();
                return Promise.resolve({ status: "ignored" });
              }
              return apply(callbackFns.onMessage, undefined, [
                event,
                { check: guard },
              ]);
            },
            onCard: (event, deadline) => {
              if (candidatePending)
                return retainCandidateIngress("card", event).then(() => {});
              const chatId = event.chatId;
              const reserved = () => {
                const binding = managedAssembly?.pilot?.binding;
                return (
                  !ownerApproval(binding?.approvalId) &&
                  binding?.scope.projectId === identity.projectId &&
                  binding.sourceAudience.externalChatId === chatId
                );
              };
              const job = context.getStore();
              if (!job?.pending || job.cardEntry) return Promise.reject(failure());
              job.cardEntry = true;
              if (reserved()) return Promise.resolve();
              const check = () => {
                guard();
                if (reserved()) throw failure();
              };
              // The earlier observe registered this callback job. Scope checks
              // follow it into any nested REST and control calls.
              job.dispatchCheck = check;
              let staged = false;
              const stagePicker = (selection, reconnect) => {
                if (staged) throw failure();
                staged = true;
                return registerPickerContinuation(
                  group, job, event, deadline, reserved, selection, reconnect, check,
                );
              };
              return apply(callbackFns.onCard, undefined, [event, { check, stagePicker }]);
            },
            onComment: (event) => candidatePending
              ? retainCandidateIngress("comment", event).then(() => {})
              : apply(callbackFns.onComment, undefined, [event, { check: guard }]),
            onHealth: (health) =>
              apply(callbackFns.onHealth, undefined, [
                health,
                { check: guard },
              ]),
            onError: (error) =>
              apply(callbackFns.onError, undefined, [error, { check: guard }]),
          },
          use,
        });
        if (
          !created ||
          types.isPromise(created) ||
          types.isProxy(created) ||
          created.connection instanceof FeishuConnection
        )
          throw failure();
        wsHost = created.wsHost;
        if (candidatePending) {
          const release = wsHost.releaseIngressAck;
          if (typeof release !== "function") throw failure();
          group.releaseIngressAck = () => apply(release, wsHost, []);
        }
        registry.track(wsHost);
        group.wsHost = wsHost;
        rawConnection = created.connection;
        group.outboundRawConnection = rawConnection;
        const capture = (name) => {
          const d = Object.getOwnPropertyDescriptor(rawConnection, name);
          if (!d || !Object.hasOwn(d, "value") || typeof d.value !== "function")
            throw failure();
          return (...args) => apply(d.value, rawConnection, args);
        };
        start = wsHost.start;
        const close = capture("close"),
          connect = capture("connect");
        const literal = {};
        group.close = () => {
          group.retired = true;
          return inCleanContext(() =>
            run(
              () => {
                const d = protectedPromise();
                try {
                  nativeVoid(
                    close(),
                    () => {
                      group.closedProof = true;
                      d.resolve();
                    },
                    () => d.reject(failure()),
                  );
                } catch {
                  d.reject(failure());
                }
                return d.promise;
              },
              { cleanup: true },
            ),
          );
        };
        literal.close = group.close;
        literal.connect = () => run(connect);
        for (const name of [
          "send",
          "sendText",
          "uploadImage",
          "sendImage",
          "uploadFile",
          "sendFile",
          "publishDocument",
          "finishDocument",
          "inspectDocument",
          "sendCard",
          "updateCard",
          "readComment",
          "replyComment",
        ]) {
          // Atomic synthetic fixtures also implement the exact literal contract.
          const fn = capture(name);
          literal[name] = (...args) =>
            run(
              () => {
                context.getStore()?.dispatchCheck?.();
                return fn(...args);
              },
              {
                effect: /^(send|publish|finish|reply)/.test(name),
              },
            );
        }
        for (const name of ["getConnectionSnapshot", "getHealthSnapshot"])
          literal[name] = capture(name);
        const refresh = capture("refreshHealth"),
          call = capture("call");
        literal.refreshHealth = (args) => run(() => refresh(args));
        literal.call = (stage, fn) => run(() => call(stage, fn));
        const data = (value, name) => {
          if (!value || types.isProxy(value)) throw failure();
          const d = Object.getOwnPropertyDescriptor(value, name);
          if (!d || !Object.hasOwn(d, "value")) throw failure();
          return d.value;
        };
        const message = data(
          data(data(rawConnection, "client"), "im"),
          "message",
        );
        const get = data(message, "get"),
          list = data(message, "list");
        if (
          typeof get !== "function" ||
          typeof list !== "function" ||
          types.isProxy(get) ||
          types.isProxy(list)
        )
          throw failure();
        literal.client = Object.freeze({
          im: Object.freeze({
            message: Object.freeze({
              get: (input) => apply(get, message, [input]),
              list: (input) => apply(list, message, [input]),
            }),
          }),
        });
        literal.options = Object.freeze({ appId: identity.appId });
        const connection = Object.freeze(literal);
        group.outboundConnection = connection;
        let assertIngressSlot;
        const releaseIngress = holdIsolatedFeishuIngress(rawConnection, wsHost, use, () => {
          if (closed || sealed || requested || fault || !group.lease || !assertIngressSlot)
            throw failure();
          local();
          assertAuthorityTrackerProofCurrent({
            tracker: authorityTracker, proof, projectId: identity.projectId,
          });
          assertTransportCredentialLeaseLocallyCurrent({
            credentials, lease: group.lease, owner, projectId: identity.projectId,
          });
          assertIngressSlot();
        });
        if (releaseIngress) group.publishIngress = (assertPublished, assertSlot) => {
          guard();
          if (assertIngressSlot) throw failure();
          assertPublished();
          assertIngressSlot = assertSlot;
          releaseIngress();
          group.assertIngressSlot = assertSlot;
        };
        connectionGroups.set(connection, group);
        connections.add(connection);
        try {
          guard();
        } catch (error) {
          // This exact pair/host and all its literal methods are already known.
          // A synchronous retirement returns the fenced handle to Runtime so
          // its existing stale-attempt cleanup retains that actual resource.
          if (!group.retired) throw error;
          group.close();
        }
        return connection;
      } catch {
        if (!factoryInvoked) {
          group.retired = true;
          throw failure();
        }
        fault = true;
        owner.beginDrain();
        throw failure();
      }
    },
  };
  let rawCall, rawHost, rawSecrets;
  const shutdown = {
    stopAdmission() {
      closed = true;
      gate.beginDrain();
      stopManagedAssembly();
      main?.stop();
      unsubscribeRetirement?.();
      for (const group of uses) retireUse(group);
      runtimeControl?.stop();
      lifecycleControl?.stop();
      // dispose synchronously fences every registered start before its first
      // await. The later WS hook joins this exact actual-exit proof.
      wsStopping = inCleanContext(() => registry.stopAndConfirm());
      void wsStopping.catch(() => {});
    },
    drainOwnedWork() {
      return inCleanContext(async () => {
        await managedAssembly?.stopping;
        await drainJobs();
        await main?.cleanup();
        await lifecycleControl?.drain();
        await runtimeControl?.drain();
        await Promise.all([...connections].map((c) => c.close()));
        await (wsStopping ?? registry.stopAndConfirm());
        await drainJobs();
        await drainBoundaries();
        for (const group of uses) {
          if (group.sources.size || (group.close && !group.closedProof))
            throw failure();
          if (group.lease) {
            credentials.release(group.lease);
            group.lease = null;
          }
        }
        await credentials?.close();
        await journal?.drain();
        await gate.drain();
      });
    },
    stopWsAndConfirm() {
      return inCleanContext(async () => {
        await (wsStopping ?? registry.stopAndConfirm());
      });
    },
    persistFinalFacts() {
      return inCleanContext(async () => {
        if (rawStore && storeLoaded) {
          await mutation.run(atomic, () =>
            rawStore.transact((s) => {
              if (s.worker)
                s.worker = {
                  ...s.worker,
                  lifecycle: "stopped",
                  startup: main?.finalize().startup ?? "interrupted",
                };
              lifecycleControl?.finalize(s);
            }),
          );
          await rawStore.drain();
        }
      });
    },
    sealAndDrain() {
      return inCleanContext(async () => {
        journal?.seal();
        await journal?.drain();
        await gate.sealAndDrain();
        sealed = true;
      });
    },
    assertReleaseReady() {
      if (
        !sealed ||
        !gate.isSealed() ||
        !registry.isStopped() ||
        jobs.size ||
        boundaryJobs.size ||
        entryDepth ||
        unknownRuntimeSources.size ||
        fault
      )
        throw failure();
      resourceClosed = true;
      Reflect.apply(resourceDestroy, resource, []);
    },
  };
  const acquire = acquirePluginOwner({
    domain: config?.domain,
    qualification: config?.qualification,
    shutdown,
  });
  const ready = acquire
    .then(async (acquired) => {
      owner = acquired;
      stage = "bootstrap";
      if (requested) {
        await owner.close();
        throw failure();
      }
      assertAdmission();
      rawHost = Object.getOwnPropertyDescriptor(host ?? {}, "host")?.value;
      rawCall = Object.getOwnPropertyDescriptor(rawHost ?? {}, "call")?.value;
      if (
        typeof rawCall !== "function" ||
        typeof config?.issueBootstrapProof !== "function" ||
        typeof config?.connectionFactory !== "function"
      )
        throw failure();
      // The installed RPC returns {value:string|null} / {ok:true}. Unwrap INSIDE the
      // intrinsic native fulfillment callback, never by reassimilating a raw receipt.
      function secretCall(name, params) {
        return run(
          () =>
            new Promise((yes, no) => {
              try {
                const p = apply(rawCall, rawHost, [name, params]);
                void apply(then, p, [
                  (raw) => {
                    if (
                      !raw ||
                      types.isProxy(raw) ||
                      Object.getPrototypeOf(raw) !== Object.prototype ||
                      Reflect.ownKeys(raw).length !== 1
                    ) {
                      no(failure());
                      return;
                    }
                    const d = Object.getOwnPropertyDescriptor(
                      raw,
                      name === "secrets.get" ? "value" : "ok",
                    );
                    if (!d || !Object.hasOwn(d, "value")) {
                      no(failure());
                      return;
                    }
                    if (
                      name === "secrets.get" &&
                      (d.value === null || typeof d.value === "string")
                    )
                      yes(d.value);
                    else if (name === "secrets.set" && d.value === true) yes();
                    else no(failure());
                  },
                  () => no(failure()),
                ]);
              } catch {
                no(failure());
              }
            }),
        );
      }
      rawSecrets = Object.freeze({
        get: (key) => secretCall("secrets.get", { key }),
        set: (key, value) => secretCall("secrets.set", { key, value }),
      });
      scope = createCredentialCompletionScope({
        owner,
        domain: config.domain,
        hostSecrets: rawSecrets,
      });
      const proof = config.issueBootstrapProof(owner);
      if (types.isPromise(proof)) {
        void apply(then, proof, [() => {}, () => {}]);
        throw failure();
      }
      journal = createCredentialJournal({
        owner,
        domain: config.domain,
        bootstrapIssuer: config.bootstrapIssuer,
        bootstrapProof: proof,
        completionVerifier: scope.verifyProof,
      });
      scope.bindJournal(journal);
      // No Store load/business write/secret invocation before bootstrap admission.
      await run(() => journal.read());
      assertAdmission();
      const instance = await run(() =>
        composePlugin(
          host,
          { ...options, stateDirectory: config.domain.actualRoot },
          atomic,
        ),
      );
      assertAdmission();
      return instance;
    })
    .catch(async (error) => {
      if (types.isPromise(error)) {
        try {
          void apply(then, error, [() => {}, () => {}]);
        } catch {}
      }
      if (
        !owner &&
        Object.getOwnPropertyDescriptor(error ?? {}, "code")?.value ===
          "owner_busy"
      )
        throw Object.assign(new Error("Atomic namespace unavailable"), {
          code: "atomic_owner_busy",
        });
      const cancelled = owner && !fault && (closed || requested);
      if (owner) await owner.close();
      // Report a known startup cancellation only AFTER cleanup actually joined.
      // Any unknown disposer/startup/close failure still rejects above and holds
      // ownership; a caller cannot turn it into a cancellation certificate.
      if (cancelled)
        throw Object.assign(new Error("Atomic startup cancelled"), {
          code: "atomic_startup_cancelled",
          stage,
        });
      throw failure();
    });
  void ready.catch(() => {});
  return Object.freeze({
    ready,
    close() {
      requested = true;
      if (!handleClose) {
        handleClose = acquire.then((acquired) => {
          owner = acquired;
          return owner.close();
        });
        void handleClose.catch(() => {});
      }
      return handleClose;
    },
  });
}
