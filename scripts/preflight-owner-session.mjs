// Read only. Inputs must be standalone copies from the same stopped checkpoint.
import { readManagedMigrationPreflight } from "../src/managed-migration-preflight.mjs";

const [corePath, sqlitePath, projectId, channelId] = process.argv.slice(2);
if (process.argv.length !== 6) {
  console.error("Usage: node scripts/preflight-owner-session.mjs CORE_COPY SQLITE_COPY PROJECT_ID CHANNEL_ID");
  process.exitCode = 1;
} else {
  try {
    const report = readManagedMigrationPreflight({
      corePath, sqlitePath, scope: { projectId, channelId, agentId: "owner" }, maxRows: 4096,
    });
    const { phase, bindingDigest } = report.ownerCheckpoint;
    const rollback = {
      unprepared: "preserve_existing_binding",
      prepared: "retain_prepared_and_reconcile",
      active: "require_successor_drain_before_original_resume",
      unknown: "reconcile_checkpoint",
    }[phase];
    console.log(JSON.stringify({
      scopeKind: channelId.startsWith("owner-pilot:") ? "independent_pilot" : "original_owner",
      ownerBindingDigest: bindingDigest, phase, ledger: report.preflight,
      issues: [...new Set(report.issues.map(issue => issue.code))],
      externalWriter: report.externalWriter, liveAuthority: report.liveAuthority,
      takeover: "blocked", rollback,
    }, null, 2));
    process.exitCode = 2;
  } catch (error) {
    console.error(JSON.stringify({ error: error.code ?? "preflight_unavailable" }));
    process.exitCode = 1;
  }
}
