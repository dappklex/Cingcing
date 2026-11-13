# Bounded Feishu transport supervision

Date: 2026-11-14. Status: proposed for master review; documents only.

## Scope and evidence

Follow [independent ingress/health design](2026-11-14-ingress-reconciliation-and-health-design.md) and [component health contract](../reports/2026-11-14-component-health.md). Read against `17fef9c`; its independent review remains authoritative. Network root cause remains unknown. No incident message, secret, socket, API, model or deployment is involved here.

Reviewed actual `src/runtime.mjs` methods `start/startNow`, `connect/connectNow`, `setStatus/setStatusNow`, `bindNow`, `close`; `src/main.mjs` `activatePlugin`, recovery, timer and release; `src/feishu.mjs` connect/close and installed SDK 1.76.0 lifecycle source. Important differences from a generic reconnect design:

- Runtime.start and connect hold global serial across network waits. connectNow also queues an introduction and flushes messages; connect calls bootstrap and flush. setStatus(active) forces bootstrap. **None is an automatic reconnect primitive.**
- Current connections Map contains only established adapters. An initial failure can leave no handle; probing only that Map misses it. `connecting` retains some retired adapters, but the finally path can drop a new pending candidate before cleanup is established. All pending and retired candidates need explicit ownership.
- Feishu connect uses bounded identity/readiness waits; a deadline is not cancellation of the underlying SDK request. SDK start returns after launching reConnect, not after that internal loop completes. SDK close(force) returns synchronously and fences its timers/generation; its return alone is not evidence every pending SDK dial or OS socket has physically ended.
- Public SDK getConnectionStatus gives state/attempts/last/next. failed can mean nonretryable configuration **or** reconnect exhaustion; onError supplies Error prose, without an authoritative structured reason. No parser of message/logger text can distinguish those branches safely.

## Alternatives and recommendation

| Approach                                                                                 | Trade-off                                                                                                                                          | Decision                                                               |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Call runtime.connect from existing 30-second tick                                        | Small diff, but shares global serial, mixes connection with business startup/flush, misses absent handles and duplicates SDK retries               | Reject                                                                 |
| Small independent supervisor plus a shared, cancellable transport-only Runtime primitive | Own timer/budget and explicit lifecycle evidence; permits other projects and pause to progress; requires a focused extraction and cleanup contract | Recommend                                                              |
| One isolated transport worker per project                                                | Worker termination supplies stronger physical cleanup isolation, but adds IPC/credential/lifecycle migration and much larger rollout               | Defer; use if SDK disposal cannot meet the narrow replacement contract |

This slice must actually construct a new adapter for eligible cases in tests. Labels alone are not recovery. It also must truthfully **decline** unsupported recovery: current unclassified SDK failed is circuit-open, not automatically reconstructed. Known transient pre-socket initial failure and positively fenced unexpected local closure supply the first operational recovery paths. Generic failed needs a separately verified typed reason capability before it becomes eligible; repeated fresh attempts are not a substitute for that evidence.

## Eligibility and conservative classification

All observations are fresh synchronous health snapshots of the current adapter/attempt. Quiet time, logger errors, pong/decode/fragment/ACK logs, business handler failure, ingress gaps, model state, queued work or outbound uncertain never trigger reconstruction.

| Observation                                                                                                                               | Action                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| SDK connected / healthy OPEN                                                                                                              | Observe; never rebuild, regardless of component faults                                             |
| SDK connecting/reconnecting, including a future nextConnectTime                                                                           | Defer to SDK; zero supervisor opens                                                                |
| SDK reconnecting with overdue/absent next time                                                                                            | `sdk_retry_unverifiable`; observe/diagnose only. A stale timestamp is not stopping evidence        |
| SDK failed with no trusted structured reason (current 1.76.0 behavior)                                                                    | Sticky circuit `terminal_unclassified`; zero automatic opens                                       |
| SDK failed plus reviewed typed transient evidence and disposal proof                                                                      | Eligible bounded replacement; capability initially unavailable for production SDK                  |
| Proven local closure, cause unexpected, active source, no disable/replace intent, disposal proof                                          | Eligible; never treat a pause/shutdown/replacement closure as unexpected                           |
| idle plus same-instance trusted unexpected-close receipt and disposal proof                                                               | Same as above; idle alone is unknown, never evidence of stopped retry loop                         |
| No handle plus explicit completed initial failure before any SDK construction, typed local deadline/network category, no active operation | Eligible bounded initial retry                                                                     |
| No handle with no attempt evidence, restart residue, or cleanup unresolved                                                                | Unknown/circuit; no implicit initial connection or replay                                          |
| Typed auth/config/permission rejection                                                                                                    | Sticky circuit `configuration_blocked`; require corrected authority/configuration, not timer retry |

Initial TIMEOUT is retryable only with own stage `identity` and `no_socket_created`: the await failed before SDK construction and a fenced continuation cannot later create WS. A readiness timeout after SDK creation is **not** equivalent; SDK might still be retrying/dialing. Without a disposal capability that proves no future owned WS creation, it enters `cleanup_unconfirmed`.

Reason allowlist: `identity_timeout`, `identity_network_unavailable`, `unexpected_local_close`, `sdk_transient_terminal`, `configuration_blocked`, `terminal_unclassified`, `unknown`. Current Feishu wrapper only establishes its own identity TIMEOUT reliably; generic TRANSPORT_ERROR is unknown. SDK numeric API errors are configuration/permission blockers unless an explicit versioned allowlist is independently verified. Do not copy arbitrary code, prose, URL, SDK private flags, or raw response into evidence. This design does not patch SDK internals or change SDK retry settings to manufacture eligibility.

## Ownership, authority and transport-only API

New `src/transport-supervisor.mjs` owns policy/scheduling. New `src/transport-attempts.mjs` holds per-project attempt, current/retired adapter ownership and Runtime extraction helpers. Store updates use the existing short `Runtime.change` transaction, not a new database or cross-file atomicity claim.

Proposed internal interfaces; not MCP, Agent tools or additional operator routes:

```ts
createTransportSupervisor({runtime, clock, random, timers, policy}): Supervisor
Supervisor.start(): void
Supervisor.observe({projectId}): void // request one local bounded observation
Supervisor.cancel({projectId,reason:"pause"|"shutdown"|"replacement"|"authority_changed"}): void
Supervisor.close(): Promise<{state:"stopped"|"cleanup_unconfirmed"}>
Supervisor.snapshot({projectId}): SupervisionView

Runtime.readTransportObservation({projectId}): Observation
Runtime.reserveTransportAttempt({projectId,expectedPermit,attemptId,trigger}):
  Promise<{attemptId,generation,permit}>
Runtime.runTransportAttempt({attemptId,signal}): Promise<AttemptResult>
Runtime.cancelTransportAttempt({projectId,reason}): void // synchronous fence
Runtime.drainTransportAttempts(): Promise<{state:"stopped"|"cleanup_unconfirmed"}>
```

`Observation` contains only project enabled status, opaque permit, Runtime generation, current adapter identity handle **internal only**, sanitized health, initial failure evidence, disposal grade, and budget state. `SupervisionView` drops identity/permit and returns fixed state/reason, attempt count, lastAttemptAt, nextAttemptAt, cooldownUntil and generation. `AttemptResult={attemptId,generation,state:"connected"|"rejected"|"cancelled"|"cleanup_unconfirmed",reason,disposalGrade}`. It contains no credentials, exception prose or business receipts.

`expectedPermit` is an opaque service-created identity, with a private capture of project ID/app ID/owner ID/status/binding revision/credential revision and exact expected connection slot. Supervisor cannot supply replacements for those fields. Runtime revalidates it before retirement, after old-close, after secret read, before factory/open, after open and inside the publish transaction. Pause/replace/close increments an in-memory intent epoch synchronously before any awaited/global-queue work. Store active status and current source identity are checked again at every boundary. Revoke then regrant must invalidate the earlier permit.

**Required authority integration:** existing bindingRevision is not assumed to cover every owner/app/credential write. Use the shared authority owner’s current revision interface when implemented; credential writes need a nonsecret revision lease from the existing secret owner. No hash of a secret is persisted as health. If complete revision/lease checks are unavailable, automatic attempts for that source return `authority_capability_unavailable`; do not invent a parallel authority system in this slice. Master coordinates these trusted ports with the pending authority work; no business authorization change is authorized by this document.

Trusted authority ports required by the Runtime extraction are explicit proposed interfaces, not claims about existing implementations:

```ts
authority.capture({projectId}): OpaquePermit
authority.check({projectId,permit,state}): boolean // synchronous current revision/slot check
credentials.read({projectId,permit,signal}): Promise<{value:string,revision:string}>
credentials.isCurrent({projectId,permit,revision}): boolean // synchronous, no secret output
```

The secret value exists only in the Runtime factory-call scope and is not part of Observation, persistence or diagnostics. `credentials.read` must reject when the captured source revision changes; `isCurrent` is checked after read and before/after open. A missing port returns the fixed capability-unavailable outcome, never a fake revision. A permit from another Runtime instance is invalid. These ports reuse existing business authorization decisions and add no source grants.

Single flight is per project and shared with normal startup, manual connect, bind and enable paths. Concurrent automatic triggers join/skip the same attempt; a manual replacement first cancels/fences the old attempt, then waits for disposal evidence. The reservation transaction consumes budget **before** any teardown or network action; commit failure/unknown outcome grants no open permission. A slot cannot be published by an older generation, a foreign expected handle, a cancelled attempt or a changed permit. Do not hold global serial, Store.transact, or the per-project bookkeeping critical section while awaiting network/close/credentials.

## Cleanup evidence and late completion

Add an internal adapter disposal capability, preserving existing close callers that ignore results:

```ts
adapter.disposeTransport({reason,deadlineMs:5000}):
  Promise<{state:"disposed"|"unconfirmed",generation,
    grade:"no_socket_created"|"sdk_terminal_fenced"|"fenced_idle_close"|"unconfirmed"}>
adapter.getRecoveryEvidence(): {reason,stage,disposalGrade,generation}
```

Grades are produced by the trusted adapter from actual own operations and pinned lifecycle contract tests, never caller assertions. `no_socket_created` requires fenced identity/readiness continuations and proof no SDK WS was created. `sdk_terminal_fenced` requires an actual terminal loop and successful SDK disposal, verified against 1.76.0 behavior. `fenced_idle_close` requires a previously settled, non-dialing adapter, no pending attempt and a positively registered unexpected local close whose SDK timers/callbacks cannot create a later owned WS. SDK idle and a synchronous close return alone cannot mint either grade.

Disposed means **no future owned SDK dial or application callback**, not proof all OS socket teardown packets completed. Where that property cannot be proven through the pinned supported interface, return unconfirmed; retain the adapter and permit no replacement. A pending SDK config/handshake operation after timeout is precisely such a blocker unless independently fenced by a supported disposal contract. No private wsConfig/terminalError read is an implementation shortcut.

Track candidates immediately upon factory construction and keep separate active, pending and retired sets. Retain each candidate until disposal succeeds; a finally block cannot erase an unresolved owner. Abort promptly completes the scheduling waiter, while retained cleanup continues under its generation and bounded deadline. A late ready/result cannot publish, enqueue introduction, bootstrap or flush. It is disposed again if necessary. A cleanup deadline opens circuit and retains the handle; it is not an implicit stop receipt or new retry permission. Shutdown reports unresolved cleanup and never lets an old writer persist after worker lock release. Keep a module-owned retired-runtime reference until its owned work settles; do not drop all cleanup references when `active` is replaced. Persist a sanitized cleanup-unconfirmed fence before sealing the writer; a subsequent main instance must refuse automatic startup for that source until verified reconciliation. If this shutdown fence cannot be persisted, retain the worker lock and report shutdown blocked rather than unlinking it and permitting a blind replacement. Eventual verified process termination is a separate host-level proof, not an inference from a timer or a saved closed flag.

## Separating transport from global serial and business initialization

Extract connectNow's lifecycle into runTransportAttempt: identity/SDK connect/retire only. Move its introduction queuing and flush tail back into the **existing explicit initialization flow**, after transport success and current source recheck. They are never reachable from supervisor methods.

`connect`, start/startNow and enable must schedule network work outside Runtime.serial. Use short reservation/commit transactions and per-project task objects. Keep normal new-project initialization/bootstrap semantics in a separate explicit workflow; automatic/manual reconnect performs transport only. Remove the enable path’s forced bootstrap as a reconnection side effect; explicit separately authorized reset/initialization retains its own flow. This is a call-graph change requiring focused bind/start/enable tests, not a rewrite of admission or outbound execution.

Main registers cancellation hooks and supervisor before initial project attempts are launched. An initial attempt is recorded even if no adapter is constructed. A startup failure retains its typed failure and permit; supervisor observes it independently of the connections Map. Do not have main call runtime.start inside global serial with a nested detached attempt that needs the same serial queue to finish. Slow network for A must allow pause A, connect B, status snapshot and unrelated local mutations to finish.

Other existing business work may still use global serial; this slice removes **connection** network waits and supplies immediate transport cancellation before queuing pause. It does not claim to solve all model/outbound queue latency.

## Scheduling, budgets and circuit

Defaults are trusted service policy, not model/project-message input:

- One recursive setTimeout poll every 5000ms; read at most 32 project observations per pass with a rotating cursor. One scheduling job at a time, one global active replacement, one per project. Events only mark a project dirty; they cannot create a second timer/attempt.
- When supervision is enabled, initial construction and subsequent automatic constructions share a cap of **3 starts per project per rolling 15 minutes**. Persist at most the last three reservation timestamps, attempt state/ID, source revision, last observed wall time and next allowed time in `componentHealth.supervision`. A normal readiness flapping cycle does not reset budget.
- Eligible retry delay for attempt index n (consecutive eligible starts since stable success; stable success resets this index but never erases rolling reservation timestamps): `floor(min(30000,2000*2**(n-1))*(0.5+random()))`, clamped to 1000..30000ms. random must be in [0,1); clock/timers/random are injected in tests. SDK next retry always wins ownership; its deadline expiring does not transfer it.
- Budget exhaustion opens circuit with 15-minute cooldown; at expiry permit **one** half-open attempt only if fresh eligibility and disposal evidence remain valid. Reset the circuit only after 60 seconds continuously observed SDK connected under unchanged permit, not because a ready callback or a quiet interval occurred. The rolling 3-start cap still applies. Disabling/re-enabling the flag or changing authority does not erase existing reservation timestamps. Disabled supervision creates no automatic attempt; the normal explicitly authorized startup path remains distinct and must still honor unresolved cleanup fences.
- Auth/config, terminal_unclassified, authority/health capability unavailable, or cleanup_unconfirmed are sticky and do not half-open on a timer. They need corrected trusted configuration/revision, verified capability/evidence, or explicit existing operator control. No new model-facing reset-circuit method is provided.
- Persisted timestamps use wall time; scheduler durations use its monotonic timer. Backward wall time compared with persisted observation opens `clock_invalid`; forward jumps/sleep only make a deadline due, never establish eligibility/stop. No catch-up bursts.

`start()` is idempotent, schedules its first poll after 5s and unrefs the timer. Disabling supervisor clears it, synchronously fences all attempts and stops admission of retries. clearTimeout handles and AbortControllers belong to this main instance. `close()` cancels them before main awaits Runtime/network jobs; no callback schedules after the closed flag. `Runtime.close` fences immediately, drains transport ownership before closing the writer, and main drains diagnostics before releasing its existing worker lock.

On process restart, restore budget/cooldown and source revision, not pending timer handles, successful socket labels or stale permits. In-flight/unreconciled reserved attempts become `interrupted_unreconciled` circuit; never replay an attempt because there is no handle. Normal explicit startup can create its one tracked initial connection only after the prior worker’s termination/lock ownership is established; unresolved disposal diagnostics remain visible and cannot be erased by restarting. Observation read and timer callbacks cannot reset durable budget.

## Success, diagnostics and rollout

Success requires a newly constructed adapter, fulfilled connect, fresh SDK connected snapshot, unchanged source permit, successful generation/expected-slot CAS publication, and confirmed retirement of the previous owner. Unknown capability/idle/failed is not success even if connect Promise resolves. Keep attempt success separate from stable circuit reset at 60s.

Persist only fixed state/reason enum, generation, bounded counts/timestamps and pseudonymous revision IDs. States: disabled/observing/waiting/running/cooldown/circuit/cleanup_pending/stopped. Reasons include eligibility values plus sdk_owned_retry, budget_exhausted, authority_changed, authority_capability_unavailable, health_capability_unavailable, cleanup_unconfirmed, interrupted_unreconciled, store_unavailable, clock_invalid. No raw errors, message text, URLs, app/owner identities or credentials in supervisor view. Transport success leaves ingress faults, existing delivery/turn records, outbound uncertainty and their original targets untouched.

Rollout is a master-reviewed, separately deployed flag `transportSupervisionEnabled` default false. Begin with offline fault tests and local observe-only diagnostics; enabling actual replacement requires authority lease, disposal and retry classification contract acceptance for that path. Trial one explicitly enabled project with strict counters and no business sends on supervisor attempts. Observe-only is diagnostics, not a claim recovery works. Rollback disables and drains supervisor, retains budgets/faults/uncertain records, and leaves the reviewed health projection active. It neither restores old state snapshots nor invokes manual connect/bootstrap as a fallback.

Acceptance must prove actual eligible adapter replacement, old owner retirement, no business replay/sends, responsive cancellation and retained circuit for current unclassified failed. This slice does not establish durable pre-ACK receipt, recover missed messages, resolve uncertain outbound, resume provider turns, or identify the original network root cause.
