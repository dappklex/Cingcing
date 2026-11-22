// Private Main composition. The witness describes current account metadata;
// it does not grant an enrollment, spend a round, or repair a product target.
import childProcess from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { CODEX_170_PATH, CODEX_170_RELEASE } from "./codex-170-release.mjs";
import { snapshotCodex170AccountWitness } from "./codex-device-auth.mjs";
import { pilotPath, pilotShape } from "./managed-pilot-profile.mjs";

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
]);
const probeErrors = new Set([
  "OWNER_ACCOUNT_PLATFORM_UNAVAILABLE", "OWNER_ACCOUNT_PROCESS_UNAVAILABLE",
  "OWNER_ACCOUNT_PROCESS_CHANGED", "OWNER_ACCOUNT_STORAGE_UNQUALIFIED",
  "OWNER_ACCOUNT_INSTALLATION_CHANGED", "OWNER_ACCOUNT_PUBLISHER_UNQUALIFIED",
  "OWNER_ACCOUNT_CACHE_UNAVAILABLE", "OWNER_ACCOUNT_ROUTE_UNAVAILABLE",
]);
const failure = (code) => Object.assign(new Error("Owner Codex account observation unavailable"), { code });

function checkBinding(assertCurrent) {
  try {
    const value = assertCurrent();
    if (value === undefined) return;
    if (types.isPromise(value)) void Promise.prototype.then.call(value, () => {}, () => {});
  } catch {}
  throw failure("OWNER_ACCOUNT_BINDING_CHANGED");
}

function parseProbe(output) {
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    throw failure("OWNER_ACCOUNT_OBSERVATION_INVALID");
  }
  if (pilotShape(result, ["error"]) && probeErrors.has(result.error))
    throw failure(result.error);
  return result;
}

export async function observeOwnerCodexAccount(input) {
  if (!pilotShape(input, ["assertBindingCurrent", "threadId", "workspacePath"]) ||
      typeof input.assertBindingCurrent !== "function" || types.isProxy(input.assertBindingCurrent) ||
      typeof input.threadId !== "string" || !uuid.test(input.threadId) ||
      !pilotPath(input.workspacePath))
    throw failure("OWNER_ACCOUNT_BINDING_UNAVAILABLE");
  const { assertBindingCurrent, threadId, workspacePath } = input;
  const argumentsFor = (action) => [
    helper, action, threadId, workspacePath, CODEX_170_PATH, observerReleases,
  ];
  const options = {
    cwd: workspacePath,
    env: { PATH: "/usr/bin:/bin:/usr/sbin", LANG: "en_US.UTF-8" },
    shell: false, encoding: "utf8", maxBuffer: 8192,
  };
  const inspect = () => {
    let output;
    try {
      output = childProcess.execFileSync(python, argumentsFor("inspect"), {
        ...options, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      throw failure("OWNER_ACCOUNT_PROCESS_UNAVAILABLE");
    }
    const observed = parseProbe(output);
    if (!pilotShape(observed, ["identity"]) ||
        typeof observed.identity !== "string" || !hash.test(observed.identity))
      throw failure("OWNER_ACCOUNT_PROCESS_UNAVAILABLE");
    return observed.identity;
  };
  const assertProcess = (identity) => {
    if (inspect() !== identity) throw failure("OWNER_ACCOUNT_PROCESS_CHANGED");
  };

  checkBinding(assertBindingCurrent);
  const identity = inspect();
  const response = await new Promise((resolve, reject) => {
    try {
      childProcess.execFile(python, argumentsFor("observe"), {
        ...options, timeout: 135_000, killSignal: "SIGTERM",
      }, (error, stdout) => {
        if (error) reject(failure("OWNER_ACCOUNT_OBSERVATION_UNAVAILABLE"));
        else resolve(stdout);
      });
    } catch {
      reject(failure("OWNER_ACCOUNT_OBSERVATION_UNAVAILABLE"));
    }
  });
  const observed = parseProbe(response);
  if (!pilotShape(observed, ["identity", "witness"]))
    throw failure("OWNER_ACCOUNT_OBSERVATION_INVALID");
  if (observed.identity !== identity) throw failure("OWNER_ACCOUNT_PROCESS_CHANGED");
  assertProcess(identity);
  checkBinding(assertBindingCurrent);

  let witness;
  try {
    witness = snapshotCodex170AccountWitness(observed.witness);
    if (!Object.hasOwn(witness, "planType")) throw Error();
  } catch {
    throw failure("OWNER_ACCOUNT_OBSERVATION_INVALID");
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
        throw failure("OWNER_ACCOUNT_WITNESS_SPENT");
      assertProcess(identity);
      checkBinding(assertBindingCurrent);
      if (performance.now() >= expires) throw failure("OWNER_ACCOUNT_WITNESS_SPENT");
      return value;
    },
  });
}
