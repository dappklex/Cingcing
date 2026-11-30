# Daily Retrospective Automation Design

## Context

The clean baseline `2138e1f` already contains the pure daily projection, the
improvement ledger, the redaction fence, and read-only adapters for `state.json`
and `managed-claude.sqlite`. It deliberately has no scheduler. The semantic
discovery prototype is on a separate branch and is out of scope.

This increment makes the existing local retrospective run automatically once
per completed natural day without adding a scheduler or an outbound channel.

## Goals

- Reuse the host's existing periodic check tick for the due check.
- Persist the last completed day outside the repository.
- Produce a private Markdown report and a deduplicated candidate JSON from
  already-authorized structured evidence.
- Keep missing coverage explicit as unknown.
- Make repeated ticks, concurrent calls, partial write failure, and restarts
  idempotent.
- Keep report generation off the Feishu send path and make no Feishu request.

## Non-goals

- No model request, semantic discovery, raw conversation, credential, or
  production per-event snapshot in Git.
- No new timer, polling loop, deployment, or user command requirement.
- No claim that a candidate is a verified or production-fixed improvement.

## Architecture

`src/daily-retrospective-job.mjs` owns due-day calculation, private artifact
commit, the persistent marker, and in-process serialization. It reuses
`buildLiveSnapshot` from `scripts/daily-retrospective.mjs`, which in turn reuses
the existing source adapters and pure projection.

The runtime receives an optional job through constructor injection. After the
existing tick has finished its business work and outbound flush, it calls the
job's non-throwing `schedule()` method. `schedule()` defers one background run;
the daily projection never blocks that tick.

The default plugin `activate()` enables the job. Direct `activatePlugin()` tests
remain opt-in through `dailyRetrospective: true`, avoiding hidden filesystem
work in the existing suite.

## Data Flow

1. Compute the previous completed calendar day in the configured timezone.
2. Read `daily-retrospective/run-state.json`; skip when its completed day is at
   or beyond the due day.
3. Read `state.json` read-only and the managed-claude ledger when present.
4. Project authorized rows into the existing redacted event contract.
5. Render the daily report and deduplicate open improvement candidates by
   root-cause key.
6. Write each artifact through a `0600` temp file and atomic rename in a
   `0700` directory.
7. Advance `run-state.json` only after both artifacts have been renamed.

No report is attempted when `state.json` is absent. A missing ledger or
unwired denominator produces a coverage gap whose note is rendered as unknown,
never as zero missed or zero failure.

## Idempotency

- The in-process single-flight promise prevents duplicate concurrent runs.
- The persistent completed-day marker prevents a restart from generating the
  same day again.
- A crash or partial artifact failure leaves the marker unchanged; the next
  run rewrites the same day and paths deterministically.
- Candidate rows use `Map` keyed by the ledger's deterministic root-cause key.

## Privacy and Delivery

Artifacts live under the private sibling directory
`cingcing-retrospective/` by default. Created directories are `0700`; files are
`0600`. The report records that delivery is local-only and that no Feishu send
occurred. Existing redaction and unknown-coverage rules remain authoritative.

## Verification

Synthetic temporary state and ledger fixtures with an injected clock cover:
completed-day selection across midnight and restart, duplicate ticks,
concurrency, artifact permissions, partial write failure, cross-day progress,
unknown coverage, candidate root-cause deduplication, and nonblocking tick
invocation. No production event or real conversation is read.
