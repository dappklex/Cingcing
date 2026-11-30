# Durable Feishu receipt reconciliation and independent health

Date: 2026-11-14. Status: read-only incident review and proposed implementation slices; no production fix, recovery, resend, or deployment performed by this review.

## Evidence and limits

The coordinator reported two owner texts visible remotely but absent locally. The newer message was manually inspected and admitted once; its task started and generated a reply. That reply's outbound request timed out and is persisted as `uncertain`, without a provider message ID. The older text remains unadmitted. These are separate ingress and egress observations. Neither message may be replayed by this work, and the uncertain reply must not be resent automatically.

The reported misses precede the coordinator's later connection-health reload. All active projects subsequently reported transport connected. This does not establish that a post-reload event was lost, and does not identify a network, provider, SDK, or process root cause. No remote API, private logs, messages, credentials, or live configuration were read for this review. Incident identifiers, project names, and message contents are omitted here.

Reviewed committed connection fix `5b11097`, current parent source observed at HEAD `60aaba46d458bd153ef9b00babc3245e18f7d12e`, and its working-source recovery handlers. The parent changed during review; line numbers below are navigation anchors from the observed source, not an assertion that working handlers are committed in that HEAD. Installed local SDK is `@larksuiteoapi/node-sdk` 1.76.0; statements about SDK behavior describe the installed source, not an unverified pristine upstream distribution. This child remains based on `e7010e7`; production files are unchanged.

| Location | Established behavior | Consequence |
| --- | --- | --- |
| `src/feishu.mjs:264`, `dispatch`; message handler around 303 | Schedules `onMessage` but returns `{}` immediately. `eventSeen` updates `lastEventAt` and reports connected before parsing or durable admission. | Observed event, callback success, durable receipt, and authorized task admission are distinct evidence. |
| Installed SDK `lib/index.js:101076`, `invokeWithHandle`; around 102944, `respPayload` | Dispatcher awaits the registered callback. WS awaits dispatcher, then constructs response code 200; a thrown callback produces code 500. Fragment errors can return before dispatch. | Returning from the application callback before persistence permits an ACK before durable receipt. A failed callback's response is not a demonstrated provider redelivery guarantee. |
| `src/runtime.mjs:315–344`, connection callbacks; connect completion around 385 | Generation checks reject stale connection callbacks. Current `connected` health and connection completion clear project `lastError`. | The recent lifecycle ownership fix is useful, but the shared error field can hide an ingress or outbound warning while its durable record remains unresolved. |
| `src/runtime.mjs:1226`, `incoming` | Rechecks authorization at admission; ordinary text inserts event/message/queued delivery together. Dedupe key is project plus message/event ID. `sessionInput` precedes ordinary text admission. | This is useful task admission, not a separate durable inbox before ACK. Historical commands must be excluded before this path. |
| `src/feishu-inbound.mjs`, `parseFeishuInbound` | Validates message time fields but the canonical event does not retain provider creation time. | Reconciliation needs validated original time distinct from local observation/admission time; it cannot reconstruct history age from local timestamps. |
| Working `src/main.mjs:378`, `inspect-inbox`; 475, `recover-inbox` | Inspection uses captured owner and inferred private chat, reads one page, and stores short-lived in-memory observations. Recovery supplies the **current** owner as actor and hardcodes p2p. Observation has no owner/app/authority revision. | An observation obtained before an owner change can be attributed to the replacement owner. A remote result also needs a current source-binding check after the await. |
| `src/runtime.mjs:3295–3340`, outbound send/result | Sends local outbound ID as `uuid`; success stores external ID; timeout or other uncertain failure persists `uncertain`. | Connection success cannot resolve a send outcome. This review found no verified lookup-by-UUID receipt contract. |
| `src/core.mjs:138–198`, `Store` | Serial whole-state transaction; private temporary file, file sync, rename, then in-memory publication. No parent-directory sync in this path. | Useful process-crash persistence; not proof of all power-loss guarantees. Do not place network pagination or model work inside this serial transaction. |

Source paths for persistence are configurable state directory, defaulting to `~/.local/share/cingcing`, `state.json`, `worker.lock`, and the optional conversation journal `conversations.sqlite` (`src/main.mjs:75`, 324). Those files were **not read**. The conversation journal is not presently an independent pre-ACK ingress WAL. Source shows sanitized transport error reporting and host console diagnostics; no separately durable receive-stage audit or historical coverage watermark was found. Host log retention and remote delivery guarantees remain unverified. Enabling raw SDK debug would expose event payloads and is not a diagnostic recommendation.

## Repeatable local evidence

Two temporary tests passed with `node --test --test-concurrency=2 /tmp/cingcing-ingress-ack-review.test.mjs` (2 passed, 0 failed). Both use fake bot identity, fake messages, no sockets, and no credentials:

1. Actual `FeishuConnection` plus installed SDK `EventDispatcher`: hold the asynchronous `onMessage` at a barrier. `dispatcher.invoke(..., {needCheck:false})` returns `{}` while the handler has entered but its simulated durable commit is still false. Releasing the barrier permits completion. This reproduces application acknowledgment ordering, not a real socket ACK or the incident itself.
2. Register the actual working-source `inspect-inbox` and `recover-inbox` handler bodies in a fake host. Block the fake list response, replace owner A with owner B, then return an ordinary text from A. Inspection caches it; recovery calls fake `runtime.incoming` with actor B and p2p. This demonstrates authority reattribution at the handler boundary; a real model/task was never invoked. If these working handlers have moved, locate by handler name rather than line number.

The appendix preserves the reproducer so the temporary file is not the sole evidence artifact. No fix was attempted: these assertions intentionally confirm current behavior, rather than asserting the desired future policy.

The owner-reattribution boundary is an important authorization defect in the reviewed working recovery handlers (P1); the fake test demonstrates the unsafe actor reconstruction, not an observed production owner change. The pre-durable ACK window and shared error clearing are independently established design defects, without evidence identifying them as the cause of this particular incident. Until hardened, cached observations must not survive an authority change for recovery purposes.

## Choice and invariants

Three approaches were considered. Better connection labels alone are small but cannot close the durable receipt gap. Repeated history import through synthetic incoming events adds operational risk and does not establish source authority or a contiguous watermark. Recommend a durable receipt boundary plus bounded, initially read-only history reconciliation, sharing the same canonical source key with realtime admission. Automatic historical execution is a later, separately reviewed opt-in slice.

Required invariants:

- Transport connected means only transport connected. It proves neither inbox coverage nor model availability, task completion, or outbound delivery.
- Preserve immutable original sender, app/bot, chat kind, chat ID, provider message ID, original creation time, and source binding. An operator or a later owner cannot become the original author by reconstruction.
- Each source message can produce at most one local business admission across realtime, history, restart, overlapping pages, and concurrent scans. Identical text with different message IDs is not a duplicate; identical message ID with conflicting immutable content is a quarantined conflict.
- Never replay accepted/started/uncertain tasks. Historical slash commands, card actions, decisions, resets, target changes, and unsupported media are observation-only. History does not call `sessionInput` or fabricate incoming/card events.
- Never move an accepted delivery to a new selected session. Its target, anchor, authorization origin, and request identity remain pinned. Uncertain outbound is not proof of unsent.
- All operations are bounded. No network request, model execution, or wait for a delivery occupies the global runtime queue or storage transaction.

## Source authority and durable records

Introduce internal, versioned DTOs, not model-supplied routing parameters:

```text
SourceBinding = { bindingId, projectId, appIdentity, tenantIdentity?, botOpenId,
  chatId, chatType, ownerOpenId, authorityRevision, protocolVersion }
IngressReceipt = { receiptId, sourceKey, bindingId, authorityRevision,
  originalSender, messageId, eventId?, originalCreatedAt, observedAt,
  receivedAt, origin: realtime|history, messageType, normalizedParts,
  canonicalContentHash, disposition, admissionId? }
ScanLease = { scanId, bindingId, authorityRevision, queryVersion,
  intervalStart, intervalEnd, cursor?, generation, expiresAt }
```

The canonical source key is `(provider endpoint/app identity, tenant when established, external chat ID, external message ID)`. Do not use owner, project ID, text, or event ID as the only uniqueness key. A separately unique source-to-project admission association prevents reassociation from causing a second submission. Distinguish message edits/reactions from first receipt; conflicting revisions never silently replace already admitted text. Migration must index existing messages/deliveries and retain their legacy dedupe checks: a fresh receipt table is not permission to replay old data.

`authorityRevision` changes on owner, credential/app identity, endpoint, private binding, group authorization, pause/re-enable, and channel changes. Connection generation fences callbacks and active scans separately; reconnecting the same source does not create a new executable history epoch. Tokens/proofs bind both revision and current generation where applicable. A captured response is rejected if the source changed during the await, including revoke then regrant. Original sender must equal the originally observed sender and the currently authorized owner for executable owner messages. Missing or inconsistent chat kind/identity is rejected, never inferred as private from absence.

Private bindings require same-bot, same-owner, exact-chat evidence from a validated realtime event or independently verified provider response. A historic outbound record alone is not a current binding: verify original app, recipient, endpoint and chat, then compare current authority. Group bindings require current active project, enabled chat allowlist, owner identity, and canonical bot-mention policy. Missing historical mention evidence means no group import. A scan may cover only explicitly authorized source bindings; it cannot discover arbitrary chats or acquire new permissions.

A related operator boundary remains separate: changing the global default does not override an existing p2p `chatTargets` entry. The deployed optional `default-target.chatId` guard intentionally accepts enabled groups only. A future owner-private operator selection needs independently proven private binding and current owner authority; do not add the private chat to the group allowlist, synthesize an inbound/card event, or change historical delivery targets. This review leaves `e7010e7` unchanged.

Payload storage must use the existing private-state protections and bounded retention. Keep only normalized data needed for pending admission, plus a bounded audit digest; do not retain SDK request objects, headers, access tokens, or unrelated chat history. Rejected unauthorized messages need only a disposition/hash sufficient for coverage and duplicate handling, not a retained body. Settled receipts retain bounded dedupe tombstones for the supported reconciliation horizon; reject scans older than the retained boundary instead of silently losing duplicate protection. Configure explicit disk capacity and retention; capacity failure is visible and cannot advance coverage.

## Precise proposed interfaces

These are internal contracts for the next tasks, not new routes implemented here. Operator routes retain existing host route authority, strict argument validation, and source ownership checks.

| Interface | Result and boundary |
| --- | --- |
| `receiptStore.recordRealtime(bindingSnapshot, normalizedEnvelope)` | Atomic insert-or-verify, returns `durable`, `duplicate`, or durable `rejected` disposition. Conflicting identity/content returns `conflict`; unavailable storage throws sanitized typed failure. It schedules later admission without awaiting model execution. |
| `inspectInbox({projectId,bindingId,after,until,cursor?}, signal)` | Read-only remote bounded page, returns scope/version-bound observation proof, typed coverage result and opaque next cursor. No task, selection, or message-status mutation. The proof binds original sender, exact source, content hash, observed range, expiry and revision; no caller-provided actor substitution. |
| `planInboxAdmission({observationProof, messageIds})` | Returns exact proposed ordinary messages and blockers without mutation. Historical commands/media/unknown identity are ineligible. Proofs are opaque local IDs or authenticated payloads, never trusted client claims. |
| `commitInboxAdmission({planId,expectedAuthorityRevision})` | Separate operator-authorized operation; revalidates current authority and exact cached immutable source at the short mutation boundary. Returns per-ID `already_admitted`, `queued`, `rejected`, or `stale_proof`. Never calls synthetic inbound/session commands. |
| `reconciler.scan(bindingId,{budget,signal})` | Passive scheduled coverage scan, lease CAS and durable receipt/disposition/checkpoint transaction; no business admission by default. Reports incomplete, throttled, revoked, capacity, or capability-unavailable explicitly. |
| `admissionQueue.project(receiptId)` | Current shared incoming authorization policy; atomic link to one admission and pinned target. Runs separately from receipt/scan acknowledgment. A projection crash cannot submit twice. |
| `inspectOutbox({projectId,outboundId,cursor?}, signal)` | Read-only exact-origin receipt investigation; returns evidence grade, bounded inspected range, and candidates. Does not mutate `uncertain`, resend, or change routing. |

For storage, use a dedicated durable inbox API, backed by a reviewed local transactional store. Reuse the current SQLite infrastructure only after its actual lifecycle/durability API is checked; do not assume the optional journal already supplies this contract. Receipt persistence and admission projection may cross databases: use an idempotent projection key stored atomically with the existing event/message/delivery transaction, then mark the receipt linked. A crash between these commits must discover the already linked delivery. Never claim cross-file atomicity. Watermark advancement can follow durable receipt/disposition storage even while projection is pending, but pending projections remain restart-discoverable and visible in health.

## ACK and background admission

For realtime ordinary message callbacks, return a Promise that resolves only after bounded local receipt commit (including a durable rejection disposition when appropriate). Do not await `flush`, model work, target discovery, history requests, or outbound API calls. Concurrent duplicate callbacks join the same bounded commit or read its committed receipt. Cards keep their distinct acknowledgment deadline and command policy; do not change all dispatchers to await the whole runtime handler.

Storage errors, deadline expiry, or queue capacity must not resolve as receipt success. Return a sanitized failure that the pinned SDK maps to its failure response; record an independent ingress degradation. Cancellation/deadline must fence any late completion, so a timed-out operation cannot create an unlinked job later. Even if a late durable insert exists, it is idempotent and discoverable on restart. Test the full SDK response construction, not just a returned handler Promise. Provider retry timing/availability is unknown; bounded history reconciliation is still necessary. A process crash after durable commit but before ACK may cause duplicate events, handled by the same source key.

Use a per-source bounded receipt worker; proposed starting limits are 256 pending callbacks, 1 MiB normalized envelope and 200,000 UTF-8 bytes per text body, with existing application text limits checked again before admission. These are explicit capacity errors, never silent truncation. Retain the original accepted user text verbatim. They require fixture tests before release, not a provider-size guarantee. Use a bounded local commit deadline initially 1 second; an implementation must show it fits the pinned event acknowledgment behavior under expected load before enabling this mode. Failed writes never become healthy because the socket reconnects.

## Reconciliation, pagination, and crash behavior

Bootstrap is explicit: record an installation/authorization anchor and start passive coverage there. Existing installations without a verified anchor start `coverage_unknown`; they require an operator-selected finite audit interval. No omitted `since` that silently scans or executes all history. Automatic recovery, if later enabled, applies only to ordinary eligible post-opt-in messages in the same authority epoch. Pre-anchor messages remain inspectable only with explicit bounds, never automatically executed. The already recovered incident message must resolve to its existing admission; the older message stays observation-only unless separately authorized.

Each scan captures a finite `[after,until)` interval using an injected clock and a provider visibility-delay allowance. Do not infer completeness from a message timestamp, chat quietness, the newest result, or a successful single page. Time units must be normalized: SDK list boundaries use seconds, canonical times use validated integer milliseconds; request inclusive overlap when precision is coarser and locally filter the exact interval. Tie timestamps across pages require source-ID dedupe. Only mark an interval covered after every page has committed valid receipts or durable policy dispositions and the provider pagination contract is satisfied. A concurrent new realtime message cannot move this watermark past an unscanned hole.

Proposed initial sweep limits: page size 50, at most 10 pages, 2 MiB decoded page and 8 MiB cumulative data, 30-second wall budget, one request in flight per binding, two across the worker. Global and per-app token buckets honor validated provider retry-after and jitter; start at one scan request per second per app, reduce on throttling. Run periodically (initially 60 seconds) and after reconnect; coalesce triggers, do not stack scans. These are conservative local defaults, not claims about provider quota. Stop with `partial` and resume the same finite interval later when any budget expires. Retention/capacity boundaries cannot be crossed by unlimited cursor accumulation.

Enforce response bytes at the HTTP client boundary before unbounded buffering/JSON decode, as well as after canonicalization; checking only the materialized SDK result is insufficient. Apply a per-request deadline bounded by the remaining scan wall time (initially at most 5 seconds). If the installed SDK cannot expose cancellation/response limits for this route safely, add a reviewed bounded transport adapter or return capability-unavailable; do not claim a hard memory bound from page size alone. `inspectInbox` and `inspectOutbox` use the same per-request/page/range limits and token buckets. Require explicit finite ranges for the first page and reject a cursor whose bound range differs.

The cursor is an opaque server-side handle bound to app, chat, owner, query/version, interval, revision, lease generation and expiry, not a caller-reusable raw provider token. Persist page digest and previous token; detect repeated tokens, non-progressing pages and malformed `has_more`/token combinations. A nonempty next token is not itself proof of progress. Detect lease expiry before commit. Verify precise provider pagination/retention semantics in a separate capability test; if a stable exhaustive interval is unsupported, label coverage `best_effort`/`unknown`, never claim a loss-free watermark. Use overlap on subsequent sweeps for delayed visibility; delay and overlap improve detection but do not prove eventual completeness.

The algorithm is: acquire short per-binding lease and authority snapshot; release locks; issue one bounded remote request; normalize/validate outside global locks; enter a short transaction, recheck current active/owner/chat/mention authorization, authority revision and lease; insert unique receipts/dispositions and page checkpoint together; release; schedule a later page or admission worker. Revocation during a request fences its result. Abort/close must release/fence leases and queued callbacks; a physically unresolved remote read cannot publish a result into a new generation. Slow scans must not delay pause/revoke operations or other projects.

| Crash/failure point | Restart behavior |
| --- | --- |
| Before durable receipt, before ACK | No admitted task; coverage remains unknown/pending. Redelivery/history can insert once. |
| After durable receipt, before ACK | Duplicate callback returns the committed result; projection uses unique admission key. |
| After history response, before page commit | Same interval/page can be fetched again; no watermark progress. |
| After page commit, before next request | Resume persisted finite interval and cursor; overlapping sources dedupe. |
| After queued delivery commit, before receipt link | Projection finds unique existing admission; does not create another delivery. |
| After accepted/turn-started/uncertain | Preserve terminal submission uncertainty and pinned origin; no task replay. |
| After scan checkpoint, while projection pending | Enumerated coverage and pending admission are separate states; restart drains linked/idempotent projections. |
| Permission/owner/app change during request | Reject stale result; invalidate lease and proof; do not reattribute or advance coverage under the new epoch. |

## Independent health and read-only outbound inspection

Replace a shared clearing error string with typed component facts. Connection callbacks can clear only the transport error owned by that generation; they cannot clear another component's issue. Preserve legacy display compatibility by deriving an aggregate label with actionable component details.

```text
transport: connecting|connected|reconnecting|closed + generation, lastTransitionAt
ingress: unknown|observing|covered|partial|blocked + lastEventObservedAt,
  lastReceiptCommittedAt, coveredIntervals, pendingCount, errorCode
execution: queued/blocked/accepted/uncertain counts + oldestAge (existing records)
egress: pending/sending/sent/uncertain counts + oldestUncertainAt, errorCode
```

`covered` always names its source revision and bounded historical interval, not a permanent delivery guarantee. A quiet chat is not unhealthy simply because no event arrived. Failed/unauthorized/rate-limited history reads are `unknown` or `partial`, not proof of no missing messages. Worker `ready` may continue to mean service startup complete, but must display transport count and unresolved receipt/delivery warnings independently. A later `connected` event must leave an outbound timeout and its count visible. Store sanitized stage codes, counters, bounded durations, generation and pseudonymous source correlation; never raw SDK errors, event text, tokens, headers, credentials, or full paths in diagnostics.

`inspectOutbox` loads the **original** outbound attempt: bot/app identity, provider endpoint, exact destination chat or proven original private recipient, reply anchor if any, local outbound UUID, content hash/type, send timestamp, and attempt outcome. It must not substitute the current owner, global default, selected session, or a new chat binding. If legacy data cannot establish the original destination or app, return `origin_unverifiable`; do not broaden to all accessible messages. Revalidate authority before and after any read. A revoked source cannot be inspected/imported under a replacement owner's credentials.

Where `externalId` is known, an exact provider get plus verified sender/app/chat and content receipt can confirm that specific message. Without it, bounded history search can produce **candidates**, but identical text, approximate timestamp, reply text, or a matching content hash alone cannot establish that the local UUID's request succeeded. The local UUID is passed in send requests; this is not evidence that list/get returns it or supports reverse lookup. Until the pinned provider contract proves an authenticated UUID-to-receipt correlation, report `candidate_only`. No arbitrary raw remote endpoint input is accepted.

Inspection results: `receipt_confirmed`, `candidate_only`, `not_found_in_scanned_window`, `inconclusive`, `origin_unverifiable`, `authority_changed`, or `capability_unavailable`, always with explicit scan bounds and completeness grade. Absence in a bounded window cannot prove unsent. API timeout is `inconclusive`; do not resolve the outbound record. A future separate receipt-import action may CAS an exact `uncertain` attempt to sent only with strong provider receipt evidence and unchanged original binding, preserving the audit trail. It must not send. Any eventual operator-authorized resend is a distinct reviewed action with duplicate risk disclosure, never an automatic retry of this incident.

## Narrow TDD implementation slices

Implement separately with fake clocks, temporary stores, actual pinned dispatcher/WS framing where relevant, fake remote transports and fault injection. Use `node --test --test-concurrency=2` with focused test files; no real API, model, credential, or private history. Every slice starts with a failing assertion for its own policy and keeps current private-owner behavior and group selection tests.

1. **Component health only:** focused runtime/panel tests: timeout outbound remains uncertain and visible after connected/reconnect; stale generations cannot clear current transport errors; worker ready does not report all pipelines delivered; quiet chat stays unknown without a false failure. Preserve existing startup/lifecycle ownership tests. No recovery behavior.
2. **Durable realtime receipt boundary:** new receipt-store/dispatcher tests plus focused runtime integration. Block local persistence and assert no success response before commit; inject write failure, capacity, late completion, duplicate callback, close and restart. Actual SDK WS failure response must be observed with fake socket frames. A slow delivery/model and an unrelated store mutation must not delay the local receipt acknowledgment. Migrate/import existing dedupe evidence before enabling admission.
3. **Safe manual inspection/proofs:** replace the vulnerable working recovery boundary with source-bound proof/plan APIs. Owner A→B, pause, app swap, group revoke/regrant during list all fail closed. Unknown/private chat kind, missing group mention, changed hash, expired proof, forged source/cursor and unsupported body reject. Historical `/new`, `/clear`, `/owner`, `/sessions`, `/agents` never reach command execution. Existing admitted IDs return existing admission; equal text/different IDs remain distinct observations. Selection and accepted origins never change.
4. **Passive bounded coverage:** new reconciler tests with two pages, timestamp ties, seconds conversion, delayed visibility overlap, repeated cursor, empty/nonprogress page, malformed response, retention gap, limits, throttle, aborted read and crash at every page/checkpoint boundary. Assert no deliveries whatsoever. Revocation takes effect while network is stalled; another project still progresses. No first-install full-history execution.
5. **Separate admission projection:** explicit manual plans first, automatic post-anchor opt-in only as another reviewed substep. Interleave realtime/history and restart after delivery commit but before receipt link; assert one task admission and no resubmission of accepted/uncertain. Reuse shared current incoming authorization, but historical commands bypass all command paths by refusal. Pin selected target at first admission; unavailable target blocks rather than redirects.
6. **Read-only outbox evidence:** fake exact get, duplicate same-text candidates, missing UUID correlation, changed app/chat/owner, TIMEOUT during inspection, partial pages and receipt hash mismatch. Assert zero send calls, zero outbound status mutations, no task replay, no text-only success claim; separately test a future strong-receipt CAS action only if provider evidence supports it.

Suggested modules are a small `ingress-receipts` persistence contract, a pure source/proof validator and a bounded `inbox-reconciler`, wired at existing Feishu/runtime/main boundaries in separate changes. Do not expand the conversation adapter, modify Codex budget contracts, or assume a new journal API. The first deployable slice should be health separation, followed by passive inspection/receipt staging; automatic recovery remains off until the crash/dedupe/authority tests pass independent review.

Rollout requires no change during this review. Future deployment starts in read-only shadow audit for explicit source bindings, shows exactly which interval is covered, and compares only operator-confirmed evidence. Permission or retention capability missing means unavailable, not a permission change. Disabling reconciliation stops scans without deleting dedupe receipts/checkpoints or rewinding a watermark into executable history. None of these changes adopts existing provider/TUI sessions, changes old chat targets, or resolves outbound uncertainty without receipt evidence.

## Appendix: local fake-only reproducer

Save the following as a temporary `.test.mjs`, pass a source checkout with its installed SDK, and run `CINGCING_REVIEW_SOURCE=/path/to/checkout node --test --test-concurrency=2 /tmp/ingress-review.test.mjs`. The second test intentionally depends on the reviewed working handlers being present. It evaluates only those two handler definitions with fake dependencies; it does not activate the plugin.

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
const root=process.env.CINGCING_REVIEW_SOURCE;
assert.ok(root);
const {FeishuConnection}=await import(pathToFileURL(join(root,'src/feishu.mjs')));
const {EventDispatcher}=await import(pathToFileURL(join(root,
  'node_modules/@larksuiteoapi/node-sdk/lib/index.js')));

test('callback returns before durable application receipt',async()=>{
  let dispatcher,release,committed=false,entered=false;
  const barrier=new Promise(r=>release=r);
  const sdk={AppType:{SelfBuild:0},EventDispatcher,
    Client:class {request=async()=>({code:0,bot:{open_id:'fake-bot'}})},
    WSClient:class {
      constructor(o){this.o=o}
      async start(o){dispatcher=o.eventDispatcher;this.o.onReady()}
      close(){}
    }};
  const c=new FeishuConnection({appId:'fake-app',appSecret:'fake-secret',sdk,
    onMessage:async()=>{entered=true;await barrier;committed=true}});
  await c.connect();
  try {
    const result=await dispatcher.invoke({schema:'2.0',
      header:{event_id:'fake-event',event_type:'im.message.receive_v1'},
      event:{sender:{sender_type:'user',sender_id:{open_id:'fake-owner'}},
        message:{message_id:'fake-message',chat_id:'fake-chat',chat_type:'p2p',
          message_type:'text',content:JSON.stringify({text:'fake text'})}}},
      {needCheck:false});
    assert.deepEqual(result,{});
    assert.equal(entered,true);assert.equal(committed,false);
  } finally {release();await new Promise(r=>setImmediate(r));await c.close()}
  assert.equal(committed,true);
});

test('cached observation can be reattributed after owner changes',async()=>{
  const source=await readFile(join(root,'src/main.mjs'),'utf8');
  const start=source.indexOf('    handle("inspect-inbox",');
  const end=source.indexOf('    handle("retry-blocked",',start);
  assert.ok(start>=0 && end>start);
  const handlers=new Map(), observations=new Map();
  let current={id:'fake-project',ownerId:'fake-owner-before',status:'active'};
  let release,entered,admitted;
  const gate=new Promise(r=>release=r), called=new Promise(r=>entered=r);
  const connection={call:async(_name,fn)=>fn(),client:{im:{message:{
    list:async()=>{entered();await gate;return {data:{items:[{
      message_id:'fake-remote-message',chat_id:'fake-chat',msg_type:'text',
      sender:{sender_type:'user',id_type:'open_id',id:'fake-owner-before'},
      body:{content:JSON.stringify({text:'fake ordinary text'})},
      create_time:'1700000000000'}],has_more:false}}}
  }}}};
  const runtime={project:()=>current,
    connections:new Map([['fake-project',connection]]),
    incoming:async(_id,event)=>{admitted=event;return event}};
  const store={snapshot:()=>({messages:[{projectId:'fake-project',
    direction:'inbound',source:{chatType:'p2p',chatId:'fake-chat',
      messageId:'fake-previous'}}]})};
  new Function('handle','runtime','store','inboxObservations',source.slice(start,end))(
    (name,fn)=>handlers.set(name,fn),runtime,store,observations);
  const pending=handlers.get('inspect-inbox')({id:'fake-project',since:1700000000000});
  await called;current={...current,ownerId:'fake-owner-after'};release();
  assert.equal((await pending).items.length,1);
  await handlers.get('recover-inbox')({id:'fake-project',messageId:'fake-remote-message'});
  assert.equal(admitted.actorId,'fake-owner-after');
  assert.equal(admitted.chatType,'p2p');
});
```

## Current-handler ingress display recovery amendment

Only Runtime's existing registered MESSAGE callback may retire a current ingress
blocking fault: its own normal `incoming` call must settle to `received` or
`duplicate`, the callback must have started on the installed active connection,
and that exact connection/generation must remain current at recovery commit.
No new adapter/public producer is introduced. Direct operator/recovery calls to
`incoming`, ignored foreign input, card/comment results, missing result capability,
readiness, generation changes, parsed diagnostics and canonical timestamp updates
alone do not clear the fault. This is a display receipt fact, not Agent acceptance,
business completion, remote delivery coverage or a reason to replay anything.

Runtime holds a private WeakMap observation token per constructed connection.
Every guarded ingress `markError` advances it synchronously before queuing fault
persistence, including a caught handler rejection. A message captures its token
at callback entry and rechecks it inside the short recovery transaction; any later
observed ingress failure fences that older success, even for identical/decreasing
wall clocks. Old/replaced/paused/closed callback identities cannot recover health.
The token is process-local, never stored or accepted through IPC/model input.

Recovery moves the sanitized four-field fault to one bounded `ingress.lastFault`
(stage/code/generation/at), then clears only `ingress.fault`. It clears legacy
lastError/lastErrorStage only when that string is owned by ingress. Execution,
transport, egress/uncertain records and private sender diagnostics are untouched.
The display still uses its existing canonical-observation evidence; missing SDK
snapshot capability never becomes a fabricated connected/coverage claim. A
reconnect alone retains both blocking fault and historical metadata until the
new registered handler meets the full criterion.
