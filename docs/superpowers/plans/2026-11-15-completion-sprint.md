# 2026-11-15 completion sprint

> Execute existing reviewed subsystem plans task by task with independent review. This is the scheduling and acceptance plan; it does not replace their implementation contracts.

**Goal:** accelerate all known unfinished work, with P0 incremental conversations and reliable communication first; distinguish code completion, offline acceptance and actual online acceptance.

**Architecture:** three isolated Orca worktrees implement independent producer, ledger and packaging work. Master reviews and integrates; changes to shared Runtime/Main are serialized at integration. No unqualified live gate, task replay or public release is implied by a deadline.

**Tech Stack:** Node, SQLite, original AuthorityTracker/Owner, Codex app-server, Feishu REST/WS.

## Active assignments at approximately 15:20 Asia/Shanghai

| Lane | Assignment | Dispatch | Acceptance |
|---|---|---|---|
| Group worker | Managed A2 authority relay | ctx_f18b405e795d | Real controlled child + Store; fence before commit, bounded ACK, emergency revoke persists independently of physical stop |
| Credential worker | Managed C1 original-target delivery ledger | ctx_a3f1569ce041 | Real temporary v4→v5 migration; immutable target; pending/sending/sent/uncertain; unknown never grants resend |
| Mobile worker | Isolated transport Task6 packaging | ctx_1a4de19b3517 | Independent output only; bundle separation and actual offline worker smoke; no installation |
| Master + reviewers | Review A1, integrate producers, prepare A3/B/C2 assembly | root | Original source/authority/receipt gates, targeted joint regressions, explicit acceptance report |

## Time boxes (targets, not guaranteed completion times)

- [ ] 15:20–18:00: complete/review A2, C1 and packaging; integrate approved A1. Surface concrete missing information immediately.
- [ ] 18:00–21:00: assign same-process auth assembly and exclusive incremental ingress in dependency order; implement receipt sender after C1. Start automatic status/error/recovery work only when the actual session/turn producer exists, avoiding a parallel competing state machine.
- [ ] 21:00–23:00: targeted combined regressions, independent build and backup; if prerequisites and user choices are complete, run two explicitly authorized read-only turns with original-channel reply receipts.
- [ ] 23:00–24:00: acceptance and remaining-gap report; qualified fixes may be deployed in an explicit window. No reduction in source/receipt/cleanup validation to meet the clock.

## Every known unfinished item

| Priority | Item | Delivery gate / plan |
|---|---|---|
| P0 | Large-prompt replacement | A1/A2/auth/C1 → exclusive B → sender C2 → two-turn D; managed-pilot-auth-route.md. Online until then remains legacy. |
| P0 | Independent transport guard | Packaging → actual loader/bootstrap/old-writer settlement qualification → bounded reconstruction policy; isolated-feishu-adapter.md and transport-supervision-design.md. |
| P0 | Missing-message reconciliation | After transport/source gates, persisted watermark + bounded exact-ID reconciliation; no historical control replay. |
| P0 | Agent failure alert and controlled continuation | Exact accepted turn identity/query + no-duplicate recovery; error-recovery-01.md. Existing partial alerts stay bounded. |
| P0 | Final reply lost across consecutive turns | Actual turn/result association, including supported provider formats; managed result path first, legacy gaps remain explicit. |
| P0 | Outbound timeout reconciliation | C1/C2 receipt state machine first; candidate query alone never proves sent. |
| P1 | Group A | Verified source + independent audiences + exclusive route, default owner/reply routing. |
| P1 | Group B | Per-Agent apps, native mentions, app identity/dedup; begins after A source contract, not treated as complete from route-core code. |
| P1 | Inbound image → actual vision | Real downloader/PNG/JPEG qualification/provider vision/online integration; currently paused behind P0. |
| P1 | Programmatic Agent status | Consume actual managed lifecycle; concise tags and unknown/idle distinction, no inference from unfinished work. |
| P1 | New-project approval/trust recovery | Existing safe checkpoints + real platform/operator boundary; do not bypass required platform consent. |
| P1 | Initial new-project missing-message incident | Exact original IDs/source timeline where evidence survives; absent evidence reported rather than invented. |
| P1 | Mobile card acceptance | Existing deployed layout; owner phone verification required, no development claim replaces it. |
| P1 | Cloud report delivery | Existing readable document/link + embedded charts, permission/dedup/partial-failure real acceptance. |
| P1 | Open-source release preparation | History/privacy/screenshots/contact/channel audit + clean installation/compatibility acceptance; no publication from this plan. |

All rows are scheduled work, not a claim all can finish in the remaining day. P1 items can use a freed lane once its P0 deliverable is reviewed. Any newly discovered producer gap is reported with exact scope; it does not trigger indefinite generic planning.

## User-solvable prerequisites

- [ ] Confirm exact pilot audience/workspace and intended ChatGPT account/workspace, explicit model and two-turn cost scope. Do not request a token in chat.
- [ ] Present actual device challenge only after qualified flow exists.
- [ ] Ask owner to verify mobile option visibility and existing document accessibility when ready; keep development and manual acceptance separate.

Master reports material blockers immediately via project-scoped Feishu connection. Routine checks and reports retain independent configured durations; task-result wakeups continue automatically. Every progress report distinguishes running work from idle, required decision and blocker.
