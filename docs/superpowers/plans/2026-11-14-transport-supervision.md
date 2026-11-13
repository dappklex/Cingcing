# Bounded Transport Supervision Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` one reviewed task at a time. This assignment produces documents only; implementation awaits master review. Do not spawn helper workers without an explicit dispatch.

**Goal:** Reconstruct an eligible stopped/failed Feishu transport under strict bounds without task, bootstrap or message replay.

**Architecture:** A small supervisor schedules a shared transport-only Runtime primitive outside global serial. The primitive reserves durable budget, fences source/generation, owns candidates through disposal, and publishes only verified SDK connected state. Unknown failed classification and unresolved cleanup stay circuit-open.

**Tech Stack:** Existing Node ES modules/Store, installed Feishu SDK 1.76.0, node:test, injected clock/random/timeout scheduler, fake SDK/transport only.

## Global constraints and dependencies

- Implement [the supervision spec](../specs/2026-11-14-transport-supervision-design.md), alongside [ingress/health invariants](../specs/2026-11-14-ingress-reconciliation-and-health-design.md) and [health DTO](../reports/2026-11-14-component-health.md).
- Health commit `17fef9c` is under separate review; rebase to its reviewed successor before implementation. Do not silently edit it while this plan is reviewed.
- No quiet/logger/business fault/uncertain/healthy-OPEN recovery trigger; no concurrent SDK reconnect takeover, automatic bootstrap/flush, resend, historical execution or provider continuation.
- Current SDK failed has no trustworthy typed reason: circuit-open, never text classification. The plan builds actual recovery for proven pre-socket transient initial failure and positively fenced unexpected local close; failed-transient recovery remains capability-gated.
- Authority/credential revision lease must come from the existing shared owner, not a new local alternative. If incomplete, automatic mode is unavailable for that source.
- Snapshot closed/idle and close return alone do not prove SDK quiescence. Disposal grades in the spec are mandatory.
- No production credentials/sockets/APIs/models/deployments in these tasks. Serial tests with `--test-concurrency=1`; all times and transports synthetic.

## Files and boundaries

| File                                                                                                      | Work                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/transport-attempts.mjs` (new)                                                                        | Per-project slots, cancellable attempt/disposal ownership, reservation/commit helpers; no business workflow                                           |
| `src/transport-supervisor.mjs` (new)                                                                      | Pure eligibility/backoff/budget decisions plus owned timer pump; no secrets or arbitrary service dispatch                                             |
| `src/runtime.mjs`                                                                                         | Extract connect lifecycle; add spec Runtime API; separate initial business workflow; share per-project flight across startup/manual/enable/supervisor |
| `src/feishu.mjs`                                                                                          | Typed own-stage failure evidence and narrowly verified disposal capability; retain health semantics and existing close compatibility                  |
| `src/main.mjs`                                                                                            | Create/start/stop supervisor under existing lifecycle/lock; config default false; short snapshot view                                                 |
| `src/component-health.mjs`, `src/panel-snapshot.mjs`                                                      | Fixed supervision diagnostics allowlist only, no authority role                                                                                       |
| `test/transport-attempts.test.mjs` (new)                                                                  | Shared slots, disposal, identity/revision races, initial no-handle path                                                                               |
| `test/transport-supervisor.test.mjs` (new)                                                                | Fake timer/clock/random, state table, budget persistence and fairness                                                                                 |
| `test/component-health.test.mjs`, `test/feishu.test.mjs`, `test/runtime.test.mjs`, `test/plugin.test.mjs` | Existing health/lifecycle/startup compatibility and focused wiring regressions                                                                        |

No changes to core/inbox/outbound send implementation, provider adapters, SDK package internals, routing or message source policy. Any required shared authority API is coordinated with its owner before changing that surface.

## Task 1: Transport-only lifecycle and retained cleanup

**Files:** new transport-attempts module/test; Runtime lifecycle methods; focused Runtime tests.

**Contract:** implement `readTransportObservation`, `reserveTransportAttempt`, `runTransportAttempt`, `cancelTransportAttempt`, `drainTransportAttempts` exactly as the spec. An opaque permit is issued by trusted Runtime authority ports; direct model/IPC field replacement is not accepted. Attempt result includes attemptId/generation/state/reason/disposalGrade only.

- [ ] Write a failing fake-transport test that holds A's connect unresolved, cancels/pauses A, and completes a short mutation and B's connect without releasing A. Assert zero bootstrap, introductions, flush or sends from the automatic path.
- [ ] Run `node --test --test-concurrency=1 test/transport-attempts.test.mjs`; expect missing lifecycle primitive or blocked-progress assertion before implementing.
- [ ] Extract only connection teardown/identity/connect/publication from connectNow. All bookkeeping reservations/commits are short Store transactions; no networking sits in global serial or Store.transact. Retain every factory-created candidate immediately, including a candidate rejected before installation.
- [ ] Move introduction and initial flush into the existing explicit initialization workflow. Automatic/manual reconnect uses transport-only; start/bind initial bootstrap still executes exactly once in its own explicit flow. Enable no longer forces bootstrap merely to reconnect. Exercise these call sites individually before claiming compatibility.
- [ ] Add red→green races for source app/owner/status/credential revision change at old-close, secret-read, open and publish; revoke→regrant, same textual IDs/new revision, old ready after replacement, queued cancellation before transaction, pause while global serial has unrelated business work.
- [ ] Add close-failure, never-settling close, late-ready, publish DB failure and reservation response-loss tests. Unconfirmed candidates remain in retired cleanup ownership; no successor publishes or reconstructs until proven disposed. An unknown reservation commit grants no open.
- [ ] Run new file plus targeted Runtime lifecycle tests, then full `test/runtime.test.mjs` when those pass. Commit `refactor: isolate cancellable transport attempts from business initialization`.

## Task 2: Own-stage failure evidence and disposal contract

**Files:** Feishu adapter, transport-attempts integration, new attempt tests, existing Feishu/component-health tests.

**Contract:** `getRecoveryEvidence()` and `disposeTransport({reason,deadlineMs:5000})` use exact fields/grades in the spec. Evidence is minted inside the adapter. Existing close callers remain valid. SDK private fields and Error prose cannot be authority.

- [ ] Red cases: SDK failed with identical Error strings but different simulated causes is always terminal_unclassified absent a typed capability; numeric API rejection is blocked; unknown TRANSPORT_ERROR is not transient. No attempts occur solely from log output.
- [ ] Run `node --test --test-concurrency=1 test/transport-attempts.test.mjs test/feishu.test.mjs` and record the intended failure.
- [ ] Preserve own stage identity/readiness and the existing sanitized TIMEOUT outcome. Emit retryable identity_timeout only if no SDK was constructed and its continuation is fenced. A readiness timeout with SDK-owned work returns unconfirmed, not no_socket_created.
- [ ] Validate pinned public close behavior with fake SDK timers and delayed config/handshake operations. A grade requires no future owned SDK dial/callback; an unobserved OS close is not claimed as a physical receipt. If public capability cannot prove the grade, implement the unconfirmed arm and block replacement rather than reaching into private SDK flags.
- [ ] Prove close during identity cannot later construct a WS; terminal/fenced settled local close can retire; pause/shutdown/replacement intent never becomes unexpected_local_close; a stale/forged receipt or wrong generation is rejected.
- [ ] Run new/Feishu/component-health files serially. Commit `feat: expose typed transport recovery and disposal evidence`.

## Task 3: Supervisor policy, durable budget and real timer ownership

**Files:** new transport-supervisor module/test, transport-attempts reservation helpers.

**Contract:** factory and start/observe/cancel/close/snapshot APIs from spec. Fixed policy: 5s poll, 32 observations/pass, global replacement limit 1, per-project flight 1, 3 starts/15min, 1..30s jittered backoff, 15min budget cooldown, 60s verified stable reset. Sticky reason circuits never half-open automatically.

- [ ] Red table: connected, healthy plus logger/handler/outbound faults, quiet chat, SDK reconnecting with future/overdue next time, unclassified failed, bare idle, no-handle/no-evidence => no factory calls. Eligible typed transient + disposal => one **new** adapter with connected CAS; no task/message/model work.
- [ ] Run `node --test --test-concurrency=1 test/transport-supervisor.test.mjs`, expect missing policy/incorrect factory count.
- [ ] Implement eligibility as a pure decision over bounded observation. Inject `{setTimeout,clearTimeout}`, monotonic/wall clock and random. A single recursive timeout owns scheduling; event notifications set a dirty bit rather than adding timers.
- [ ] Persist attempt budget before network; duplicates join/skip, not restart. Fixture pseudo-test for concrete policy:

```js
clock.setWall(1_000_000);
random.set(0.5); // attempt 1 delay exactly 2000ms
supervisor.start();
clock.advance(5000); // first observation
assert.equal(factory.calls, 0);
clock.advance(2000);
await fakeTransport.completeConnected();
assert.equal(factory.calls, 1);
assert.equal(runtime.businessCalls.bootstrap, 0);
assert.equal(runtime.businessCalls.flush, 0);
```

The harness supplies synchronous fake timer advancement and explicit deferred transport settlement; it does not sleep or poll real time. `start()` returns void and does not grant attempt permission.

- [ ] Red→green tests for boundary 3rd/4th starts, reserved commit/response failure, repeated triggers, fairness across >32 projects, global 1/per-project 1, backoff clamps, stable reset vs flapping, circuit expiry one half-open, sticky config/unknown circuits, backward wall clock, sleep/forward jump no catch-up.
- [ ] Restart tests preserve budget/cooldown but never replay in-flight reservations or manufacture absence-of-handle initial permission. `interrupted_unreconciled` remains circuit until trusted reconciliation; no automatic bypass by process restart.
- [ ] Timer tests: repeated start owns one handle, no overlapping poll, unref is used, cancel aborts immediately, close clears timers and prevents late scheduling/publication, failed cleanup remains owned and visible. All Promise rejections are consumed while failure state remains visible.
- [ ] Run new supervisor/attempt tests; commit `feat: supervise eligible transports with bounded retry budgets`.

## Task 4: Main lifecycle, initial failures and guarded rollout

**Files:** main, Runtime call-site wiring, component-health/panel projection, plugin/Runtime regression tests; update the supervision report with actual evidence.

- [ ] Red startup test: register supervisor and cancellation before initiating connections; explicit initial failure before SDK construction is observable without a connections Map entry; restoring a persisted connected label is not success. Startup completion and independent component facts remain separate.
- [ ] Run `node --test --test-concurrency=1 test/plugin.test.mjs test/transport-attempts.test.mjs` with fake networking only.
- [ ] Wire trusted enable flag default false, local observations and source-authority cancellation into existing lifecycle. Main's existing business tick/native timers do not launch supervisor retries. Main recovery awaits detached startup attempts without holding Runtime.serial; supervision cannot call context-service bootstrap, native sync or outbound flush.
- [ ] Release fences supervisor and Runtime synchronously before awaiting cleanup/recovery/health jobs. Drain owned diagnostics before lock release; no old callback writes after replacement. Cleanup failure is reported, not silently collected away; retain module-owned retired references and persist its restart fence before sealing the writer, and keep the worker lock if that fence cannot be committed. Preserve the old health contract and user changes during integration.
- [ ] Validate bounded diagnostics projection: stage/code/time/counts/generation only; no app/owner/secret/URL/error prose. Old factory without verified health/disposal is capability-unavailable for automatic supervision, not a successful retry.
- [ ] Run new supervisor/attempt files and existing component-health/Feishu/Runtime/panel/plugin files, concurrency 1. Build/check in a master-approved integration window; use a temporary build output and no reload/deployment. Commit `feat: wire bounded transport supervision into worker lifecycle`.

## Final acceptance matrix

| Boundary           | Required proof                                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eligibility        | Actual fresh adapter for eligible stopped/pre-socket transient case; zero opens for quiet/logging/business/uncertain/OPEN/reconnecting/unknown failed/idle                                                                                  |
| SDK ownership      | No takeover while SDK reconnects or merely has stale next retry metadata                                                                                                                                                                    |
| Source             | Spec authority.capture/check and credentials.read/isCurrent ports implemented by the shared owner; owner/app/status/credential and exact slot/epoch revalidated across every await and publish; shared authority absence disables auto mode |
| Cleanup            | Old/pending/retired adapters retained; timeout/close return alone does not authorize reconstruction; late ready never installs or performs business initialization                                                                          |
| Progress           | A stalled connect cannot block pause/close/status/B's connect; no network transaction holds global serial/Store                                                                                                                             |
| Budget             | Durable 3/15min, deterministic jitter/bounds, one half-open, no flapping reset/restart bypass/timer overlap                                                                                                                                 |
| Business isolation | No introduction/bootstrap/flush/model/submit/resend from supervisor; accepted/uncertain tasks and original outbound targets byte-for-byte unchanged                                                                                         |
| Restart            | In-flight attempt unreconciled circuit; no implicit replay/no-handle adoption; old writer lock/lifecycle respected                                                                                                                          |
| Shutdown           | Timers cleared first, queued callbacks fenced, cleanup and diagnostics ownership drained, no writes after worker lock release                                                                                                               |
| Live limitation    | Current unclassified SDK failed remains blocked; no prose-based reason classifier or claim that network root cause was repaired                                                                                                             |

## Deployment and rollback gate

Master reviews each task's code and fake evidence before enabling a flag. Actual production enabling/deployment is a separate action under existing authorization and release policy, not performed by this plan. Accept authority/credential lease and disposal grades per eligible production path first; without them keep that path disabled and show the exact blocker. Begin with one explicit project, finite counters and independent ingress/egress facts; verify zero business side effects from supervisor attempts.

Rollback cancels/drains supervisor and disables new attempts, retaining budget/circuit/uncertain records and health facts. Do not roll back state files, manufacture a fresh attempt ID to bypass budget, or call the legacy business connect path as an automatic fallback. Durable ACK, inbox reconciliation, remote send receipt resolution and provider continuation remain separate reviews.
