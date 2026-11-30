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

## Future wiring points (deliberately NOT wired — no timers, no pollers)

- **Automatic daily entry** — the seams are pure and importable today:
  `assembleSnapshot` + `renderDailyReport` (`src/daily-retrospective.mjs`) and
  the read-only CLI `scripts/daily-retrospective.mjs export|report`. The future
  host hook is ONE call site in the host's existing daily settlement tick
  (post-settlement, read-only): run `export` → write the snapshot under
  `~/.local/share/cingcing-retrospective/` (never the repo) → run `report` and
  hand the text to delivery. No new scheduler; the schedule statement in every
  rendered report stays truthful until that call site exists.
- **Proactive-management line (主动管理线) delivery** — the existing report
  delivery ledger (`state.deliveries` rows with `report-*` statuses: accepted /
  turn_started / ack / blocked / uncertain) is the anchor surface; the CLI's
  `REPORT_DELIVERY_KINDS` already projects it into evidence. The daily report,
  once wired, enters and leaves through that same status machine — no new
  outbound path.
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
