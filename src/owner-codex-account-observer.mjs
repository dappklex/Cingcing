// Private Main composition. The witness describes current account metadata;
// it does not grant an enrollment, spend a round, or repair a product target.
import childProcess from "node:child_process";
import { accessSync, constants } from "node:fs";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { CODEX_170_PATH, CODEX_170_RELEASE } from "./codex-170-release.mjs";
import { snapshotCodex170AccountWitness } from "./codex-device-auth.mjs";
import { pilotId, pilotPath, pilotShape } from "./managed-pilot-profile.mjs";

const helper = fileURLToPath(new URL("./owner-codex-account-probe.py", import.meta.url));
const python = "/usr/bin/python3";
const ttlMs = 30_000;
const hash = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Stock publisher pins for the read-only observer. The restricted executor
// has a separate artifact and contract.
const observerReleases = JSON.stringify([
  { version: CODEX_170_RELEASE.providerVersion, sha256: CODEX_170_RELEASE.nativeSha256 },
  { version: "0.171.0", sha256: "fc8d77cf7585aded2b9bc487dad29c4ee2f066123e4e76dd3b17653a8322ce42" },
  { version: "0.172.0", sha256: "f30a99714dc984876864239ef60563949b1e21421a7c9180422f51fd39186bc6" },
]);
const probeErrors = new Set([
  "OWNER_ACCOUNT_PLATFORM_UNAVAILABLE", "OWNER_ACCOUNT_PROCESS_UNAVAILABLE",
  "OWNER_ACCOUNT_PROCESS_CHANGED", "OWNER_ACCOUNT_STORAGE_UNQUALIFIED",
  "OWNER_ACCOUNT_INSTALLATION_CHANGED", "OWNER_ACCOUNT_PUBLISHER_UNQUALIFIED",
  "OWNER_ACCOUNT_CACHE_UNAVAILABLE", "OWNER_ACCOUNT_ROUTE_UNAVAILABLE",
  "OWNER_ACCOUNT_INITIALIZE_UNAVAILABLE",
]);
const failure = (code, stage) => Object.assign(
  new Error(`Owner Codex account observation unavailable (${stage}/${code})`),
  { code, stage },
);
const bindingFailures = new Set([
  "OWNER_ACCOUNT_FEISHU_CHANGED", "OWNER_ACCOUNT_SESSION_CHANGED",
  "OWNER_ACCOUNT_APPROVAL_CHANGED", "OWNER_ACCOUNT_PROJECT_CHANGED",
  "OWNER_ACCOUNT_SERVICE_CHANGED",
]);
export function ownerAccountBindingFailure(code, stage = "before") {
  return failure(bindingFailures.has(code) ? code : "OWNER_ACCOUNT_BINDING_CHANGED", stage);
}

function helperFailure(error, stage) {
  let code;
  if (error?.code === "ENOENT") code = "OWNER_ACCOUNT_HELPER_LAUNCH_MISSING";
  else if (error?.code === "EACCES" || error?.code === "EPERM") code = "OWNER_ACCOUNT_HELPER_PERMISSION_DENIED";
  else if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || error?.code === "ENOBUFS") code = "OWNER_ACCOUNT_HELPER_OUTPUT_LIMIT";
  else if (error?.code === "ETIMEDOUT" || error?.killed === true) code = "OWNER_ACCOUNT_HELPER_TIMEOUT";
  else if (error?.signal) code = "OWNER_ACCOUNT_HELPER_INTERRUPTED";
  else code = "OWNER_ACCOUNT_HELPER_EXIT_FAILED";
  return failure(code, stage);
}

function checkBinding(assertCurrent, stage) {
  try {
    const value = assertCurrent();
    if (value === undefined) return;
    if (types.isPromise(value)) void Promise.prototype.then.call(value, () => {}, () => {});
  } catch (error) {
    if (error?.code === "pilot_feishu_unavailable")
      throw ownerAccountBindingFailure("OWNER_ACCOUNT_FEISHU_CHANGED", stage);
    throw ownerAccountBindingFailure(error?.code, stage);
  }
  throw ownerAccountBindingFailure(undefined, stage);
}

function parseProbe(output, stage) {
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    throw failure("OWNER_ACCOUNT_OBSERVATION_INVALID", stage);
  }
  if (pilotShape(result, ["error"]) && probeErrors.has(result.error))
    throw failure(result.error, stage);
  return result;
}

export const observeOwnerCodexAccount = input => observeAccount(input, false);
export const observeOwnerCodexSelection = input => observeAccount(input, true);

async function observeAccount(input, showSelection) {
  if (!pilotShape(input, ["assertBindingCurrent", "threadId", "workspacePath"]) ||
      typeof input.assertBindingCurrent !== "function" || types.isProxy(input.assertBindingCurrent) ||
      typeof input.threadId !== "string" || !uuid.test(input.threadId) ||
      !pilotPath(input.workspacePath))
    throw failure("OWNER_ACCOUNT_BINDING_UNAVAILABLE", "input");
  const { assertBindingCurrent, threadId, workspacePath } = input;
  const argumentsFor = (action) => [
    helper, action, threadId, workspacePath, CODEX_170_PATH, observerReleases,
  ];
  const options = {
    cwd: workspacePath,
    env: { PATH: "/usr/bin:/bin:/usr/sbin", LANG: "en_US.UTF-8" },
    shell: false, encoding: "utf8", maxBuffer: 8192,
  };
  const inspect = (stage) => {
    let output;
    try {
      output = childProcess.execFileSync(python, argumentsFor("inspect"), {
        ...options, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      throw helperFailure(error, stage);
    }
    const observed = parseProbe(output, stage);
    if (!pilotShape(observed, ["identity"]) ||
        typeof observed.identity !== "string" || !hash.test(observed.identity))
      throw failure("OWNER_ACCOUNT_PROCESS_UNAVAILABLE", stage);
    return observed.identity;
  };
  const assertProcess = (identity, stage) => {
    if (inspect(stage) !== identity) throw failure("OWNER_ACCOUNT_PROCESS_CHANGED", stage);
  };

  checkBinding(assertBindingCurrent, "before");
  try {
    accessSync(helper, constants.R_OK);
  } catch (error) {
    if (error?.code === "ENOENT") throw failure("OWNER_ACCOUNT_HELPER_ASSET_MISSING", "before");
    throw helperFailure(error, "before");
  }
  const identity = inspect("before");
  const response = await new Promise((resolve, reject) => {
    try {
      childProcess.execFile(python, argumentsFor(showSelection ? "select" : "observe"), {
        ...options, timeout: 135_000, killSignal: "SIGTERM",
      }, (error, stdout) => {
        if (error) reject(helperFailure(error, "observe"));
        else resolve(stdout);
      });
    } catch (error) {
      reject(helperFailure(error, "observe"));
    }
  });
  const observed = parseProbe(response, "observe");
  if (!pilotShape(observed, showSelection ? ["identity", "witness", "display"] : ["identity", "witness"]))
    throw failure("OWNER_ACCOUNT_OBSERVATION_INVALID", "observe");
  if (observed.identity !== identity) throw failure("OWNER_ACCOUNT_PROCESS_CHANGED", "observe");
  assertProcess(identity, "after");
  checkBinding(assertBindingCurrent, "after");

  let witness;
  try {
    witness = snapshotCodex170AccountWitness(observed.witness);
    if (!Object.hasOwn(witness, "planType")) throw Error();
  } catch {
    throw failure("OWNER_ACCOUNT_OBSERVATION_INVALID", "observe");
  }
  if (showSelection) {
    const d = observed.display;
    const label = (v, max) => pilotId(v,max) && !/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(v);
    if (!pilotShape(d, ["email","workspaceName"]) || !label(d.email,320) ||
        !/^[^\s@]+@[^\s@]+$/u.test(d.email) || !(d.workspaceName === null || label(d.workspaceName,256)) ||
        !label(witness.workspaceId,512))
      throw failure("OWNER_ACCOUNT_OBSERVATION_INVALID","observe");
    witness = Object.freeze({witness, display:Object.freeze({...d}), processIdentity:identity});
  }
  const expires = performance.now() + ttlMs;
  const discard = setTimeout(() => { witness = undefined; }, ttlMs);
  discard.unref();
  return Object.freeze({
    consume() {
      const value = witness;
      witness = undefined; // Fence reentry before invoking the original binding.
      clearTimeout(discard);
      if (!value || performance.now() >= expires)
        throw failure("OWNER_ACCOUNT_WITNESS_SPENT", "consume");
      assertProcess(identity, "consume");
      checkBinding(assertBindingCurrent, "consume");
      if (performance.now() >= expires) throw failure("OWNER_ACCOUNT_WITNESS_SPENT", "consume");
      return value;
    },
  });
}
