# Managed controller Task 5 offline failure matrix

Starting controller: `78b6395` (reviewed root equivalents `38552e1` / `b3bf2f7`).
Only controller, managed admission-store accessor, their two tests and this report
change. No schema, ConversationStore constructor/owned-ledger, IPC, main, service
wiring or build changes. Constructor-lock remediation remains assigned elsewhere.

## Reproduced defects and minimal corrections

1. A successful markSubmitting commit followed by a lost port reply was cleaned up
   as if no permission existed. Track the attempted permission boundary; on a
   missing response revoke context and retain the durable prepared/submitting
   writer and workspace. No returned shouldSubmit=true means no provider call.
2. Token expiration during asynchronous open could still reach submit. Check the
   fixed grant expiry after open and immediately before actual submission. There
   is no transparent token rotation or replacement turn.
3. Stop after restart, with a durable launch but no original process handle, could
   return stopped. `getEnrollment()` now adds trusted read-only
   `launch: null | {launchId,state}` for a non-stopped launch. Stop records orphan
   and keeps the reservation when no physical handle/evidence exists. This is a
   join over existing v4 tables, with no new columns or migration.
4. Failed context revoke discarded its token before successful revocation, allowing
   a later cleanup to forget it. Retain the private token until revoke succeeds;
   failure keeps ownership and an explicit retry revokes it before release.

Red logs: `/tmp/task5-first-red.log`, `/tmp/task5-matrix-red.log`,
`/tmp/task5-restart-red.log`, `/tmp/task5-store-red.log`,
`/tmp/task5-physical-red.log`. Existing correct behavior is covered without changing
production logic merely to make a regression test red.

## Matrix evidence

| Plan row | Controlled injection / asserted facts |
| --- | --- |
| Submit commit before failure / reply loss after commit | A bound real-ledger port throws before calling markSubmitting, or calls its real SQLite transaction then throws. submit remains zero; lost reply leaves submitting, duplicate/reconcile/restart never grant a new call. |
| Accepted reducer, readTurn, subscribe | SQLite accepted-cursor UPDATE abort rolls back acceptance; before/after read failures and subscribe failure create no fabricated final/outbox; actual prior accepted IDs remain when known. |
| Post-accept disconnect/reject/unknown without ID | Original real turn ID/writer remains, context revokes, duplicate dispatch and reconcile do not resubmit. |
| Atomic completion rollback | Separate SQLite triggers abort result INSERT, outbox INSERT and task-completed UPDATE; no result/outbox survives, task is not completed, writer stays held. |
| Duplicate/conflicting terminal and Promise | Same final twice plus terminal Promise creates one result/logical outbox; conflicting final throws without overwriting original text. |
| Session CAS and contract confirmation | Actual competing active session and SQL create/contract-receipt faults; newly opened child closes, unconfirmed stops retain ownership, competing session is never adopted/stopped. |
| Two controllers/two SQLite connections | Concurrent admissions return one dispatch for same key; another source cannot start another workspace process; one reservation/provider open/submit. |
| Stale epoch/thread/late callbacks | Retired captured callbacks after physical stop cannot advance a new generation or create result/outbox; existing foreign-thread correlation regressions remain. |
| History and restart | Real 100/1000 historical queued tasks stay inert; a second SQLite connection/controller sees prepared/submitting/accepted/uncertain without opening/resubmitting and cannot claim an old launch stopped. |
| Revocation boundaries | Queued, open-return, subscription/pre-submit, durable-permission and accepted boundaries remain fail closed; no second input is run, tokens revoke, already observed terminal facts stay auditable. |
| Grant/expiry/inventory | Grant refusal, fake open inventory failure, tools=false proof refusal, expiry during open/reuse and actual fake timer expiry do not rotate or replay. |
| Stop/physical evidence | Tombstone failure retains local fences/ownership across all enrollments; kill acknowledgement and elapsed TTL do not establish exit. Release-transaction failure retains its confirmed physical receipt and explicit retry reuses it. Failed revoke retains token for retry. |

## Targeted serial validation

Node v25.2.1, real temporary SQLite files, controlled in-memory provider and
synthetic ChildProcess events through the existing process registry. Inherited
ContextService fixtures bind a local loopback listener; tests issue no HTTP/network
requests, credentials, model/provider process or OS kill signals.

```
node --test --test-concurrency=1 test/managed-conversation-executor.test.mjs
node --test --test-concurrency=1 test/managed-executor-store.test.mjs
node --check src/managed-conversation-executor.mjs
node --check src/managed-executor-store.mjs
```

Controller: 62/62; managed store: 24/24. Logs:
`/tmp/task5-controller-final.log`, `/tmp/task5-store-final.log`.
`git diff --check` passed. No full suite or dist build ran.

## Limits

Commit-reply loss is modeled at the synchronous port boundary after a real commit,
not a real disk/OS crash. The two SQLite connections/controllers run in one Node
process, not a cross-OS scheduling or power-loss stress test. Process close and
kill acknowledgements are synthetic, not live provider attestation. Inventory
refusal uses fixture open/capability evidence, not external MCP transport. No
constructor-lock claim is made here. Cross-database global reservation, real
credential plumbing and deployment/backup/compatibility gates remain unchanged.
Task 6 wiring/build/live rollout is not implemented or authorized by these tests.

## Independent-review correction (after `a0e4431`)

The original grant deadline now governs opening as well as active use. The timer
is armed immediately with the grant for the remaining deadline, and the actual
factory microtask checks expiry before opening. Expiry fences callbacks/submission,
revokes context and starts stop without waiting for an unresolved open. Such an
open remains orphaned with its workspace reservation; neither TTL nor a pending
factory is physical-exit evidence. A handle returned after the fence is closed
without submitting. A factory that never returns cannot supply a close handle:
shutdown reports orphaned and retains ownership rather than falsely reporting stop.

For a terminal matching the actual accepted thread/turn, authorization failure
still blocks further use. A failing context revoke retains the private token for
cleanup retry but no longer prevents the proven completed/failed/interrupted fact
from committing. The dispatch keeps its fixed authorization error; successful
later revoke and physical-stop evidence are still required to release ownership.

Red evidence: `/tmp/task5-correction-red.log` (five original-deadline/terminal
failures) and `/tmp/task5-never-open-red.log` (shutdown blocked by pending open).
Seven added regressions cover those cases plus permanently unresolved and late
returning opens. Serial validation:

```
node --test --test-concurrency=1 test/managed-conversation-executor.test.mjs
node --test --test-concurrency=1 test/managed-executor-store.test.mjs
node --test --test-concurrency=1 /tmp/review-task5-local.test.mjs
node --check src/managed-conversation-executor.mjs
```

Controller 69/69, managed store 24/24, independent review probes 3/3. Logs:
`/tmp/task5-correction-final.log`, `/tmp/task5-correction-store.log`,
`/tmp/task5-correction-independent.log`. The review file was copied unchanged
except for import paths to this worktree. Only controller, its test and this report
change in the correction; no store/schema, IPC/main or live integration changes.
All fixture and validation limits above still apply.
