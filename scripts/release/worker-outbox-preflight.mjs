import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const protocol = "cingcing-worker-outbox-v1";
const probe = `
  const target = await import(process.argv[1]);
  if (typeof target.verifyWorkerOutboxState !== "function") process.exit(20);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    const verified = target.verifyWorkerOutboxState(Buffer.concat(chunks).toString("utf8"));
    if (verified !== ${JSON.stringify(protocol)}) process.exit(20);
    process.stdout.write(verified);
  } catch { process.exit(21); }
`;

// The trusted target's own packaged module validates an immutable byte snapshot.
// Importing the module never calls activate and the subprocess has no file writes.
export function checkWorkerOutboxFallback(
  stateFile,
  targetEntry,
  node = process.execPath,
) {
  const bytes = readFileSync(stateFile);
  const state = JSON.parse(bytes);
  const hasWorkerLedger =
    state.workerWatches?.some((row) => row?.notifyOwner === true) ||
    state.messages?.some((row) => row?.kind === "worker-fault-notice");
  const stateSha256 = digest(bytes);
  if (!hasWorkerLedger) return { status: "no_worker_outbox", stateSha256 };

  const refuse = (reason) =>
    Object.assign(
      new Error(
        `STOP BLOCKED: ${reason}. Keep the running plugin and state ledger. Stage the matching ordinary fallback package and rerun the check.`,
      ),
      { code: "WORKER_OUTBOX_FALLBACK_INCOMPATIBLE" },
    );
  let target, targetSha256, receipt;
  try {
    target = realpathSync(targetEntry);
    targetSha256 = digest(readFileSync(target));
    receipt = execFileSync(
      node,
      [
        "--permission",
        `--allow-fs-read=${target}`,
        "--input-type=module",
        "--eval",
        probe,
        pathToFileURL(target).href,
      ],
      {
        input: bytes,
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", ELECTRON_RUN_AS_NODE: "1" },
        timeout: 7000,
        killSignal: "SIGKILL",
        maxBuffer: 32768,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    if (receipt !== protocol || digest(readFileSync(target)) !== targetSha256)
      throw refuse(
        "the checked fallback entry changed or returned an invalid receipt",
      );
  } catch (error) {
    if (error.code === "WORKER_OUTBOX_FALLBACK_INCOMPATIBLE") throw error;
    if (error.status === 20)
      throw refuse(
        "the selected fallback does not understand worker notice records",
      );
    if (error.status === 21)
      throw refuse(
        "the selected fallback rejects the current worker notice ledger",
      );
    throw refuse("the selected fallback could not be verified");
  }
  return { status: "worker_outbox_compatible", stateSha256, targetSha256 };
}
