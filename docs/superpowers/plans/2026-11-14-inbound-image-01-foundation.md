# INBOUND-IMAGE-01 A Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. This dispatch requires a single worker; do not delegate. Review A1, A2 and A3 separately before integration.

**Goal:** Build an offline, unmounted, original-message-bound image catalog/cache and read-only tool foundation, with controlled fake transport/decoder/routing authority; do not enable production image consumption.

**Architecture:** One host-owned image service uses the existing shared project authority tracker and a separate trusted routing-authority interface for immutable agent/session identity. A private, bounded SQLite catalog and cache retain opaque references, never resource keys; a fake-only download pipeline exercises cancellation and failure ownership. An unmounted MCP constructor binds one actual calling session to one opaque grant; it never downloads or executes messages.

**Tech Stack:** Existing ESM, verified test runtime Node v25.2.1 / SQLite 3.51.2, capability-probed `node:sqlite`, `node:crypto`, `node:fs/promises`, `node:stream`, existing `@modelcontextprotocol/sdk@1.32.2`; installed official `@larksuiteoapi/node-sdk@1.76.0` is a contract reference only. No new dependency, real decoder, credentials, network listener or real SDK client in A. Do not claim all Node >=22 environments support node:sqlite: dynamically import and probe it at catalog open, returning fixed CAPABILITY_UNAVAILABLE on absent/unusable builtin. Do not edit product engines/loader claims.

## Global Constraints

- Governing spec: [revised design](../specs/2026-11-14-inbound-image-01-design.md), correction commit `994c193`; implementation baseline must include that commit. Check source API compatibility before edits; do not silently copy root changes or migrate existing databases.
- New foundation modules/tests only. Do not modify main/runtime/feishu/parser/context-worker/context-process/provider/authority/core/ConversationStore/build/native or existing tool inventory; no production wiring or existing schema change. A creates its own private catalog schema version 1, never opens the canonical ledger path.
- Keep production `images=false`, both existing context tools and their schemas, and 8/14/16 MiB provider receive bounds unchanged. No B multipart/task/admission/provider implementation.
- No real state/API/auth/model/messages/deploy/build/full suite. Use fresh temp directories, real temp SQLite and controlled fake SDK-shaped transport, fake decoder and fake routing authority. No loopback network is needed.
- Offline fixture/code/normal read-only work is already authorized; root decides actual account/scope/cost/external effects. Do not add repetitive permission gates.
- Clock contract: injected `now()` is finite nondecreasing monotonic ms in this boot; `wallNow()` is finite epoch ms for private audit only. A backward/nonfinite monotonic observation fences service/catalog with fixed CONTEXT_CHANGED. Capture/queue/TTL/grant deadlines are fixed from first admission and never extended; old-boot refs quarantine regardless of wall clock. Wall rollback may delay deletion only.
- All routing identities include nonempty immutable `projectId/audienceId/targetId/agentId/sessionId/sessionGeneration/bindingRevision`. Project authority and routing proof are opaque local objects, never JSON/token/model input. An invalidation is absorbing even after A→B→A.
- Raw image keys stay in trusted, bounded closures during observe/remote verification only. No key/path/app/chat/source identity/digest/token in public results, tools, errors or logs. References use 32 random bytes encoded base64url (43 characters); references are not authority.
- PNG/JPEG magic + complete bounded decoder/reencoder are required for real readiness. Missing Content-Type or `application/octet-stream` is allowed; conflicting explicit type, HTML/JSON or invalid decode is not ready. A fake decoder proves orchestration, not safe real decoding.
- Retraction/TTL/revoke/close block future publication; already emitted bytes/accepted inputs cannot be unsent. No caption-only/partial-message execution; future B must reject an entire message containing any unsupported part or non-ready image.
- Ready means cached only, never submitted/accepted/visually consumed. No provider image-digest ACK is assumed. B must establish documented whole-input acceptance semantics or remain `serialized_unconfirmed`.

## Fixed limits and capacity accounting

Use frozen `IMAGE_LIMITS` in the store module, shared by every module; tests may inject only smaller limits via trusted constructors, never IPC/model arguments. All units are bytes unless labelled.

| Resource | Exact maximum / enforcement |
| --- | --- |
| Message/images | 4 images, 10,000,000 original bytes/image, 20,000,000 aggregate/message; preserve original image order |
| Image dimensions | width/height 8192, product 20,000,000, one frame; decode wall deadline 5000 ms; proposed native working arena268435456 bytes inclusive of all working buffers/allocator overhead, with a separately audited fixed baseline; no whole-process VM/RSS cap is qualified; real decoder unavailable |
| Download | active global 2/project 1; receive witnesses + queued work share global 32/project 8; total 30000 ms from queue admission including SDK auth pre-request, idle stream 5000 ms |
| Blob disk | 256 MiB global/64 MiB project, including raw staging, normalized staging, final output, materialized leases and uncertain cleanup; pre-reserve worst simultaneous footprint; ≤32004 data files |
| Catalog | page size 4096, max_page_count 8192 =32 MiB, DELETE journal only; WAL/SHM each 0; rollback journal ≤33 MiB; key/lock/control ≤1 MiB; catalog directory ≤66 MiB |
| Records | lifetime global anchors 4000/project 512; assets/jobs each ≤16000; tombstone slot reserved per anchor, ≤4000, never evicted; fixed one job/asset updated in place |
| Content | canonical private body+ordered manifest ≤32768 UTF-8 bytes/anchor; IDs ≤512 UTF-8 bytes each; fixed reason code ≤64 ASCII bytes; serialized business transaction input ≤256 KiB |
| Emergency space | keep 1 MiB of DB budget outside ordinary admission; still fail closed on ENOSPC/SQLite-full, never promise durable revocation if disk failed |
| Grant/read | active grants 128 global/16 project, ≤4 refs/grant; max TTL 60000 ms and no later than asset TTL; active reads global 2/project 1, no extra read wait queue |
| Retention/output | asset TTL 24h from ready, no read extension; output longest edge 1600, encoded bytes ≤600000; entire JSON+base64 tool response ≤1048576 bytes |
| Headers/errors | selected safe header values ≤1024 bytes each/4096 aggregate; error-stream prefix ≤8192 bytes; discard raw errors and stack/prose |

Tombstones and anchor identities persist after blob GC. Exhausted lifetime slots deny new admission with `CAPACITY_EXCEEDED`; no eviction/rotation that could resurrect a reference. Add no per-request log, audit history or unbounded retry list. SQLite rollback journal budget covers every main DB page and headers; do not use `journal_size_limit` as an active WAL cap. A private single-owner catalog and short transactions avoid live WAL readers. Unexpected WAL/SHM or a second owner reject opening. File-system enforcement gaps are activation blockers, not reasons to increase caps.

## File ownership and exact interfaces

Create only these implementation/test files (no production imports):

| Task | New file | Responsibility |
| --- | --- | --- |
| A1 | `src/inbound-image-store.mjs` | Private schema v1, limits, bounded transactions/identity/tombstone/job/quota state, no network |
| A1 | `src/inbound-image-service.mjs` | Project + route + original-source proof composition, synchronous fences, observe/ensure/read lifecycle |
| A1 | `test/helpers/inbound-image-fixtures.mjs` | Temp Store/SQLite, current-boot receive witness, fake route/session registry, deferred fault points, fake clock; never exported to production |
| A1 | `test/inbound-image-store.test.mjs` | Catalog durability/capacity/restart/owner/fault assertions |
| A1 | `test/inbound-image-authority.test.mjs` | Project/source/connection/routing epochs, privacy and missing-manifest crash gap |
| A2 | `src/inbound-image-download.mjs` | Fixed SDK-shaped calls, total/idle cancellation state and physical cleanup ownership |
| A2 | `src/inbound-image-validation.mjs` | MIME/magic gate, mandatory trusted bounded decoder protocol, safe metadata checks |
| A2 | `src/inbound-image-cache.mjs` | Safe file descriptors, pre-reservation, atomic normalize/commit/read/GC |
| A2 | `test/inbound-image-download.test.mjs` | Controlled streams/auth waits/abort acknowledgment and no replacement while uncertain |
| A2 | `test/inbound-image-validation.test.mjs` | Valid PNG/JPEG fixtures and fake decoder fault/output contract |
| A2 | `test/inbound-image-cache.test.mjs` | Real temp FS/SQLite crash/fault/links/quota/GC matrix |
| A3 | `src/inbound-image-tools.mjs` | One unmounted MCP server per trusted caller session, strict schema and publication fence |
| A3 | `test/inbound-image-tools.test.mjs` | In-memory MCP client/server, actual caller binding, no mount/network/download/execution |

Signatures below are new contracts, not existing APIs. Implement functions in their owning task, do not assume similarly named APIs already exist. Constructors require explicit trusted dependencies; no environment/factory/import-path override or silent real-provider fallback.

```ts
// Existing APIs, read-only use; do not edit these modules.
store.snapshot(): {projects: Project[], messages: InboundRow[], ...}
store.subscribeCommitted(listener: () => void): () => void
// createAuthorityTracker(store) is owned by the fixture host; one shared instance.
authority.capture(projectId: string): OpaqueProjectProof
authority.assertCurrent(proof: OpaqueProjectProof): Project

// New trusted dependency, A's implementation lives ONLY in the fixture helper.
// Frozen Routing fields above; source audience must match private:chatId/group:chatId.
routingAuthority.capture(routing: Routing): OpaqueRouteProof
routingAuthority.assertCurrent(proof: OpaqueRouteProof): Readonly<Routing>
routingAuthority.assertCaller(caller: OpaqueCallerProof, route: OpaqueRouteProof): void
routingAuthority.subscribeInvalidated(listener: () => void): () => void
// Registry revocation, rebind or session-generation change invalidates old proofs
// synchronously. Actual callers come from a trusted transport/session closure,
// not from image_read arguments. No production routing authority is added in A.

// Store module also exports IMAGE_LIMITS and fixedImageError(code): Error.
// fixedImageError accepts only FixedCode and returns its fixed safe text/code.
openInboundImageCatalog({directory, clock, limits?, faults?}): Promise<Catalog>
// internal synchronous short SQL transactions, no raw DB handle in public API
catalog.observeVerified(binding: PersistedBinding, parts: PrivateOrderedParts): Observation
catalog.lookup(mediaRef: string): PrivateAsset | undefined
catalog.reserve(mediaRef, {bytes: number}): OpaqueJob
catalog.finish(job, validated: PrivateBlobRecord): void
catalog.fail(job, {code: FixedCode, cleanupConfirmed: boolean}): void
catalog.invalidate(anchorId, {code: FixedCode}): void
catalog.releaseCleaned(job): void
catalog.stats(): Readonly<NumericCapacityStats> // internal tests/operator only
catalog.close(): void
// One tombstone and one job/asset are reserved on observe, no infinite job inserts.
// observeVerified requires source identity+boot epoch already checked by service.

createInboundImageService({store, authority, routingAuthority, connectionFor,
  catalog, clock, download?, cache?}): ImageService
service.captureReceive({projectId, canonical, privateManifest, routingProof}): OpaqueReceiveWitness
service.observe({projectId, localInboundId, witness}):
  Promise<{state: FixedState, mediaRefs: string[]}>
service.ensure({mediaRef, signal?}): Promise<{state: FixedState}>
service.issueReadGrant({projectId, audienceId, targetId, bindingRevision,
  agentId, sessionId, sessionGeneration, routingProof, mediaRefs, expiresAt}): OpaqueGrant
service.read(grant, callerProof, {mediaRef}, {signal?}): Promise<Publication>
service.retract({projectId, localInboundId, sourceGeneration}): void
service.close(): Promise<void>
// A1 ensure/read without explicit dependencies reject CAPABILITY_UNAVAILABLE.
// Publication privately holds bytes/mimeType, checkCurrent():void, dispose():void; no public path/digest.
// Publication is consumed once, within grant/TTL, and never stored in snapshots.

createImageDownload({transportFor, decoder, cache, catalog, clock, limits}): Download
// Transport is a trusted fake-only dependency in A; gets exactConnection internally.
download.run(binding, checkCurrent, {signal?}): Promise<PrivateBlobRecord>
download.close(): Promise<void> // fail truthful if physical cleanup unconfirmed
validateInboundImage({headers, inputFd, byteCount, decoder, checkCurrent, signal}):
  Promise<NormalizedOutput> // trusted private fd; output MIME is encoder-derived
createInboundImageCache({directory, catalog, clock, limits, faults?}): Promise<Cache>
cache.stage(job): Promise<PrivateStagingHandle>
cache.commit(job, normalized, checkCurrent): Promise<PrivateBlobRecord>
cache.openValidated(asset, checkCurrent, {signal?}): Promise<Publication>
cache.gc(): Promise<void>
cache.close(): Promise<void>

createInboundImageMcp({service, grant, callerProof}): {server: McpServer, close(): Promise<void>}
// Not connected/mounted by the constructor. Caller proof captured immutably.
// Sole tool: image_read({mediaRef: string}), additionalProperties:false.
bindInboundImageTransport(server, transport, {beforePublish?}): Transport
// beforePublish is trusted fixture-only delay before final check, never user config.
```

`PersistedBinding` is a strict JSON projection containing only private bounded IDs, source fingerprint, boot epoch, MAC and source generation; it contains no opaque proof, exact connection, raw key or function. `PrivateBinding` is the nonserializable in-memory superset and contains catalog boot epoch, opaque project/routing proof, exact connection identity, app/brand, local inbound row ID/project/direction/kind/full source fingerprint, original message/event/chat/owner, audience/target/binding revision, agent/session/generation, source generation and manifest MAC. It is never returned. `PrivateOrderedParts` retains supported text/break/image index or an explicit unsupported-kind marker, never key/URL; a future consumer cannot delete unsupported parts.

`privateManifest` is strict ordered receive-v1 content, including transient raw keys, generated from the same receive fixture as the canonical source. `witness` is an opaque current-boot object minted only by service.captureReceive before that exact inbound commit, bound to its full canonical fingerprint/MAC/route. captureReceive rejects an original event/message already present in the startup/current Store snapshot, computes MAC then discards keys, and puts the witness in its own WeakMap. The service synchronous commit observer marks only a matching newly committed row eligible. observe consumes that proof for admission; repeated observe of the same still-valid witness returns its original committed receipt, without another insert or MAC/key reconstruction; it cannot accept an old snapshot plus caller-supplied manifest as a fresh receipt. Before Store commit, captureReceive synchronously persists/reserves the unique `(projectId,appId,originalMessageId)` source with eventId, MAC, full canonical fingerprint and immutable routing identity. Exactly one pending witness exists; only an identical retry with the same still-current opaque route proof may reuse it. Different MAC/event/canonical/route invalidates the source before either observe can publish. Conflict/expiry is an absorbing durable fact, not a deleted queue entry; recapture and reverse observe order cannot resurrect it. Pending witnesses share the 32/8 wait budget, expire at the original 30000 ms deadline, and leave the pending registry on observe/invalidity/TTL; durable source/tombstone slots remain. Failed receives cannot leak active wait slots or erase failure identity. Fixture.receive drives this API in A; real parser/runtime host-only wiring is outside A and requires root review, never an operator/IPC endpoint.

`fixedError` in implementation snippets is a local import alias of store-module `fixedImageError`; it never wraps upstream error.message. `FixedCode` is one of `INVALID_INPUT`, `SOURCE_UNAVAILABLE`, `CONTEXT_CHANGED`, `CAPACITY_EXCEEDED`, `CAPABILITY_UNAVAILABLE`, `UNSUPPORTED_IMAGE`, `DOWNLOAD_FAILED`, `DECODE_FAILED`, `DEADLINE_EXCEEDED`, `TRANSPORT_UNCONFIRMED`, `STORAGE_UNAVAILABLE`, `CLEANUP_UNCONFIRMED`, `IMAGE_UNAVAILABLE`. Public errors use only a fixed code/text table. Catalog reason records never raw SDK errors. `FixedState` distinguishes observed/downloading/ready/unsupported/unavailable/revoked/retracted/expired/failed; provider state is always not_submitted.

## Task A1: Bounded private catalog and immutable binding

**Files:** Create the five A1 files in the ownership table. Do not wire any existing source file.

**Consumes:** Existing Store snapshot/subscribeCommitted and shared authority tracker; fixture-only routing authority, exact connection lookup and receive witness; temp directory/clock.

**Produces:** Catalog, service.observe, proof/fence lifecycle, fixed unavailable ensure/read defaults, real temp-SQLite durability and explicit capacity limits. A2 and A3 extend the same service constructor; no second authority tracker.

- [ ] **Step 1: Create the controlled fixture and first red identity tests.** `imageFixture(t, {limits?, faults?, pipeline?:boolean})` creates a fresh 0700 temp directory, loaded real `Store`, one `createAuthorityTracker(store)`, fake session registry and fake exact app connection. It returns `{service,catalog,store,route,caller,connection,receive,mutate,restart,counts}`. `receive({messageId?,chatType?,parts?,rawKeys?})` calls service.captureReceive to create a before-commit witness, persists one canonical `direction:"inbound",kind:"inbound-media"` row through Store.transact, then calls service.observe. `mutate(fn)` transacts a supplied draft mutation; route registry has synchronous `revoke()/regrant()/replaceSession()` methods. `restart()` closes test objects and reopens same temp files with a new service boot, no receive witness for old rows. `counts` records remote calls/submits (zero in A1). Close fixture objects with t.after, no process-global hooks.

```js
test('A1 dedup does not persist a resource key or imply execution', async t => {
  const f = await imageFixture(t);
  const a = await f.receive({messageId:'om-image', rawKeys:['secret-image-key']});
  const b = await f.receive({messageId:'om-image', rawKeys:['secret-image-key']});
  assert.deepEqual(b.mediaRefs, a.mediaRefs);
  assert.match(a.mediaRefs[0], /^[A-Za-z0-9_-]{43}$/);
  assert.equal(f.counts.remote, 0);
  assert.equal(f.counts.submit, 0);
  assert.equal(JSON.stringify(f.store.snapshot()).includes('secret-image-key'), false);
  // Helper reads every file including DB/journal/key for this fixed test marker.
  assert.equal(await f.containsPrivateMarker('secret-image-key'), false);
});
```

Fixture methods `containsPrivateMarker(marker)` read bounded temp files after drains; they never print file contents. Fixture.capture calls the real service.captureReceive every time with supplied content, and fixture.commit/observe are separate controls. No helper memoization may substitute for capture conflict checks. After a successful same-boot observation, repeat observe of the original witness queries only the same receipt. After restart that witness cannot be recreated. Receipt retention and failed/expired/conflicting source facts are bounded by lifetime anchor slots. Add red tests named `A1 missing manifest cannot be reconstructed after restart`, `A1 restored source does not revive reference`, and `A1 same agent new session cannot reuse route proof`.

- [ ] **Step 2: Run red tests serially.** `node --test --test-concurrency=1 test/inbound-image-store.test.mjs test/inbound-image-authority.test.mjs`. Confirm failure is missing new module/behavior, not fixture syntax. Save summarized failing test names/exit status in the implementation report; do not record keys/bodies.

- [ ] **Step 3: Implement catalog identity and capacity transactions.** `openInboundImageCatalog` exclusively owns a new directory/DB; create schema version 1 in one transaction; synchronously reserve pending source/tombstone identity during capture, before Store commit, then atomically attach canonical row and mediaRefs at observe. Existing non-v1 catalog fails closed; never open a v4 ledger. Tables: `meta(schemaVersion,namespace)`, `anchors(id,uniqueSourceIdentity,bootEpoch,persistedBinding,manifestMac,canonicalFingerprint,parts,state,deadline)`, `assets(ref,anchorId,imageIndex,state,blobMetadata)`, `jobs(assetRef UNIQUE,state,reservedBytes,reason)`, `tombstones(anchorId PRIMARY KEY,invalidated,reason)`. Encode identity as length-prefixed fields or canonical arrays, not ambiguous concatenation. Each new anchor reserves a tombstone row and each asset reserves one job; inactive tombstone becomes absorbing invalidated in place. All SQL parameters bound; no caller SQL/path. No raw keys in any column. HMAC SHA-256 key is a random 32-byte 0600 file created/fsynced before catalog bootstrap; lost key does not generate replacements for old rows.

```js
// Inside a bounded synchronous admission transaction; derive values before SQL.
const bodyBytes = Buffer.byteLength(JSON.stringify(parts), 'utf8');
if (bodyBytes > limits.maxBodyBytes || images.length > limits.maxImages)
  throw fixedError('CAPACITY_EXCEEDED');
// Atomically check anchor/asset/job/DB headroom and reserve tombstone + jobs.
// On existing unique source identity: same MAC => return same fact;
// different MAC => invalidate old anchor, return SOURCE_UNAVAILABLE, never overwrite.
```

Use SQLite DELETE mode, max_page_count and private temp_store=MEMORY; reject unexpected WAL/SHM. Do not export database handles. Metadata APIs are synchronous, short and bounded; no SQL transaction spans an await. Owner lock uses exclusive creation and explicit live ownership; stale lock/liveness ambiguity rejects opening, never kills/adopts another process. Normal close releases only confirmed local ownership. Permission/IO failure closes admission; catalog directory path comes only from trusted constructor. Include bootstrap key/DB/lock cleanup on partial construction without deleting an existing owner's files.

- [ ] **Step 4: Implement service binding and synchronous invalidation.** Capture project proof and route proof before any await, freeze private binding and map 43-char refs only internally. Verify active project/owner/app/brand/current exact connection, p2p or allowlisted group with native mention, inbound direction/kind/fullsource, current-boot receipt witness and canonical/source/manifest order agreement. Register Store.subscribeCommitted and routing invalidation before observe can yield. When source/app/connection/target/agent/session epoch changes, synchronously abort operations/revoke grants; persist catalog tombstone, and if that fails fence entire service. Routing callbacks only invalidate; all later work checks actual proofs, never equality-only authorization.

```js
function check(binding) {
  if (closed || blocked || invalidated.has(binding.anchorId)) throw fixedError('CONTEXT_CHANGED');
  const project = authority.assertCurrent(binding.projectProof);
  const route = routingAuthority.assertCurrent(binding.routingProof);
  assertExactRouteAndSource(binding, project, route, store.snapshot());
  if (connectionFor(binding.projectId) !== binding.exactConnection)
    throw fixedError('CONTEXT_CHANGED');
}
```

Implement `assertExactRouteAndSource` in the service: compare all immutable route fields, local row ID/project/direction/kind, canonical full source and owner/app/private-or-group audience and catalog source generation; never accept a connection-shaped substitute or proof from another instance. Catch upstream assertion prose and map fixed CONTEXT_CHANGED. `close()` fences synchronously before async cleanup and unsubscribes exactly once. Caller host closes service before catalog/Store: on CLEANUP_UNCONFIRMED the catalog owner lock and reservations remain held, callbacks may only dispose resources and cannot publish/write into a closed DB; no finally block closes the catalog prematurely. Tests confirm all fake children/streams before teardown; production owner-lock recovery is outside A. `retract()` synchronously invalidates even if durable writes fail. Old boot refs and missing catalog anchors are SOURCE_UNAVAILABLE; do not call message.get to invent manifest. Old duplicate receives cannot refill a gap or rebind a tombstone. A1 ensure/read throw CAPABILITY_UNAVAILABLE.

- [ ] **Step 5: Add concrete A1 fault/capacity regressions.** Table-driven tests must actually mutate each field through real Store commits: wrong app/owner/project/chat/direction/kind/source, owner revoke→restore, allowedChatIds remove→restore, target same-ID rebind, route agent/session-generation change, exact connection swap, source A→B→A, group without native @, foreign witness/proof/caller. Use deferred witness/catalog steps to mutate before/after each A1 await; assert zero remote calls and fixed safe error. Test double capture before one Store commit: identical retry same proof returns the exact witness, different manifest/event/canonical/route makes both witnesses/observe orders unavailable, and capture after conflict/expiry/source ABA never reopens that source. Test one missing-HMAC gap after committed inbound, crash before catalog commit, transaction rollback, reopen/quarantine even for formerly ready metadata, key loss, duplicate conflicting manifests and tombstone persistence after TTL/blob GC.

Use smaller limits to hit exact-boundary and +1 for all record counts/body bytes/transaction input/pending witness queue; grant/read/ticket limits belong only to A3 and must not be implemented or asserted in A1; production constants get literal-value assertions. Fill logical anchors until cap, GC blobs and prove no new identity slot/tombstone eviction. Inject SQLite-full/ENOSPC/invalid journal files/bootstrap failure and verify no false observed/ready and safe constructor cleanup; a second catalog owner is rejected. A read-only second SQLite connection can see committed tombstones after ending its transaction; it is never another production owner. No evidence of a released reservation without physical cleanup may be asserted in A1.

- [ ] **Step 6: Run A1 serial tests and commit.** Repeat the Step 2 command; require all passes. `git diff --check`; inspect files changed are only the A1 list. Commit `feat: add bounded inbound image catalog and binding foundation`. Report red/green command/count and explicit absence of real decoder/transport/production receipt producer. Root reviews before A2 integration.

## Task A2: Fake-authenticated resource pipeline, cancellation and atomic cache

**Files:** Create the six A2 files in the table; extend `src/inbound-image-service.mjs`, `src/inbound-image-store.mjs` and the fixture helper only for A2 contracts. Do not import a real SDK client or add a decoder dependency.

**Consumes:** A1 catalog/job reservation, check(binding), frozen limits and temp storage; explicit fake transport/decoder/clock.

**Produces:** service.ensure with fixed original message/resource request descriptors, active/queued bounded ownership through real stream/cancellation events, cache commit/read/GC, normalized fake-image validation evidence. No production downloader factory.

- [ ] **Step 1: Write red cancellation and MIME tests using controllable fake operations.** Extend fixture with `{download,cache,transport,decoder,clock,defer}`. `transportFor(exactConnection)` returns `{messageGet,resourceGet}`. Each method accepts `(payload, {signal, deadlineAt, beforeRequest})`; the adapter calls beforeRequest synchronously inside the actual delayed request closure after auth and immediately before request emission. These options belong only to the proposed internal adapter, not SDK get options, and are never forwarded as SDK payload/header fields. Each method returns `{result:Promise, abort():void, settled:Promise<CleanupReceipt>}` synchronously; this starts deadline ownership before SDK/token/auth awaits. `CleanupReceipt={closed:true}` is emitted only after fake auth/request/stream is known ended. Missing/false receipt remains uncertain even if result rejects. `resourceGet` result resolves `{headers,getReadableStream()}` like SDK, never writeFile. Fake methods expose `waitUntil(phase)` (resolves only on reaching a named checkpoint) and `pause('auth'|'sdkClosure'|'headers'|'chunk'|'decode'|'rename'|'commit'|'publication')` deferred checkpoints and record safe descriptor facts. Signals/abort receipts are private, not API options supplied by tools.

```js
test('A2 auth pre-request deadline retains ownership until actual cleanup', async t => {
  const f = await imageFixture(t, {pipeline:true});
  const {mediaRefs:[ref]} = await f.receive({rawKeys:['private-key']});
  f.transport.pause('auth');
  const pending = f.service.ensure({mediaRef:ref});
  await f.transport.waitUntil('auth');
  f.clock.advance(30000);
  await assert.rejects(pending, {code:'TRANSPORT_UNCONFIRMED'});
  assert.equal(f.transport.abortCalls, 1);
  assert.equal(f.catalog.stats().activeDownloads, 1);
  await assert.rejects(f.service.ensure({mediaRef:ref}), {code:'TRANSPORT_UNCONFIRMED'});
  assert.equal(f.transport.resourceCalls, 0);
  f.transport.confirmClosed();
  await f.drain();
  assert.equal(f.catalog.stats().activeDownloads, 0);
});
```

`f.drain()` flushes only already settled cleanup/event tasks, never waits for a deliberately paused operation; it never advances fake time or confirms a transport itself. Add red tests for missing-header PNG and octet-stream JPEG reaching fake-ready, explicit conflict/HTML/JSON never ready, and source revoke while a late stream arrives.

- [ ] **Step 2: Run A2 red tests serially.** `node --test --test-concurrency=1 test/inbound-image-download.test.mjs test/inbound-image-validation.test.mjs test/inbound-image-cache.test.mjs`. Confirm actual new-module/contract failures; do not run the full suite or install packages.

- [ ] **Step 3: Implement fixed requests and remaining-deadline ownership.** At admission atomically reserve queue/job/blob capacity, start total deadline then acquire bounded active slot; no timer refresh after auth or open. Include raw + normalized staging overlap: reserve at most 20,000,000/message raw plus worst normalized output budget, not merely final bytes. Use per-image reservation upper bound `2 * 10000000 + 600000` while raw/normalized/tool-derived output coexist and account aggregate message raw separately; deny if project/global budget cannot cover it. Actual normalized cache output must also be ≤10000000. Only return bytes reservation after corresponding files/streams are confirmed removed/closed. Queue expiry removes queued work without opening; unknown abort retains active slot until receipt. Repeated ensure shares same pending fact or fixed uncertain result, never starts an automatic retry.

The request descriptor, built from verified binding + ephemeral remote manifest key, must equal:

```js
const messagePayload = {
  path:{message_id:binding.sourceMessageId}, params:{user_id_type:'open_id'}
};
// After exact one matching item, user/open_id/current owner, same chat/id,
// not deleted, strict remote content schema and original manifest MAC check:
const resourcePayload = {
  path:{message_id:binding.sourceMessageId,file_key:verifiedImageKey},
  params:{type:'image'}
};
check(binding); // immediately inside each actual fake SDK closure, not just scheduling
```

Use fixtures shaped exactly like installed SDK message.get response and resource stream; do not introduce chat list endpoints or im.image.get. Add a single strict remote-content parser in download module; the official SDK types provide body.content as string, not a proof of its nested image/post JSON schema. A fixtures explicitly declare their exact nested grammar (image `{image_key}`; post normalized receive-style title/content only), compare its full MAC with the original receive, and reject every other wrapper; no recursive key search or claim that this fixture proves production post compatibility. Production message.get image/post grammar must be confirmed from official content documentation/recorded synthetic contract before a real adapter is activated; no live request is required for A. Check binding after every await, before/inside closures, on each chunk, before/after decode/cache commit and before ready publication. SDK error objects never leave fixed-code mapper. Revoke/expiry/close signal abort immediately and reject pending publication even if the operation ignores cancellation; a late stream is destroyed, a late decoder output closed/unlinked. Retain cleanup ownership for never-resolving auth/open/kill; close returns fixed CLEANUP_UNCONFIRMED rather than falsely claiming stopped. Tokens/headers are not injected by this fake API.

- [ ] **Step 4: Implement validation with mandatory injected decoder.** Read bounded selected headers; PNG signature or JPEG SOI is a prefilter only. Accept absent/empty content-type or case-normalized application/octet-stream; accept explicit image/png/jpeg only when matching magic+decoded format. Reject other explicit types, malformed/conflicting headers, magic mismatch, JSON/HTML errors, byte overflow. Do not treat Content-Length as trusted. Detect an error prefix without consuming unbounded stream; only known numeric error codes map permission; all other prose is discarded.

```js
// Decoder is trusted dependency; no default decode, command/path/env override.
const operation = decoder.normalize({
  inputFd, expectedFormat:magicFormat, maxWidth:8192, maxHeight:8192,
  maxPixels:20000000, maxOutputBytes:10000000,
  toolMaxEdge:1600, toolMaxBytes:600000, deadlineMs:5000, signal
});
const output = await operation.result;
checkCurrent();
assertNormalizedOutput(output); // checked bytes, dimensions, frames=1,
// encoder-derived MIME, metadata-stripped transform version; private fds only
```

Define decoder operation cleanup protocol like transport: `normalize` wraps a tracked child operation returning `{result, abort, settled}` synchronously; its `settled` receipt proves exit/fd disposal, not just rejected Promise. Retain decoder slot/file quotas on unconfirmed kill. A's fake decoder copies a hardcoded PNG/JPEG fixture with explicitly declared fake metadata into a new controlled fd and emits declared metadata; failure fixtures simulate truncate/multiframe/pixel bomb/timeout/native OOM/no exit ack. These prove boundary handling, not actual malicious-input safety. Real decode stays unavailable: the reviewed macOS AS experiment could not install the exact256MiB cap. The [pending memory-contract proposal](../specs/2026-11-15-native-image-memory-contract.md) instead defines a268435456-byte working arena, full allocator closure and separately audited fixed baseline, not a whole-process VM/RSS guarantee. Its [first proposed experiment](2026-11-15-native-image-arena-experiment.md) is dependency-free/synthetic only; real codec/hostile-byte validation and the5000ms deadline/actual cleanup require separate review. Node heap limits alone remain insufficient.

- [ ] **Step 5: Implement private cache atomic persistence and bounded publication.** Phase order is mandatory: reserve two staging slots/job before raw creation; raw+normalized may coexist, then confirm raw fd closed/unlinked before tool-rendition creation, so normalized+tool may coexist but never all three. Two active jobs therefore use ≤4 staging files, including cancelled/unconfirmed jobs; blocked cleanup cannot advance phase or free slots. Rename moves the same file, not a copy. Add exact-bound/+1 staging tests at raw, normalize, raw-cleanup, rendition, rename and cancellation. Stage raw/normalized/tool-derived files under trusted same-volume directory with 0700 parents/0600 exclusive NOFOLLOW random names. Reject symlink parent/file, hardlink nlink!=1, nonregular fd or inode swap; do not accept a tool path. Validate and hash the same open fd later read by cache, no close/reopen gap. Fsync normalized output, rename random blob name, fsync directory, then finish catalog transaction; only after finish and checkCurrent is public ready allowed. Store private digest/inode/bytes/output MIME/width/height/transformVersion. On post-rename DB failure retain unreferenced blob + accounted cleanup job, never ready. On commit-success response loss unique job/ref lookup returns same result, zero second download. Keep HMAC/original manifests private; no cross-project/pixel dedup.

A separate already bounded tool rendition may be committed atomically in the same job; account both files and invalidate the whole asset if required rendition cannot fit. `cache.openValidated` reads via validated fd into a ≤600000-byte Buffer, checks digest/size/identity and all fences after each await, then returns single-use Publication with `checkCurrent` closure. No raw local path/URL returned. GC first makes reference unreadable, then deletes; failure retains quota and same job reason. Restart old-boot refs stay quarantined; scan only bounded private directory names, safely unlink orphan regular files, never follow links/adopt unknown assets. No unknown prefix file is interpreted as a ready asset. Bound file count to 2 committed renditions per asset plus at most 4 active staging files (32004 total); raw staging is unlinked before readiness. Limit directory scan entries to that bound, reject unexplained excess and never recursively walk arbitrary paths.

- [ ] **Step 6: Add A2 fault matrix with exact outcomes.** Cases: message.get zero/multiple/wrong chat/id/bot/other owner/deleted/changed key → zero resource calls; SDK scheduling closure delay + project/route/source/connection ABA → zero request after invalidation; queue full/+1 and timeout; auth never settles; get rejection; headers late; 20000 ms auth + 10001 ms transfer exceeds original total deadline rather than receiving a new timer; fake stream ignores abort; stream error after bytes; idle5s/total30s; fake decode never exits; kill ack late; revoke/TTL/close at each pause; result rejection without physical close must retain slot. Confirm cancellation with auth pre-request and resource-request phases separately, never infer settled from timeout.

For headers use no type PNG, octet JPEG, uppercase explicit valid type, HTML declared image, valid magic followed by invalid decoder payload, explicit image/jpeg+PNG, malformed/oversize headers, missing/forged Content-Length. Fake decode metadata cases: width8192 boundary/product20MP boundary, +1 failures, frame2, output>budget, no stripping proof, MIME not encoder-derived; wrong/oversized output never catalog ready. Explicitly label these as fake-boundary tests.

Use fault hooks at create/write/fsync/rename/dirsync/catalog-finish/read/unlink; assert rollback, no ready publication, uncertain cleanup accounted, no file descriptor leak. Exercise exact/+1 blob/message/project/global budgets, simultaneous raw+normalized files, ENOSPC, symlink/hardlink/inode race, GC failure, restart pending download, missing catalog/HMAC after inbound commit, old-ref quarantine and no network during restart. Use two independently created message anchors to prove global/project slot caps, not only duplicate ensure. Fixed errors must not contain raw key/path/source/header/body/token sentinels.

- [ ] **Step 7: Run A1+A2 serial tests and commit.** `node --test --test-concurrency=1 test/inbound-image-store.test.mjs test/inbound-image-authority.test.mjs test/inbound-image-download.test.mjs test/inbound-image-validation.test.mjs test/inbound-image-cache.test.mjs`. Require pass and `git diff --check`; commit `feat: exercise bounded image download and cache with controlled fixtures`. Report both receipts still unimplemented in a real SDK/decoder, so real download remains unavailable. Root reviews before A3 integration.

## Task A3: Unmounted read-only MCP image tool and fake caller grant

**Files:** Create A3 tool/test files; extend only service and fixture helper for grant/publication contracts.

**Consumes:** A1 project+route proof/fences and A2 ready cache Publication. Requires opaque current caller proof from a trusted constructor; fake routing authority only in tests. Never consumes tool-supplied identity.

**Produces:** Single-session unconnected MCP server, one image_read tool, strict bounded response and final publication fence. No HTTP endpoint, IPC command, process launch, provider inventory change or model configuration.

- [ ] **Step 1: Write red caller-isolation/no-side-effect tests.** Extend fixture with `issueGrant({refs,route?,ttlMs?})` (trusted wrapper calls service.issueReadGrant using exact current route fields), `newCaller({agentId?,sessionId?,sessionGeneration?})` (mints distinct fake actual-caller proof) and `connectTool({grant,caller})` (returns in-memory MCP Client/Server paired with SDK `InMemoryTransport.createLinkedPair` from `@modelcontextprotocol/sdk/inMemory.js`, not a socket). `receiveReady(options={})` returns the Observation after receive(options) and successful normal fake ensure for every mediaRef; never bypasses catalog validation. Test same project/channel/target but different agent, same agent new session generation and replayed other caller proof all fail with the same IMAGE_UNAVAILABLE result as an absent ref.

```js
test('A3 grant cannot authorize a different actual calling session', async t => {
  const f = await imageFixture(t, {pipeline:true});
  const {mediaRefs:[ref]} = await f.receiveReady();
  const grant = f.issueGrant({refs:[ref]});
  const other = f.newCaller({sessionId:'other-session',sessionGeneration:2});
  const tool = await f.connectTool({grant,caller:other});
  const before = f.counts.remote;
  const result = await tool.callTool({name:'image_read',arguments:{mediaRef:ref}});
  assert.equal(result.isError, true);
  assert.deepEqual(result.content,[{type:'text',text:'Image unavailable'}]);
  assert.equal(f.counts.remote, before);
  assert.equal(f.counts.submit, 0);
});
```

- [ ] **Step 2: Run red A3 tests serially.** `node --test --test-concurrency=1 test/inbound-image-tools.test.mjs`. Confirm missing tool/caller contract failure, not accidentally passing because every request errors. Include a same-session valid-ready control that must succeed.

- [ ] **Step 3: Implement bounded opaque grants and read lifecycle.** Grant is Object.freeze({}) tracked only in service WeakMap plus bounded active Map for expiry/removal; capture exact project proof, route proof, immutable route fields, source generations and allowed ref set. Compare supplied trusted fields with assertCurrent(route), never use them to override a binding. Invalid/foreign/closed/expired proof maps fixed error. `read` requires exact actual caller→route proof relation and checks every grant asset is same audience/target/binding and current boot/generation. Enforce active grant/read count limits before opening fd. Total lease ends at min(now+60000, all asset expiry, route/session expiry if earlier); assert now against fixed deadline before/after await and final return. No grant refresh on reads. On invalidate or close synchronously delete/fence grant and abort read; physical resources follow tracked cleanup receipts, not inferred completion.

- [ ] **Step 4: Implement unmounted tool and final publication fence.** Export strict one-tool definition and createInboundImageMcp; `image_read` arguments contain exactly one 43-character opaque mediaRef and no additional properties. Fixed tool annotations readOnly/idempotent/non-destructive/closed-world. Inventory contains only this tool on this separate server; existing context tools are untouched. Do not connect server to HTTP/stdio yourself. Use tool request callback's captured actual-caller proof, never arguments. The callback constructs a bounded result, rechecks before returning and transfers Publication ownership to the exact request ticket; it disposes only on failure before ticket handoff.

```js
// handler(request, extra): extra.requestId and extra.signal are provided by SDK.
const publication = await service.read(grant, callerProof, args, {signal:extra.signal});
let transferred = false;
try {
  publication.checkCurrent();
  const result = {content:[{type:'image',mimeType:publication.mimeType,
    data:publication.bytes.toString('base64')}]};
  const frame = {jsonrpc:'2.0',id:extra.requestId,result};
  if (Buffer.byteLength(JSON.stringify(frame),'utf8') > 1048576)
    throw fixedError('IMAGE_UNAVAILABLE');
  publication.checkCurrent();
  tickets.set(extra.requestId, {publication}); // bounded by active read slots
  transferred = true;
  return result;
} finally { if (!transferred) publication.dispose(); }
```

`publication.dispose()` is idempotent, fences reuse and releases tracked read ownership only after fd/transport cleanup. Metadata may include only mediaRef/MIME/dimensions/bytes/transformVersion if it still fits exact envelope budget. For tests, transport.send wrapper performs final synchronous `checkCurrent` on the Publication-bound reply just before actual in-memory send; a callback return alone is not a transport publication proof. Implement this as a private per-request publication ticket inside the tool module: sanitized result associated with check/dispose closure, exact server response ID, removed on send/cancel; max active tickets equals read slots. Do not serialize ticket or proof. Required host-side transport adapter is exported only as `bindInboundImageTransport(server, transport, {beforePublish?})` in this new module; it attaches the exact final-send check and has no listener/start code. This signature is part of A3 deliverable, not an existing SDK API. A3 fixture uses this adapter; production mounting is outside scope.

Installed SDK evidence: `shared/protocol.js:374` provides extra.requestId, `:400–421` sends the matching JSON-RPC response after the handler; `server/index.js:95–138` validates/clones tool results, so object identity is insufficient. `inMemory.js:send` synchronously invokes a connected peer without an intervening await. The adapter must forward transport callbacks/start/close and wrap send; `bindInboundImageTransport` returns that wrapper, which the fixture passes to server.connect. A trusted test-only beforePublish pause runs **before** final check; no await is allowed between check and actual in-memory send. This proves only this in-memory publication path, not arbitrary transport buffering. A future HTTP transport requires its own res.end linearization review.

Accept valid JSON-RPC numeric safe-integer or bounded string IDs (MCP SDK uses numeric IDs; this is not the private control IPC string-only protocol). Reject invalid/null IDs and duplicate active IDs; associate only the exact matching callTool result, no cross-request ticket reuse. Keep Publication until matching send/disposal. Cancellation/close deletes tickets, zeroes private buffer and frees ownership only with confirmed fd/transport cleanup; wrap SDK error replies in the fixed safe error table too, not just tool callback catches. If an invalidation occurs after handoff but before transport.send, replace response with fixed Image unavailable and release on confirmed send/cancel. If bytes already sent, record no false unsent promise. Caller grant and check never travel to a worker process. Tool errors are fixed `Image unavailable`/`Invalid image tool arguments`; no upstream prose/code+stack leakage.

- [ ] **Step 5: Add A3 matrix and whole-foundation boundary checks.** Exact tests: p2p A vs p2p B, group vs private, group no native @, project/app/owner/target rebind, agent switch, session same-ID generation increment, copied/forged/cross-service grant/caller proof, authority revoke→regrant, source A→B→A, source retraction, connection replacement, asset/grant TTL at boundaries, close during fd read and between callback return and final send. Unknown/foreign/expired ref uses indistinguishable safe content. Capacity tests grant128/16 and read2/1 (use reduced trusted limits for fixture workload) deny +1, expired Map entries removed without historical growth, no unbounded ticket queue.

Reject `includePeers/projectId/chatId/agentId/path/url/key/token/proof/connection/config` extra arguments and malformed refs; test all keys, not just one. Success uses real standard MCP image content with exact fixture bytes, encoder MIME and no path/key/digest. Test 600000-byte encoded output and 1048576-byte full JSON envelope at exact/+1 with the real maximum image result and a pure final-envelope size validator fed synthetic exact-limit/+1 frames; the normal 600000-byte image cap makes a 1 MiB image response unreachable, so do not increase metadata/image limits merely to hit it. Count metadata and full JSON-RPC root/ID bytes. Assert listTools/default constructors cannot create remote calls, actual read of non-ready ref cannot download, no journal/task/submit writes, current production context inventory unchanged by importing this module. Build no bundle, open no sockets.

All pauses recheck immutable route/session authority, including actual transport-send closure. Test the installed SDK requestId→send path just described; do not silently weaken to a pre-return check or generalize the in-memory proof to an HTTP transport. Same-user 0700 is not model-shell isolation; fake callers prove only the contract, never production caller identity.

- [ ] **Step 6: Run serial foundation suite, review files and commit.** Run only:

```sh
node --test --test-concurrency=1 test/inbound-image-store.test.mjs test/inbound-image-authority.test.mjs test/inbound-image-download.test.mjs test/inbound-image-validation.test.mjs test/inbound-image-cache.test.mjs test/inbound-image-tools.test.mjs
node --test --test-concurrency=1 test/context-tools.test.mjs
```

Before the second command confirm `test/context-tools.test.mjs` exists; current repository does. Do not replace it with a wildcard/full suite. Require no failures; `git diff --check`, inspect only listed new files/allowed narrow extensions. Commit `feat: add unmounted session-bound image read tool foundation`. Report exact commands/counts, fake-only proof limits and activation gaps. Do not wire or activate the endpoint while reporting completion.

## Crash, retraction and ownership acceptance table

| Fault point | Required surviving fact / recovery |
| --- | --- |
| inbound committed, no catalog/MAC | anchor unavailable; restart/old redelivery cannot synthesize manifest via message.get |
| key fsync/bootstrap/catalog transaction fails | no publishable anchor, owned partial files only safely cleaned; no silent HMAC key replacement |
| source/project/route invalidates before tombstone DB write | immediate local fence, abort reads/downloads; DB failure blocks whole service; new boot quarantines all old refs |
| raw file created before reservation/validation | implementation defect: no such execution order allowed |
| rename succeeded, catalog finish fails | no ready, orphan still quota-accounted until confirmed unlink |
| catalog ready committed, response lost | same job/ref fact, no second download; not_sent/not_submitted facts unchanged |
| revoke/TTL/close, SDK/decoder never acknowledges stop | no future publication/open/retry; keep slot/job/reservation/owner lock, return fixed unconfirmed error |
| cleanup retry eventually confirms close/unlink | release exactly the corresponding ownership/quota once; never automatically resubmit/download |
| restart old ready/downloading/failed jobs | old boot refs unavailable, no reads/downloads/grants; bounded GC only; tombstones/identity slots remain |
| TTL/GC removes blobs | anchor/tombstone dedup identity remains, no ref revival or target transfer |
| final-send revoke before bytes leave | safe error instead of image, exact caller/session ticket disposed |
| revoke after bytes leave | no additional bytes; cannot unsend already observed content or accepted input |

## Activation gaps and excluded B work

These are technical gaps with exact owners, not requests for repeated offline permission:

1. **Real SDK cancellation/auth pre-request:** SDK1.76.0 resource get exposes stream/headers but no signal; nested message.get image/post body grammar is fixture-only in A and needs official content-contract verification for activation; `formatPayload` awaits TokenManager before request. A's fake adapter proves required start/abort/settled interface only. A later reviewed fixed-domain HttpInstance adapter must strip internal nonce, prevent redirect/retry/credential leakage, and demonstrate abort for both auth pre-request and GET/late stream. If auth cannot cancel, preserve uncertain ownership and bounded capacity; do not claim ready production transport.
2. **Decoder/native working-memory contract (reviewed synthetic experiment only):** package.json has no full decoder and A's fake is not hostile-byte validation. [Qualification](../reports/2026-11-15-image-resource-limit-qualification.md) observed EINVAL22 for exact256MiB RLIMIT_AS on the minimal native and ImageIO-loaded routes (10 actual children+2 skipped exec cases preserved, no rerun here). No whole-process VM/RSS or CPU-exhaustion guarantee is qualified. The proposed arena includes codec/zlib, pixels/transforms, encoder/output/input copies and all allocator overhead within268435456 bytes; fixed baseline is audited separately, not a baseline+256 total. Do not activate until source-pinned init/allocation/JPEG-backend closure, baseline and full hostile-byte/normalization tests are reviewed. Arena arithmetic does not prove native corruption containment and creates no new mandatory sandbox/cloud/user-permission gate. Keep the5s wall cutoff plus actual child exit/fd-close ownership requirements.
3. **Trusted receive witness + routing:** no production receipt producer or actual agent/session authority is added. Real host integration must provide current-boot committed-receive correlation and immutable project/audience/target/agent/session epoch with synchronous invalidation; WeakMap proofs cannot be transferred via IPC. No caller config/proof/token may be accepted through private admin IPC as a shortcut.
4. **API isolation limitation:** shared-OS trusted coding agents receive audience/agent/session isolation through this API. Directory0700 does not prevent same-user arbitrary code or shell from reading private cache; do not advertise that stronger confidentiality. Separate sandbox/OS identity is necessary only if such a stronger product promise is made, not a universal new activation prerequisite for this task.
5. **Production endpoint/account:** A has no mounted server, credentials or listeners. Root handles actual scope/account/external-effect choices after technical review; Content-Type absence alone is not another live gate. Existing bot-in-original-chat prerequisite remains.
6. **B remains separate:** existing canonical ledger v4 has text-only admission; whole-message multipart schema, approved migration, actual vision capability and provider protocol acceptance semantics need independent plans. Do not demand nonexistent per-image ACK; documented whole-input success + fixed manifest + matching real response + authorized synthetic-image E2E may establish the chain. Otherwise use serialized_unconfirmed. No same-model terminal path or tool-cache success substitutes for provider proof.

## Plan self-review record

- **Spec coverage:** MIME/stream rules → A2 Steps1,4,6; every capacity class → limits+A1 Steps3,5+A2 Steps3,6+A3 Step5; commit/HMAC crash gap → A1 Steps1,4,5+crash table; immutable actual caller/session → interfaces+A1 Step4+A3 Steps1,3–5; whole-message B semantics and unsend limitation → global constraints+crash table+excluded B; documented provider acceptance semantics → global constraints+gap6. No production parser/host/IPC wiring or B implementation is included.
- **Placeholder scan:** no unassigned tasks or deferred implementation placeholders inside A. Fake transport/decoder/route are explicit bounded deliverables; real activation work is deliberately outside A and listed as gaps, not fake production readiness.
- **Type consistency:** one catalog constructor, one image service, one shared project authority, route/caller proofs required everywhere, one publication ticket per active read. Only service.captureReceive mints receive witnesses; only fixture routing registry mints caller/route objects; no mutable identifiers accepted from model. Added transport binding signature and Publication lifetime rule are mandatory A3 interfaces.
- **Review checkpoints:** three code commits with independent red/green narrow evidence; root reviews before integrating each scope. No execution-choice prompt is necessary in this dispatched planning task: root requested the documents and will assign implementation after review.

## Scoped A1 authorization and corrected contracts

Only A1 five new files are authorized now; A2/A3 stay plan-only. No grants or download-job execution is implemented in A1. Source admission reserves one bounded permanent identity/tombstone before Store commit, with exact event/MAC/full canonical/current route proof. Identical pending retry reuses exactly one witness; every conflicting or expired source remains unavailable, including capture after restoration/ABA and reverse observe order. Clock.now is monotonic boot-local and every capture/observe/expiry check refuses rollback; Clock.wallNow is audit-only. Every reopened old-boot record is quarantined and no snapshot/message.get can rebuild an original manifest.

A1 catalog APIs are limited to open/limits/fixed errors, durable pending-source reservation, atomic observation, private lookup, invalidation, numeric stats, and close; reserve/finish/fail/releaseCleaned download methods in the broader interface wait for A2. A1 issueReadGrant is absent, ensure/read always CAPABILITY_UNAVAILABLE. Validate missing/unusable node:sqlite by isolated process with an import hook rejecting the builtin, and use the verified v25.2.1 runtime for normal real-SQLite tests. Public product engine claims stay unchanged.
