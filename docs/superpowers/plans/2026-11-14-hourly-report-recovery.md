# Project-scoped hourly report recovery

User explicitly requested hourly progress for the bound Shaodiseng project. A stale uncertain followup suppressed new wakeups, while a global daily progress budget of10 consumed by other projects blocked new outbound reports. Old followup was operator-acknowledged without replay; a new scheduled wakeup actually arrived at10:58 on2026-11-14.

Implement an explicit optional `progressDailyBudget` project override (integer1..96; null removes it) via the bound policy action. Count that project's normal progress against its own allowance; keep global-budget projects on the existing shared allowance, excluding separately budgeted projects. Preserve quiet hours, DND, snooze, inactive status, reply/decision behavior and ordinary urgency. Do not silently raise the global budget.

Add `cancel-unsent` for exact project-owned message IDs: only queued outbound progress with no attemptedAt; reject the entire atomic change if any ID is foreign, attempted, non-progress or not queued. This permits retiring four stale never-attempted reports without replaying uncertain deliveries or erasing history.

Use TDD for policy validation/persistence, independent project quotas, budget exhaustion, quiet/DND/snooze, and atomic cancellation. Independent review before deploying the existing approved plugin; preserve the user's dirty development-backlog.md. No new capabilities, new bot, or project rebinding. Verify a new message's actual sent receipt and keep hourly scheduling separate from checks/reminders.

- [x] Add failing tests, implement minimal validated project quota and cancellation, run relevant suites.
- [x] Review, build and deploy existing plugin; cancel exact stale unsent reports before enabling quota.
- [x] Confirm actual sent receipt. Initial reconnects failed, but the user later switched to a Hong Kong network node; the queued notice and a fresh report both obtained actual sent receipts, as recorded below.

## Verification and live state

- Full1302 tests and manifest/syntax checks passed before the last narrow profile-transition fix; all8 focused quota/cancellation/timing tests and independent review passed afterward. No Critical/Important findings remain.
- Explicit `nextReportAt` deadlines wake independently of check deadlines. Actual successful sends re-anchor them; effective report-interval changes reschedule existing deadlines while legacy projects keep implicit scheduling. This avoids a send-delay mismatch skipping an hourly report.
- Existing approved local.cingcing deployment reloaded without new capabilities. Five exact never-attempted queued reports were cancelled (four old reports plus the now-stale draft补报), retaining audit records. Uncertain/sent materials were not replayed.
- Only project18a97764-1ab7-4c5d-8a0c-2ce47344570e configured with progressDailyBudget24. Global budget stays10; checks60min/reports60min/reminders1440min; quiet22–08 remains unchanged.
- Fresh report a1e6b6c5-7cfc-4a31-9f67-0a1007015818 queued after configuration. Do not interpret that as a send receipt. A same-project reconnect attempt returned `Feishu identity failed (TIMEOUT)`; no credentials, TLS rules, proxy or network settings were changed.
- Real followup arrivals at10:58 and11:58 prove restored native wakeups. They do not prove Feishu report delivery; network reconnection and the final receipt remain a separate gate.

## Final handoff of this recovery turn

Two real same-project reconnect attempts returned identity TIMEOUT. Later IPv4/IPv6 HTTPS probes reached open.feishu.cn with404, so transport is intermittent and those probes do not establish authenticated API readiness. Draft a1e6b6c5 was still never attempted and its13:35 forecast had expired; it was cancelled rather than eventually sending stale information. Six unsent drafts total are now retired. The single consolidated blocked notice3472278e-359f-460a-a26c-ef91360e5398 is queued, not sent. A native recovery check is scheduled2026-11-14 14:23:17 Asia/Shanghai. Reconnect only this project, then inspect this existing message before any new send; never retry uncertain materials or call queued delivery successful.

The shared Cingcing index changed concurrently: commit a51c4b9 also included already-staged Feishu ingress recovery changes and overlapping runtime edits from another workstream. Those edits were retained; do not attribute their scope or validation to the hourly-budget change, and do not rewrite shared history to split them without coordinating with that workstream.

## Confirmed recovery after user network change

User reported a switch to a Hong Kong node. Read-only history at18:22 confirms notice3472278e sent18:20 with externalIdom_x100b60b7111a80a4c1c77d1de38ca5b, and the network question also sent. That now-stale decisionad1df845 was cancelled through the bound CLI. A fresh status reportc362d6db sent18:23:32 with externalIdom_x100b60b7248608a0c0855116a4a0706; project connection/native state connected, quota24, nextReportAt19:23:32. Both independent scheduled wakeups and actual outbound delivery now have evidence, though a future hourly cycle remains to be observed. Final postdeployment full suite passed1342 tests. No uncertain outbound was replayed.
