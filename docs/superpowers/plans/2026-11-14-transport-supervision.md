# Bounded Transport Supervision Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` one reviewed task at a time. This assignment produces documents only; implementation awaits master review. Do not spawn helper workers without an explicit dispatch.

**Goal:** Reconstruct an eligible stopped/failed Feishu transport under strict bounds without task, bootstrap or message replay.

**Architecture:** A small supervisor schedules a shared transport-only Runtime primitive outside global serial. The primitive reserves durable budget, fences source/generation, owns candidates through disposal, and publishes only verified SDK connected state. One authoritative failed incident permits one reconstruction after verified isolated-worker disposal; failed reconstruction and unresolved cleanup stay circuit-open.

**Tech Stack:** Existing Node ES modules/Store, installed Feishu SDK 1.76.0, node:test, injected clock/random/timeout scheduler, fake SDK/transport only.

## Global constraints and dependencies

- **Amendment precedence:** the reviewed [plugin-owner design](../specs/2026-11-14-plugin-owner-boundary-design.md), [owner implementation plan](2026-11-14-plugin-owner-boundary.md) and [installed secrets review](../specs/2026-11-14-installed-orca-secrets-contract-review.md) govern Task0 and covered parent-WS cleanup. Their participating namespace Owner/journal/local-lease contract supersedes the former host-global lease/provider revision and host-process-attestation proposals. This correction does not qualify production activation or alter historical SDK observations, recovery policy or budgets.

- Implement [the supervision spec](../specs/2026-11-14-transport-supervision-design.md), alongside [ingress/health invariants](../specs/2026-11-14-ingress-reconciliation-and-health-design.md) and [health DTO](../reports/2026-11-14-component-health.md).
- Baseline is reviewed root `fb00355`, including shared authority tracker and integrated health; this correction is documentation only and does not change those implementations.
- No quiet/logger/business fault/uncertain/healthy-OPEN recovery trigger; no concurrent SDK reconnect takeover, automatic bootstrap/flush, resend, historical execution or provider continuation.
- Public SDK failed is stopped-loop evidence, not a transient-cause classification. After a verified WS-worker termination and Task0 leases, permit exactly ONE reconstruction of a common failed incident; if it fails/unknown, sticky circuit. Total starts remain 3/15min. Identity timeout is separately named initial-connection retry.
- Authority/credential revision lease must come from the existing shared owner, not a new local alternative. If incomplete, automatic mode is unavailable for that source.
- Snapshot closed/idle and close return alone do not prove SDK quiescence. Disposal grades in the spec are mandatory.
- No production credentials/sockets/APIs/models/deployments in these tasks. Serial tests with `--test-concurrency=1`; all times and transports synthetic.

## Files and boundaries

| File                                                                                                      | Work                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/transport-credentials.mjs` (new)                                                                     | Existing secrets wrapper integration, shared namespace-root journal/CompletionScope and opaque local credential leases; no provider revision/hash              |
| `src/feishu-ws-worker.mjs`, `src/feishu-ws-host.mjs` (new)                                                | Isolate only WSClient/dispatcher; retain parent HTTP/outbound Client; private bounded IPC and verified Worker termination                             |
| `src/transport-attempts.mjs` (new)                                                                        | Per-project slots, cancellable attempt/disposal ownership, reservation/commit helpers; no business workflow                                           |
| `src/transport-supervisor.mjs` (new)                                                                      | Pure eligibility/backoff/budget decisions plus owned timer pump; no secrets or arbitrary service dispatch                                             |
| `src/runtime.mjs`                                                                                         | Extract connect lifecycle; add spec Runtime API; separate initial business workflow; share per-project flight across startup/manual/enable/supervisor |
| `src/feishu.mjs`                                                                                          | Typed own-stage failure evidence and narrowly verified disposal capability; retain health semantics and existing close compatibility                  |
| `scripts/build.mjs`                                                                                       | Bundle the isolated WS worker entry next to the main artifact; fake-only artifact smoke, no deployment                                                |
| `src/main.mjs`                                                                                            | Create/start/stop supervisor under reviewed atomic Owner lifecycle; trusted policy default false; short snapshot view                                                 |
| `src/component-health.mjs`, `src/panel-snapshot.mjs`                                                      | Fixed supervision diagnostics allowlist only, no authority role                                                                                       |
| `test/transport-attempts.test.mjs` (new)                                                                  | Shared slots, disposal, identity/revision races, initial no-handle path                                                                               |
| `test/transport-supervisor.test.mjs` (new)                                                                | Fake timer/clock/random, state table, budget persistence and fairness                                                                                 |
| `test/component-health.test.mjs`, `test/feishu.test.mjs`, `test/runtime.test.mjs`, `test/plugin.test.mjs` | Existing health/lifecycle/startup compatibility and focused wiring regressions                                                                        |

No changes to core/inbox/outbound send implementation, provider adapters, SDK package internals, routing or message source policy. Any required shared authority API is coordinated with its owner before changing that surface.

## Task 0: Shared tracker, actual credential epochs, and restart proof recapture

**Files:** new `src/transport-credentials.mjs`, `test/transport-credentials.test.mjs`; existing `src/main.mjs` secrets wrapper; focused existing `test/authority-tracker.test.mjs` and plugin tests. Reuse `src/authority-tracker.mjs` unchanged unless its owner separately reviews an extension.

**Exact existing API:** `authority.capture(projectId)` and `authority.assertCurrent(proof)`; do not implement the prior proposed capture/check API. Runtime's composite permit holds that proof plus the credential lease and slot/generation intent. It never persists either opaque proof.

- [ ] Write red tests: observed wrapper set invalidates a captured credential lease **before** host await; failed/unknown host set leaves durable write intent, not acknowledged epoch; participating same-namespace write with unchanged app/owner revokes the old lease before host await; bypass/nonparticipation refuses qualification; credential A→B→A cannot regain validity. No secret/hash in Store/diagnostics.
- [ ] Run `node --test --test-concurrency=1 test/transport-credentials.test.mjs`; expect missing wrapper/capability failure.
- [ ] Consume the reviewed owner/credential modules rather than inventing host capabilities: qualify and acquire the canonical namespace Owner, route **every** app/token/lifecycle credential key through the same public get/set wrapper and namespace-root journal, and use CompletionScope for the exact admitted set's observed fulfillment and durable acknowledgment. Record local epoch/writeId before host set; never manufacture a provider revision or infer settlement from equal/null readback. Preserve legacy callers separately, without mixing legacy and activated participating writers.
- [ ] Gate automatic mode on qualified installed-loader/listener ownership, supported journal durability, complete participating-writer coverage and verified legacy stop/prevention of relaunch. Journal bootstrap separately requires trusted exact-namespace freshness or complete pre-journal settlement evidence; current host get/set alone supplies neither. Unknown historical host writes, unresolved intents, failed durability or unsupported evidence refuse before credential I/O/WS construction. No host-global acquire/write/release API is required or inferred, and no replacement secret/reset clears residue.
- [ ] Implement the actual reviewed `capture({projectId,authorityProof})`, `verify(lease)`, `assertCurrent(lease)`, trusted `withValue(lease,fn)` and synchronous `release(lease)` contract. Verify the shared journal and current Owner/authority across awaits and before handoff/publication; local invalidation is absorbing across A→B→A. The 60-second stable interval needs continuously current evidence, not a fabricated host TTL/renewal or silent recapture. Actual WS exit/termination remains independently required.
- [ ] Restart tests discard old WeakMap proofs, validate the same authoritative namespace journal across actual-root changes and capture fresh shared authority/local credential leases only when usable. Preserve budgets/spent incidents and all writing/unreconciled residue. Test old pending host effects after prior plugin-child exit; owner bind, cold restart, null/equal get and quiescence alone cannot acknowledge them. Qualified visible-ack recovery/exact settlement remain separate gates; production bootstrap verifiers stay unavailable without genuine evidence.
- [ ] Run new credential and shared tracker tests serially; record the actual reviewed owner/credential dependency evidence and truthful capability status. This task alone does not enable supervision or production ownership cutover.

## Task 1: Transport-only lifecycle and retained cleanup

**Files:** new transport-attempts module/test; Runtime lifecycle methods; focused Runtime tests.

**Contract:** implement `readTransportObservation`, `reserveTransportAttempt`, `runTransportAttempt`, `cancelTransportAttempt`, `drainTransportAttempts` exactly as the spec. An opaque permit is issued by trusted Runtime authority ports; direct model/IPC field replacement is not accepted. Attempt result includes attemptId/generation/state/reason/disposalGrade only.

- [ ] Write a failing fake-transport test that holds A's connect unresolved, cancels/pauses A, and completes a short mutation and B's connect without releasing A. Assert zero bootstrap, introductions, flush or sends from the automatic path.
- [ ] Run `node --test --test-concurrency=1 test/transport-attempts.test.mjs`; expect missing lifecycle primitive or blocked-progress assertion before implementing.
- [ ] Extract only connection teardown/identity/connect/publication from connectNow. All bookkeeping reservations/commits are short Store transactions; no networking sits in global serial or Store.transact. Retain every factory-created candidate immediately, including a candidate rejected before installation.
- [ ] Move introduction and initial flush into the existing explicit initialization workflow. Automatic/manual reconnect uses transport-only; start/bind initial bootstrap still executes exactly once in its own explicit flow. Enable no longer forces bootstrap merely to reconnect. Exercise these call sites individually before claiming compatibility.
- [ ] Add red→green races for source app/owner/status/credential revision change at old-close, secret-read, open and publish; revoke→regrant, same textual IDs/new revision, old ready after replacement, queued cancellation before transaction, pause while global serial has unrelated business work.
- [ ] Add close-failure, never-settling close, late-ready, publish DB failure and reservation response-loss tests. Unconfirmed candidates retain their per-project cleanup fence; release the global scheduler permit on the bounded cleanup deadline so B progresses. Late A completion may reconcile A only and cannot release a newer B permit. No successor for A publishes or reconstructs until proven disposed. An unknown reservation commit grants no open.
- [ ] Run new file plus targeted Runtime lifecycle tests, then full `test/runtime.test.mjs` when those pass. Commit `refactor: isolate cancellable transport attempts from business initialization`.

## Task 2: Own-stage failure evidence and disposal contract

**Files:** Feishu adapter plus new `src/feishu-ws-worker.mjs`, `src/feishu-ws-host.mjs`, `test/feishu-ws-host.test.mjs`; transport-attempts integration and existing Feishu/component-health tests.

**Contract:** `getRecoveryEvidence()` and `disposeTransport({reason,deadlineMs:5000})` use exact fields/grades in the spec. Evidence is minted inside the adapter. Existing close callers remain valid. SDK private fields and Error prose cannot be authority.

- [ ] Red cases: SDK failed with identical Error strings but config/exhausted causes permits exactly one reconstruction after current leases and actual WS-worker termination; immediate second failure/unknown becomes sticky reconstruction_failed. Typed numeric configuration rejection may circuit immediately; unknown TRANSPORT_ERROR without authoritative failed is not eligibility. Logger output never triggers a worker.
- [ ] Run `node --test --test-concurrency=1 test/transport-attempts.test.mjs test/feishu.test.mjs` and record the intended failure.
- [ ] Preserve own stage identity/readiness and the existing sanitized TIMEOUT outcome. Emit retryable identity_timeout only if no SDK was constructed and its continuation is fenced. A readiness timeout with SDK-owned work returns unconfirmed, not no_socket_created.
- [ ] Verify terminal branches with fake SDK config/handshake/timers: failed appears only after the branch awaited tryConnect and stops scheduling that loop, but old callbacks and public close do not establish universal quiescence. Implement the WS-only worker boundary and require owned Worker.terminate resolution plus exit; no private SDK fields in production and no in-process fallback. Keep parent HTTP/outbound Client unchanged. Messages from the worker use the amended spec v2/1MiB private protocol with exact-sequence ACK credit and bounded correlated health refresh and still pass existing parent authorization; fake tests reject wrong run/worker/generation, oversize messages, unknown commands, credentials in replies and late messages after termination. Node Worker terminate/exit must settle before the one successor is created.
- [ ] Prove close during identity cannot later construct a WS; terminal/fenced settled local close can retire; pause/shutdown/replacement intent never becomes unexpected_local_close; a stale/forged receipt or wrong generation is rejected.
- [ ] Run new worker-host/attempt/Feishu/component-health files serially, including delayed config/handshake and terminate-never-confirms cases. Commit `feat: expose typed transport recovery and disposal evidence`.

### Offline Task2 foundation follow-up (separate from adapter integration)

**Exact scope:** only `src/feishu-ws-host.mjs`, `src/feishu-ws-worker.mjs`, their two test files, `test/fixtures/feishu-ws-isolated.mjs` and this spec/plan amendment. No adapter/main/Runtime/build/authority/credential changes. The foundation does not enable automatic recovery or claim async Runtime callback compatibility.

- [x] First red evidence: a 400-event drained stream exceeds v1's lifetime quota; correlated refresh is missing. Red logs: `/tmp/cingcing-ws-v2-red.log`. A later strict-input test reproduces untyped null options in `/tmp/cingcing-ws-v2-refresh-red.log`.
- [x] Implement private v2 sequenced replies plus exact `{seq}` ACK; track outstanding sequence/byte entries rather than lifetime totals. Cap ordinary outstanding replies at 128/2MiB, each frame 1MiB, no sequence wrap. Byte checks occur before post and before parse. Fixed-schema parsing retains depth/node/field caps. Terminal fault/disposed each has one bounded reserved slot; canonical-event overflow fails closed visibly.
- [x] Keep only one outstanding health plus one coalesced pending health sample, with event headroom. Synchronous observers only; thenables are consumed and refused. No unbounded application/event queue or arbitrary raw-frame API.
- [x] Add `refreshHealth({timeoutMs?})`: internal request ID, one pending, bounded 16 expired-ID ledger, exact current-session correlation, timeout/late fencing, no cache update from late expired response, explicit capacity refusal. Snapshot reads remain cached with observedAt/receivedAt/sequence/ageMs; only the correlated resolution is marked refreshed. Do not pass cached SDK times as a fresh policy observation.
- [x] Real Worker/fake-SDK tests: 400 sequential events beyond 128 frames/2MiB, health burst without event starvation, held ACK overload, duplicate ACK no extra credit, foreign/future ACK rejection, byte limit, safe sequence boundary, new SDK state on refresh, late/cross-generation/forged reply rejection, one pending request and expired-ID capacity, strict typed refresh input. Existing physical-termination tests stay in the same serial run.
- [x] Run `node --test --test-concurrency=1 test/feishu-ws-host.test.mjs test/feishu-ws-worker.test.mjs`, static syntax/format/diff checks, and self-review; commit only this foundation follow-up. Keep stdout discarded/bounded and credentials on initial private IPC only. No network or full suite.
      Evidence for code commit `40295a9`: **41/41** targeted tests pass serially; final local log `/tmp/cingcing-ws-v2-green.log`, initial red log `/tmp/cingcing-ws-v2-red.log` and strict-input red log `/tmp/cingcing-ws-v2-refresh-red.log`. All five JS files pass `node --check`; the seven changed code/test/doc files pass Prettier, relative doc links resolve, and `git diff --check` is clean. No full suite, real socket, API, credential, model, deployment or existing production path was exercised.

- [ ] Master independently reviews this foundation before assigning adapter wiring. Future integration must explicitly adapt async Runtime handling with bounded completion/ACK semantics, refresh outside global serial, apply parent authorization, establish Task0 leases, package the worker, and preserve pause/replacement fencing. None is implied by foundation tests.

## Task 3: Supervisor policy, durable budget and real timer ownership

**Files:** new transport-supervisor module/test, transport-attempts reservation helpers.

**Contract:** factory and start/observe/cancel/close/snapshot APIs from spec. Fixed policy: 5s poll, 32 observations/pass, global replacement limit 1, per-project flight 1 (cleanup retains only that project fence, not global permit), one failed-incident reconstruction, total 3 starts/15min, 1..30s jittered backoff, 15min budget cooldown, 60s verified stable reset. Sticky reason circuits never half-open automatically.

- [ ] Red table: connected, healthy plus logger/handler/outbound faults, quiet chat, SDK reconnecting with future/overdue next time, failed without disposal/lease capability, bare idle, no-handle/no-evidence => no factory calls. Authoritative failed plus leases and isolated-worker termination => exactly one **new** adapter with connected CAS; its subsequent failure yields sticky circuit, not a second probe. No task/message/model work.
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

- [ ] Red→green tests for boundary 3rd/4th starts, reserved commit/response failure, repeated triggers, fairness across >32 projects, global 1/per-project 1, backoff clamps, stable reset vs flapping, circuit expiry one half-open, sticky reconstruction-failed/config/unknown circuits, A cleanup unresolved while eligible B connects and late A cannot free B’s permit, backward wall clock, sleep/forward jump no catch-up.
- [ ] Restart tests preserve budget/cooldown but never replay in-flight reservations or manufacture absence-of-handle initial permission. `interrupted_unreconciled` remains circuit until trusted reconciliation; no automatic bypass by process restart.
- [ ] Timer tests: repeated start owns one handle, no overlapping poll, unref is used, cancel aborts immediately, close clears timers and prevents late scheduling/publication, failed cleanup remains owned and visible. All Promise rejections are consumed while failure state remains visible.
- [ ] Run new supervisor/attempt tests; commit `feat: supervise eligible transports with bounded retry budgets`.

## Task 4: Main lifecycle, initial failures and guarded rollout

**Files:** main, Runtime call-site wiring, worker bundle entry in scripts/build.mjs, component-health/panel projection, plugin/Runtime regression tests; update the supervision report with actual evidence.

- [ ] Red startup test: register supervisor and cancellation before initiating connections; explicit initial failure before SDK construction is observable without a connections Map entry; restoring a persisted connected label is not success. Startup completion and independent component facts remain separate.
- [ ] Run `node --test --test-concurrency=1 test/plugin.test.mjs test/transport-attempts.test.mjs` with fake networking only.
- [ ] Wire trusted supervision policy default false, local observations and source-authority cancellation within the qualified participating atomic lifecycle. This policy is not an ownership-mode hot toggle or a legacy fallback; cutover/rollback to legacy requires reviewed quiescence. Main's existing business tick/native timers do not launch supervisor retries. Main recovery awaits detached startup attempts without holding Runtime.serial; supervision cannot call context-service bootstrap, native sync or outbound flush.
- [ ] Add red reconciliation tests for exact same-process retained Worker termination fulfillment plus exit, and actual same-domain successor Owner acquisition for an attributed parent_ws_thread fence. Verify exact protocol/canonical domain/prior owner/run/worker/attempt/generation/resource CAS, alive/unknown incumbent refusal, legacy/missing attribution, PID/JSON forgery, CAS loss and shutdown Store failure. No separate host-process-attestation API is required for this covered class; independent children/host writes/remote uncertainty remain outside that evidence.
- [ ] Fence supervisor/Runtime/routes/timers synchronously before cleanup/recovery/native/health jobs. Drain owned diagnostics and admitted credential completion, confirm actual registry WS exits, persist final facts/fences, seal/drain Journal and gate, then release only through Owner's private orchestrator. Unknown jobs/exits/host completion or failed fence persistence retains Owner and explicit diagnostics; never swallow failure then release. New acquisition may CAS only its exactly attributed covered local-cessation fence; missing/unclean attribution remains previous_shutdown_unverified before WS construction. Preserve health/user changes, budgets, incident flags, credential residue and accepted/uncertain records; no old protected callback writes after release.
- [ ] Validate bounded diagnostics projection: stage/code/time/counts/generation only; no app/owner/secret/URL/error prose. Old factory without verified health/disposal is capability-unavailable for automatic supervision, not a successful retry.
- [ ] Run new supervisor/attempt files and existing component-health/Feishu/Runtime/panel/plugin files, concurrency 1. Build/check in a master-approved integration window; explicitly bundle and smoke-import the new WS worker from a temporary output with its fake SDK backend and no reload/deployment. Commit `feat: wire bounded transport supervision into worker lifecycle`.

## Final acceptance matrix

| Boundary           | Required proof                                                                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Eligibility        | Actual post-ready failed gets ONE new WS worker after leases/termination, then sticky circuit on probe failure; initial-connection retry is separate; zero opens for quiet/logging/business/uncertain/OPEN/reconnecting/bare idle                                        |
| SDK ownership      | No takeover while SDK reconnects or merely has stale next retry metadata                                                                                                                                                                                                 |
| Source             | Existing shared authority.capture(id)/assertCurrent(proof) plus participating namespace Owner, shared journal/CompletionScope and opaque local credential lease; owner/app/status/credential and exact slot/epoch revalidated across every await and publish; shared authority absence disables auto mode |
| Cleanup            | Old/pending/retired adapters retained; A releases global permit at cleanup deadline but retains its own fence, B proceeds; timeout/close return alone does not authorize reconstruction; late ready never installs or performs business initialization                   |
| Progress           | A stalled connect cannot block pause/close/status/B's connect; no network transaction holds global serial/Store                                                                                                                                                          |
| Budget             | Durable 3/15min, deterministic jitter/bounds, one half-open, no flapping reset/restart bypass/timer overlap                                                                                                                                                              |
| Business isolation | No introduction/bootstrap/flush/model/submit/resend from supervisor; accepted/uncertain tasks and original outbound targets byte-for-byte unchanged                                                                                                                      |
| Restart            | Fresh process-local authority/credential proofs, retained budget/spent incident; exact retained Worker evidence or qualified same-domain Owner acquisition clears only its attributed parent_ws_thread fence; no implicit replay/PID-only adoption                                                                                        |
| Shutdown           | Timers cleared first, queued callbacks fenced, cleanup and diagnostics ownership drained, writer/Journal seal plus actual WS exits before Owner release; no later protected writes                                                                                                                                            |
| Live limitation    | No generic failed-as-transient claim: one finite recovery probe after verified disposal; owner/bootstrap/journal/credential/adapter/actual-exit qualification absent means explicit capability blocker, not label-only recovery                                                                                          |

## Deployment and rollback gate

Master reviews each task's code and fake evidence before enabling the trusted supervision policy within a qualified participating atomic build; this is not an ownership-mode hot toggle. Actual production enabling/deployment is a separate action under existing authorization and release policy, not performed by this plan. Accept reviewed loader/domain ownership, all participating namespace writers, journal/bootstrap/CompletionScope/local credential leases and actual Task2 WS-worker adapter/termination/packaging contracts first; without them keep that path disabled and show the exact blocker. Current APIs do not supply genuine fresh-namespace/pre-journal settlement certificates; keep production verifiers unavailable until established. A supervisor disable is not a legacy downgrade: ownership cutover/rollback requires verified quiescence and prevention of nonparticipating writer relaunch. Begin with one explicit project, finite counters and independent ingress/egress facts; verify zero business side effects from supervisor attempts.

Rollback cancels/drains supervisor and disables new attempts, retaining budget/circuit/uncertain records and health facts. Do not roll back state files, manufacture a fresh attempt ID to bypass budget, or call the legacy business connect path as an automatic fallback. Durable ACK, inbox reconciliation, remote send receipt resolution and provider continuation remain separate reviews.
