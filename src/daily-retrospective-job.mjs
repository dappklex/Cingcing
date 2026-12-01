import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  buildImprovementLedger,
  dayRange,
  projectDay,
  renderDailyReport,
} from "./daily-retrospective.mjs";
import { buildLiveSnapshot } from "../scripts/daily-retrospective.mjs";

const MARKER_VERSION = 2;
const CANDIDATE_VERSION = 1;
// 有界补算窗口：单次运行最多补算的天数（与台账 7 日窗一致）。窗口之外的
// 日子留待下一次运行继续——marker 只推进到最后一个已处理的日子，任何一天
// 都不会被静默跨过。
const BACKFILL_WINDOW_DAYS = 7;
const MISSING_DAY_REASON = "no evidence covers this day";
const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

function localDate(ms, timezone) {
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

export function completedDayAt(now, timezone) {
  if (!Number.isFinite(now) || now < 0) throw new TypeError("Invalid clock");
  if (!timezone) throw new TypeError("Invalid timezone");
  const today = localDate(now, timezone);
  const [start] = dayRange(today, timezone);
  return localDate(start - 1, timezone);
}

function nextDay(date, timezone) {
  if (!DAY_SHAPE.test(date)) throw new TypeError("Invalid date");
  const [start] = dayRange(date, timezone);
  return localDate(start + 86_400_000, timezone);
}

// 某一天是否「确有证据」可还原：真实证据集非空且最早的证据日不晚于该日。
// coverage-gap 是每次快照都注入的披露事件，不是活动证据，必须排除；早于最早
// 真实证据的日子无法与「无发生」区分——渲染成零计数报告就是伪造历史，只能
// 记录缺失与原因。证据跨度内的安静日是真实的安静日，照常出报告。
function coversDay(events, timezone, day) {
  let earliest = Infinity;
  for (const event of events ?? []) {
    if (event?.type === "coverage-gap") continue;
    const at = event?.at;
    if (typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && at < earliest)
      earliest = at;
  }
  if (!Number.isFinite(earliest)) return false;
  return day >= localDate(earliest, timezone);
}

function normalizeMissing(entries) {
  const seen = new Map();
  for (const entry of entries ?? []) {
    if (
      !entry ||
      typeof entry !== "object" ||
      !DAY_SHAPE.test(entry.day ?? "") ||
      typeof entry.reason !== "string"
    )
      continue;
    if (!seen.has(entry.day))
      seen.set(entry.day, {
        day: entry.day,
        reason: entry.reason,
        recordedAt: entry.recordedAt,
      });
  }
  return [...seen.values()].sort((a, b) => a.day.localeCompare(b.day));
}

async function readMarker(file) {
  try {
    const marker = JSON.parse(await readFile(file, "utf8"));
    if (
      marker?.version === 1 &&
      DAY_SHAPE.test(marker.lastCompletedDay ?? "")
    )
      return { ...marker, version: 1, missing: [] };
    if (
      marker?.version === MARKER_VERSION &&
      DAY_SHAPE.test(marker.lastCompletedDay ?? "") &&
      Array.isArray(marker.missing)
    )
      return { ...marker, missing: normalizeMissing(marker.missing) };
    throw new TypeError("Invalid daily retrospective marker");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function writePrivateTemp(directory, name, text) {
  const file = join(
    directory,
    `.${name}.${process.pid}.${randomUUID()}.tmp`,
  );
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(file, 0o600);
  return file;
}

async function privateAtomicWrite(directory, name, text) {
  const target = join(directory, name);
  const temp = await writePrivateTemp(directory, name, text);
  try {
    await rename(temp, target);
    await chmod(target, 0o600);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  return target;
}

export function buildDeduplicatedCandidates({ ledger, day }) {
  const candidates = new Map();
  for (const record of ledger.records ?? []) {
    if (record.status === "closed") continue;
    candidates.set(record.key, {
      key: record.key,
      title: record.title,
      chain: record.chain,
      priority: record.priority,
      status: "candidate",
      ledgerStatus: record.status,
      discoveredAt: record.discoveredAt,
      versions: record.versions,
      closeBlocked: record.closeBlocked,
    });
  }
  return {
    candidateVersion: CANDIDATE_VERSION,
    day: day.date,
    timezone: day.timezone,
    coverage: {
      takeover:
        day.eligibility.takeoverRate === null ? "unknown" : "observed",
      unobservedBuckets: day.eligibility.unobservedBuckets,
      unobservedSources: day.eligibility.unobserved,
    },
    candidates: [...candidates.values()].sort((a, b) =>
      a.key.localeCompare(b.key),
    ),
  };
}

export function createDailyRetrospectiveJob({
  stateDirectory,
  reportDirectory = join(dirname(stateDirectory), "cingcing-retrospective"),
  timezone = "UTC",
  environment = "local",
  version = "unknown",
  candidateVersion = null,
  casesFile = null,
  ledgerFile = null,
  trustedSnapshotFiles = [],
  now = Date.now,
  defer = setImmediate,
  onError = (error) =>
    console.error(
      `[Cingcing] 私有日报生成失败（${error?.code ?? error?.message ?? "unknown"}）。`,
    ),
  buildSnapshot = buildLiveSnapshot,
}) {
  if (!stateDirectory) throw new TypeError("stateDirectory required");
  const markerPath = join(reportDirectory, "run-state.json");
  let inFlight = null;
  let scheduled = false;
  let closed = false;

  function dayWindow(startDay, dueDay) {
    const days = [];
    let cursor = startDay;
    while (
      cursor <= dueDay &&
      days.length < BACKFILL_WINDOW_DAYS &&
      DAY_SHAPE.test(cursor)
    ) {
      days.push(cursor);
      cursor = nextDay(cursor, timezoneValue());
    }
    return days;
  }

  function timezoneValue() {
    return typeof timezone === "function" ? timezone() : timezone;
  }

  // 可信历史快照只来自显式提供的文件（例如既有 CLI export 的产物）。读不到、
  // 解析不了或形状不对的文件一律跳过——绝不用不可信来源补报告。
  async function loadTrustedSnapshots() {
    const snapshots = [];
    for (const file of trustedSnapshotFiles ?? []) {
      try {
        const snapshot = JSON.parse(await readFile(file, "utf8"));
        if (
          snapshot &&
          typeof snapshot === "object" &&
          !Array.isArray(snapshot) &&
          typeof snapshot.timezone === "string" &&
          Array.isArray(snapshot.events)
        )
          snapshots.push(snapshot);
      } catch {
        // An unreadable file is not a trusted snapshot; leave the gap recorded.
      }
    }
    return snapshots;
  }

  let dirEnsured = false;
  async function ensureReportDirectory() {
    if (dirEnsured) return;
    await mkdir(reportDirectory, { recursive: true, mode: 0o700 });
    await chmod(reportDirectory, 0o700);
    dirEnsured = true;
  }

  async function writeDayArtifacts({ day, snapshot }) {
    await ensureReportDirectory();
    const projected = projectDay({
      date: day,
      timezone: snapshot.timezone,
      events: snapshot.events,
    });
    const [, end] = dayRange(day, snapshot.timezone);
    const ledger = buildImprovementLedger({
      anomalies: snapshot.improvements ?? [],
      retests: snapshot.retests ?? [],
      recurrences: snapshot.recurrences ?? [],
      coverageGaps: snapshot.coverageGaps ?? [],
      asOf: end,
      windowDays: 7,
    });
    const report = renderDailyReport({
      day: projected,
      ledger,
      provenance: snapshot,
      automatic: true,
    });
    const candidates = buildDeduplicatedCandidates({ ledger, day: projected });
    const reportPath = await privateAtomicWrite(
      reportDirectory,
      `daily-${day}.md`,
      report,
    );
    const candidatesPath = await privateAtomicWrite(
      reportDirectory,
      `candidates-${day}.json`,
      `${JSON.stringify(candidates, null, 2)}\n`,
    );
    return { reportPath, candidatesPath };
  }

  async function run() {
    if (closed) return { status: "closed" };
    const tz = timezoneValue();
    const dueDay = completedDayAt(now(), tz);
    const marker = await readMarker(markerPath);
    if (marker && marker.lastCompletedDay >= dueDay && marker.missing.length === 0)
      return { status: "skipped", day: dueDay };

    const reported = [];
    const missingRecorded = [];
    const backfilled = [];
    let lastReportedArtifacts = null;
    let lastProcessedDay = marker?.lastCompletedDay ?? null;

    // 1) 有界逐日补算：(marker, dueDay] 里本次最多 BACKFILL_WINDOW_DAYS 天。
    //    首次运行（无 marker）只处理 dueDay——此前没有过承诺，不倒推历史。
    let changed = false;
    const windowStart = marker ? nextDay(marker.lastCompletedDay, tz) : dueDay;
    if (windowStart <= dueDay) {
      const days = dayWindow(windowStart, dueDay);
      for (const day of days) {
        const snapshot = await buildSnapshot({
          stateDir: stateDirectory,
          environment,
          version,
          candidateVersion,
          casesFile,
          ledgerFile,
          gapDay: day,
          now: now(),
        });
        if (coversDay(snapshot.events, snapshot.timezone, day)) {
          lastReportedArtifacts = await writeDayArtifacts({ day, snapshot });
          reported.push(day);
        } else {
          missingRecorded.push(day);
        }
        lastProcessedDay = day;
        changed = true;
      }
    }

    // 2) 已记录缺失的日子：可信历史快照到位则幂等补报，否则保持原样。
    const missing = normalizeMissing([
      ...(marker?.missing ?? []),
      ...missingRecorded.map((day) => ({
        day,
        reason: MISSING_DAY_REASON,
        recordedAt: now(),
      })),
    ]);
    const trustedSnapshots =
      missing.length > 0 ? await loadTrustedSnapshots() : [];
    const remaining = [];
    for (const entry of missing) {
      const trusted = trustedSnapshots.find((snapshot) =>
        coversDay(snapshot.events, snapshot.timezone, entry.day),
      );
      if (!trusted) {
        remaining.push(entry);
        continue;
      }
      await writeDayArtifacts({ day: entry.day, snapshot: trusted });
      backfilled.push(entry.day);
      changed = true;
    }
    if (!changed) return { status: "skipped", day: dueDay };

    // 3) marker 只推进到最后一个已处理的日子；缺失记录随写随更新。
    await ensureReportDirectory();
    const nextMarker = {
      version: MARKER_VERSION,
      lastCompletedDay: lastProcessedDay,
      ...(lastReportedArtifacts
        ? (() => {
            const reportedDay = reported[reported.length - 1];
            return {
              report: `daily-${reportedDay}.md`,
              candidates: `candidates-${reportedDay}.json`,
            };
          })()
        : {}),
      missing: normalizeMissing(remaining),
      completedAt: now(),
    };
    const markerTemp = await writePrivateTemp(
      reportDirectory,
      "run-state.json",
      `${JSON.stringify(nextMarker, null, 2)}\n`,
    );
    try {
      await rename(markerTemp, markerPath);
      await chmod(markerPath, 0o600);
    } catch (error) {
      await rm(markerTemp, { force: true }).catch(() => {});
      throw error;
    }
    return {
      status: "completed",
      day: lastProcessedDay ?? dueDay,
      ...(lastReportedArtifacts ?? {}),
      reported,
      missingRecorded,
      backfilled,
    };
  }

  function maybeRun() {
    if (inFlight) return inFlight;
    inFlight = run().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  return {
    schedule() {
      if (closed || scheduled || inFlight) return;
      scheduled = true;
      defer(() => {
        scheduled = false;
        if (closed) return;
        void maybeRun().catch(onError);
      });
    },
    maybeRun,
    async close() {
      closed = true;
      await inFlight;
    },
  };
}
