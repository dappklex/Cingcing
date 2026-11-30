// Unmounted ORIGINAL parent/fork producer. Selection data is NOT operator
// approval or live eligibility. Never export this through generic IPC/MCP/UI.
import { types } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import {
  assertManagedCodexRestricted170Profile,
  pilotShape,
  copyPilotData,
  pilotId,
} from "./managed-pilot-profile.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as restrictedLaunch } from "./codex-restricted-app-server-profile.mjs";
import {
  snapshotCodex170AccountWitness,
  assertCodex170AccountObservation,
} from "./codex-device-auth.mjs";
import {
  claimManagedAuthorityInteractiveProfile,
  reserveRestrictedLoginAttachment,
} from "./managed-authority-relay.mjs";
import { retainOwnerForCompletion } from "./plugin-owner.mjs";
import { independentLoginRenewal, ownerApproval } from "./managed-owner-pilot-contract.mjs";
import { validControlId } from "./context-protocol.mjs";
import { assertCodexWireContract } from "./codex-wire-contract.mjs";
const NativePromise = Promise,
  apply = Reflect.apply,
  then = Promise.prototype.then;
const species = Object.freeze({ [Symbol.species]: NativePromise }),
  sources = new WeakMap(),
  reserved = new WeakSet();
const sourcePin = "086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a";
// Restricted device login can use the remainder of its original 15-minute grant.
// All earlier profiles retain their five-minute authentication window.
export function managedInteractiveAuthDeadline(profile, grantDeadline) {
  return profile.authMethodId === restrictedLaunch.authMethodId ? grantDeadline : grantDeadline - 600000;
}
// Frozen 0.167 PlanType wire values; "unknown" is deliberately not a precise
// selection. The actual A3 account parser still independently validates RPCs.
const plans = new Set([
  "free",
  "go",
  "plus",
  "pro",
  "prolite",
  "promax",
  "team",
  "self_serve_business_prolite",
  "self_serve_business_usage_based",
  "business",
  "ent26",
  "enterprise_cbp_automation",
  "enterprise_cbp_usage_based",
  "enterprise",
  "edu",
  "edu_plus",
  "edu_pro",
  "sci",
  "sci_plus",
]);
const failure = () =>
  Object.assign(new Error("Interactive auth source unavailable"), {
    code: "AUTH_SOURCE_UNAVAILABLE",
    outcome: "not_submitted",
  });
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
const uuid = (v) =>
  typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    v,
  );
function predicate(input) {
  const p = copyPilotData(input, "AUTH_SOURCE_UNAVAILABLE");
  // All three selection fields must be explicit. Null workspace is a literal
  // value, never an absent-field default; missing observed fields refuse.
  if (
    !pilotShape(p, ["email", "planType", "workspaceName"]) ||
    !pilotId(p.email, 512) ||
    !plans.has(p.planType) ||
    !(p.workspaceName === null || pilotId(p.workspaceName, 512))
  )
    throw failure();
  return p;
}
// INTERNAL bounded data validation only. Neither mints a source/entry/permit.
export function snapshotManagedInteractiveAccountPredicate(input, launch) {
  if (launch === restrictedLaunch) {
    const witness = snapshotCodex170AccountWitness(input);
    if (!Object.hasOwn(witness, "planType")) throw failure();
    return witness;
  }
  return predicate(input);
}
export function snapshotManagedInteractiveStartupInputs(input, launch) {
  const startup = copyPilotData(input, "AUTH_SOURCE_UNAVAILABLE");
  if (
    !pilotShape(startup, [
      "sourceCommit",
      "stableAdministratorInputs",
      "independentConfigServer",
    ]) ||
    startup.sourceCommit !==
      (launch === restrictedLaunch
        ? restrictedLaunch.buildSourceCommit
        : sourcePin) ||
    startup.stableAdministratorInputs !== true ||
    startup.independentConfigServer !== "absent"
  )
    throw failure();
  return startup;
}
// Pure exact-match data check only, not a worker entry or live authorization.
export function assertManagedInteractiveAccountSelection(input, selection) {
  if (!pilotShape(input, ["predicate", "account"])) throw failure();
  let wire;
  try {
    wire = assertCodexWireContract(selection);
  } catch {
    throw failure();
  }
  const source = copyPilotData(input.predicate, "AUTH_SOURCE_UNAVAILABLE");
  const compareUserId =
    wire.providerVersion === "0.170.0" &&
    pilotShape(source, ["email", "planType", "workspaceName", "userIdSha256"]);
  const { userIdSha256, ...base } = source ?? {};
  if (
    compareUserId &&
    (typeof userIdSha256 !== "string" || !/^[a-f0-9]{64}$/.test(userIdSha256))
  )
    throw failure();
  const p = predicate(compareUserId ? base : source),
    snapshot = copyPilotData(input.account, "AUTH_SOURCE_UNAVAILABLE");
  const hasUserId = snapshot != null && Object.hasOwn(snapshot, "userId");
  if (
    hasUserId &&
    (wire.providerVersion !== "0.170.0" ||
      !(snapshot.userId === null || pilotId(snapshot.userId, 512)))
  )
    throw failure();
  const accountFields = ["requiresOpenaiAuth", "account"];
  if (hasUserId) accountFields.push("userId");
  if (!pilotShape(snapshot, accountFields)) throw failure();
  const a = snapshot.account;
  if (
    snapshot.requiresOpenaiAuth !== true ||
    !pilotShape(a, ["type", "email", "planType", "workspaceName"]) ||
    a.type !== "chatgpt" ||
    ["email", "planType", "workspaceName"].some(
      (k) => !Object.hasOwn(a, k) || a[k] !== p[k],
    ) ||
    (compareUserId &&
      (!pilotId(snapshot.userId, 512) ||
        createHash("sha256").update(snapshot.userId).digest("hex") !==
          userIdSha256))
  )
    throw failure();
}
export function createManagedInteractiveAuthSource(options, originalThreadId, verifySelection) {
  if (
    !pilotShape(options, [
      "relay",
      "attachment",
      "service",
      "owner",
      "domain",
      "startupInputs",
      "accountPredicate",
      "onChallenge",
    ]) ||
    typeof options.onChallenge !== "function"
  )
    throw failure();
  const { relay, attachment, service, owner, domain, onChallenge } = options;
  const startup = copyPilotData(
    options.startupInputs,
    "AUTH_SOURCE_UNAVAILABLE",
  );
  const launch =
    startup?.sourceCommit === restrictedLaunch.buildSourceCommit
      ? restrictedLaunch
      : undefined;
  if (originalThreadId !== undefined && (!launch || !pilotId(originalThreadId))) throw failure();
  snapshotManagedInteractiveStartupInputs(startup, launch);
  const accountPredicate = snapshotManagedInteractiveAccountPredicate(
    options.accountPredicate,
    launch,
  );
  if (!attachment || typeof attachment !== "object" || reserved.has(attachment))
    throw failure();
  // Before any current-authority/Owner callback can reenter this constructor.
  reserved.add(attachment);
  const captured = claimManagedAuthorityInteractiveProfile({
    relay,
    attachment,
    service,
    owner,
    domain,
  });
  const original = captured.attachment,
    profile = captured.profile;
  if (original.binding.approvalId === independentLoginRenewal ?
      !launch || !originalThreadId || typeof verifySelection !== "function" || types.isProxy(verifySelection)
      : verifySelection !== undefined) throw failure();
  if (originalThreadId !== undefined && !ownerApproval(original.binding.approvalId)) throw failure();
  if (launch) {
    assertManagedCodexRestricted170Profile(profile);
    reserveRestrictedLoginAttachment(relay, attachment, profile);
  } else if (
    profile.providerVersion !== "0.167.0" ||
    profile.authMethodId !== "codex-device-code-ephemeral-v1"
  )
    throw failure();
  const declaration = Object.freeze({
    version: 1,
    sourceId: randomUUID(),
    bootId: original.bootId,
    attachmentId: original.attachmentId,
    binding: original.binding,
    profile,
    startupInputs: startup,
    ...(originalThreadId === undefined ? {} : {
      excludedThreadHash: createHash("sha256").update(originalThreadId).digest("hex"),
    }),
    accountPredicate,
  });
  if (Buffer.byteLength(JSON.stringify(declaration)) > 32768) throw failure();
  const jobs = new Map();
  let selectionPending = false;
  let closed = false,
    run,
    last = Date.now();
  function fence() {
    if (!closed) {
      closed = true;
      for (const j of jobs.values()) j.decision.reject(failure());
    }
  }
  function check() {
    if (closed) throw failure();
    try {
      const local = () => {
        const now = Date.now();
        if (
          !Number.isFinite(now) ||
          now < last ||
          (run && now >= run.grantDeadline)
        )
          throw 0;
        last = now;
      };
      local();
      original.assertCurrent();
      local();
      if (closed) throw 0;
    } catch {
      fence();
      throw failure();
    }
  }
  check();
  function checkAuth() {
    check(); // Includes Owner/currentness callbacks and grant-clock checks.
    // The worker grant starts at the original controller admission. Never
    // restart the original authentication window when a delayed challenge arrives.
    if (!run || Date.now() >= managedInteractiveAuthDeadline(profile, run.grantDeadline)) {
      fence();
      throw failure();
    }
  }
  const port = Object.freeze({
    declaration,
    assertCurrent: check,
    // Display cutoff only. Read from the run already bound before its challenge.
    challengeDeadline() {
      if (!run || closed) throw failure();
      return managedInteractiveAuthDeadline(profile, run.grantDeadline);
    },
    beginRun(input) {
      input = copyPilotData(input, "AUTH_SOURCE_UNAVAILABLE");
      if (
        !pilotShape(input, ["runId", "grantDeadline"]) ||
        !validControlId(input.runId) ||
        !Number.isFinite(input.grantDeadline)
      )
        throw failure();
      check();
      const now = Date.now();
      if (run) {
        if (
          run.runId !== input.runId ||
          run.grantDeadline !== input.grantDeadline
        )
          throw failure();
        return;
      }
      if (input.grantDeadline <= now || input.grantDeadline > now + 900000)
        throw failure();
      run = Object.freeze({
        runId: input.runId,
        grantDeadline: input.grantDeadline,
      });
      check();
    },
    async confirmSelection() {
      checkAuth();
      if (!verifySelection || selectionPending) throw failure();
      const work = deferred();
      selectionPending = true;
      try {
        retainOwnerForCompletion(owner, work.promise);
        checkAuth();
        await verifySelection();
        checkAuth();
      } finally {
        selectionPending = false;
        work.resolve();
      }
    },
    assertAccount(account) {
      if (launch) assertCodex170AccountObservation(account, accountPredicate);
      else
        assertManagedInteractiveAccountSelection({
          predicate: accountPredicate,
          account,
        });
      check();
    },
    challenge(input) {
      const value = copyPilotData(input, "AUTH_SOURCE_UNAVAILABLE");
      if (
        !pilotShape(value, [
          "runId",
          "loginId",
          "verificationUrl",
          "userCode",
        ]) ||
        !run ||
        value.runId !== run.runId ||
        !uuid(value.loginId) ||
        value.verificationUrl !== "https://auth.openai.com/codex/device" ||
        !pilotId(value.userCode, 256)
      )
        throw failure();
      const digest = createHash("sha256")
        .update(JSON.stringify(value))
        .digest("hex");
      checkAuth();
      const key = value.runId + "/" + value.loginId,
        existing = jobs.get(key);
      if (existing) {
        if (existing.digest !== digest) {
          fence();
          throw failure();
        }
        return existing.public;
      }
      if (jobs.size) throw failure();
      const j = {
        decision: deferred(),
        completion: deferred(),
        challenge: value,
        digest,
        settled: false,
      };
      j.public = Object.freeze({
        decision: j.decision.promise,
        completion: j.completion.promise,
      });
      jobs.set(key, j);
      let started = false;
      const reject = () => {
        fence();
        j.decision.reject(failure());
      };
      const done = (v) => {
        if (v !== undefined) {
          reject();
          return;
        }
        j.settled = true;
        j.original = undefined;
        j.challenge = undefined;
        j.completion.resolve();
        try {
          checkAuth();
          j.decision.resolve();
        } catch {
          reject();
        }
      };
      try {
        retainOwnerForCompletion(owner, j.completion.promise);
        checkAuth();
        started = true;
        j.original = apply(onChallenge, undefined, [
          Object.freeze({
            runId: run.runId,
            loginId: value.loginId,
            verificationUrl: value.verificationUrl,
            userCode: value.userCode,
          }),
        ]);
        if (j.original === undefined) done();
        else if (types.isPromise(j.original)) {
          try {
            apply(then, j.original, [done, reject]);
          } catch {
            reject();
          }
        } else reject();
      } catch (e) {
        j.original = e;
        if (!started) {
          j.settled = true;
          j.completion.resolve();
        }
        reject();
      }
      return j.public;
    },
    close: fence,
    status() {
      return Object.freeze({
        closed,
        runCount: run ? 1 : 0,
        retainedParentJobs: Number(selectionPending) + [...jobs.values()].filter((j) => !j.settled).length,
        parentCleanup:
          closed && !selectionPending && [...jobs.values()].every((j) => j.settled)
            ? "confirmed"
            : "unconfirmed",
        productionEligibility: "unqualified",
      });
    },
  });
  const source = Object.freeze({});
  sources.set(source, { service, port });
  return source;
}
export function claimManagedInteractiveAuthSource(input) {
  if (!pilotShape(input, ["source", "service"])) throw failure();
  const state = sources.get(input.source);
  if (!state || state.service !== input.service) throw failure();
  state.port.assertCurrent();
  return state.port;
}
