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

const MARKER_VERSION = 1;
const CANDIDATE_VERSION = 1;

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

async function readMarker(file) {
  try {
    const marker = JSON.parse(await readFile(file, "utf8"));
    if (
      marker?.version !== MARKER_VERSION ||
      !/^\d{4}-\d{2}-\d{2}$/.test(marker.lastCompletedDay ?? "")
    )
      throw new TypeError("Invalid daily retrospective marker");
    return marker;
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

export function createDailyRetrospectiveJob({
  stateDirectory,
  reportDirectory = join(dirname(stateDirectory), "cingcing-retrospective"),
  timezone = "UTC",
  environment = "local",
  version = "unknown",
  candidateVersion = null,
  casesFile = null,
  ledgerFile = null,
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

  async function run() {
    if (closed) return { status: "closed" };
    const dueDay = completedDayAt(
      now(),
      typeof timezone === "function" ? timezone() : timezone,
    );
    const marker = await readMarker(markerPath);
    if (marker && marker.lastCompletedDay >= dueDay)
      return { status: "skipped", day: dueDay };

    const snapshot = await buildSnapshot({
      stateDir: stateDirectory,
      environment,
      version,
      candidateVersion,
      casesFile,
      ledgerFile,
      gapDay: dueDay,
      now: now(),
    });
    const day = projectDay({
      date: dueDay,
      timezone: snapshot.timezone,
      events: snapshot.events,
    });
    const [, end] = dayRange(dueDay, snapshot.timezone);
    const ledger = buildImprovementLedger({
      anomalies: snapshot.improvements ?? [],
      retests: snapshot.retests ?? [],
      recurrences: snapshot.recurrences ?? [],
      coverageGaps: snapshot.coverageGaps ?? [],
      asOf: end,
      windowDays: 7,
    });
    const report = renderDailyReport({
      day,
      ledger,
      provenance: snapshot,
      automatic: true,
    });
    const candidates = buildDeduplicatedCandidates({ ledger, day });

    await mkdir(reportDirectory, { recursive: true, mode: 0o700 });
    await chmod(reportDirectory, 0o700);
    const reportName = `daily-${dueDay}.md`;
    const candidatesName = `candidates-${dueDay}.json`;
    const reportPath = await privateAtomicWrite(
      reportDirectory,
      reportName,
      report,
    );
    const candidatesPath = await privateAtomicWrite(
      reportDirectory,
      candidatesName,
      `${JSON.stringify(candidates, null, 2)}\n`,
    );
    const nextMarker = {
      version: MARKER_VERSION,
      lastCompletedDay: dueDay,
      report: reportName,
      candidates: candidatesName,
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
      day: dueDay,
      reportPath,
      candidatesPath,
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
