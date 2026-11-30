// UNMOUNTED private interactive assembly. Successful mechanism != operator,
// deployment-input, account approval or live Runtime eligibility qualification.
import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { types } from "node:util";
import { join } from "node:path";
import { loginStartDiagnostics } from "./codex-login-start-diagnostics.mjs";
import {
  assertManagedCodexRestricted170Profile,
  getManagedPilotProfile,
  pilotShape,
  copyPilotData,
} from "./managed-pilot-profile.mjs";
import {
  assertManagedAuthorityAttachmentAssociation,
  claimManagedAuthorityInteractiveProfile,
  reserveRestrictedLoginAttachment,
} from "./managed-authority-relay.mjs";
import { retainOwnerForCompletion } from "./plugin-owner.mjs";
import {
  createCodexDeviceAuth,
  buildCodexDeviceAuthConfig,
  snapshotCodex170AccountWitness,
} from "./codex-device-auth.mjs";
import { CODEX_170_RELEASE } from "./codex-170-release.mjs";
import {
  selectCodex170WireContract,
  selectCodexRestricted170WireContract,
} from "./codex-wire-contract.mjs";
import {
  assertCodexRestricted170Version,
  CODEX_RESTRICTED_170_LAUNCH,
} from "./codex-restricted-app-server-profile.mjs";
import { independentLoginRenewal } from "./managed-owner-pilot-contract.mjs";
import { openCodexSession } from "./codex-managed.mjs";
import { claimContextInteractiveRun } from "./context-control.mjs";
const NativePromise = Promise,
  then = Promise.prototype.then,
  apply = Reflect.apply;
const species = Object.freeze({ [Symbol.species]: NativePromise });
const entries = new WeakMap();
const reserved170 = new WeakSet();
const chargedOpenFailures = new WeakMap();
// Only an error issued by the original charged interactive open has this diagnostic.
export const chargedCodexOpenFailure = (error) => chargedOpenFailures.get(error);
const SOURCE = "086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a";
// Executable artifact bound ONLY: pinned 0.167 Darwin arm64 is 270815376
// bytes. Independent of image/arena/input/wire budgets; hashing remains 64KiB.
const MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024;
const ARGV = Object.freeze([
  "-c",
  'cli_auth_credentials_store="ephemeral"',
  "-c",
  'forced_login_method="chatgpt"',
  "-c",
  'model_provider="openai"',
  "app-server",
  "--listen",
  "stdio://",
  "--strict-config",
]);
const CONFIG =
  'cli_auth_credentials_store = "ephemeral"\nforced_login_method = "chatgpt"\nmodel_provider = "openai"\n';
// Source-backed settings are necessary, but are not a final tool allowlist.
const disabled170Features = Object.freeze([
  "plugins",
  "hooks",
  "apps",
  "shell_tool",
  "unified_exec",
  "unified_exec_tty",
  "view_image",
  "sleep_tool",
  "multi_agent",
  "multi_agent_v2",
  "multi_agent_v2_dynamic_tools",
  "code_mode",
  "code_mode_only",
  "deferred_executor",
  "request_permissions_tool",
  "send_message_to_user_async",
  "token_budget",
  "current_time_reminder",
  "recommended_plugins",
  "image_generation",
]);
const ARGV170 = Object.freeze([
  ...ARGV.slice(0, 6),
  ...disabled170Features.flatMap((key) => ["-c", `features.${key}=false`]),
  "-c",
  "agents.enabled=false",
  "-c",
  "tools.experimental_request_user_input.enabled=false",
  "-c",
  "tools.update_plan.enabled=false",
  "-c",
  'web_search="disabled"',
  ...ARGV.slice(6),
]);
const fail = (code = "AUTH_CONFIG_UNAVAILABLE", outcome = "not_submitted") =>
  Object.assign(new Error("Interactive Codex unavailable"), { code, outcome });
const deferred = () => {
  let resolve, reject;
  const promise = new NativePromise((a, b) => {
    resolve = a;
    reject = b;
  });
  Object.defineProperty(promise, "constructor", { value: species });
  apply(then, promise, [() => {}, () => {}]);
  return { promise, resolve, reject };
};
function observe(source, yes, no) {
  try {
    apply(then, source, [yes, no]);
  } catch {
    no(fail("AUTH_SOURCE_UNSUPPORTED"));
  }
}
const record = (v) => v && typeof v === "object" && !Array.isArray(v);
function checkPolicy(
  configResponse,
  requirementsResponse,
  context,
  privateHome,
  restricted,
) {
  // Original JSON parse results, privately copied before invoking authority.
  // Do not log/persist/forward full configuration, origins or policy prose.
  const c = copyPilotData(configResponse, "AUTH_CONFIG_UNAVAILABLE");
  const r = copyPilotData(requirementsResponse, "AUTH_CONFIG_UNAVAILABLE");
  if (
    !record(c.config) ||
    !record(c.origins) ||
    c.config.cli_auth_credentials_store !== "ephemeral" ||
    c.config.forced_login_method !== "chatgpt" ||
    c.config.model_provider !== "openai"
  )
    throw fail();
  if (context) context.checkConfig(c);
  if (
    privateHome &&
    (!context ||
      (restricted?.disabledFeatures ?? disabled170Features).some(
        (key) => c.config.features?.[key] !== false,
      ) ||
      c.config.agents?.enabled !== false ||
      (!restricted &&
        (c.config.tools?.experimental_request_user_input?.enabled !== false ||
          c.config.tools?.update_plan?.enabled !== false)) ||
      c.config.web_search !== "disabled" ||
      c.config.sqlite_home !== join(privateHome, "sqlite") ||
      c.config.log_dir !== join(privateHome, "logs"))
  )
    throw fail();
  // This standalone path has no qualified ContextService descriptor/inventory.
  // Fence BEFORE login/thread start, including disabled or malformed entries;
  // future exact scoped MCP composition must be reviewed separately.
  if (
    !context &&
    Object.hasOwn(c.config, "mcp_servers") &&
    (!record(c.config.mcp_servers) || Object.keys(c.config.mcp_servers).length)
  )
    throw fail();
  for (const k of [
    "forced_chatgpt_workspace_id",
    "chatgpt_base_url",
    "openai_base_url",
    "model_catalog_json",
  ]) {
    if (c.config[k] == null) continue;
    // The fixed server materializes its built-in URL without a config layer.
    if (
      k === "chatgpt_base_url" &&
      restricted === CODEX_RESTRICTED_170_LAUNCH &&
      c.config[k] === "https://chatgpt.com/backend-api/" &&
      !Object.hasOwn(c.origins, k)
    )
      continue;
    throw fail();
  }
  if (
    c.config.model_providers != null &&
    (!record(c.config.model_providers) ||
      Object.keys(c.config.model_providers).length)
  )
    throw fail();
  buildCodexDeviceAuthConfig(r);
  const p = r.requirements;
  if (
    p.allowedLoginMethods.length !== 1 ||
    p.allowedLoginMethods[0] !== "chatgpt"
  )
    throw fail();
  // Unknown non-null managed constraints are not silently treated as ready.
  for (const [k, v] of Object.entries(p)) {
    if (
      v === null ||
      ["cliAuthCredentialsStore", "allowedLoginMethods"].includes(k)
    )
      continue;
    if (k === "modelProvider" && v === "openai") continue;
    if (
      k === "allowedApprovalPolicies" &&
      Array.isArray(v) &&
      v.includes("never")
    )
      continue;
    if (
      k === "allowedSandboxModes" &&
      Array.isArray(v) &&
      v.includes("read-only")
    )
      continue;
    throw fail();
  }
  return r;
}

// Trusted construction, not public DTO/IPC. startupInputs is an explicit local
// deployment assumption: stable trusted administrators + no independent config
// server. It is NOT inferred from RPCs or an upstream atomic attestation. Actual
// Main/worker/operator construction remains absent; default live path unchanged.
export function createCodexInteractiveSession(options) {
  return createParentInteractiveSession(options, false);
}
// Unmounted parent mechanism. The original local association remains required.
export function createCodex170EphemeralSession(options) {
  return createParentInteractiveSession(options, true);
}
export function createCodexRestricted170Session(options) {
  return createParentInteractiveSession(
    options,
    true,
    CODEX_RESTRICTED_170_LAUNCH,
  );
}
function createParentInteractiveSession(options, ephemeral170, restricted) {
  if (
    !options ||
    types.isProxy(options) ||
    Object.getPrototypeOf(options) !== Object.prototype
  )
    throw fail();
  const keys = [
    "profiles",
    "profileId",
    "workspaceRealpath",
    "relay",
    "attachment",
    "owner",
    "domain",
    "processRegistry",
    "startupInputs",
    "onChallenge",
    ...(ephemeral170
      ? ["accountWitness", "grantDeadline", "contextMcp"]
      : ["checkAccount"]),
    ...(restricted ? ["service"] : []),
  ];
  if (
    !options ||
    !pilotShape(options, [
      ...keys,
      ...["clock", "requestTimeoutMs"].filter((k) => Object.hasOwn(options, k)),
    ])
  )
    throw fail();
  const values = Object.fromEntries(
    Reflect.ownKeys(options).map((k) => [
      k,
      Object.getOwnPropertyDescriptor(options, k).value,
    ]),
  );
  const {
    relay,
    attachment,
    owner,
    domain,
    processRegistry,
    onChallenge,
    checkAccount,
  } = values;
  const accountWitness = ephemeral170
    ? snapshotCodex170AccountWitness(values.accountWitness)
    : undefined;
  const contextMcp = ephemeral170
    ? copyPilotData(values.contextMcp, "AUTH_CONFIG_UNAVAILABLE")
    : undefined;
  if (
    values.requestTimeoutMs !== undefined &&
    (!Number.isInteger(values.requestTimeoutMs) ||
      values.requestTimeoutMs < 10 ||
      values.requestTimeoutMs > 300000)
  )
    throw fail();
  const profile = getManagedPilotProfile(values.profiles, values.profileId);
  if (restricted) assertManagedCodexRestricted170Profile(profile);
  const inputs = copyPilotData(values.startupInputs, "AUTH_CONFIG_UNAVAILABLE");
  if (
    !pilotShape(inputs, [
      "sourceCommit",
      "stableAdministratorInputs",
      "independentConfigServer",
    ]) ||
    inputs.sourceCommit !==
      (restricted?.buildSourceCommit ??
        (ephemeral170 ? CODEX_170_RELEASE.sourceCommit : SOURCE)) ||
    inputs.stableAdministratorInputs !== true ||
    inputs.independentConfigServer !== "absent" ||
    profile.providerVersion !==
      (ephemeral170 ? CODEX_170_RELEASE.providerVersion : "0.167.0") ||
    profile.authMethodId !==
      (restricted?.authMethodId ??
        (ephemeral170
          ? "codex-device-code-ephemeral-0.170-v1"
          : "codex-device-code-ephemeral-v1")) ||
    typeof onChallenge !== "function" ||
    (!ephemeral170 && typeof checkAccount !== "function") ||
    (ephemeral170 &&
      (!Number.isFinite(values.grantDeadline) ||
        !pilotShape(contextMcp, ["endpoint", "token"]) ||
        !attachment ||
        typeof attachment !== "object" ||
        reserved170.has(attachment)))
  )
    throw fail();
  const association = Object.freeze({
    relay,
    attachment,
    owner,
    domain,
    profile,
    profileId: profile.profileId,
    profileRevision: profile.revision,
    contractVersion: profile.contractVersion,
    costApprovalId: profile.costApprovalId,
    workspaceRealpath: values.workspaceRealpath,
  });
  assertManagedAuthorityAttachmentAssociation(association);
  const assertCurrent = Object.getOwnPropertyDescriptor(
    relay,
    "assertCurrent",
  )?.value;
  if (
    typeof assertCurrent !== "function" ||
    !processRegistry ||
    types.isProxy(processRegistry) ||
    typeof Object.getOwnPropertyDescriptor(processRegistry, "track")?.value !==
      "function"
  )
    throw fail();
  if (ephemeral170) reserved170.add(attachment);
  let original;
  if (restricted) {
    try {
      original = claimManagedAuthorityInteractiveProfile({
        relay,
        attachment,
        service: values.service,
        owner,
        domain,
      });
      if (original.profile !== profile) throw fail("AUTHORITY_CHANGED");
      reserveRestrictedLoginAttachment(relay, attachment, profile);
    } catch (error) {
      reserved170.delete(attachment);
      throw error;
    }
  }
  return createInteractiveEngine({
    values,
    profile,
    reserveLogin: undefined,
    onChallenge,
    checkAccount: ephemeral170 ? () => {} : checkAccount,
    accountWitness,
    contextMcp,
    restricted,
    authorityGuard() {
      assertManagedAuthorityAttachmentAssociation(association);
      if (original) original.attachment.assertCurrent();
      else apply(assertCurrent, relay, [attachment]);
      assertManagedAuthorityAttachmentAssociation(association);
    },
    retain: (source) => retainOwnerForCompletion(owner, source),
  });
}
// INTERNAL: only the original ContextControl can mint this realm-local run.
export function createWorkerCodexInteractiveSession(input) {
  const r = claimContextInteractiveRun(input);
  const restricted =
    r.profile.authMethodId === CODEX_RESTRICTED_170_LAUNCH.authMethodId;
  if (restricted) assertManagedCodexRestricted170Profile(r.profile);
  return createInteractiveEngine({
    ...(restricted
      ? {
          restricted: CODEX_RESTRICTED_170_LAUNCH,
          accountWitness: snapshotCodex170AccountWitness(r.accountWitness),
        }
      : {}),
    values: r,
    renewedDeviceStart: restricted && r.approvalId === independentLoginRenewal,
    profile: r.profile,
    onChallenge: r.onChallenge,
    checkAccount: r.checkAccount,
    authorityGuard: r.assertCurrent,
    retain: r.retain,
    bindSession: r.bindSession,
    reserveLogin: r.approvalId === independentLoginRenewal && restricted ? () => r.reserveLogin(r.accountWitness) : restricted ? r.reserveLogin : undefined,
    cancel: r.cancel,
    beforeThread: r.beforeThread,
    contextMcp: r.contextMcp,
  });
}
// The group controller owns a separate SQLite reservation and account receipt.
// Use the same measured executable, prelogin checks, and correlated device
// transport as the private route, without acquiring a private pilot attachment.
export function createGroupCodexRestrictedSession({
  profile, accountWitness, options, onChallenge, recordAccount, retain,
}) {
  assertManagedCodexRestricted170Profile(profile);
  const clock = Object.freeze({ now: options.clock, setTimeout, clearTimeout });
  return createInteractiveEngine({
    values: { ...options, clock, authDeadline: options.grantDeadline - 600000 },
    profile,
    contextMcp: options.contextMcp,
    restricted: CODEX_RESTRICTED_170_LAUNCH,
    accountWitness: snapshotCodex170AccountWitness(accountWitness),
    authorityGuard: options.assertCurrent,
    reserveLogin: options.reserveLogin,
    onChallenge,
    checkAccount() {},
    beforeThread: recordAccount,
    retain,
  });
}
function createInteractiveEngine({
  values,
  profile,
  onChallenge,
  checkAccount,
  authorityGuard,
  retain,
  cancel,
  beforeThread,
  bindSession,
  reserveLogin,
  renewedDeviceStart,
  contextMcp,
  accountWitness,
  restricted,
}) {
  const ephemeral170 = accountWitness !== undefined;
  const processRegistry = values.processRegistry;
  const clockInput = values.clock ?? {
    now: performance.now.bind(performance),
    setTimeout,
    clearTimeout,
  };
  if (!pilotShape(clockInput, ["now", "setTimeout", "clearTimeout"]))
    throw fail();
  const [now, set, clear] = ["now", "setTimeout", "clearTimeout"].map(
    (k) => Object.getOwnPropertyDescriptor(clockInput, k)?.value,
  );
  if ([now, set, clear].some((x) => typeof x !== "function")) throw fail();
  const time = Object.freeze({ now, setTimeout: set, clearTimeout: clear });
  const cap = Object.freeze({}),
    complete = deferred(),
    closedReceipt = deferred(),
    timers = new Set();
  let openStage;
  let charged = false, diagnostic, accountVerified = false, waitingForParent = false;
  let opened = false,
    fenced = false,
    claimed = false,
    last,
    authDeadline,
    grantDeadline,
    auth,
    closePort,
    stopStarted = false,
    cleanupDone = false,
    openingSettled = false,
    completeKnown = false,
    code,
    opening,
    session,
    authTimer,
    verifiedWire;
  const files = new Set();
  function readNow() {
    let n;
    try {
      n = apply(now, time, []);
    } catch {
      throw fail("CLOCK_UNAVAILABLE");
    }
    if (!Number.isFinite(n) || (last !== undefined && n < last))
      throw fail("CLOCK_UNAVAILABLE");
    last = n;
    return n;
  }
  function checkDeadline() {
    const n = readNow();
    if (opened && (n >= grantDeadline || (!session && n >= authDeadline))) {
      stop(n >= grantDeadline ? "GRANT_EXPIRED" : "AUTH_EXPIRED");
      throw fail(code);
    }
  }
  function guard() {
    if (fenced) throw fail(code ?? "AUTH_REVOKED");
    checkDeadline();
    authorityGuard();
    if (ephemeral170) checkDeadline();
    // Both genuine parent and worker guards recheck after their last callback.
    if (fenced) throw fail(code ?? "AUTH_REVOKED");
  }
  function clearTimer(t) {
    if (!t || !timers.has(t) || !t.installed || t.attempted) return;
    t.attempted = true;
    try {
      const v = apply(clear, time, [t.handle]);
      if (v === undefined) {
        if (!t.running) timers.delete(t);
      } else {
        t.source = v;
        observe(
          v,
          () => {},
          () => {},
        );
      }
    } catch (e) {
      t.source = e;
    }
  }
  function arm(deadline, callback) {
    const t = { installed: false, running: false };
    timers.add(t);
    try {
      t.handle = apply(set, time, [
        () => {
          if (!timers.has(t) || t.running) return;
          t.running = true;
          try {
            callback();
          } finally {
            t.running = false;
            timers.delete(t);
            finish();
          }
        },
        Math.max(0, deadline - readNow()),
      ]);
      if (t.handle === undefined || t.handle instanceof NativePromise) throw 0;
      t.installed = true;
    } catch {
      stop("CLOCK_UNAVAILABLE");
    }
    if (fenced) clearTimer(t);
    return t;
  }
  function finish() {
    if (!cleanupDone || !openingSettled) return;
    if (
      timers.size ||
      files.size ||
      (auth && auth.status().cleanup !== "confirmed")
    ) {
      closedReceipt.reject(fail("CLEANUP_UNCONFIRMED"));
      return;
    }
    completeKnown = true;
    complete.resolve();
    closedReceipt.resolve();
  }
  function stop(reason) {
    if (!fenced) {
      fenced = true;
      code = reason;
      if (charged && reason === "AUTH_EXPIRED")
        diagnostic ??= waitingForParent ? "auth_parent_receipt_deadline" : "auth_local_open_deadline";
      if (charged && reason === "GRANT_EXPIRED")
        diagnostic ??= waitingForParent ? "auth_parent_receipt_at_grant_deadline" : "auth_grant_deadline";
      if (charged && ["AUTH_CANCELLED", "AUTH_REVOKED"].includes(reason))
        diagnostic ??= values.parentFailure?.() ?? "auth_run_cancelled";
      for (const t of timers) clearTimer(t);
      try {
        cancel?.();
      } catch {
        closedReceipt.reject(fail("CLEANUP_UNCONFIRMED"));
      }
      auth?.close();
    }
    if (closePort && !stopStarted) {
      stopStarted = true;
      try {
        observe(
          closePort(),
          () => {},
          () => closedReceipt.reject(fail("CLEANUP_UNCONFIRMED")),
        );
      } catch {
        closedReceipt.reject(fail("CLEANUP_UNCONFIRMED"));
      }
    }
  }
  const state = {
    config: CONFIG,
    argv: restricted?.argv ?? (ephemeral170 ? ARGV170 : ARGV),
    ...(restricted ? { assertVersion: assertCodexRestricted170Version } : {}),
    ephemeral170,
    restricted,
    // Only a genuine worker run for the one additional login gets this bound.
    // The independent grant and auth timers remain armed throughout the POST.
    deviceStartWait: renewedDeviceStart ? () => {
      guard();
      return Math.max(1, Math.min(30000, authDeadline - readNow()));
    } : undefined,
    markOpenStage(stage) {
      if (restricted && accountVerified) openStage = stage;
    },
    loginWriteFailed() {
      if (restricted && charged && !accountVerified) diagnostic ??= loginStartDiagnostics.writeUnknown;
    },
    reserveLogin: reserveLogin && (() => {
      const result = reserveLogin();
      charged = true;
      return result;
    }),
    // This exclusion is private to the worker. Never put it in provider RPC parameters.
    assertNewThread(threadId) {
      if (values.excludedThreadHash && createHash("sha256").update(threadId).digest("hex") === values.excludedThreadHash)
        throw fail("AUTH_THREAD_CONFLICT");
    },
    guard,
    assertExecutableVerified() {
      if (ephemeral170 && !verifiedWire) throw fail("AUTH_EXECUTABLE_MISMATCH");
    },
    matches(v) {
      if (
        claimed ||
        !opened ||
        v.executable !== profile.executableIdentity.realpath ||
        v.cwd !== values.workspaceRealpath ||
        v.model !== profile.modelId ||
        v.contract !== profile.contract ||
        v.processRegistry !== processRegistry
      )
        throw fail();
      guard();
      claimed = true;
    },
    async verifyExecutable() {
      guard();
      let fd;
      const file = {};
      files.add(file);
      try {
        if (
          (await realpath(profile.executableIdentity.realpath)) !==
          profile.executableIdentity.realpath
        )
          throw fail("AUTH_EXECUTABLE_MISMATCH");
        guard();
        fd = await open(
          profile.executableIdentity.realpath,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        guard();
        const before = await fd.stat();
        guard();
        if (
          !before.isFile() ||
          before.size > MAX_EXECUTABLE_BYTES ||
          (restricted &&
            (before.size !== restricted.executableBytes || !(before.mode & 0o111)))
        )
          throw fail("AUTH_EXECUTABLE_MISMATCH");
        const hash = createHash("sha256"),
          buf = Buffer.alloc(65536);
        let size = 0;
        const source = ephemeral170
          ? Buffer.from(
              restricted?.embeddedProvenance ?? CODEX_170_RELEASE.sourceCommit,
            )
          : null;
        let sourceMatches = 0,
          tail = Buffer.alloc(0);
        for (;;) {
          const { bytesRead } = await fd.read(buf, 0, buf.length, null);
          guard();
          if (!bytesRead) break;
          size += bytesRead;
          if (size > before.size) throw fail("AUTH_EXECUTABLE_MISMATCH");
          hash.update(buf.subarray(0, bytesRead));
          if (source) {
            const chunk = Buffer.concat([tail, buf.subarray(0, bytesRead)]);
            for (
              let i = chunk.indexOf(source);
              i !== -1;
              i = chunk.indexOf(source, i + 1)
            )
              sourceMatches++;
            tail = Buffer.from(
              chunk.subarray(Math.max(0, chunk.length - source.length + 1)),
            );
          }
        }
        const after = await fd.stat();
        guard();
        if (
          size !== before.size ||
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          hash.digest("hex") !== profile.executableIdentity.sha256 ||
          (source && sourceMatches !== 1)
        )
          throw fail("AUTH_EXECUTABLE_MISMATCH");
      } catch (e) {
        if (
          restricted &&
          ["ENOENT", "ENOTDIR", "ELOOP", "EACCES"].includes(e?.code)
        )
          throw fail("AUTH_EXECUTABLE_MISMATCH");
        throw e;
      } finally {
        if (fd) {
          await fd.close();
          files.delete(file);
        } else files.delete(file);
      }
      guard();
      if (ephemeral170)
        verifiedWire = restricted
          ? selectCodexRestricted170WireContract(restricted)
          : selectCodex170WireContract(CODEX_170_RELEASE);
      return verifiedWire;
    },
    bindClose(fn) {
      closePort = fn;
      if (fenced) stop(code);
    },
    cleaned() {
      cleanupDone = true;
      finish();
    },
    close() {
      stop("AUTH_FLOW_CLOSED");
    },
    async authenticate(transport, cwd, context, home) {
      guard();
      async function policy() {
        const c = await transport.request("config/read", {
          cwd,
          includeLayers: false,
        });
        guard();
        const r = await transport.request("configRequirements/read");
        guard();
        return checkPolicy(
          c,
          r,
          context,
          ephemeral170 ? home : undefined,
          restricted,
        );
      }
      const requirements = await policy();
      if (renewedDeviceStart) {
        await values.verifySelection("beforeLogin");
        guard();
      }
      if (restricted && typeof state.reserveLogin !== "function")
        throw fail("AUTH_LOGIN_LEDGER_REQUIRED");
      guard();
      auth = createCodexDeviceAuth({
        transport: transport.deviceAuthPort(),
        requirements,
        assertEligible() {
          guard();
        },
        onChallenge,
        checkAccount,
        clock: time,
        grantDeadline,
        ...(restricted ? { restrictedLaunch: restricted } : {}),
        ...(ephemeral170
          ? { wireSelection: verifiedWire, accountWitness }
          : {}),
      });
      guard();
      try {
        await auth.start();
        accountVerified = true;
      } catch (error) {
        if (charged) diagnostic ??= auth.status().diagnostic;
        throw error;
      }
      guard();
      if (beforeThread) {
        state.markOpenStage("auth_verified_parent_receipt");
        waitingForParent = true;
        try { await beforeThread(); }
        finally { waitingForParent = false; }
        guard();
      }
      state.markOpenStage("auth_verified_policy_check");
      await policy();
      guard();
    },
    authenticated() {
      clearTimer(authTimer);
      if (timers.has(authTimer)) {
        stop("CLOCK_UNAVAILABLE");
        throw fail("CLOCK_UNAVAILABLE");
      }
      guard();
    },
  };
  entries.set(cap, state);
  const control = Object.freeze({
    open() {
      if (opening) return opening;
      if (fenced) {
        const denied = deferred();
        denied.reject(fail(code));
        return denied.promise;
      }
      const result = deferred();
      opening = result.promise;
      opened = true;
      try {
        last = readNow();
        grantDeadline = values.grantDeadline ?? last + 900000;
        authDeadline = values.authDeadline ?? (restricted ? grantDeadline : last + 300000);
        if (
          !Number.isFinite(authDeadline) ||
          !Number.isFinite(grantDeadline) ||
          authDeadline > (restricted ? grantDeadline : last + 300000) ||
          grantDeadline > last + 900000
        )
          throw fail();
        guard();
        // The stock thread router registers native MCP resource handlers
        // whenever the required MCP server is present. Its public thread
        // interface cannot apply an exact final tool allowlist.
        if (ephemeral170 && !restricted) throw fail("AUTH_TOOLSET_UNQUALIFIED");
        retain(complete.promise);
        if (!restricted || authDeadline !== grantDeadline) authTimer = arm(authDeadline, () => stop("AUTH_EXPIRED"));
        if (!fenced) arm(grantDeadline, () => stop("GRANT_EXPIRED"));
        guard();
        const original = openCodexSession({
          executable: profile.executableIdentity.realpath,
          cwd: values.workspaceRealpath,
          model: profile.modelId,
          contract: profile.contract,
          processRegistry,
          interactiveAuth: cap,
          ...(contextMcp ? { contextMcp } : {}),
          ...(values.requestTimeoutMs === undefined
            ? {}
            : { requestTimeoutMs: values.requestTimeoutMs }),
        });
        observe(
          original,
          (s) => {
            openingSettled = true;
            try {
              guard();
              session = s;
              state.authenticated();
              bindSession?.(s, verifiedWire);
              result.resolve(s);
            } catch (e) {
              stop(e.code ?? "AUTH_REVOKED");
              result.reject(fail(e.code));
            }
            finish();
          },
          (e) => {
            openingSettled = true;
            stop(e.code ?? "AUTH_REQUEST_FAILED");
            if (!claimed) cleanupDone = true;
            finish();
            const failure = fail(code && code !== "AUTH_FLOW_CLOSED" ? code : e.code, e.outcome);
            if (charged && failure.code !== "AUTH_THREAD_CONFLICT")
              chargedOpenFailures.set(failure, diagnostic ?? openStage ?? (accountVerified ? "auth_postverification_open_failed" : "auth_charged_open_failed"));
            result.reject(failure);
          },
        );
      } catch (e) {
        openingSettled = true;
        stop(e.code ?? "AUTH_CONFIG_UNAVAILABLE");
        if (!claimed) cleanupDone = true;
        finish();
        result.reject(fail(e.code));
      }
      return opening;
    },
    cancel() {
      stop("AUTH_CANCELLED");
    },
    revoke() {
      stop("AUTH_REVOKED");
    },
    close() {
      stop("AUTH_FLOW_CLOSED");
      if (!opened) {
        openingSettled = true;
        cleanupDone = true;
      }
      finish();
      return closedReceipt.promise;
    },
    status() {
      finish();
      return Object.freeze({
        status: fenced
          ? "fenced"
          : session
            ? "auth-flow-completed"
            : opened
              ? "opening"
              : "idle",
        ...(code ? { code } : {}),
        productionEligibility: "unqualified",
        cleanup: completeKnown ? "confirmed" : "unconfirmed",
        ...(auth ? { auth: auth.status() } : {}),
      });
    },
  });
  return control;
}
// INTERNAL brand consumers; never exported through Main/IPC/MCP/provider config.
export function claimCodexInteractiveAuth(cap, values) {
  const s = entries.get(cap);
  if (!s) throw fail();
  s.matches(values);
  return s;
}
export function codexInteractiveStartup(cap) {
  const s = entries.get(cap);
  if (!s) throw fail();
  s.guard();
  s.assertExecutableVerified();
  return {
    argv: s.argv,
    guard: s.guard,
    reserveLogin: s.reserveLogin,
    ...(s.restricted ? { restricted: s.restricted, loginWriteFailed: s.loginWriteFailed, deviceStartWait: s.deviceStartWait } : {}),
  };
}
