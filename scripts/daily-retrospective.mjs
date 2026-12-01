#!/usr/bin/env node
// The daily retrospective's local, on-demand entry: a THIN CLI over the
// importable library (src/daily-retrospective-live.mjs carries buildLiveSnapshot
// and the read-only adapters with no top-level execution). Runtime code imports
// the library directly — never this CLI — so runtime bundles cannot carry this
// argv-dependent dispatch. No timers, no scheduler, no host poller, no
// production write: the automatic run is wired only through the private job.
//
//   export: read the live surfaces once and freeze a redacted evidence snapshot
//     node scripts/daily-retrospective.mjs export --state-dir ~/.local/share/cingcing \
//       --environment production --version p2-43ff618 \
//       [--cases docs/observability/improvement-cases.json] --out <snapshot.json>
//   report: render one day from a snapshot (byte-reproducible)
//     node scripts/daily-retrospective.mjs report --snapshot <snapshot.json> \
//       --date 2026-11-29 --out <report.md>
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import {
  buildImprovementLedger,
  dayRange,
  projectDay,
  renderDailyReport,
} from "../src/daily-retrospective.mjs";
import { buildLiveSnapshot } from "../src/daily-retrospective-live.mjs";
import { dirname, resolve } from "node:path";

// Private writes for per-event evidence: the export carries real production
// detail (pseudonymised, but still per-event), so it lands 0600, and any
// directory this command creates for it lands 0700. Writing a tmp file and
// renaming over the target means a pre-existing wide-permission file is
// REPLACED (not truncated in place), so its old loose mode is not inherited;
// the explicit chmod after the rename re-tightens even that. Directories that
// already existed are left exactly as the user had them.
export function privateWrite(out, text) {
  const target = resolve(out);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = resolve(dir, `.${Date.now().toString(36)}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, target);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw error;
  }
  chmodSync(target, 0o600);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const flag = token.slice(2);
    // NB: --version takes a value (the declared line version) — it is not a
    // boolean flag, so it goes through the generic path below.
    args[flag] = argv[(i += 1)];
  }
  return args;
}

function usage() {
  console.log(
    [
      "usage:",
      "  daily-retrospective.mjs export --state-dir <dir> --environment <env> --version <id> [--cases <file>] --out <snapshot.json>",
      "  daily-retrospective.mjs report --snapshot <file> --date <YYYY-MM-DD> --out <report.md>",
    ].join("\n"),
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [command] = args._;
  if (command === "export") {
    const stateDir = args["state-dir"];
    if (!stateDir || !args.environment || !args.version || !args.out) return usage();
    const snapshot = await buildLiveSnapshot({
      stateDir,
      environment: args.environment,
      version: args.version,
      candidateVersion: args.candidate ?? null,
      casesFile: args.cases ?? null,
      ledgerFile: args.ledger ?? null,
    });
    privateWrite(args.out, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.log(`snapshot written: ${args.out} (${snapshot.events.length} events)`);
    return;
  }
  if (command === "report") {
    if (!args.snapshot || !args.date || !args.out) return usage();
    const snapshot = JSON.parse(readFileSync(args.snapshot, "utf8"));
    const [, end] = dayRange(args.date, snapshot.timezone);
    const day = projectDay({ date: args.date, timezone: snapshot.timezone, events: snapshot.events });
    const ledger = buildImprovementLedger({
      anomalies: snapshot.improvements ?? [],
      retests: snapshot.retests ?? [],
      recurrences: snapshot.recurrences ?? [],
      coverageGaps: snapshot.coverageGaps ?? [],
      asOf: end,
      windowDays: 7,
    });
    const report = renderDailyReport({ day, ledger, provenance: snapshot });
    writeFileSync(args.out, report);
    console.log(`report written: ${args.out}`);
    return;
  }
  usage();
}

// 只在本模块被当作入口执行时才进 CLI。判定必须容忍“没有可用脚本路径”的
// 进程（--eval 子进程、worker 内导入等）：realpath 读不到就当不是入口，绝不
// 能在模块导入路径上抛错——运行时代码（daily-retrospective-job）会导入本模块。
const isMain = (() => {
  try {
    return (
      process.argv[1] !== undefined &&
      realpathSync(process.argv[1]) ===
        realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();
if (isMain) await main();
