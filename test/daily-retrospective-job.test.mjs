import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  completedDayAt,
  createDailyRetrospectiveJob,
} from "../src/daily-retrospective-job.mjs";

const TZ = "Asia/Shanghai";
const at = (iso) => Date.parse(iso);

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "cingcing-daily-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, "state");
  const reportDirectory = join(root, "retrospective");
  await mkdir(stateDirectory, { mode: 0o700 });
  await writeFile(
    join(stateDirectory, "state.json"),
    JSON.stringify({
      version: 1,
      settings: { timezone: TZ },
      projects: [{ id: "project-real" }],
      messages: [
        {
          id: "m1",
          projectId: "project-real",
          direction: "outbound",
          kind: "message",
          status: "sent",
          createdAt: at("2026-11-29T10:00:00+08:00"),
          attemptedAt: at("2026-11-29T10:00:01+08:00"),
          sentAt: at("2026-11-29T10:00:02+08:00"),
          externalId: "om-synthetic",
          text: "synthetic body must never leave",
        },
      ],
      decisions: [],
      deliveries: [],
      events: [],
      workerWatches: [],
    }),
  );
  const clock = { now: at("2026-11-30T01:00:00+08:00") };
  const builder = overrides.buildSnapshot;
  let snapshotCalls = 0;
  const job = (jobOptions = {}) =>
    createDailyRetrospectiveJob({
      stateDirectory,
      reportDirectory,
      timezone: TZ,
      environment: "production",
      version: "v1",
      now: () => clock.now,
      defer: overrides.defer,
      onError: overrides.onError,
      buildSnapshot: builder
        ? async (...args) => {
            snapshotCalls += 1;
            return builder(...args);
          }
        : undefined,
      ...jobOptions,
    });
  return {
    root,
    stateDirectory,
    reportDirectory,
    clock,
    job,
    snapshotCalls: () => snapshotCalls,
  };
}

test("completedDayAt returns the previous natural day in the configured timezone", () => {
  assert.equal(
    completedDayAt(at("2026-11-30T07:59:59.999+08:00"), TZ),
    "2026-11-29",
  );
  assert.equal(
    completedDayAt(at("2026-11-30T08:00:00+08:00"), TZ),
    "2026-11-29",
  );
  assert.equal(
    completedDayAt(at("2026-11-30T00:00:00+08:00"), TZ),
    "2026-11-29",
  );
});

test("one completed day is generated once across ticks and restarts", async (t) => {
  const f = await fixture(t);
  const first = f.job();
  assert.equal((await first.maybeRun()).status, "completed");
  assert.equal((await first.maybeRun()).status, "skipped");
  const restarted = f.job();
  assert.equal((await restarted.maybeRun()).status, "skipped");
  const marker = JSON.parse(
    await readFile(join(f.reportDirectory, "run-state.json"), "utf8"),
  );
  assert.equal(marker.lastCompletedDay, "2026-11-29");
});

test("concurrent calls share one generation", async (t) => {
  const f = await fixture(t);
  const job = f.job();
  const [a, b] = await Promise.all([job.maybeRun(), job.maybeRun()]);
  assert.equal(a.status, "completed");
  assert.equal(b.status, "completed");
  assert.equal(a.reportPath, b.reportPath);
});

test("artifacts are private and a partial artifact failure does not move the marker", async (t) => {
  const f = await fixture(t);
  await mkdir(f.reportDirectory, { recursive: true, mode: 0o700 });
  const candidatePath = join(
    f.reportDirectory,
    "candidates-2026-11-29.json",
  );
  await mkdir(candidatePath);
  await assert.rejects(f.job().maybeRun(), /EISDIR|ENOTEMPTY|EPERM/);
  await assert.rejects(
    readFile(join(f.reportDirectory, "run-state.json"), "utf8"),
    /ENOENT/,
  );
  assert.equal((await stat(f.reportDirectory)).mode & 0o777, 0o700);
  const report = join(f.reportDirectory, "daily-2026-11-29.md");
  assert.equal((await stat(report)).mode & 0o777, 0o600);
  await rm(candidatePath, { recursive: true, force: true });
  assert.equal((await f.job().maybeRun()).status, "completed");
  assert.equal((await stat(candidatePath)).mode & 0o777, 0o600);
});

test("missing ledger coverage is unknown and the report promises no Feishu send", async (t) => {
  const f = await fixture(t);
  const result = await f.job().maybeRun();
  const report = await readFile(result.reportPath, "utf8");
  assert.match(report, /接管覆盖：未知/);
  assert.match(report, /未向飞书发送/);
  assert.ok(!report.includes("synthetic body must never leave"));
  assert.ok(!report.includes("om-synthetic"));
});

test("an absent ledger is disclosed in the automatic due-day report itself", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cingcing-daily-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, "state");
  const reportDirectory = join(root, "retro");
  await mkdir(stateDirectory, { mode: 0o700 });
  await writeFile(
    join(stateDirectory, "state.json"),
    JSON.stringify({
      version: 1,
      settings: { timezone: TZ },
      projects: [{ id: "project-real" }],
      messages: [
        {
          id: "m1",
          projectId: "project-real",
          direction: "outbound",
          kind: "message",
          status: "sent",
          createdAt: at("2026-11-29T10:00:00+08:00"),
          attemptedAt: at("2026-11-29T10:00:01+08:00"),
          sentAt: at("2026-11-29T10:00:02+08:00"),
          externalId: "om-synthetic",
          text: "synthetic body must never leave",
        },
      ],
      decisions: [],
      deliveries: [],
      events: [],
      workerWatches: [],
    }),
  );
  const result = await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-11-30T01:00:00+08:00"),
  }).maybeRun();
  const report = await readFile(result.reportPath, "utf8");
  assert.match(report, /managed-claude ledger absent at the expected site path/);
  assert.match(report, /## 未覆盖（只披露，不计失败）/);
  assert.match(report, /普通路由入站无 claim 行/);
  assert.match(report, /派工链无结构化派工登记/);
});

test("an unreadable ledger is disclosed in the automatic due-day report itself", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cingcing-daily-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, "state");
  const reportDirectory = join(root, "retro");
  await mkdir(stateDirectory, { mode: 0o700 });
  // Evidence must cover the due day for the day to be reportable at all; the
  // R1 ruling records evidence-free days as missing instead of zero reports.
  await writeFile(
    join(stateDirectory, "state.json"),
    JSON.stringify({
      version: 1,
      settings: { timezone: TZ },
      projects: [{ id: "project-real" }],
      messages: [
        {
          id: "m1",
          projectId: "project-real",
          direction: "outbound",
          kind: "message",
          status: "sent",
          createdAt: at("2026-11-29T10:00:00+08:00"),
          attemptedAt: at("2026-11-29T10:00:01+08:00"),
          sentAt: at("2026-11-29T10:00:02+08:00"),
          externalId: "om-synthetic",
          text: "synthetic body must never leave",
        },
      ],
      decisions: [],
      deliveries: [],
      events: [],
      workerWatches: [],
    }),
  );
  await writeFile(join(stateDirectory, "managed-claude.sqlite"), "not sqlite");
  const result = await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-11-30T01:00:00+08:00"),
  }).maybeRun();
  const report = await readFile(result.reportPath, "utf8");
  assert.match(report, /managed-claude ledger unreadable/);
});

test("crossing a local midnight produces the next completed day once", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.job().maybeRun()).day, "2026-11-29");
  f.clock.now = at("2026-12-01T01:00:00+08:00");
  assert.equal((await f.job().maybeRun()).day, "2026-11-30");
  assert.equal((await f.job().maybeRun()).status, "skipped");
});

test("candidate rows are deduplicated by deterministic root-cause key", async (t) => {
  const f = await fixture(t);
  const casesFile = join(f.root, "cases.json");
  const discoveredAt = at("2026-11-29T12:00:00+08:00");
  await writeFile(
    casesFile,
    JSON.stringify({
      improvements: [
        {
          key: "notice/example",
          title: "synthetic duplicate one",
          discoveredAt,
          discovery: "red-test",
        },
        {
          key: "notice/example",
          title: "synthetic duplicate two",
          discoveredAt: discoveredAt + 1,
          discovery: "red-test",
        },
      ],
      retests: [],
      recurrences: [],
      coverageGaps: [],
    }),
  );
  const result = await f.job({ casesFile }).maybeRun();
  const candidates = JSON.parse(await readFile(result.candidatesPath, "utf8"));
  assert.equal(candidates.candidates.length, 1);
  assert.equal(candidates.candidates[0].key, "notice/example");
});

test("schedule defers work and does not throw background failures into the tick", async () => {
  const failures = [];
  let deferred;
  let runs = 0;
  const job = createDailyRetrospectiveJob({
    stateDirectory: "/synthetic/state",
    reportDirectory: "/synthetic/report",
    timezone: TZ,
    now: () => at("2026-11-30T01:00:00+08:00"),
    defer: (callback) => {
      deferred = callback;
    },
    onError: (error) => failures.push(error.message),
    buildSnapshot: async () => {
      runs += 1;
      throw new Error("synthetic snapshot failure");
    },
  });
  assert.equal(job.schedule(), undefined);
  assert.equal(runs, 0);
  deferred();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runs, 1);
  assert.deepEqual(failures, ["synthetic snapshot failure"]);
});

// ---------------------------------------------------------------- R1 ruling
// 确有证据的漏日可有界逐日补算；无法还原历史的漏日记录缺失与原因（不伪造）；
// 可信历史快照到位后幂等补报；marker 绝不静默跨过任何一天。

function r1FixtureEvents(stateDirectory, earliestIso) {
  return writeFile(
    join(stateDirectory, "state.json"),
    JSON.stringify({
      version: 1,
      settings: { timezone: TZ },
      projects: [{ id: "project-real" }],
      messages: [
        {
          id: "m1",
          projectId: "project-real",
          direction: "outbound",
          kind: "message",
          status: "sent",
          createdAt: at(earliestIso),
          attemptedAt: at(earliestIso),
          sentAt: at(earliestIso),
          externalId: "om-r1",
          text: "synthetic body must never leave",
        },
      ],
      decisions: [],
      deliveries: [],
      events: [],
      workerWatches: [],
    }),
  );
}

async function r1EmptyState(stateDirectory) {
  return writeFile(
    join(stateDirectory, "state.json"),
    JSON.stringify({
      version: 1,
      settings: { timezone: TZ },
      projects: [{ id: "project-real" }],
      messages: [],
      decisions: [],
      deliveries: [],
      events: [],
      workerWatches: [],
    }),
  );
}

async function writeMarker(reportDirectory, marker) {
  await mkdir(reportDirectory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(reportDirectory, "run-state.json"),
    `${JSON.stringify(marker, null, 2)}\n`,
  );
}

async function readMarkerFile(reportDirectory) {
  return JSON.parse(
    await readFile(join(reportDirectory, "run-state.json"), "utf8"),
  );
}

test("R1: a multi-day outage backfills every covered day once and never silently crosses a day", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cingcing-daily-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, "state");
  const reportDirectory = join(root, "retro");
  await mkdir(stateDirectory, { mode: 0o700 });
  await r1FixtureEvents(stateDirectory, "2026-11-29T10:00:00+08:00");
  const first = await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-11-30T01:00:00+08:00"),
  }).maybeRun();
  assert.equal(first.status, "completed");
  const second = await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
  }).maybeRun();
  // Both covered days exist, each exactly once.
  await readFile(join(reportDirectory, "daily-2026-11-30.md"), "utf8");
  await readFile(join(reportDirectory, "daily-2026-12-01.md"), "utf8");
  const files = (await readdir(reportDirectory)).sort();
  assert.equal(files.filter((n) => n.startsWith("daily-")).length, 3);
  assert.equal(files.filter((n) => n.startsWith("candidates-")).length, 3);
  const marker = await readMarkerFile(reportDirectory);
  assert.equal(marker.lastCompletedDay, "2026-12-01");
  assert.deepEqual(marker.missing, []);
  // The 11-30 report is a real due-day report for that day, not a copy.
  const backfill = await readFile(
    join(reportDirectory, "daily-2026-11-30.md"),
    "utf8",
  );
  assert.match(backfill, /# 日复盘 · 2026-11-30/);
  assert.match(backfill, /未向飞书发送/);
  // Idempotent: a later run on the same clock adds nothing.
  const third = await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
  }).maybeRun();
  assert.equal(third.status, "skipped");
});

test("R1: a day before the earliest evidence is recorded missing with a reason, never fabricated", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cingcing-daily-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, "state");
  const reportDirectory = join(root, "retro");
  await mkdir(stateDirectory, { mode: 0o700 });
  await r1FixtureEvents(stateDirectory, "2026-11-30T10:00:00+08:00");
  await writeMarker(reportDirectory, {
    version: 2,
    lastCompletedDay: "2026-11-28",
    missing: [],
    completedAt: 1,
  });
  const result = await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
  }).maybeRun();
  // 11-29 cannot be reconstructed: recorded, not fabricated.
  await assert.rejects(
    readFile(join(reportDirectory, "daily-2026-11-29.md"), "utf8"),
    /ENOENT/,
  );
  const marker = await readMarkerFile(reportDirectory);
  assert.equal(marker.lastCompletedDay, "2026-12-01");
  assert.equal(marker.missing.length, 1);
  assert.equal(marker.missing[0].day, "2026-11-29");
  assert.equal(marker.missing[0].reason, "no evidence covers this day");
  assert.equal(typeof marker.missing[0].recordedAt, "number");
  // The reconstructable days are still real reports.
  await readFile(join(reportDirectory, "daily-2026-11-30.md"), "utf8");
  await readFile(join(reportDirectory, "daily-2026-12-01.md"), "utf8");
});

test("R1: a trusted historical snapshot fills a recorded gap idempotently", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cingcing-daily-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, "state");
  const reportDirectory = join(root, "retro");
  await mkdir(stateDirectory, { mode: 0o700 });
  await r1FixtureEvents(stateDirectory, "2026-11-30T10:00:00+08:00");
  await writeMarker(reportDirectory, {
    version: 2,
    lastCompletedDay: "2026-11-28",
    missing: [],
    completedAt: 1,
  });
  await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
  }).maybeRun();
  const trusted = {
    timezone: TZ,
    capturedAt: "2026-11-30T00:00:00.000Z",
    sources: [{ path: "trusted-export.json", environment: "production", version: "v1" }],
    declared: {},
    improvements: [],
    retests: [],
    recurrences: [],
    coverageGaps: [],
    events: [
      {
        chain: "B",
        type: "send-attempt",
        project: "project-1",
        environment: "production",
        version: "trusted",
        at: at("2026-11-29T10:00:00+08:00"),
        tier: "T2",
        dedupKey: "trusted:s1",
      },
    ],
  };
  const trustedFile = join(root, "trusted-2026-11-29.json");
  await writeFile(trustedFile, `${JSON.stringify(trusted, null, 2)}\n`);
  const filled = await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
    trustedSnapshotFiles: [trustedFile],
  }).maybeRun();
  assert.deepEqual(filled.backfilled, ["2026-11-29"]);
  const report = await readFile(
    join(reportDirectory, "daily-2026-11-29.md"),
    "utf8",
  );
  assert.match(report, /# 日复盘 · 2026-11-29/);
  assert.match(report, /未向飞书发送/);
  const marker = await readMarkerFile(reportDirectory);
  assert.deepEqual(marker.missing, []);
  assert.equal(marker.lastCompletedDay, "2026-12-01");
  // Idempotent: rerunning adds nothing and keeps the artifact.
  const again = await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
    trustedSnapshotFiles: [trustedFile],
  }).maybeRun();
  assert.equal(again.status, "skipped");
  const report2 = await readFile(
    join(reportDirectory, "daily-2026-11-29.md"),
    "utf8",
  );
  assert.equal(report2, report);
});

test("R1: a trusted snapshot that does not cover the day leaves the gap recorded", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cingcing-daily-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, "state");
  const reportDirectory = join(root, "retro");
  await mkdir(stateDirectory, { mode: 0o700 });
  await r1FixtureEvents(stateDirectory, "2026-11-30T10:00:00+08:00");
  await writeMarker(reportDirectory, {
    version: 2,
    lastCompletedDay: "2026-11-28",
    missing: [],
    completedAt: 1,
  });
  await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
  }).maybeRun();
  const trusted = {
    timezone: TZ,
    capturedAt: "2026-12-02T00:00:00.000Z",
    sources: [],
    declared: {},
    events: [
      {
        chain: "B",
        type: "send-attempt",
        project: "project-1",
        environment: "production",
        version: "trusted",
        at: at("2026-12-01T10:00:00+08:00"),
        tier: "T2",
        dedupKey: "trusted:late",
      },
    ],
  };
  const trustedFile = join(root, "trusted-unrelated.json");
  await writeFile(trustedFile, `${JSON.stringify(trusted, null, 2)}\n`);
  const result = await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
    trustedSnapshotFiles: [trustedFile],
  }).maybeRun();
  await assert.rejects(
    readFile(join(reportDirectory, "daily-2026-11-29.md"), "utf8"),
    /ENOENT/,
  );
  const marker = await readMarkerFile(reportDirectory);
  assert.equal(marker.missing.length, 1);
  assert.equal(marker.missing[0].day, "2026-11-29");
});

test("R1: the per-run backfill window is bounded and converges without silently crossing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cingcing-daily-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, "state");
  const reportDirectory = join(root, "retro");
  await mkdir(stateDirectory, { mode: 0o700 });
  await r1FixtureEvents(stateDirectory, "2026-11-20T10:00:00+08:00");
  await writeMarker(reportDirectory, {
    version: 2,
    lastCompletedDay: "2026-11-20",
    missing: [],
    completedAt: 1,
  });
  const jobOptions = {
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
  };
  const first = await createDailyRetrospectiveJob(jobOptions).maybeRun();
  // Window capped: 11-21..11-27 exactly, marker advances only to the last day.
  const files1 = (await readdir(reportDirectory)).filter((n) =>
    n.startsWith("daily-"),
  );
  assert.equal(files1.length, 7);
  assert.equal(first.day, "2026-11-27");
  let marker = await readMarkerFile(reportDirectory);
  assert.equal(marker.lastCompletedDay, "2026-11-27");
  assert.deepEqual(marker.missing, []);
  await createDailyRetrospectiveJob(jobOptions).maybeRun();
  const files2 = (await readdir(reportDirectory)).filter((n) =>
    n.startsWith("daily-"),
  );
  assert.equal(files2.length, 11); // + 11-28..12-01
  marker = await readMarkerFile(reportDirectory);
  assert.equal(marker.lastCompletedDay, "2026-12-01");
  // Converged: nothing left, nothing skipped.
  const third = await createDailyRetrospectiveJob(jobOptions).maybeRun();
  assert.equal(third.status, "skipped");
});

test("R1: a version-1 marker is upgraded without loss", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cingcing-daily-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, "state");
  const reportDirectory = join(root, "retro");
  await mkdir(stateDirectory, { mode: 0o700 });
  await r1FixtureEvents(stateDirectory, "2026-11-29T10:00:00+08:00");
  await writeMarker(reportDirectory, {
    version: 1,
    lastCompletedDay: "2026-11-29",
    report: "daily-2026-11-29.md",
    candidates: "candidates-2026-11-29.json",
    completedAt: 1,
  });
  await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
  }).maybeRun();
  const marker = await readMarkerFile(reportDirectory);
  assert.equal(marker.version, 2);
  assert.equal(marker.lastCompletedDay, "2026-12-01");
  assert.deepEqual(marker.missing, []);
  await readFile(join(reportDirectory, "daily-2026-11-30.md"), "utf8");
  await readFile(join(reportDirectory, "daily-2026-12-01.md"), "utf8");
});

test("R1: an empty evidence state records every outage day as missing instead of zero reports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cingcing-daily-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, "state");
  const reportDirectory = join(root, "retro");
  await mkdir(stateDirectory, { mode: 0o700 });
  await r1EmptyState(stateDirectory);
  await writeMarker(reportDirectory, {
    version: 2,
    lastCompletedDay: "2026-11-28",
    missing: [],
    completedAt: 1,
  });
  const result = await createDailyRetrospectiveJob({
    stateDirectory,
    reportDirectory,
    timezone: TZ,
    environment: "production",
    version: "v1",
    now: () => at("2026-12-02T01:00:00+08:00"),
  }).maybeRun();
  const marker = await readMarkerFile(reportDirectory);
  assert.deepEqual(
    marker.missing.map((m) => m.day),
    ["2026-11-29", "2026-11-30", "2026-12-01"],
  );
  assert.equal(marker.lastCompletedDay, "2026-12-01");
  const files = (await readdir(reportDirectory)).filter((n) =>
    n.startsWith("daily-"),
  );
  assert.deepEqual(files, []);
  assert.deepEqual(result.missingRecorded, [
    "2026-11-29",
    "2026-11-30",
    "2026-12-01",
  ]);
});
