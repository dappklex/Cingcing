# Managed controller Task 4 offline slice

Base: reviewed integration `fb00355`, merged into the existing isolated branch as
`20b6f52`; the root branch remains `feat/orca-feishu-mvp`. Reviewed earlier work is
retained. No plugin/main/IPC/service-worker wiring is introduced by this slice.

## Prerequisite API and migration

Separate commit `74fd0f5` adds schema v4 in the existing constructor migration
transaction. Existing v3 enrollment/approval identity rows are unchanged. The new
`managed_enrollment_lifecycle` table stores disabled/revoked tombstones (absence
means enabled); revoked is absorbing, with no reenable API. Opening unsupported
versions fails closed. Migration failure rolls back DDL and user_version.

Trusted managed store APIs:

- `getEnrollment({enrollmentId})`: owner-checked scope, approvalId,
  authorizationVersion, workspacePath, providerProfileId, enabledAfterSeq,
  conversationId, state and optional reason.
- `disableEnrollment({enrollmentId,reason})`: synchronous transaction; reason is
  disabled/revoked/shutdown, with shutdown represented as disabled.
- `getDispatch({dispatchId})` additionally exposes the persisted local `turnId`
  through a task join. No duplicated identity/config columns are added.

Enroll duplicates, admit (including duplicates), and reserveLaunch refuse disabled
or revoked enrollments. Audit/status and existing launch stop/release remain usable.
Two independent SQLite connections observe the tombstone immediately.

## Controller

`createManagedConversationExecutor` implements the plan's enroll/dispatch/status/
reconcile/stop/close entry points with strict input keys. Only explicit new-owned,
read-only, new-audience enrollment is admitted. Trusted provider configuration must
resolve to fixture/auth fixture in this slice; no live credential bridge exists.

Each enrollment has a serial execution queue. Admission returns promptly; a new
managed dispatch alone schedules execution. There is no journal/history scan,
startup adoption, automatic replay, sender, or arbitrary SQL/API dispatch.
Registry factory is the sole owner of reserveLaunch. Real temporary SQLite and
ContextService are used in tests; provider and ChildProcess lifecycle are synthetic,
with no real provider process, model or network requests.

Input is built from the persisted prepareTurn current-message/reference-ID snapshot.
Preflight input budget runs before token grant/open; references are rechecked by
policy. The contract is supplied on one session open and confirmed once per
generation, never as a separate model turn. Subsequent turns reuse that session.

Subscription precedes markSubmitting; its committed shouldSubmit permission and
an actual invocation gate precede submit. Only synchronous reducer callbacks with
the correct thread and real accepted turn ID advance acceptedCursor. Only that
reducer persists terminal result/outbox. Promise resolution does not invent
accepted or completed evidence. Outbox remains local pending, never sent.

Unknown submissions revoke context and retain the writer/workspace reservation.
Stop first commits its tombstone, fences callbacks and revokes context, then closes
the handle and requires registry physical-stop evidence before confirmStopped and
releaseLaunch. Unconfirmed closure retains an orphan/reservation. Terminal facts
already observed after authorization revocation remain auditable with the fixed
revocation code; no new submission is authorized.

## Evidence and limits

Node used: v25.2.1, with node:sqlite's expected experimental warning.

Red/green commands (serial only):

```
node --test --test-concurrency=1 test/managed-executor-store.test.mjs
node --test --test-concurrency=1 test/managed-conversation-executor.test.mjs
```

Store: 23 passing cases, including v3/v4 preservation, injected migration rollback,
v4 reopen, unsupported-version refusal, cross-connection tombstones, repeated
stop/revoke escalation, immutable rows and post-disable cleanup/audit.
Controller: 23 passing cases: durable permission, subscription ordering, real IDs,
one session/two current turns, duplicate refusal, reference IDs only, token absent
from model items/SQLite/status, 100 historical tasks ignored, restart not adopted,
revocation and uncertainty fences, stop tombstone before close, unconfirmed physical
stop ownership, malformed accepted/terminal identity, input budget and unfinished
open reconciliation and same-handle terminal reconciliation after real acceptance. No upstream prose is logged or returned.

Task 5's complete DB fault/concurrency/restart matrix and Task 6's private IPC/build
integration remain separate work. This is not live readiness or a deployment approval.
Before any v4 deployment, root must arrange a backup, full integration tests and
compatibility checks. No full suite, dist build, production data/auth, external API,
provider/model, outbound message or deployment was used here.


## Task 4 independent-review corrections

The three P2 reproductions were verified before correction. Correlated running
snapshots after real acceptance preserve the accepted turn and context grant;
foreign thread/turn snapshots still become uncertain. Rejected provider open is
awaited without treating rejection as stop evidence: cleanup always consults the
registry, releases a genuinely closed launch, and retains an unconfirmed orphan.

When the tombstone transaction fails, stop fences locally, unsubscribes, revokes
context and attempts physical close anyway. It throws fixed store_unavailable /
outcome_unknown, retains reservation and unreleased ledger ownership, and refuses
new local enrollment/admission. A later explicit stop/close can retry persistence.
Close starts cleanup for every owned enrollment and reports a failure only after
all attempts; a rejected close is not permanently cached. Confirmed ledger stop
is retained in memory if a later release transaction needs retry.

Serial validation after correction: managed controller 23/23, unchanged managed
store 23/23, independent review reproduction 3/3. The reproduction is copied to
`/tmp/review-managed-controller-local.test.mjs` with imports pointed at this branch;
its extra controller is closed before the fixture closes SQLite, leaving all three
review assertions unchanged. Logs: `/tmp/task4-review-final.log`,
`/tmp/task4-store-final.log`, `/tmp/task4-independent-green.log`.
No migration change, Task 5/6 expansion, live provider/model, IPC/main wiring,
external API/network request, deployment, full suite or dist build was performed.
