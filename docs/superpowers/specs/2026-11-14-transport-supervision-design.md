# Bounded Feishu transport supervision

Date: 2026-11-14. Status: proposed for master review; documents only.

## Scope and evidence

Follow [independent ingress/health design](2026-11-14-ingress-reconciliation-and-health-design.md) and [component health contract](../reports/2026-11-14-component-health.md). Corrected after independent review of `ff68285`, rebased to reviewed root `fb00355` (shared authority tracker and integrated health). Network root cause remains unknown. No incident message, secret, socket, API, model or deployment is involved here.

Reviewed actual `src/runtime.mjs` methods `start/startNow`, `connect/connectNow`, `setStatus/setStatusNow`, `bindNow`, `close`; `src/main.mjs` `activatePlugin`, recovery, timer and release; `src/feishu.mjs` connect/close and installed SDK 1.76.0 lifecycle source. Important differences from a generic reconnect design:

- Runtime.start and connect hold global serial across network waits. connectNow also queues an introduction and flushes messages; connect calls bootstrap and flush. setStatus(active) forces bootstrap. **None is an automatic reconnect primitive.**
- Current connections Map contains only established adapters. An initial failure can leave no handle; probing only that Map misses it. `connecting` retains some retired adapters, but the finally path can drop a new pending candidate before cleanup is established. All pending and retired candidates need explicit ownership.
- Feishu connect uses bounded identity/readiness waits; a deadline is not cancellation of the underlying SDK request. SDK start returns after launching reConnect, not after that internal loop completes. SDK close(force) returns synchronously and fences its timers/generation; its return alone is not evidence every pending SDK dial or OS socket has physically ended.
- Public SDK getConnectionStatus gives state/attempts/last/next. failed can mean nonretryable configuration **or** reconnect exhaustion; onError supplies Error prose, without an authoritative structured reason. No parser of message/logger text can distinguish those branches safely.

## Alternatives and recommendation

| Approach                                                                                 | Trade-off                                                                                                                                          | Decision                                                                                         |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Call runtime.connect from existing 30-second tick                                        | Small diff, but shares global serial, mixes connection with business startup/flush, misses absent handles and duplicates SDK retries               | Reject                                                                                           |
| Small independent supervisor plus a shared, cancellable transport-only Runtime primitive | Own timer/budget and explicit lifecycle evidence; permits other projects and pause to progress; requires a focused extraction and cleanup contract | Recommend                                                                                        |
| One isolated transport worker per project                                                | Worker termination supplies stronger physical cleanup isolation, but adds IPC/credential/lifecycle migration and much larger rollout               | Select WS-only isolation for common failed recovery; full HTTP/client migration remains deferred |

This slice must actually reconstruct a common post-ready failed connection, not merely label it or rename an initial-connection retry. Permit **one finite reconstruction per failed incident**, regardless of whether the original cause is transient or configuration-related, only after authoritative public failed state, current authority/credential leases, and supported disposal proof. If that reconstruction fails or becomes failed/unknown before a verified 60-second stable period, enter a sticky configuration/unknown circuit with no second reconstruction of the same incident. Keep the total 3-start/15-minute cap. This is a bounded availability probe, not a claim the fault is transient. Known typed configuration refusal can circuit immediately without spending the probe.

**SDK assessment and selected disposal backend:** the installed 1.76.0 `getConnectionStatus/computeState` reports failed from terminal branches after awaited `tryConnect` has completed: nonretryable initial discovery, nonretryable reconnect discovery, reconnect-count exhaustion, or autoReconnect-disabled initial failure. In those branches, that loop has no outstanding config/handshake and does not schedule its next retry. This is useful authoritative stopped-loop evidence without interpreting onError prose. It does not prove all earlier socket callbacks are absent. Actual source `communicate` registers a close callback calling reConnect; reConnect's entry lacks a closed guard (despite a constructor comment); tryConnect awaits config and then calls connect without a cancellation check before construction. Public close clears known timers, detaches the current socket and increments SDK generation, but SDK start itself does not await the launched loop. No public API enumerates/drains all pending old callbacks/handshakes. Therefore this review cannot establish a general no-future-owned-dial property for in-process replacement from public close alone. A failed branch is necessary evidence, not sufficient disposal proof.

For the common post-ready failed path, select the isolated **WS-only Node worker** backend as the required narrow safety boundary. Keep the parent's existing HTTP/outbound Client and routing untouched; the worker owns WSClient, dispatcher, WS timers and event parsing only. Parent sends credentials over its private worker channel under a lease (never argv/env/log), receives bounded canonical envelopes/health, and retains existing parent authorization checks. After public failed, request cooperative close and then await host `Worker.terminate()` resolution plus its exit event; this supplies no-future-worker-execution evidence including pending SDK config/handshake continuations. Only then create one new WS worker. No private SDK fields are read in production. If the Node/host termination contract or ownership of all WS resources cannot be verified, keep the path unavailable; do not fall back to in-process restart. Worker migration and credential Task0 are explicit prerequisites, not hidden assumptions. The installed `node_modules/@types/node/worker_threads.d.ts` documents terminate as stopping worker JavaScript with its Promise fulfilled on exit; implementation must verify that contract against the deployed Node and ownership of WS async resources with fake workers. This is stronger than a synchronous SDK close return, and is not a claim about remote provider receipt settlement. No real sockets or termination operations are performed by this design task.

### Offline WS foundation amendment: protocol v2

The new `src/feishu-ws-host.mjs` and `src/feishu-ws-worker.mjs` remain an **offline foundation**, not an adapter replacement. Task0 credential leases, parent authorization, Runtime integration, automatic supervision and packaging are separate prerequisites. No existing async Runtime observer is compatible with this foundation's synchronous-only callbacks. The worker entry must eventually be bundled explicitly by `scripts/build.mjs`; its URL alone is not an accepted deployment. These modules never import the parent HTTP/send client or transfer parent sockets, MessagePorts or SDK objects.

Protocol v2 is private to one owned Worker. Encoded **strings only** cross this channel. Commands have exact keys `{v:2,runId,instanceId,generation,type,payload}`; replies add a strictly increasing safe-integer `seq` starting at 1. `instanceId` is host-generated and opaque; generation is positive and safe. IDs are well-formed nonempty strings, at most 512 UTF-8 bytes. No sequence wrap/reset is permitted in a session: exhaustion fails closed with `sequence_exhausted`. Credentials occur only in the initial private `start` payload, never replies, diagnostics, argv or env. The static trusted worker entry/SDK import cannot be selected through IPC.

| Direction/type           | Exact payload                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Host `start` (once)      | `{appId,appSecret,botId}`; appSecret at most 8192 UTF-8 bytes                                                                             |
| Host `ack`               | `{seq}` for one successfully processed current-session reply                                                                              |
| Host `refresh`           | `{requestId}` generated internally by the host                                                                                            |
| Host `dispose`           | `{}`; fences callbacks and requests cooperative close                                                                                     |
| Worker `health`          | `{state,reconnectAttempts,lastConnectTime,nextConnectTime,lastCanonicalEventAt,observedAt,requestId}`; requestId null for passive samples |
| Worker `canonical-event` | Existing strictly validated canonical Feishu message envelope; message events only, cards/comments unsupported                            |
| Worker `fault`           | `{code}` from the fixed host allowlist, never Error prose                                                                                 |
| Worker `disposed`        | `{state:"closed"}`; advisory only, never physical exit evidence                                                                           |

Both senders check encoded bytes **before postMessage**; both receivers check type and bytes **before JSON.parse**. Each frame is at most 1MiB, parsed depth at most 12, total tree nodes at most 4096 and keys per object at most 2048; schema validation rejects extra fields. A receiver cannot undo structured-clone allocation caused by a hostile custom Worker, so the frame cap is not a hard pre-allocation sandbox. Supported worker senders enforce the outstanding budget before posting; trusted host construction is required.

Flow control bounds **outstanding**, not lifetime, traffic to 128 ordinary replies and 2MiB encoded bytes. The worker stores each pending reply's own sequence and byte cost. Only an exact current-run/instance/generation ACK releases that entry once; duplicate past ACK is a no-op, foreign/future/extra-field ACK fails closed. ACK has no caller-supplied byte count or credit. The host ACKs only after schema checks and successful synchronous observer return; a throw/thenable rejects the frame, consumes rejection, fences and disposes. This is process-local processing credit, **not** durable inbox/provider ACK, authorization or delivery receipt. No unbounded event queue is added: an event that cannot fit triggers visible `overload`, fences further publication and is rejected to the SDK dispatcher. There is no silent successful canonical-delivery claim.

Lifecycle capacity is independent of ordinary credit: at most one terminal fault and one advisory disposed frame, each at most 8KiB with the bounded context/allowlist, can bypass exhausted credit. Health keeps one outstanding sample plus one replaceable pending sample; it leaves one frame and 4KiB headroom for event progress. A pending correlated sample is not overwritten by a passive notification. Reserved slots do not authorize further canonical events after failure. Continuous drained traffic has no lifetime frame/byte cutoff; unacknowledged traffic stays bounded and overload is terminal.

The host API is `createFeishuWsHost({runId,generation,onEvent?,onHealth?,onFault?,workerFactory?,startTimeoutMs?,disposalTimeoutMs?})`, returning `start({appId,appSecret,botId})`, `dispose()`, `getHealthSnapshot()`, `getDisposalEvidence()` and **`refreshHealth({timeoutMs?}={})`**. The factory is trusted construction only, must synchronously return an owned Node Worker, and is not a runtime IPC option. Timings default to 10000ms start/5000ms disposal; each allows 5..60000ms. Sync observers remain explicit: asynchronous adapters require a separately reviewed bounded integration.

`getHealthSnapshot()` has no SDK/IPC side effects and is always `freshness:"cached"` after a sample or `"unavailable"` beforehand. `observedAt` is the worker's SDK sample time, `receivedAt` the parent's receipt time, `sequence` the sample reply sequence, and `ageMs` the nonnegative age from observedAt. Cached attempt/last/next times are never presented as a new SDK observation. `refreshHealth` samples public SDK status once in the worker, correlates an internal request ID, and resolves a snapshot with `freshness:"refreshed"`; a sample is evidence at observedAt, not a continuing connected guarantee. Passive notifications are cached samples too. SDK idle maps to host unknown; unavailable public status remains unknown.

Refresh allows one pending request, timeout 5..10000ms (default 1000ms). Typed refusals are `invalid_refresh`, `session_unavailable`, `refresh_busy`, `refresh_timeout`, `refresh_capacity`; protocol/callback/disposal failures reject pending requests with their fixed code. At most 16 timed-out IDs are retained; at capacity further refresh is refused without posting. A recognized late reply is sequenced/ACKed but cannot update cache or resolve another request, and releases its expired-ID slot; an unknown ID or cross-run/generation reply fails closed. Timeout/dispose clears the pending timer; dispose fences all late callbacks. Worker health coalescing may cause a request to time out, which is reported honestly rather than fabricated freshness. Other fixed failures include `invalid_options`, `invalid_start`, `already_started`, `host_unavailable`, `protocol_error`, `overload`, `callback_failed`, `start_timeout` and `cleanup_unconfirmed` diagnostics.

`dispose()` still requires **both** owned Worker terminate-promise fulfillment and actual exit evidence before grade `isolated_worker_terminated`; an advisory reply, kill acknowledgment, timeout or thread ID does not suffice. Unknown cleanup retains the owned handle and cannot spawn again. This proves no future JS/dials from that worker only when all WS/config/handshake resources were created there; it does not prove remote disconnect/receipt, parent HTTP cancellation or parent timer cleanup. Real Node Worker/fake-SDK tests cover delayed/never-settling handshake termination, drained 400-event streams exceeding both old lifetime limits, held/duplicate/foreign/future credit, byte overload, sequence boundary, health coalescing, correlated refresh timeout/late/cross-generation and bounded refresh capacity. No real socket or production wiring is exercised.

## Eligibility and conservative classification

Policy observations must use a fresh current-attempt SDK sample, then revalidate the authority/credential/slot proofs after the await. The offline host's synchronous `getHealthSnapshot()` is cached and alone cannot satisfy that requirement; later Runtime integration must use bounded correlated refresh outside global serial and preserve its observedAt/sequence. Quiet time, logger errors, pong/decode/fragment/ACK logs, business handler failure, ingress gaps, model state, queued work or outbound uncertain never trigger reconstruction.

| Observation                                                                                                                               | Action                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| SDK connected / healthy OPEN                                                                                                              | Observe; never rebuild, regardless of component faults                                             |
| SDK connecting/reconnecting, including a future nextConnectTime                                                                           | Defer to SDK; zero supervisor opens                                                                |
| SDK reconnecting with overdue/absent next time                                                                                            | `sdk_retry_unverifiable`; observe/diagnose only. A stale timestamp is not stopping evidence        |
| Authoritative SDK failed, incident probe unspent, supported disposal proof and current leases                                             | ONE bounded reconstruction; do not classify the cause as transient                                 |
| Reconstruction failed/unknown, or same incident probe already spent                                                                       | Sticky `reconstruction_failed`; no timer-driven second probe                                       |
| Proven local closure, cause unexpected, active source, no disable/replace intent, disposal proof                                          | Eligible; never treat a pause/shutdown/replacement closure as unexpected                           |
| idle plus same-instance trusted unexpected-close receipt and disposal proof                                                               | Same as above; idle alone is unknown, never evidence of stopped retry loop                         |
| No handle plus explicit completed initial failure before any SDK construction, typed local deadline/network category, no active operation | Eligible bounded initial retry                                                                     |
| No handle with no attempt evidence, restart residue, or cleanup unresolved                                                                | Unknown/circuit; no implicit initial connection or replay                                          |
| Typed auth/config/permission rejection                                                                                                    | Sticky circuit `configuration_blocked`; require corrected authority/configuration, not timer retry |

Identity TIMEOUT is an **initial-connection retry**, not post-ready failed recovery. It is retryable only with own stage `identity` and `no_socket_created`: the await failed before SDK construction and a fenced continuation cannot later create WS. A readiness timeout after SDK creation is **not** equivalent; SDK might still be retrying/dialing. Without a disposal capability that proves no future owned WS creation, it enters `cleanup_unconfirmed`.

Reason allowlist: `identity_timeout`, `identity_network_unavailable`, `unexpected_local_close`, `sdk_failed_one_probe`, `reconstruction_failed`, `configuration_blocked`, `unknown`. Current Feishu wrapper only establishes its own identity TIMEOUT reliably; generic TRANSPORT_ERROR is unknown. SDK numeric API errors are configuration/permission blockers unless an explicit versioned allowlist is independently verified. Do not copy arbitrary code, prose, URL, SDK private flags, or raw response into evidence. This design does not patch SDK internals or change SDK retry settings to manufacture eligibility.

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

## Task0: real authority and credential leases

Root `fb00355` already provides `createAuthorityTracker(store)`, `authority.capture(projectId)` and `authority.assertCurrent(proof)` returning the current project or throwing AUTHORITY_CHANGED. Reuse that exact tracker shared with inbox/outbound diagnostics; do not replace it with the earlier proposed capture/check DTO API. It observes committed authority ABA through subscribeCommitted and includes app/owner/status/binding and channel fields. Its WeakMap proofs and Symbol epochs are **process-local**: never persist or revive them. Each startup/attempt recaptures a new proof after examining persistent fences and budget.

The current main secrets wrapper calls `host secrets.get/set`; it does not expose a revision or all-writers invalidation. Add `src/transport-credentials.mjs` around this same wrapper, retaining existing get/set behavior for non-supervised callers. Every app-secret write through the wrapper invalidates active credential leases synchronously **before** awaiting host set. Persist a nonsecret monotonically increasing write epoch and write-intent ID before the host call; commit its acknowledged provider revision after success. The nonsecret record is `{writeEpoch,writeId,phase:"writing"|"acknowledged"|"unreconciled",providerRevision:string|null}`; writeEpoch counts actual wrapper write intents and is not substituted for the host credential revision. providerRevision must itself be nonsecret. Unknown set result, metadata failure or startup write-intent residue is `credential_write_unreconciled`, not success. Do not retry a possibly completed secret write automatically. No secret or secret hash is written to project health, revision metadata, logs or proofs.

A wrapper-only epoch cannot detect an external host writer or A→B→A credential ABA. Re-reading or comparing the current secret value is not a revision lease. Thus automatic reconstruction also requires a **trusted host capability** covering all writes to this app-secret key: either atomic versioned read plus all-writer revision fencing with a lease, or an enforceable exclusive-write namespace lease. Concrete required port:

```ts
hostCredentials.acquire({key,runId,deadlineMs:30000}):
  Promise<{handle:OpaqueHostLease,revision:string,value:string}>
hostCredentials.assertCurrent(handle): void
hostCredentials.write({key,value,expectedRevision,writeId}):
  Promise<{revision:string}> // every host writer participates; no blind external set
hostCredentials.release(handle): Promise<void>
credentials.capture({projectId,authorityProof,signal}): Promise<OpaqueCredentialLease>
credentials.assertCurrent(lease): void
credentials.release(lease): Promise<void>
```

`deadlineMs` above bounds acquisition only; it is not a 30-second lease TTL.
Before integration, the host port must additionally specify its expiry clock,
renewal and revocation notification contract, including prompt cancellation when
the parent is awaiting other work. A lease must remain verified throughout the
60-second stable interval; neither a silent renewal nor an expired lease can
qualify it. That host contract is not implemented by this design or the offline
WS isolation foundation. Its absence must not disable existing explicit legacy
connections, which remain outside automatic supervision.

`assertCurrent` must synchronously validate a live host-issued lease, not merely a local counter. Host writes are rejected/queued until the lease is released, or synchronously revoke it before a changed value becomes visible. Explicit pause/configuration changes invalidate local intent and terminate the old worker promptly, then release the credential lease; they never wait on Runtime.global serial. At lease expiry no success can publish and the WS worker is terminated; expiry itself is not a disposal receipt. The acquisition/secret value is scoped to trusted adapter construction and private WS worker initialization; Supervisor sees only opaque lease identity. Existing secrets.get/set with no such capability remains supported for explicit legacy operation, but **automatic supervision is capability-unavailable**. Do not emulate provider revisions, assume exclusive writes, or treat managed JSON envelopes in a secret value as protection from an external writer copying its epoch.

Task0 must implement real acknowledged wrapper write epochs and wire the shared tracker; its host capability acceptance test is a separate required deliverable. If current Orca cannot supply all-writer revision/exclusion, report the exact unavailable port and request the host integration through master; this is a concrete automatic-mode blocker, not an unexplained permanent circuit. A new process reads durable nonsecret counters/intents, reconciles them against provider version, and captures new authority/credential proofs; it never treats a persisted proof/lease handle as valid. Credentials changed while the app/owner textual fields stay identical must still revoke the attempt.

Single flight is per project and shared with normal startup, manual connect, bind and enable paths. Concurrent automatic triggers join/skip the same attempt; a manual replacement first cancels/fences the old attempt, then waits for disposal evidence. The reservation transaction consumes budget **before** any teardown or network action; commit failure/unknown outcome grants no open permission. A slot cannot be published by an older generation, a foreign expected handle, a cancelled attempt or a changed permit. Do not hold global serial, Store.transact, or the per-project bookkeeping critical section while awaiting network/close/credentials.

## Cleanup evidence and late completion

Add an internal adapter disposal capability, preserving existing close callers that ignore results:

```ts
adapter.disposeTransport({reason,deadlineMs:5000}):
  Promise<{state:"disposed"|"unconfirmed",generation,
    grade:"no_socket_created"|"isolated_worker_terminated"|"fenced_idle_close"|"unconfirmed"}>
adapter.getRecoveryEvidence(): {reason,stage,disposalGrade,generation}
```

Grades are produced by the trusted adapter from actual own operations and pinned lifecycle contract tests, never caller assertions. `no_socket_created` requires fenced identity/readiness continuations and proof no SDK WS was created. `isolated_worker_terminated` requires the parent to observe the actual exit/terminate promise of its owned WS worker, after the SDK failed observation or cancellation. Public failed plus synchronous SDK close cannot mint this grade. `fenced_idle_close` requires a previously settled, non-dialing adapter, no pending attempt and a positively registered unexpected local close whose SDK timers/callbacks cannot create a later owned WS. SDK idle and a synchronous close return alone cannot mint either grade.

Disposed means **no future owned SDK dial or application callback**, not proof all OS socket teardown packets completed. Where that property cannot be proven through the pinned supported interface, return unconfirmed; retain the adapter and permit no replacement. A pending SDK config/handshake after timeout blocks in-process replacement; actual termination of the isolated WS worker can provide disposal even when that SDK operation never settles. No private wsConfig/terminalError read is an implementation shortcut.

Track candidates immediately upon factory construction and keep separate active, pending and retired sets. Retain each candidate until disposal succeeds; a finally block cannot erase an unresolved owner. Abort promptly completes the scheduling waiter, while retained cleanup continues under its generation and bounded deadline. A late ready/result cannot publish, enqueue introduction, bootstrap or flush. It is disposed again if necessary. A cleanup deadline opens circuit and retains the handle; it is not an implicit stop receipt or new retry permission. Release the **global scheduling permit** at that deadline/cancellation, while keeping the per-project cleanup fence and retired handle: unresolved A cannot starve B. Late cleanup completion uses the original generation and may only reconcile A; it cannot reclaim a scheduler permit or publish a connection. Release the global permit by its exact attempt ID once; late A completion cannot decrement or clear a newer B permit. Shutdown reports unresolved cleanup and never lets an old writer persist after worker lock release. Keep a module-owned retired-runtime reference until its owned work settles; do not drop all cleanup references when `active` is replaced. Persist a sanitized cleanup-unconfirmed fence before sealing the writer; a subsequent main instance must refuse automatic startup for that source until verified reconciliation. If this shutdown fence cannot be persisted, retain the worker lock and report shutdown blocked rather than unlinking it and permitting a blind replacement. Eventual verified process termination is a separate host-level proof, not an inference from a timer or a saved closed flag.

## Separating transport from global serial and business initialization

Extract connectNow's lifecycle into runTransportAttempt: identity/SDK connect/retire only. Move its introduction queuing and flush tail back into the **existing explicit initialization flow**, after transport success and current source recheck. They are never reachable from supervisor methods.

`connect`, start/startNow and enable must schedule network work outside Runtime.serial. Use short reservation/commit transactions and per-project task objects. Keep normal new-project initialization/bootstrap semantics in a separate explicit workflow; automatic/manual reconnect performs transport only. Remove the enable path’s forced bootstrap as a reconnection side effect; explicit separately authorized reset/initialization retains its own flow. This is a call-graph change requiring focused bind/start/enable tests, not a rewrite of admission or outbound execution.

Main registers cancellation hooks and supervisor before initial project attempts are launched. An initial attempt is recorded even if no adapter is constructed. A startup failure retains its typed failure and permit; supervisor observes it independently of the connections Map. Do not have main call runtime.start inside global serial with a nested detached attempt that needs the same serial queue to finish. Slow network for A must allow pause A, connect B, status snapshot and unrelated local mutations to finish.

Other existing business work may still use global serial; this slice removes **connection** network waits and supplies immediate transport cancellation before queuing pause. It does not claim to solve all model/outbound queue latency.

## Scheduling, budgets and circuit

Defaults are trusted service policy, not model/project-message input:

- One recursive setTimeout poll every 5000ms; read at most 32 project observations per pass with a rotating cursor. One short scheduling job at a time, one global live bounded replacement, one per project; cleanup_pending is excluded from the global permit count but continues fencing that project. Events only mark a project dirty; they cannot create a second timer/attempt.
- When supervision is enabled, initial construction and subsequent automatic constructions share a cap of **3 starts per project per rolling 15 minutes**. Persist at most the last three reservation timestamps, attempt state/ID, source revision, last observed wall time and next allowed time in `componentHealth.supervision`. A normal readiness flapping cycle does not reset budget.
- Eligible retry delay for attempt index n (consecutive eligible starts since stable success; stable success resets this index but never erases rolling reservation timestamps): `floor(min(30000,2000*2**(n-1))*(0.5+random()))`, clamped to 1000..30000ms. random must be in [0,1); clock/timers/random are injected in tests. SDK next retry always wins ownership; its deadline expiring does not transfer it.
- Budget exhaustion opens circuit with 15-minute cooldown; at expiry permit **one** half-open attempt only if fresh eligibility and disposal evidence remain valid. Reset the circuit only after 60 seconds continuously observed SDK connected under unchanged permit, not because a ready callback or a quiet interval occurred. The rolling 3-start cap still applies. Disabling/re-enabling the flag or changing authority does not erase existing reservation timestamps. Disabled supervision creates no automatic attempt; the normal explicitly authorized startup path remains distinct and must still honor unresolved cleanup fences.
- A failed-incident reconstruction probe is durably consumed before retirement/open. Same incident means the original active generation and its successor until 60 seconds verified stable connected; a reboot, changed attempt ID, short ready period or cooldown does not replenish it. A second independent incident after stable success can spend one probe only within the unchanged rolling cap.
- Auth/config, reconstruction_failed, authority/credential/health capability unavailable, or cleanup_unconfirmed are sticky and do not half-open on a timer. They need corrected trusted configuration/revision, verified capability/evidence, or explicit existing operator control. No new model-facing reset-circuit method is provided.
- Persisted timestamps use wall time; scheduler durations use its monotonic timer. Backward wall time compared with persisted observation opens `clock_invalid`; forward jumps/sleep only make a deadline due, never establish eligibility/stop. No catch-up bursts.

`start()` is idempotent, schedules its first poll after 5s and unrefs the timer. Disabling supervisor clears it, synchronously fences all attempts and stops admission of retries. clearTimeout handles and AbortControllers belong to this main instance. `close()` cancels them before main awaits Runtime/network jobs; no callback schedules after the closed flag. `Runtime.close` fences immediately, drains transport ownership before closing the writer, and main drains diagnostics before releasing its existing worker lock.

On process restart, restore budget/cooldown and source revision, not pending timer handles, successful socket labels or stale permits. In-flight/unreconciled reserved attempts become `interrupted_unreconciled` circuit; never replay an attempt because there is no handle. Normal explicit startup can create its one tracked initial connection only after the prior worker’s termination/lock ownership is established; unresolved disposal diagnostics remain visible and cannot be erased by restarting. Observation read and timer callbacks cannot reset durable budget.

## Trusted reconciliation of persistent cleanup fences and locks

Persist `cleanupFence={fenceId,projectId,attemptId,generation,ownerRunId,hostProcessInstanceId,workerInstanceId?,state,reason,createdAt}` before sealing the writer. IDs are nonsecret instance correlation, never an authority proof. `hostProcessInstanceId` must distinguish PID reuse using a host-issued birth nonce/start identity; a PID or stale lock file is insufficient. For an isolated WS worker terminated in this process, the parent creates an internal termination receipt bound to fenceId/runId/worker instance after observing actual exit. No caller-supplied JSON receipt can clear a fence.

Cross-process reconciliation is an explicit trusted host contract, not a timer:

```ts
hostProcesses.verifyTermination({hostProcessInstanceId,ownerRunId}):
  Promise<{state:"terminated",receipt:OpaqueHostReceipt}|{state:"alive"|"unknown"}>
hostProcesses.assertTermination(receipt,{hostProcessInstanceId,ownerRunId}): void
Runtime.reconcileTransportCleanup({fenceId,terminationReceipt}):
  Promise<{state:"cleared"|"still_blocked",reason}>
```

A new run acquires the existing exclusive worker lock through the host's verified ownership/liveness protocol, reads the fence, obtains a fresh termination attestation for the **entire prior host process** (covering its child workers), and atomically CASes the exact fence ID/owner/generation to cleared. It then captures new authority and credential leases before any initial/reconstruction attempt. Clearing never resets attempt timestamps, spent-incident probes, business receipts or uncertainty. Same-process recovery instead requires the retained owned Worker handle's actual termination receipt; killing an arbitrary PID/worker ID or accepting a supplied boolean is forbidden.

If the old owner is alive, request guarded termination through the trusted host and wait for its attestation; unknown remains `termination_unverified`, with a diagnostic naming the missing host capability. If the host lacks verification, master can obtain an authenticated operator/host stop-and-restart attestation for the exact process instance, then run the same CAS path; no automatic file deletion or TTL clearance. This specifies a resolution procedure rather than a permanent unexplained block.

If a shutdown cannot persist its cleanup fence, retain the worker lock and return `shutdown_fence_store_failed`; the trusted host must confirm old process termination before transferring lock ownership. The new owner treats unclean/missing-finalization lock transfer as a durable `previous_shutdown_unverified` fence **before** creating any WS worker. If that write or lock ownership check fails, it starts no transport and reports the exact Store/host blocker. A lock's existence/absence alone never attests cleanup. No late old Runtime writes are allowed after either successful fence commit/writer closure or verified host process termination.

## Success, diagnostics and rollout

Success requires a newly constructed adapter, fulfilled connect, fresh SDK connected snapshot, unchanged source permit, successful generation/expected-slot CAS publication, and confirmed retirement of the previous owner. Unknown capability/idle/failed is not success even if connect Promise resolves. Keep attempt success separate from stable circuit reset at 60s.

Persist only fixed state/reason enum, generation, bounded counts/timestamps and pseudonymous revision IDs. States: disabled/observing/waiting/running/cooldown/circuit/cleanup_pending/stopped. Reasons include eligibility values plus sdk_owned_retry, reconstruction_failed, credential_write_unreconciled, credential_capability_unavailable, credential_lease_expired, termination_unverified, shutdown_fence_store_failed, previous_shutdown_unverified, budget_exhausted, authority_changed, authority_capability_unavailable, health_capability_unavailable, cleanup_unconfirmed, interrupted_unreconciled, store_unavailable, clock_invalid. No raw errors, message text, URLs, app/owner identities or credentials in supervisor view. Transport success leaves ingress faults, existing delivery/turn records, outbound uncertainty and their original targets untouched.

Rollout is a master-reviewed, separately deployed flag `transportSupervisionEnabled` default false. Begin with offline fault tests and local observe-only diagnostics; enabling actual replacement requires authority/credential lease, failed-incident probe accounting and isolated-worker disposal contract acceptance for that path. Trial one explicitly enabled project with strict counters and no business sends on supervisor attempts. Observe-only is diagnostics, not a claim recovery works. Rollback disables and drains supervisor, retains budgets/faults/uncertain records, and leaves the reviewed health projection active. It neither restores old state snapshots nor invokes manual connect/bootstrap as a fallback.

Acceptance must prove actual eligible adapter replacement, old owner retirement, no business replay/sends, responsive cancellation and exactly ONE reconstruction for a common post-ready failed incident, followed by a sticky circuit if that probe fails. This slice does not establish durable pre-ACK receipt, recover missed messages, resolve uncertain outbound, resume provider turns, or identify the original network root cause.
