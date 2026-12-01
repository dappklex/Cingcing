import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
  await writeFile(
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
