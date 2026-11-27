import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import legacy, { deactivate as stopV6 } from "../../src/main.mjs";
import {
  absent,
  assertBackup,
  assertHost,
  assertPredecessorsExited,
  assertRetired,
  assertSettledJournal,
  auditBalances,
  exited,
  loader,
  need,
  retiredPluginRoot,
} from "./owner-pilot-site.mjs";
const site = __CINGCING_OWNER_SITE__;
export { verifyWorkerOutboxState } from "../../src/core.mjs";
let stop;
export async function deactivate() {
  if (stop) await stop();
}
export default async function activate(host) {
  need(
    process.ppid === site.hostPid &&
      process.argv[1] === loader &&
      realpathSync(homedir()) === site.home &&
      dirname(fileURLToPath(import.meta.url)) === site.fallback,
    "Unexpected fallback loader",
  );
  assertHost(site);
  assertPredecessorsExited(site);
  assertRetired(site);
  const backup = join(site.stage, "postpilot-backup");
  const established = join(site.stage, "fallback-established.json");
  const receipt = absent(established)
    ? assertBackup(site.stateDir, backup, site.initialSchema)
    : JSON.parse(readFileSync(join(backup, "handoff.json")));
  if (!absent(established)) {
    const prior = JSON.parse(readFileSync(established));
    need(
      prior.stage === site.stage &&
        prior.sqliteId === site.sqliteId &&
        prior.initialHash === receipt.files["conversations.sqlite"],
      "Wrong established fallback",
    );
  }
  need(
    receipt.stage === site.stage && receipt.runtimeId === site.runtimeId,
    "Wrong fallback handoff",
  );
  retiredPluginRoot(
    site.candidate,
    site.retiredCandidate,
    site.candidateId,
    site.cliHash,
  );
  if (receipt.attempted === true) {
    const writer = JSON.parse(
      readFileSync(join(site.stage, "candidate-writer.json")),
    );
    need(
      receipt.schema === 6 &&
        writer.stage === site.stage &&
        writer.sqliteId === site.sqliteId &&
        exited(writer.pid) &&
        exited(writer.contextPid),
      "Candidate writers not retired",
    );
  } else {
    need(
      receipt.attempted === false &&
        receipt.schema === (site.initialSchema ?? 5) &&
        absent(join(site.stage, "candidate-attempt.json")) &&
        absent(join(site.stage, "candidate-writer.json")),
      "Candidate was not demonstrably unstarted",
    );
  }
  need(
    absent(join(site.stateDir, "worker.lock")),
    "Legacy writer still owns the state",
  );
  assertSettledJournal(site.stateDir);
  auditBalances(site.hostProfile);
  if (receipt.schema === 6) {
    stop = stopV6;
    // The fallback never composes a Claude route from a residual selection
    // file; the ledger alone keeps the sources claimed earlier denied.
    await legacy(host, { claudeSelectionFile: false });
  } else {
    const v5 = await import(new URL("./v5/main.mjs", import.meta.url).href);
    stop = v5.deactivate;
    await v5.default(host);
  }
  if (absent(established))
    writeFileSync(
      established,
      JSON.stringify({
        stage: site.stage,
        sqliteId: site.sqliteId,
        initialHash: receipt.files["conversations.sqlite"],
      }),
      { flag: "wx", mode: 0o600 },
    );
}
