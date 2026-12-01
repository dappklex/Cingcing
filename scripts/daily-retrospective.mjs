#!/usr/bin/env node
// The daily retrospective's local, on-demand entry. Read-only over the
// existing evidence (the site's state snapshot and the managed-claude ledger,
// both opened read-only), redacting at the projection boundary, and
// deterministic from a committed snapshot. No timers, no scheduler, no host
// poller, no production write: the daily run is deliberately not wired yet.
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
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  assertRedacted,
  assembleSnapshot,
  buildImprovementLedger,
  dayRange,
  projectDay,
  redactedKeyPart,
  renderDailyReport,
} from "../src/daily-retrospective.mjs";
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

// Deterministic pseudonyms: sorted real project ids map to project-N. The
// mapping never leaves the machine; snapshots and reports carry aliases only.
export function buildAliases(realIds) {
  const unique = [...new Set(realIds)].sort();
  const mapping = new Map(unique.map((id, index) => [id, `project-${index + 1}`]));
  return { mapping, list: [...mapping.values()] };
}

const replyKey = (projectId, localId) =>
  `reply:${redactedKeyPart(`${projectId}:${localId}`)}`;
const cardKey = (projectId, cardId) =>
  `card:${redactedKeyPart(`${projectId}:${cardId}`)}`;
const claimKey = (projectId, messageId) =>
  `claim:${redactedKeyPart(`${projectId}:${messageId}`)}`;

const REPORT_DELIVERY_KINDS = {
  input_accepted: ["report-accepted", "T1"],
  turn_started: ["report-started", "T1"],
  acknowledged: ["report-ack", "T2"],
  blocked: ["report-blocked", "T1"],
  uncertain: ["report-uncertain", "T1"],
};

const WATCH_SETTLED = ["original_task_completed", "original_task_failed"];

// Project the state snapshot (core Store file) into redacted evidence. The
// ordinary-route inbound stream has no claim rows, so it earns no opportunity
// denominator here — disclosed, not invented.
export function readStateEvents(state, { environment, version, aliasOf }) {
  const events = [];
  const alias = (projectId) => {
    const mapped = aliasOf.mapping.get(projectId);
    if (!mapped) throw new TypeError("state row outside the alias census");
    return mapped;
  };
  const stamp = { environment, version };
  const cardByMessage = new Map();
  for (const message of state.messages ?? []) {
    if (message.direction !== "outbound") continue;
    if (message.kind === "worker-fault-notice") {
      events.push(
        assertRedacted({
          chain: "A",
          type: "worker-fault-notice",
          project: alias(message.projectId),
          at: message.createdAt,
          tier: "T1",
          dedupKey: `notice:${redactedKeyPart(message.id)}`,
          ...stamp,
        }),
      );
      continue;
    }
    if (message.kind === "report-fault-notice" || message.kind === "native-alert") {
      events.push(
        assertRedacted({
          chain: "B",
          type: "notice-issued",
          project: alias(message.projectId),
          at: message.createdAt,
          tier: "T1",
          dedupKey: `notice:${redactedKeyPart(message.id)}`,
          ...stamp,
        }),
      );
      continue;
    }
    if (message.status === "cancelled") continue;
    const answerRequired = message.kind === "decision";
    const key = answerRequired && message.externalId
      ? cardKey(message.projectId, message.externalId)
      : replyKey(message.projectId, message.id);
    if (answerRequired) cardByMessage.set(message.externalId, message);
    const attemptAt = message.attemptedAt ?? message.sentAt ?? message.createdAt;
    // A decision card exists from creation, before any send attempt: issue is
    // counted even when the send stays queued or ends uncertain.
    if (answerRequired)
      events.push(
        assertRedacted({
          chain: "B",
          type: "card-issued",
          project: alias(message.projectId),
          at: message.createdAt,
          tier: "T1",
          dedupKey: key,
          answerRequired: true,
          ...stamp,
        }),
      );
    if (["sent", "uncertain"].includes(message.status))
      events.push(
        assertRedacted({
          chain: "B",
          type: "send-attempt",
          project: alias(message.projectId),
          at: attemptAt,
          tier: "T1",
          dedupKey: key,
          ...(answerRequired ? { answerRequired: true } : {}),
          ...stamp,
        }),
      );
    if (message.status === "sent")
      events.push(
        assertRedacted({
          chain: "B",
          type: "delivered",
          project: alias(message.projectId),
          at: message.sentAt ?? message.createdAt,
          tier: "T2",
          dedupKey: key,
          ...(answerRequired ? { answerRequired: true } : {}),
          ...stamp,
        }),
      );
    if (message.status === "uncertain")
      events.push(
        assertRedacted({
          chain: "B",
          type: "send-uncertain",
          project: alias(message.projectId),
          at: attemptAt,
          tier: "T1",
          dedupKey: key,
          ...stamp,
        }),
      );
    if (["queued", "recorded"].includes(message.status))
      events.push(
        assertRedacted({
          chain: "B",
          type: "reply-pending",
          project: alias(message.projectId),
          at: message.createdAt,
          tier: "T1",
          dedupKey: key,
          ...stamp,
        }),
      );
  }
  for (const decision of state.decisions ?? []) {
    // Resolve the joined card first: a decision row may omit projectId, and
    // the dedup key must match the card the send carried (same project +
    // external id), otherwise the answer would look answer-without-card.
    const card = decision.messageId ? cardByMessage.get(decision.messageId) : null;
    const key = cardKey(
      decision.projectId ?? card?.projectId ?? decision.id,
      decision.messageId ?? decision.id,
    );
    const at = card?.sentAt ?? card?.createdAt ?? decision.createdAt;
    const base = {
      chain: "B",
      project: alias(decision.projectId ?? card?.projectId),
      tier: decision.status === "resolved" ? "T2" : "T1",
      dedupKey: key,
      answerRequired: true,
      ...stamp,
    };
    if (decision.status === "resolved")
      events.push(assertRedacted({ ...base, type: "card-answered", at }));
    else if (decision.status === "cancelled")
      events.push(
        assertRedacted({
          ...base,
          type: "card-closed-unanswered",
          closure: "cancelled",
          at: decision.expiresAt ?? at,
        }),
      );
    else if (decision.status === "superseded")
      events.push(
        assertRedacted({
          ...base,
          type: "card-closed-unanswered",
          closure: "superseded",
          at: decision.expiresAt ?? at,
        }),
      );
  }
  for (const delivery of state.deliveries ?? []) {
    const mapping = REPORT_DELIVERY_KINDS[delivery.status];
    if (!mapping) continue;
    const [type, tier] = mapping;
    events.push(
      assertRedacted({
        chain: "B",
        type,
        project: alias(delivery.projectId),
        at: delivery.updatedAt ?? delivery.createdAt,
        tier,
        dedupKey: `report:${redactedKeyPart(delivery.id)}`,
        ...stamp,
      }),
    );
  }
  for (const watch of state.workerWatches ?? []) {
    const key = `dispatch:${redactedKeyPart(watch.dispatchId)}`;
    events.push(
      assertRedacted({
        chain: "A",
        type: "dispatch-registered",
        project: alias(watch.projectId),
        at: watch.createdAt ?? watch.startedAt ?? 0,
        tier: "T1",
        dedupKey: key,
        ...stamp,
      }),
    );
    if (watch.firstClaimAt ?? WATCH_SETTLED.includes(watch.status))
      events.push(
        assertRedacted({
          chain: "A",
          type: "dispatch-claimed",
          project: alias(watch.projectId),
          at: watch.firstClaimAt ?? watch.updatedAt ?? watch.createdAt ?? 0,
          tier: "T1",
          dedupKey: key,
          ...stamp,
        }),
      );
    if (WATCH_SETTLED.includes(watch.status))
      events.push(
        assertRedacted({
          chain: "A",
          type: "dispatch-settled",
          project: alias(watch.projectId),
          at: watch.endedAt ?? watch.updatedAt ?? watch.createdAt ?? 0,
          tier: watch.status === "original_task_completed" ? "T2" : "T1",
          dedupKey: key,
          outcome: watch.status,
          ...stamp,
        }),
      );
  }
  return events;
}

const LEDGER_QUERIES = {
  claims:
    "SELECT project, message_id, claimed_at FROM claude_dm_sources ORDER BY claimed_at, message_id",
  deliveries: `
    SELECT y.outbox_id, y.state, y.attempted_at, y.blocked_code,
           y.external_message_id IS NOT NULL AS has_receipt, c.project AS project
    FROM managed_deliveries y
    JOIN managed_outbox o ON o.id = y.outbox_id
    JOIN managed_turns t ON t.id = o.turn_id
    JOIN owned_sessions s ON s.id = t.session
    JOIN conversations c ON c.id = s.conversation
    ORDER BY y.attempted_at, y.outbox_id`,
  turns: `
    SELECT t.id, t.status, c.project AS project,
      (SELECT y.attempted_at FROM managed_deliveries y
       JOIN managed_outbox o ON o.id = y.outbox_id
       WHERE o.turn_id = t.id ORDER BY y.attempted_at LIMIT 1) AS reply_at
    FROM managed_turns t
    JOIN owned_sessions s ON s.id = t.session
    JOIN conversations c ON c.id = s.conversation
    ORDER BY t.id`,
  fences:
    "SELECT project, message_id, reason, fenced_at FROM claude_fenced_sources ORDER BY fenced_at, message_id",
  withdrawn:
    "SELECT project, turn_id, kind, settled_at FROM claude_withdrawn_turns ORDER BY settled_at",
};

const SETTLED_TURN_STATES = ["completed", "failed", "interrupted", "uncertain"];

function fenceEvent(reason) {
  if (reason === "session_conflict") return "dispatch-refused";
  if (reason === "transport_terminated" || reason === "withdrawn_before_turn")
    return "unserved";
  return "fenced";
}

// Project the managed-claude ledger (read-only) into redacted evidence. Turns
// without a dated reply are returned as undated stock: the ledger keeps no
// settlement timestamp, so dating them would be a guess — disclosed, never
// bucketed.
export function readLedgerEvents(file, { environment, version, aliasOf }) {
  if (!existsSync(file))
    return {
      events: [],
      undated: [],
      coverageNote: `managed-claude ledger absent at the expected site path (no managed-route evidence to project)`,
    };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const alias = (projectId) => {
      const mapped = aliasOf.mapping.get(projectId);
      if (!mapped) throw new TypeError("ledger row outside the alias census");
      return mapped;
    };
    const stamp = { environment, version };
    const events = [];
    const undated = [];
    for (const row of db.prepare(LEDGER_QUERIES.claims).all()) {
      events.push(
        assertRedacted({
          chain: "B",
          type: "claim",
          project: alias(row.project),
          at: row.claimed_at,
          tier: "T1",
          dedupKey: claimKey(row.project, row.message_id),
          ...stamp,
        }),
      );
    }
    for (const row of db.prepare(LEDGER_QUERIES.deliveries).all()) {
      const key = replyKey(row.project, row.outbox_id);
      if (row.state === "pending") {
        events.push(
          assertRedacted({
            chain: "B",
            type: "reply-pending",
            project: alias(row.project),
            at: row.attempted_at ?? 0,
            tier: "T1",
            dedupKey: key,
            ...stamp,
          }),
        );
        continue;
      }
      events.push(
        assertRedacted({
          chain: "B",
          type: "send-attempt",
          project: alias(row.project),
          at: row.attempted_at,
          tier: "T1",
          dedupKey: key,
          ...stamp,
        }),
      );
      if (row.state === "sent" && row.has_receipt)
        events.push(
          assertRedacted({
            chain: "B",
            type: "delivered",
            project: alias(row.project),
            at: row.attempted_at,
            tier: "T2",
            dedupKey: key,
            ...stamp,
          }),
        );
      if (row.state === "uncertain")
        events.push(
          assertRedacted({
            chain: "B",
            type: "send-uncertain",
            project: alias(row.project),
            at: row.attempted_at,
            tier: "T1",
            dedupKey: key,
            ...stamp,
          }),
        );
    }
    for (const row of db.prepare(LEDGER_QUERIES.turns).all()) {
      if (!SETTLED_TURN_STATES.includes(row.status)) continue;
      if (row.reply_at === null || row.reply_at === undefined) {
        undated.push({
          note: `turn settlement ${row.status} without a dated reply in this ledger`,
          project: alias(row.project),
        });
        continue;
      }
      events.push(
        assertRedacted({
          chain: "B",
          type: "turn-settled",
          project: alias(row.project),
          at: row.reply_at,
          tier: row.status === "completed" ? "T2" : "T1",
          dedupKey: `turn:${redactedKeyPart(`${row.project}:${row.id}`)}`,
          outcome: row.status,
          ...stamp,
        }),
      );
    }
    for (const row of db.prepare(LEDGER_QUERIES.fences).all()) {
      // A fenced source row is a REFUSAL record, not an eligibility record:
      // the source was refused or should not be served, so it must never be
      // listed as eligible-then-missed. No credible pre-claim eligibility
      // record is wired today — takeover coverage stays unknown until a
      // structured inbound-dispatch log exists. Only the disposition event
      // (dispatch-refused / unserved / fenced) is emitted here.
      events.push(
        assertRedacted({
          chain: "B",
          type: fenceEvent(row.reason),
          project: alias(row.project),
          at: row.fenced_at,
          tier: "T1",
          dedupKey: `fence:${redactedKeyPart(`${row.project}:${row.message_id}`)}`,
          reason: row.reason,
          ...stamp,
        }),
      );
    }
    for (const row of db.prepare(LEDGER_QUERIES.withdrawn).all()) {
      events.push(
        assertRedacted({
          chain: "B",
          type: "turn-settled",
          project: alias(row.project),
          at: row.settled_at,
          tier: "T1",
          dedupKey: `turn:${redactedKeyPart(`${row.project}:${row.turn_id}`)}`,
          outcome: "abandoned",
          ...stamp,
        }),
      );
    }
    return { events, undated, coverageNote: null };
  } finally {
    db.close();
  }
}

function dateInTimezone(ms, timezone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(new Date(ms))
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// Reuse the same read-only adapters for both the manual CLI and the automatic
// local job. The source files stay outside this function's control; this
// function only freezes their already-authorised structured rows.
export async function buildLiveSnapshot({
  stateDir,
  environment,
  version,
  candidateVersion = null,
  casesFile = null,
  ledgerFile = null,
  gapDay = null,
  now = Date.now(),
}) {
  const state = JSON.parse(readFileSync(`${stateDir}/state.json`, "utf8"));
  const ledgerPath = ledgerFile ?? `${stateDir}/managed-claude.sqlite`;
  const ledgerIds = [];
  let ledgerReadable = true;
  let ledgerReadFailure = null;
  if (existsSync(ledgerPath)) {
    try {
      const db = new DatabaseSync(ledgerPath, { readOnly: true });
      try {
        ledgerIds.push(
          ...db
            .prepare("SELECT DISTINCT project FROM conversations ORDER BY project")
            .all()
            .map((row) => row.project),
        );
      } finally {
        db.close();
      }
    } catch (error) {
      ledgerReadable = false;
      ledgerReadFailure = `managed-claude ledger unreadable (${error?.code ?? "SQLITE_ERROR"})`;
    }
  }
  const aliases = buildAliases([
    ...(state.projects ?? []).map((project) => project.id),
    ...ledgerIds,
  ]);
  const timezone = state.settings?.timezone ?? "UTC";
  const dayStart = dayRange(gapDay ?? dateInTimezone(now, timezone), timezone)[0];
  const sources = [{ path: "state.json", environment, version }];
  let events = readStateEvents(state, {
    environment,
    version,
    aliasOf: aliases,
  });
  let ledger = {
    events: [],
    undated: [],
    coverageNote: ledgerReadFailure,
  };
  if (ledgerReadable) {
    try {
      ledger = readLedgerEvents(ledgerPath, {
        environment,
        version,
        aliasOf: aliases,
      });
    } catch (error) {
      ledgerReadFailure = `managed-claude ledger unreadable (${error?.code ?? "SQLITE_ERROR"})`;
      ledger = {
        events: [],
        undated: [],
        coverageNote: ledgerReadFailure,
      };
    }
  }
  if (existsSync(ledgerPath) && ledgerReadable) {
    events = [...events, ...ledger.events];
    sources.push({ path: "managed-claude.sqlite", environment, version });
  }
  if (!existsSync(ledgerPath) || ledger.coverageNote)
    events.push(
      assertRedacted({
        chain: "B",
        type: "coverage-gap",
        project: "line",
        at: dayStart,
        tier: "T1",
        dedupKey: "gap:ledger-absent",
        note: ledger.coverageNote ?? "managed-claude ledger unreadable",
        environment,
        version,
      }),
    );
  events.push(
    assertRedacted({
      chain: "B",
      type: "coverage-gap",
      project: "line",
      at: dayStart,
      tier: "T1",
      dedupKey: "gap:ordinary-denominator",
      note: "普通路由入站无 claim 行：普通链机会分母未定义，本切片只披露不计数",
      environment,
      version,
    }),
    assertRedacted({
      chain: "A",
      type: "coverage-gap",
      project: "line",
      at: dayStart,
      tier: "T1",
      dedupKey: "gap:dispatch-log",
      note: "派工链无结构化派工登记：链 A 分母不成立，未接手/未受管只披露",
      environment,
      version,
    }),
  );
  let cases = {
    improvements: [],
    retests: [],
    recurrences: [],
    coverageGaps: [],
  };
  if (casesFile && existsSync(casesFile))
    cases = JSON.parse(readFileSync(casesFile, "utf8"));
  return assembleSnapshot({
    events,
    improvements: cases.improvements ?? [],
    retests: cases.retests ?? [],
    recurrences: cases.recurrences ?? [],
    coverageGaps: cases.coverageGaps ?? [],
    stock: (ledger.undated ?? []).map((row) => row.note),
    provenance: {
      capturedAt: new Date(now).toISOString(),
      sources,
      declared: {
        lineVersion: version,
        candidateVersion,
      },
    },
    timezone,
  });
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
