# Isolated Feishu adapter: bounded asynchronous parent completion

Status: independently reviewed; only Tasks 1–2 are assigned for implementation. Later consumers require separate root review; no activation is authorized. Baseline root
`e5f0fac` was normally merged as `9fabca3`. This document consumes the amended
[transport design](2026-11-14-transport-supervision-design.md), reviewed
[Owner protocol](2026-11-14-plugin-owner-boundary-design.md), and
[offline acceptance](../reports/2026-11-14-plugin-owner-acceptance.md).
No test, build, SDK connection, runtime/loader probe or production action was
performed for this design.

## Scope and source facts

Build one message-only isolated WS adapter for the **trusted disabled atomic
composition**. Default `activatePlugin` and legacy `FeishuConnection` remain
legacy. No supervisor, retry budget, automatic reconstruction, inbound replay,
model retry, business initialization, production selector or cutover is added.
Cards/comments remain unsupported **ingress** capabilities of this first isolated
adapter; existing legacy handlers and parent REST card/comment operations remain.

Relevant current sources:

| Source                                                                                        | Consequence                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/feishu-ws-host.mjs`, `notify/receive`                                                    | Observers are synchronous; returned thenables fail. Real registry provenance must remain in this factory module.                                                                                                                                   |
| `src/feishu-ws-worker.mjs`, dispatcher                                                        | Parses with the shared canonical parser, posts a v2 event, then returns `{}` to the SDK immediately. Parent IPC ACK currently releases stored sequence credit only.                                                                                |
| `src/runtime.mjs`, `connectNow/onMessage/incoming/flush`                                      | Actual callbacks are asynchronous. A normal text message has a Store admission transaction, then awaits `flush()`, which can process queued work across projects, including Agent delivery and outbound work. Commands/media have their own paths. |
| `src/main.mjs`, atomic `connectionFactory`                                                    | Current lease is captured/used during factory creation and released before the later `connection.connect()`: insufficient for actual WS start.                                                                                                     |
| `src/transport-credentials.mjs`, private `queue/executing.run`                                | Credential admissions run under namespace ALS. Async resources created there inherit it after the short callback returns; queue reentry still correctly refuses. Later parent callbacks need an independently captured clean context.              |
| `src/feishu.mjs`                                                                              | Quiet parent Client and REST payload/error/timeout logic are mixed with in-process WS lifecycle; reuse the REST implementation rather than inherit that WS class.                                                                                  |
| installed SDK `lib/index.js`, `EventDispatcher.invokeWithHandle` / `WSClient.handleEventData` | SDK awaits its registered handler and then constructs its remote reply. Our current worker handler returns before parent processing. No SDK private field or logger prose is authority.                                                            |

The pinned SDK is `@larksuiteoapi/node-sdk` **1.76.0**. Static anchors are
`EventDispatcher.invokeWithHandle` near line 101079 and WS dispatcher invocation
near line 102949 in the installed package. No current online protocol is guessed.

## Alternatives

| Approach                                                                                            | Decision                                                                                                                                       |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Detach the async Runtime callback and ACK immediately                                               | Reject: loses parent job ownership and grants credit before known completion.                                                                  |
| Add an early Store-only ACK and detach delivery/flush                                               | Defer: changes the business workflow and needs its own durable admission/continuation contract, including commands/media and failure recovery. |
| Explicit async host constructor, bounded pending credit, await the unchanged whole Runtime callback | Recommend: preserves business order/receipt semantics, with honest slow-callback backpressure and separate parent-job retention.               |

**Completion cutpoint:** this slice waits the complete current Runtime callback,
not just the message transaction. For an ordinary text message, Store
write/file-sync/rename/publication is an earlier admission point; current Store
does not fsync its directory and this is not power-loss certification. Neither
that point nor callback completion is promoted to a global durable inbox receipt.
The worker's SDK return remains immediate. Therefore **Feishu can receive its
remote ACK before parent persistence**, even with delayed IPC flow ACK. This
slice does not solve that loss window or promise exactly-once remote delivery.

## 1. Explicit asynchronous host, same private v2 wire

Add a separately named constructor in `src/feishu-ws-host.mjs`, backed by the same
private protocol/lifetime core and `registryHosts` WeakMap:

```ts
createFeishuWsAsyncHost({
  runId, generation,
  onEvent, onHealth?, onFault?,              // supplied functions return native Promise<void>
  enterParentCallback,                      // private captured clean AsyncResource entry
  beforeStartPost, beforeAcknowledge,        // trusted synchronous guards, return void
  callbackTimeoutMs = 60000,                 // integer 5..60000
  workerFactory?, startTimeoutMs?, disposalTimeoutMs?
}): FeishuWsHost
```

The existing `createFeishuWsHost` signature, synchronous observer contract,
default behavior and tests remain. There is no `async:true` route flag, public
ACK method, serialized receipt or user-selected worker entry. The new host is
claimed by the real registry **before any start**; its API remains
`start/dispose/getHealthSnapshot/getDisposalEvidence/refreshHealth`.

Use the existing v2 string-only envelopes, exact run/instance/generation/sequence,
safe integer exhaustion checks, 1MiB frame, depth 12/node 4096/key 2048 caps.
IDs remain nonempty/well-formed/NUL-free and at most 512 UTF-8 bytes; initial
appSecret remains nonblank/well-formed/NUL-free and at most 8192 UTF-8 bytes.
Validate that app-secret bound before constructing the isolated parent REST
client or making identity requests; preserve its exact bytes rather than trim.
Ordinary outstanding credit remains **128 frames / 2MiB encoded bytes**, not a
lifetime quota. Each received valid ordinary frame is charged once until its
exact ACK; parent pending records share those same limits, not an extra queue.
Keep encoded queued frames plus small metadata; decode the selected frame for
invocation rather than retain 128 decoded event trees. This bounds encoded
traffic/references, not exact JS heap or Runtime's existing persisted history.

Run at most one canonical-event callback and one observation callback
(health/nonfatal fault) concurrently. Queued frames of both kinds share the
128/2MiB budget. The independent observation lane avoids a message waiting for
Runtime.serial blocking readiness health needed to finish connect. Preserve the
worker's coalesced health slot and one-frame/4KiB event headroom. Its one terminal
fault and advisory-disposed slots stay at most 8KiB each; they cannot create more
event credit. Terminal failure fences immediately, outside the ordinary lanes;
an advisory disposed frame never proves physical exit.

For an installed callback, require a **producer-owned, observable native
Promise**, not merely a native brand. Observe it using captured intrinsic
`Promise.prototype.then`, validating **raw fulfillment is primitive undefined
inside that first fulfillment callback**, before resolving any wrapper. A mutable
fulfilled object with a new `then` must never execute that `then` or become
successful void. A shadowed throwing `then` property remains supported by the
intrinsic observer. Unsupported custom thenables are not adopted as success.
Fixed errors contain no raw event, SDK error, URL or credential.

**Shared WS/REST producer-ownership contract:** module-created private handoffs
own rejection at controlled promise creation, before callback/result code can
poison metadata. Original Runtime/SDK sources require a separately qualified
observable handoff, using preinstalled ownership or the narrow controlled interval
below; native brand alone proves neither route.
Job registration/reference retention and native-brand detection do not install a
rejection observer. `Promise.prototype.then` still performs SpeciesConstructor:
a throwing constructor/species can fail **before** its handlers are installed.
An already-unowned poisoned rejected promise is unsupported and can still cause
an unhandled rejection despite the host's fixed `callback_failed`, zero ACK and
successful physical WS termination. `consumeNative` is best effort for trusted
observable private ports, not a generic consumption guarantee.

On observer-installation failure, fence/refuse/no ACK and retain the original as
unknown; do not fabricate settlement, parent drain or cleanup from the private
wrapper's rejection or WS exit. The original remains the producer's ownership
responsibility; that is not evidence an unsupported unowned original already has
a rejection handler. Never retry then/catch, mutate arbitrary caller promises, or install a production/global
unhandledRejection handler as repair. Source rejection ownership and observable
handoff are separate prerequisites; a consumer-created wrapper alone proves
neither. If the actual producer guarantee is unavailable, that integration stays
unavailable rather than accepting a Boolean/DTO assertion of ownership.

**Explicit contract refinement after the pinned SDK audit:** an original source
may instead qualify a closed synchronous creation-to-first-observer interval.
Before invocation, register and retain the real operation. The exact trusted
producer must return its ordinary native Promise without an untrusted escape,
callback, metadata mutation or microtask checkpoint before the captured intrinsic
raw fulfillment/rejection observer is installed. Synchronous rejection is allowed
if observation installs on that same stack before any unhandled-rejection
checkpoint. This is not literal preinstallation at creation and must not be
reported as such. Unknown observation still retains the original and refuses.

This alternative requires pinned producer/configuration source evidence and
actual-source tests with controlled HTTP, including cache hit/miss, early errors,
uploads and pending work. It assumes trusted host intrinsics/instrumentation and
no outside mutation of shared SDK/cache/HTTP hooks; arbitrary injected producers,
custom hooks or hostile same-process code are not covered. Actual bundle selection
and Main/Runtime ownership remain separate gates. The [source audit](../reports/2026-11-15-feishu-sdk-promise-handoff-audit.md)
supports testing this route but does not qualify it. New module-created wrappers
and normalizers still require pinned constructor/species and preinstalled rejection
ownership before any producer invocation; the alternative does not relax that rule.

On fulfillment, call captured `beforeAcknowledge`, recheck local fence/pending
identity after that trusted callback, and post only the exact sequence ACK through
the captured Worker postMessage intrinsic. No await, callback-capable property
lookup or result assimilation occurs between the last checks and the post.
Completions may ACK out of order across the two lanes; the worker's exact-entry
map already supports this. Duplicate completion grants no credit.

Throw/reject/non-native/unsupported raw return produces `callback_failed`;
deadline expiry produces `callback_timeout`; overflow stays `overload`. Each
fences publication, refuses queued-not-entered callbacks and requests actual
Worker disposal. **Timeout is not cancellation:** an entered callback's original
Promise remains owned until actual settlement. No late fulfillment sends an ACK,
updates current health or restarts anything. At most one terminal failure
notification is admitted; its own asynchronous parent work is also retained.
Clear owned callback/start/refresh timers on their terminal paths and on dispose;
clearing a timer never drops the original pending callback's ownership.

`dispose()` continues to describe WS physical cleanup only. After actual start
admission its proof requires actual exit AND terminate-promise fulfillment. A
distinct same-factory known-unused proof is allowed as specified below; it is not
termination evidence. It must not wait for a
parent callback that is queued behind the Runtime operation awaiting close; that
would deadlock. Owner's separate parent-job drain joins those callback promises.
Worker termination cannot settle parent Store, REST, host, Agent or model work.

## 2. Reuse parent REST through an explicit composition

Extract the REST constructor/helpers/methods into `src/feishu-rest.mjs` as
`FeishuRestClient`. Legacy `FeishuConnection` extends that REST base and retains
its existing WS/dispatcher code and public compatibility fields. The new adapter
**composes** a private REST instance; it is neither a FeishuConnection instance
nor a subclass and never calls its connect/close/dispatch methods.

Move existing payload/format/error/timeout/document helpers once; no parallel
copy of the large REST implementation. The base uses quiet SDK logging and
retains current recipient types, UUIDs, media bounds, numeric API failures,
20-second bounded waits, missing-receipt/uncertain and document partial-result
semantics. Add `getBotIdentity():Promise<{botId:string}>`, using the current fixed
`/open-apis/bot/v3/info` request and validating nonempty bounded `bot.open_id`.
Do not invent an app_id response field: bind the Client to the current expected
app/credential and derive botId only from that identity result.

A constructor-only `ownRequest(invoke)` port registers an owned request record
**before calling the SDK**, invokes it exactly once, then immediately observes
the actual returned native Promise, independently of the existing timeout race.
The SDK producer must separately satisfy the shared observable-source contract
above, through preinstalled ownership or a qualified controlled interval; a registered request job and an
immediately attempted intrinsic observer cannot repair an already-poisoned SDK
original. Task3 must establish that actual producer contract or report it as a
blocked integration, not assert it from brand/fixtures. Any new private REST
handoff promise is owned before invoking the SDK, with protected constructor/
species and its creation-time rejection observer as specified for private
handoffs below; this neither precreates nor repairs the SDK original. A timeout
does not authorize retry or release ownership. Capture each SDK method,
receiver and validated plain args before its final admission guard; no late
getter may revoke authority and still dispatch. WS SDK discovery/handshake HTTP
inside the worker is allowed; parent business REST Client/send/read operations
must never be moved into the worker or accepted as IPC commands.
The captured invoke closure also checks its private REST operation's still-open
dispatch state, synchronously and without callbacks. A request waiting for
credential admission cannot start later after that operation timed out/closed;
an already invoked request remains retained and uncertain by the existing rules.

The new connection exposes literal delegating closures for this exact list:
`send`, `sendText`, `uploadImage`, `sendImage`, `uploadFile`, `sendFile`,
`publishDocument`, `finishDocument`, `inspectDocument`, `sendCard`, `updateCard`,
`readComment`, `replyComment`. Helper methods stay private. Expose only frozen
`options:{appId}` for existing source binding, never the private secret/options.

Current inbox/outbound diagnostics also require `call` and
`client.im.message.get/list`. Preserve them as a **literal frozen read facade**,
not a raw Client or recursive arbitrary-method proxy. `call` accepts only the
current internal stages `inbox-message`, `inbox-list`, `outbound-list`. Its exact
still-live private call context is required by get/list; direct use outside that
context refuses. Delayed closure execution rechecks source/lease/attempt at the
actual SDK invocation. Preserve the existing caller's original binding proof and
post-await checks; do not infer permissions from caller asserted chat fields.

## 3. Factory and precise missing producer dependencies

New `src/feishu-isolated.mjs` exports trusted JS construction only:

```ts
createIsolatedFeishuAdapter({
  appId, runId, generation,
  callbacks: {onMessage, onHealth, onError},
  use: ConnectionUse,
  sdk?, workerFactory?                      // trusted offline injection only
}): Readonly<{connection: IsolatedConnection, wsHost: FeishuWsHost}>
```

Construction is synchronous and performs no request/start. The async host is
created immediately; main calls the real `registry.track(wsHost)` and privately
binds the exact pair before `connection.connect()` is admitted. The atomic
factory contract is updated as a whole, including its synthetic fixtures; there
is no old-factory fallback after failure. Legacy activatePlugin/options are
unchanged. Cards/comments are advertised false rather than simulated successful.
Main imports/re-exports this named trusted factory so esbuild includes the parent
adapter in main.mjs; this export does not select it or supply qualification.
Trusted tests pass that function as atomic config.connectionFactory. No route,
environment selector or default activation calls it.
Main protects this connection with literal captured method wrappers and the
exact read facade, rather than its generic recursive connection proxy. Retain
Task6's private admitted-receipt credits for captured send/publish/finish/reply
methods; read-only snapshot/inspection methods mint no such credit.

Two narrow producer/assembly additions require their own first review:

1. **Runtime attempt provenance.** Inside `runtime.mjs`, create private WeakMap
   tokens for the exact owned Runtime/project/pending connection intent and
   transport generation. Export INTERNAL
   `runtimeWsAttemptIdentity({runtime,attempt}):frozen{projectId,appId,generation}`
   and `assertRuntimeWsAttemptCurrent({runtime,attempt}):void`. Assertions are
   synchronous, callback-free, same-module/factory only, with no snapshot/getter/
   Promise work; identity is not an I/O permit. Maintain observed committed
   transport generation through actual subscribeCommitted, broken/closed state
   fail closed. The existing shared AuthorityTracker remains the sole project
   owner/app/status/group/binding ABA authority. A valid pause/archive, replacement,
   rebind or close intent retires old pending tokens **before queueing/awaiting**;
   queued work captures that private intent and cannot recapture itself as current
   after cancellation. Only an explicit fresh current operation creates a new
   token. No public Runtime method/options or persisted authority field is added.
2. **Main private ConnectionUse.** Main captures the original shared authority
   proof and real attempt, then binds the actual tracked pair. It alone creates
   this frozen constructor port (never returned in Runtime/routes):

```ts
interface ConnectionUse {
  prepareRest(install: (appSecret: string) => void): Promise<void>;
  startWs(botId: string): Promise<void>;
  request(invoke: () => Promise<unknown>): Promise<unknown>;
  observe(invoke: () => Promise<void>): Promise<void>;
  enterParentCallback<T>(invoke: () => T): T;
  assertCurrent(): void;
  beforeStartPost(): void;
}
```

### Required clean parent callback execution context

Short credential admissions alone do not isolate async execution context.
Credentials queues run under their private `executing.run(group, ...)`; a Worker,
MessagePort, timer or Promise observer created there can inherit that store even
after the callback returns. Later `use.observe → credentials.verify` would then
correctly reject it as a nested credential use. Do not weaken that queue policy.

Capture one dedicated parent-callback `AsyncResource` at trusted Main composition
construction, **before any credential queue/use or prepareRest/start admission**
and before Main's owned run/finalization contexts. This is a required placement
in the trusted constructor, not a caller assertion or runtime option. Main must
clear its own job/mutation ALS while capturing, so no factory/startup receipt
credit is inherited. These exits clear only Main's contexts: they do not clear
Credentials ALS, and moving capture inside withValue is invalid. Merely setting
triggerAsyncId to zero is not a clean-context proof.

Capture the real Node AsyncResource.prototype.runInAsyncScope and Reflect.apply
once; enterParentCallback is a private bound closure over that actual resource,
with no later method/property substitution. Main passes it only to its adapter/
async host. No route accepts it, and it is not a credential bypass or authority.

All async host→parent entry paths explicitly enter this context **before**
receive/observer invocation or creating their completion continuations: Worker
message/health/canonical/fault, error/exit, output-overflow notification,
start/refresh/callback timers, native fulfillment/rejection observers and terminal
failure/disposal/drain notification paths. Register Promise continuations inside
that context or bind them back to it. A raw MessagePort event born in credential
admission must not carry its inherited store through to use.observe or a later
notification. Main's async shutdown/drain ports also enter the clean context if
close was synchronously requested inside a credential admission. Initial local
fencing remains synchronous. **Do not move host.start, initial secret post or
beforeStartPost into this trampoline**: that synchronous guard remains inside the
actual credential admission at start/post. A true nested credential call still
refuses; arbitrary nested work cannot request entry to escape the queue.

The corrected call order is `clean entry → use.observe → fresh owned job and
guards → normalize(original Runtime callback)`. Every callback registers its own
actual Main job before its first await; the captured context carries no reusable
job or mutation credit. Runtime's internal continuations retain that **fresh**
job, including legitimate admitted receipt finalization; do not wipe their job
context on each internal await. Only host/notification boundary continuations
are rebound, so a completed startup job can never authorize later writes.

Main owns the AsyncResource strongly and exposes no raw emitDestroy/close port.
On shutdown, fence new notifications, keep clean entry available only for
already-owned callbacks/cleanup, join their original promises and all Main jobs,
confirm actual WS exits/termination, clear host timers and detach its owned
listeners. Unknown/pending notifications retain the context and Owner. After the
final readiness hook has returned from its last clean entry and all those sources
are quiescent, Main marks the context closed and calls captured emitDestroy once,
before Owner releases listeners. emitDestroy does not stop JS or prove cleanup.
The outer Owner assembly performs destruction after the last entry unwinds;
no callback/drain hook waits for a context-join that includes itself.
Late captured entries refuse before invoking callbacks; no context resurrection.
A known unused-construction failure may destroy it only with zero admitted
notifications/sources. This lifecycle adds no public scope or Credentials API.

`prepareRest` captures a real Credentials lease using the **original** authority
proof (no recapture after ABA), then uses existing `withValue` for one synchronous
literal constructor callback returning void. It creates the private parent REST
instance but performs no request. Keep that lease privately for the connection
lifetime; do not release it at factory return. Identity then uses `request` and
the adapter calls `startWs(botId)` afterward. No secret is accepted from a model
or route; no argv/env/log/health/proof contains it. All namespace keys still use
the reviewed Credentials wrapper; faults/residue refuse before identity or WS.

`startWs` binds the exact tracked host/lease/one-use start record. A **short**
`withValue` callback checks, invokes the captured host.start with initial private
credential payload, retains that original native readiness Promise, and returns
void immediately. Await readiness **outside** the namespace queue, then recheck
before resolving private void. Never hold withValue across readiness: its async
health observer needs the same credential queue, and a canonical callback may
also be waiting behind Runtime.serial's connect. A failed post-admission check
fences/disposes the exact host while keeping its actual startup/job references;
it never forgets an already attempted start or retries it. Waiting outside the
queue addresses the queue cycle only; the clean callback context above is also
mandatory to avoid inherited-ALS nested-use rejection.

`assertCurrent` has finite order: existing main Owner/gate checks, corrected
Credentials.assertCurrent (including its final passive shared-authority check),
then LAST passive Runtime attempt assertion. No callback follows that last check
before the captured operation. `beforeStartPost` is invoked by the **new async
host inside start, after workerFactory/observer setup and immediately before the
initial private credential post**; it then rechecks host-local fence/worker
identity. A workerFactory or Promise-observer getter reentering close/pause must
not allow a late start post. Merely guarding connectionFactory return/start entry
does not close this gap. No Owner/Credentials public API change is needed.

`request` is the REST admission bridge. It runs a short `withValue` callback that
makes the final checks,
registers/invokes the exact native SDK request, and returns **void immediately**;
it does not hold the namespace queue across the HTTP await. Its private record
distinguishes no invocation from already admitted work; post-admission authority
loss cannot erase a subsequently validated receipt or grant another invocation.
Return the original known result/error for Runtime's existing receipt/uncertain
logic, and retain the real native Promise beyond timeout. This is not a Boolean
completion capability or credential-set retry/redispatch facility.
If an invoked SDK function supplies no observable native Promise, or observer
installation cannot establish its lifetime, retain an unknown parent request and
block Owner release; a throw/unsupported return is not a fabricated cleanup
receipt. Observer-installation refusal also does not consume an unowned raw SDK
rejection: it remains the SDK producer's responsibility. Preserve a separate
unknown original request even when a private handoff rejects; Owner release
cannot be inferred from that wrapper. Ordinary validated native response/error
handling keeps legacy outcomes; no REST receipt is converted into a void
completion or a generic promise-repair capability.
prepareRest's constructor callback cannot invoke request/start or nest another
credential use. Neither identity nor readiness nor any HTTP result await keeps
the namespace queue held. The private start record is also required by
beforeStartPost; a caller cannot substitute a fake bind/start Boolean.

`observe` registers the whole callback before its first await, verifies the lease
and original authority, performs the final synchronous guard and invokes its
captured callback once. It does **not** hold the namespace queue across incoming/
flush (which can itself use REST). Main retains callback/REST/cleanup work in
the actual Task6 owned-job assembly. Shared committed-authority retirement and
validated app-credential update intent synchronously fence the pair; explicit
update initiation conservatively retires that app's old connection even if the
subsequent update fails. Token/onboarding keys do not masquerade as app IDs.
No failed update silently revives/reconnects an old transport.
Any shared-authority change (including target/policy changes covered by the
existing tracker) leaves the old scope retired. A fresh explicitly authorized
connection operation is needed; this slice neither silently renews that proof nor
adds reconnects to unrelated explicit workflows. This availability limit must
remain visible while the composition is offline, not disguised as supervision.
Pass captured original Runtime functions to the normalizer, **not** the current
generic `run(callback)` wrappers that could resolve/assimilate a raw result first.
The order inside clean entry is `use.observe(() => normalize(originalCallback, value))`: actual
ownership is registered first and only normalized native void reaches its job
resolver. Synchronous guard ports accept primitive void only; a truthy/async
guard result is refusal, not authority.

**Unimplemented Task4/5 gate:** normalizers are plain private functions that
create their own native Promise<void> **before invoking the Runtime callback or
handling any untrusted result**. Capture the native Promise constructor and first
intrinsic then; pin the private promise's own `constructor` as a non-writable,
non-configurable data property pointing to a private frozen holder whose own
`Symbol.species` is that captured constructor. Preinstall a rejection observer
at controlled creation, after pinning and before callback/result code. This
protects only the newly created private promise; it is not mutation/repair of a
caller original or a new public API/serialized ownership flag.

Actual Runtime/SDK source promises must **also** have proven rejection ownership
and observable handoff under one of the two original-source routes above. Inspect source raw fulfillment in the
first intrinsic observer, without await/Promise.resolve assimilation; if source
observer installation fails, reject/fence the private handoff but retain a
separate unknown source record. Wrapper settlement is not source settlement or
an Owner-release receipt. Fixture preownership/pinning alone does not qualify
these future production normalizers/producers.

Normalizers return that preowned private native Promise<void> in every accepted
case. For health/error, exact **synchronous undefined** (the actual prepublication
guard no-op) is accepted and explicitly resolves it with void.
If the callback returns a native Promise, inspect its original raw fulfillment
inside the first intrinsic observer: health/error require raw undefined. Never
await/resolve an arbitrary raw value first. Message requires a native Promise;
its raw result accepts only a plain own-data `{status}`
with received/duplicate/ignored, or exact `{status:"unsupported",messageId}` with
a well-formed nonempty ID at most 512 UTF-8 bytes, and resolves private void.
The latter is existing incomingMedia's recorded unsupported notice, not delivery
or image capability; preserve its current no-download/no-Agent behavior.
Message synchronous undefined remains failure/no ACK, as do unsupported sync
objects. Health/error null, booleans, custom objects/thenables, native nonvoid or
rejecting results refuse; none are equivalent to void. No JSON status is an
authority/persistence receipt. Message handler's caught failure currently returns
void after diagnostics: it is **not** message success in this mode and fails
without ACK. Native rejection/unsupported raw objects cannot be assimilated into
success. Final host ACK guard repeats current scope checks at actual posting.

Pass the private attempt check through existing incoming's internal guard,
sessionInput/media paths and the callback-triggered flush boundary. Recheck after
async discovery and before new control/Agent/REST effects; do not accept guards
from events/HTTP/CLI. Stale callbacks cannot write a new diagnostic merely because
their guard failed. Preserve already admitted original-target receipts; pausing
cannot undo an effect already invoked. This is a focused guard propagation, not
detached Runtime scheduling, routing changes or a supervisor implementation.

## 4. Health, close and receipt meaning

`connection.getConnectionSnapshot()` returns a clone of the real host snapshot,
including observedAt/receivedAt/sequence, capabilities and cached/unavailable
freshness. `getHealthSnapshot()` maps to Runtime's existing fields: available
only with a valid sample; SDK idle/unsupported status → unknown, failed → blocked;
local fenced/disposing/closed never remains connected. Retain SDK sample state
separately from local failure, not a claim the SDK stopped. `refreshHealth` uses
the real correlated host refresh, keeps its request/time/sequence and refreshed
label only for that matched response, and rechecks scope after the await. Existing
one pending refresh, 16 expired IDs, timeout ranges and late-response rules remain.
No observation read starts a transport or clears ingress/egress uncertainty.
The async host retains its last actual SDK sample separately from local lifecycle
state; a local callback failure/close must not rewrite that sample as SDK failed.
The mapping is explicit:

| Value                                                     | Mapping                                                                                         |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| No valid SDK sample / sample unknown                      | capability unavailable, state unknown unless locally closing/closed/failed                      |
| SDK idle                                                  | capability available, sdkState idle, transport state unknown                                    |
| SDK connecting / connected / reconnecting                 | same state, with original sample timestamps/sequence                                            |
| SDK failed                                                | capability available, sdkState failed, transport state blocked                                  |
| Local disposing/closed or local protocol/callback failure | transport closed/blocked; retain last sampled sdkState separately, never call it a fresh sample |

Preserve reconnectAttempts/lastConnectTime/nextConnectTime as validated numbers
or null, generation from the actual attempt, lastCanonicalEventAt as worker parse
observation (not durable ingress), and observedAt/receivedAt/ageMs/freshness from
the host. Do not fabricate legacy ingress diagnostic counters absent from v2.
Runtime onHealth gets status mapping blocked→error plus lastEventAt, while the
snapshot remains the stronger structured observation. A received callback result
can coexist with queued/uncertain downstream work: its flow ACK is not task success.

`connect()` is one-shot/idempotent by one stored join; unknown/failed start cannot
be retried in this instance. `close()` fences synchronously and requests real
host disposal; native Promise<void> is fulfilled only after the actual host's
captured disposal evidence satisfies exit AND termination for this identity.
The distinct exception is the actual same-host known-unused state accepted by the
registry: both returned/current captured proofs match the private identity and
have `state:not_started`, `grade:unconfirmed`, both exit/termination flags false
and exitCode null. The host establishes no Worker, no unknown factory and no start
admission; absent handle, local connect flags or a caller DTO are not substitutes.
Every start-admitted or unknown factory still needs real termination proof.
It does not claim parent callback/REST drain. Main independently reads that real
host evidence before releasing its private lease, retaining a pending connect's
lease until its own connect job settles. Never decode a fake proof from close's
void, threadId or a caller object. Registry retains pending/retired hosts and
Owner still joins all parent jobs before releasing listeners. This separation
avoids close/callback/Runtime.serial cycles and preserves admitted receipts.

## Packaging, limits and review boundaries

Bundle `feishu-ws-worker.mjs` as a separate ESM artifact beside main/context-worker.
The host's relative Worker URL must resolve within that artifact directory.
Use a dedicated temporary `CINGCING_BUILD_DIR`; never overwrite/reload current
dist/profile. Keep existing context-worker dependencies, main banner/exports and
public-doc whitelist. Smoke test imports the **built** worker in an actual Worker
with a fixed test-only fake SDK injection; importing cannot trigger real WS or
REST. Metafile checks exclude parent REST/Runtime/Store/model code from its input
graph. SDK's own WS configuration HTTP is not parent business REST.

The implementation plan separates producer, async host, REST extraction, adapter,
disabled main wiring and packaging for independent reviews. Only source-selected
fake qualified Owner tests select it. Actual-loader/domain/storage/bootstrap and
verified no-mixed-legacy migration gates from Task7 remain; bundled Node tests
cannot mint them. No Electron/loader/profile experiment belongs to this slice.
No host-global lease, public ACK/reset, new replay or automatic reconstruction
route is proposed. Full workflow completion may be slow and hit the 60-second
callback bound; that is visible flow failure with retained work, not durable
rejection, permission to resend, or an erased accepted/uncertain delivery.
