import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import {
  activatePlugin,
  deactivate as stopV6,
  readClaudeRoutingSelection,
} from "../../src/main.mjs";
import {
  absent,
  assertBackup,
  assertHost,
  assertPredecessorsExited,
  assertRetired,
  assertSettledJournal,
  auditBalances,
  exited,
  identity,
  loader,
  need,
  retiredPluginRoot,
  sha,
} from "./owner-pilot-site.mjs";
import {
  claudeLedgerFileId,
  claudeLedgerPhase,
} from "../../src/managed-claude-ledger-identity.mjs";
import { withCredentialJournalGate } from "./fallback-credential-gate.mjs";
import { assertFrozenCreationLedger } from "./staged-creation-review.mjs";
import { assertStagedBindings } from "./staged-release-connections.mjs";
const site = __CINGCING_OWNER_SITE__;
export { verifyWorkerOutboxState } from "../../src/core.mjs";
let stop;
export async function deactivate() {
  if (stop) await stop();
}
// A fixed ledger is verified by what it physically is, read-only, before any
// route serves: a sqlite database that passes full integrity, carries the
// conversation structure this route's writer creates, and answers for the
// claimed-source tables whose denials the rollback must preserve. The file's
// size is never proof.
function verifyClaudeLedgerFile(file) {
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    need(
      db.prepare("PRAGMA quick_check").get().quick_check === "ok" &&
        !db.prepare("PRAGMA foreign_key_check").get(),
      "Fallback Claude ledger integrity failed",
    );
    const tables = new Set(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all()
        .map((row) => row.name),
    );
    need(
      [
        "agents",
        "channels",
        "conversations",
        "messages",
        "claude_dm_sources",
        "claude_fenced_sources",
        "claude_withdrawn_turns",
      ].every((name) => tables.has(name)),
      "Fallback Claude ledger structure is not this route's ledger",
    );
    for (const name of [
      "claude_dm_sources",
      "claude_fenced_sources",
      "claude_withdrawn_turns",
    ])
      db.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get();
  } catch (error) {
    // This helper's own refusals pass through; anything sqlite could not read
    // is the same refusal to activate.
    if (
      error instanceof Error &&
      error.message.startsWith("Fallback Claude ledger")
    )
      throw error;
    throw Error("Fallback Claude ledger cannot be read as a database");
  } finally {
    db?.close();
  }
}
// The rollback's Claude scope is decided by the staged record, never by the
// residual selection file alone. The ledger that keeps earlier claimed
// sources denied must be the one the record fixed (at prepare, or in the
// stage's own seal-time evidence); a ledger nobody staged, or a different
// file at the path, refuses activation — earlier claimed sources must never
// fall back to the ordinary path on an unverifiable ledger. A path Core still
// records (intent, fixed or blocked) with no file at all is the same refusal:
// whatever denials that ledger carried are gone with it, so no residual
// selection may compose against a fresh one.
function assertFallbackClaudeLedger(site, core) {
  const file = join(site.stateDir, "managed-claude.sqlite");
  const live = absent(file) ? null : identity(file);
  const evidence = join(site.stage, "claude-ledger-evidence.json");
  const receipt = absent(evidence)
    ? null
    : JSON.parse(readFileSync(evidence, "utf8"));
  if (typeof site.claudeLedgerId === "string") {
    // A ledger Core had already fixed before this release keeps the identity
    // prepare staged; no seal-time evidence may replace or stand beside it.
    need(!receipt, "Claude ledger evidence contradicts the staged identity");
    need(live === site.claudeLedgerId, "Fallback Claude ledger identity changed");
    verifyClaudeLedgerFile(file);
    return;
  }
  // Only a prepare that explicitly recorded the absence may later qualify a
  // ledger the approved candidate created, and only through the seal receipt.
  need(site.claudeLedgerId === null, "Fallback Claude ledger was never staged");
  if (!live) {
    need(!receipt, "Claude ledger evidence names no file");
    need(
      claudeLedgerPhase(core) === "unregistered",
      "Fallback Claude ledger is gone while Core still records it",
    );
    return;
  }
  const writerFile = join(site.stage, "candidate-writer.json");
  const writer = absent(writerFile)
    ? null
    : JSON.parse(readFileSync(writerFile));
  need(
    receipt &&
      writer &&
      receipt.stage === site.stage &&
      receipt.stateDirId === site.stateDirId &&
      receipt.sqliteId === site.sqliteId &&
      typeof receipt.ledgerFileId === "string" &&
      receipt.ledgerFileId === sha(live) &&
      receipt.writer?.pid === writer.pid &&
      receipt.writer?.contextPid === writer.contextPid &&
      exited(writer.pid) &&
      exited(writer.contextPid),
    "Fallback Claude ledger lacks qualified evidence",
  );
  // Core, the actual file and the sealed receipt must all name the same one.
  need(
    claudeLedgerPhase(core) === "fixed" &&
      claudeLedgerFileId(core) === sha(live),
    "Fallback Claude ledger disagrees with Core",
  );
  verifyClaudeLedgerFile(file);
}
// A residual selection file is evidence only while the staged record can
// attribute every entry: each project must be one the release staged as
// authorized, and this round's returned target (always attributable, never
// re-composed) is dropped. Other authorized routes survive; an empty
// remainder explicitly disables the composition. Anything the record cannot
// attribute refuses activation instead of guessing.
async function rollbackClaudeRouting(site) {
  assertFallbackClaudeLedger(
    site,
    JSON.parse(readFileSync(join(site.stateDir, "state.json"), "utf8")),
  );
  const selection = await readClaudeRoutingSelection(site.stateDir);
  if (!selection) return false;
  need(
    Array.isArray(site.activeProjects) &&
      site.activeProjects.includes(site.projectId),
    "Fallback Claude scope was never staged",
  );
  const staged = new Set([
    ...(Array.isArray(site.claudeRoutingSelection)
      ? site.claudeRoutingSelection
      : []),
    site.projectId,
  ]);
  for (const entry of selection.projects)
    need(
      entry &&
        typeof entry.projectId === "string" &&
        staged.has(entry.projectId),
      "Fallback Claude selection is not attributable to the staged scope",
    );
  const projects = selection.projects.filter(
    (entry) => entry.projectId !== site.projectId,
  );
  return projects.length ? { ...selection, projects } : false;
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
  if (site.admissionGate?.rosterAuthority) {
    need(receipt.rosterAuthority === site.admissionGate.rosterAuthority &&
      receipt.creationReviewSha256 === (site.admissionGate.creationReview?.sha256 ?? null),
      "Rollback roster authority changed");
    const state = JSON.parse(readFileSync(join(site.stateDir, "state.json")));
    assertStagedBindings(site, state);
    assertFrozenCreationLedger(site, state);
  }
  if (receipt.schema === 6) {
    // The rollback calls the entry that actually receives options. This
    // round's returned target is never re-composed; the other routes the
    // staged record attributes survive, and the ledger evidence is verified
    // before anything serves. Refusal here keeps earlier claimed sources
    // off the ordinary path instead of guessing a scope.
    // Per-key read denial on this entry's secrets channel: an unsettled
    // journal refuses secrets get/set/delete — through host.call and the
    // loader's convenience members alike — before the host sees anything
    // (the acceptance condition the runbook's settlement contingency
    // records for a re-prepare after failed P2). Same stateDir this entry
    // already owns.
    const plugin = await activatePlugin(
      withCredentialJournalGate(host, { stateDir: site.stateDir }),
      {
        claudeRouting: await rollbackClaudeRouting(site),
        // 私有日报不在 fallback 上启用（写者身份裁定见 owner-pilot-entry.mjs）：
        // 切换期只允许 owner-pilot 本代结算，避免两个执行者同时写日报/marker；
        // 回退期日报暂停，marker 持久化，回补窗口在回正后如实处理积压。
      },
    );
    stop = async () => {
      await plugin?.close();
      await stopV6();
    };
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
