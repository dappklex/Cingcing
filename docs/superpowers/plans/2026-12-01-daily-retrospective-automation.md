# Daily Retrospective Automation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the existing local retrospective once per completed day from the
host tick, producing private report and deduplicated candidate artifacts.

**Architecture:** A focused job module owns clock-based due checks, single-flight
execution, private atomic writes, and a persisted completed-day marker. The
existing snapshot builder supplies redacted structured evidence. Runtime invokes
the job only after its current tick and never awaits it on the Feishu path.

**Tech Stack:** Node.js 22 ESM, `node:test`, `node:fs/promises`,
`node:sqlite`, existing Core store and daily retrospective modules.

## Global Constraints

- Base commit is exactly `2138e1f3c40561d3318f5a5aad7d3cb2abc34da5`.
- Use only synthetic tests and authorized redacted structured sources.
- Never commit a production event snapshot, raw conversation, or credential.
- Created private directories are `0700`; private files are `0600`.
- Marker advances only after report and candidates are both atomically written.
- Missing coverage renders as unknown, never zero missed or zero failure.
- Default delivery is local only; make zero Feishu calls.
- Do not connect or claim the semantic discovery prototype.
- Do not deploy.

---

### Task 1: Reusable Live Snapshot Builder

**Files:**
- Modify: `scripts/daily-retrospective.mjs`
- Test: `test/daily-retrospective.test.mjs`

**Interfaces:**
- Produces: `buildLiveSnapshot({ stateDir, environment, version, candidateVersion, casesFile, ledgerFile, now }) -> snapshot`
- Consumes: existing `buildAliases`, `readStateEvents`, `readLedgerEvents`, `assembleSnapshot`.

- [ ] **Step 1: Write the failing test**

```javascript
test("the live snapshot builder includes an unknown ledger coverage gap in the report day", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-live-snapshot-"));
  try {
    await writeFile(
      join(dir, "state.json"),
      JSON.stringify({
        settings: { timezone: TZ },
        projects: [{ id: "project-real" }],
        messages: [],
      }),
    );
    const snapshot = await buildLiveSnapshot({
      stateDir: dir,
      environment: "production",
      version: "v1",
      now: at("2026-11-29T12:00:00+08:00"),
    });
    const day = projectDay({
      date: DAY,
      timezone: TZ,
      events: snapshot.events,
    });
    assert.ok(day.buckets.some((bucket) =>
      bucket.coverage.some((gap) => /ledger absent/.test(gap.note))
    ));
    assert.equal(day.eligibility.takeoverRate, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test --test-name-pattern="live snapshot builder" test/daily-retrospective.test.mjs`

Expected: FAIL because `buildLiveSnapshot` is not exported.

- [ ] **Step 3: Write minimal implementation**

Move the source-assembly block currently inside the CLI `export` branch into an
exported async `buildLiveSnapshot`. Use the target day's `dayRange(..., tz)[0]`
for every coverage disclosure so it belongs to the report day. Keep
`provenance.capturedAt = new Date(now).toISOString()` and return the assembled
snapshot.

- [ ] **Step 4: Run tests to verify green**

Run: `node --test test/daily-retrospective.test.mjs`

Expected: all existing daily retrospective tests pass plus the new gap test.

- [ ] **Step 5: Commit**

```bash
git add scripts/daily-retrospective.mjs test/daily-retrospective.test.mjs
git commit -m "refactor: expose redacted live retrospective snapshot builder"
```

### Task 2: Private Single-Flight Daily Job

**Files:**
- Create: `src/daily-retrospective-job.mjs`
- Create: `test/daily-retrospective-job.test.mjs`
- Modify: `src/daily-retrospective.mjs`

**Interfaces:**
- Produces: `completedDayAt(now, timezone) -> "YYYY-MM-DD"`
- Produces: `createDailyRetrospectiveJob(options)` with `schedule()`,
  `maybeRun()`, and `close()`
- Produces: `buildDeduplicatedCandidates({ ledger, day }) -> { day, candidates }`
- Consumes: `buildLiveSnapshot`, `projectDay`, `buildImprovementLedger`,
  `renderDailyReport`.

- [ ] **Step 1: Write failing lifecycle tests**

```javascript
test("one completed day is generated once across ticks and restarts", async (t) => {
  const fixture = await syntheticJobFixture(t);
  const first = fixture.job();
  assert.equal((await first.maybeRun()).status, "completed");
  assert.equal((await first.maybeRun()).status, "skipped");
  const restarted = fixture.job();
  assert.equal((await restarted.maybeRun()).status, "skipped");
  assert.equal(fixture.snapshotCalls(), 1);
});

test("concurrent calls generate one artifact pair", async (t) => {
  const fixture = await syntheticJobFixture(t, { delaySnapshot: true });
  const [a, b] = await Promise.all([fixture.job().maybeRun(), fixture.job().maybeRun()]);
  assert.equal(a.status, "completed");
  assert.equal(b.status, "completed");
  assert.equal(fixture.snapshotCalls(), 1);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/daily-retrospective-job.test.mjs`

Expected: FAIL with module-not-found for `daily-retrospective-job.mjs`.

- [ ] **Step 3: Implement due calculation and single-flight**

Compute the previous local day from injected `now()`, read the persistent
marker, and return `{ status: "skipped", day }` when already complete. Keep one
in-flight promise for concurrent `maybeRun()` callers. Make `schedule()` use
injected `defer` and swallow background errors through an injected reporter.

- [ ] **Step 4: Run lifecycle tests**

Run: `node --test --test-name-pattern="completed day|concurrent" test/daily-retrospective-job.test.mjs`

Expected: PASS.

- [ ] **Step 5: Add failing privacy/atomicity tests**

```javascript
test("artifacts stay private and marker moves only after both renames", async (t) => {
  const fixture = await syntheticJobFixture(t, { blockCandidateRename: true });
  await assert.rejects(fixture.job().maybeRun(), /EISDIR|ENOTEMPTY/);
  assert.equal(await fixture.marker(), null);
  assert.equal((await stat(fixture.reportDir())).mode & 0o777, 0o700);
});

test("missing ledger coverage is rendered as unknown", async (t) => {
  const fixture = await syntheticJobFixture(t, { noLedger: true });
  const result = await fixture.job().maybeRun();
  assert.match(await readFile(result.reportPath, "utf8"), /接管覆盖：未知/);
  assert.match(await readFile(result.reportPath, "utf8"), /未向飞书发送/);
});
```

- [ ] **Step 6: Run tests to verify failure**

Run: `node --test --test-name-pattern="private|unknown" test/daily-retrospective-job.test.mjs`

Expected: FAIL because artifact commit and rendering are absent.

- [ ] **Step 7: Implement atomic private commit and deduplicated candidates**

Render the report with `automatic: true`. Build candidates by putting ledger
records into a `Map` keyed by `record.key`; keep close blockers and an explicit
`candidate` status. Write `daily-<day>.md` and `candidates-<day>.json` as `0600`
temp files, rename both, then atomically replace `run-state.json`.

- [ ] **Step 8: Run the focused suite**

Run: `node --test test/daily-retrospective-job.test.mjs test/daily-retrospective.test.mjs`

Expected: PASS with no unhandled errors.

- [ ] **Step 9: Commit**

```bash
git add src/daily-retrospective-job.mjs src/daily-retrospective.mjs test/daily-retrospective-job.test.mjs test/daily-retrospective.test.mjs
git commit -m "feat: run private daily retrospective once per completed day"
```

### Task 3: Existing Tick Integration

**Files:**
- Modify: `src/runtime.mjs`
- Modify: `src/main.mjs`
- Test: `test/runtime.test.mjs`
- Test: `test/plugin.test.mjs`

**Interfaces:**
- Consumes: job `schedule()` and `close()`
- Produces: Runtime constructor option `dailyRetrospective`

- [ ] **Step 1: Write failing runtime test**

```javascript
test("a completed business tick schedules retrospective work without awaiting it", async (t) => {
  let resolveJob;
  const job = {
    schedule() { calls += 1; return Promise.reject(new Error("must not be awaited")); },
    close() { return Promise.resolve(); },
  };
  let calls = 0;
  const f = fixture({ dailyRetrospective: job });
  await f.runtime.tick();
  assert.equal(calls, 1);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test --test-name-pattern="schedules retrospective" test/runtime.test.mjs`

Expected: FAIL because the option is ignored.

- [ ] **Step 3: Wire the tick and close path**

Add the option to the Runtime constructor. Call `this.dailyRetrospective?.schedule()`
only after `await this.flushNow()` in `tick()`. Do not await it. Await
`dailyRetrospective?.close()` during runtime close.

- [ ] **Step 4: Enable the default plugin entry**

Update default `activate()` to pass `dailyRetrospective: true`; construct the job
in `composePlugin` only for that explicit option and pass it to Runtime.

- [ ] **Step 5: Run tick and adjacent tests**

Run: `node --test test/runtime.test.mjs test/plugin.test.mjs`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/runtime.mjs src/main.mjs test/runtime.test.mjs test/plugin.test.mjs
git commit -m "feat: schedule daily retrospective from existing host tick"
```

### Task 4: Documentation and Final Verification

**Files:**
- Modify: `docs/observability/README.md`
- Test: `test/daily-retrospective-job.test.mjs`

**Interfaces:**
- Documents: default local paths, no Feishu delivery, marker semantics,
  deduplicated candidate shape, and explicit semantic-discovery exclusion.

- [ ] **Step 1: Update the observability documentation**

Replace the future-wiring section with the implemented behavior: existing tick,
previous completed local day, private sibling directory, atomic artifact pair,
persistent marker, nonblocking execution, and local-only delivery. State that
semantic discovery is not implemented and its branch is not imported.

- [ ] **Step 2: Run focused and adjacent verification**

Run: `node --test test/daily-retrospective.test.mjs test/daily-retrospective-job.test.mjs test/runtime.test.mjs test/plugin.test.mjs`

Expected: PASS.

- [ ] **Step 3: Inspect the final diff and private-data boundary**

Run: `git diff --check 2138e1f` and `git diff --name-only 2138e1f`

Expected: no whitespace errors; no production snapshot or conversation file.

- [ ] **Step 4: Commit**

```bash
git add docs/observability/README.md
git commit -m "docs: describe automatic private daily retrospectives"
```
