# docs/observability — daily retrospective artifacts

## Data policy (read before adding anything here)

The repo has been public before. **Per-event production snapshots never live
in this repository.** Only two kinds of artifacts are committed:

1. `synthetic-fixture.json` + `example-daily.md` — a fully synthetic, checked,
   shareable pair: the fixture drives the report; the report is byte-reproducible
   from it (`cmp` verified twice per change).
2. `daily-2026-11-29.md` — an aggregate-only report derived from real production
   data (pseudonym projects, hashed dedup keys, counts only, zero raw ids),
   reviewed line-by-line as shareable.

Real per-event snapshots live OUTSIDE the repo:

```
~/.local/share/cingcing-retrospective/evidence-2026-11-29.json
```

(the production export produced by `scripts/daily-retrospective.mjs export`).
Disclosed history note: the first-slice commit `c6cd077` on the unpushed local
branch `shuli/daily-retrospective` is the ONLY commit that ever carried the
per-event snapshot; it was untracked again in the follow-up commit. History is
NOT rewritten (standing instruction), so before any merge/push of this branch,
the coordinator should squash or otherwise exclude `c6cd077`'s snapshot blob.

## Reproduction

```sh
# shareable, synthetic (committed)
node scripts/daily-retrospective.mjs report \
  --snapshot docs/observability/synthetic-fixture.json \
  --date 2026-11-29 --out /tmp/example.md
cmp /tmp/example.md docs/observability/example-daily.md

# real aggregates (snapshot outside the repo)
node scripts/daily-retrospective.mjs report \
  --snapshot ~/.local/share/cingcing-retrospective/evidence-2026-11-29.json \
  --date 2026-11-29 --out /tmp/real.md
cmp /tmp/real.md docs/observability/daily-2026-11-29.md
```

Calibers (认领 vs 资格, refusal ≠ misroute, unknown ≠ zero) are pinned by
`test/daily-retrospective.test.mjs`; run `node --test test/daily-retrospective.test.mjs`.

## Automatic local daily entry

The default plugin activation now schedules the retrospective after the
existing host business tick. It adds no timer or polling loop: the job performs
a lightweight due check, and only the first completed local day not present in
its private marker is generated. If evidence sources are absent, generation
fails or is skipped; no report is fabricated.

For the default state directory `~/.local/share/cingcing`, private artifacts
land under the sibling directory:

```
~/.local/share/cingcing-retrospective/
  daily-YYYY-MM-DD.md
  candidates-YYYY-MM-DD.json
  run-state.json
```

Created directories are `0700`; files are `0600`. Report and candidates are
each written through a private temporary file and atomic rename. `run-state.json`
advances only after both artifacts are present. Repeated ticks, concurrent
calls, partial write failure, and a restart on the same day are therefore
idempotent. Candidate records are deduplicated by deterministic root-cause key;
they remain candidates and are not evidence of a verified fix.

The report is local-only by default. The automatic path makes no Feishu
request and requires no user command. Missing evidence coverage remains
explicitly unknown rather than zero missed or zero failed. Per-event evidence
and raw conversation text remain outside Git.

The semantic discovery prototype is **not implemented or imported here**. This
automatic report consumes only the existing structured evidence adapters and
the deterministic improvement ledger.

## Manual wiring points

- **Automatic daily entry** — `createDailyRetrospectiveJob`
  (`src/daily-retrospective-job.mjs`) consumes `buildLiveSnapshot`
  (`scripts/daily-retrospective.mjs`) and the existing pure projection. It is
  invoked from `Runtime.tick()` after business work and is deliberately not
  awaited by that tick.
- **Proactive-management line (主动管理线) delivery** — the existing report
  delivery ledger (`state.deliveries` rows with `report-*` statuses: accepted /
  turn_started / ack / blocked / uncertain) is the anchor surface; the CLI's
  `REPORT_DELIVERY_KINDS` already projects it into evidence. Automatic local
  reports currently do not enter that delivery machine; adding outbound
  delivery would be a separate reviewed change.
- **Improvement ledger input** — `docs/observability/improvement-cases.json`
  (keys, retests, recurrences, coverage gaps) is the maintenance seam, consumed
  by `report --cases`.
- **Eligibility (应接手) expansion** — NO credible pre-claim eligibility record
  is wired today: the managed fence table (`claude_fenced_sources`) is a
  REFUSAL record (the source was refused or should not be served), so it is
  projected only as disposition events (dispatch-refused / unserved / fenced)
  and never as eligible-then-missed; takeover coverage stays unknown until a
  structured inbound-dispatch log or ordinary-route inbound registration
  exists, slotting in as additional `eligible-source` /
  `eligibility-unobserved` emitters in `scripts/daily-retrospective.mjs` —
  no module change needed.
