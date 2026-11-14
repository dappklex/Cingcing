# Isolated Feishu Adapter Implementation Plan

> **For agentic workers:** use executing-plans task-by-task after root assigns
> implementation; do not start implementation from this documentation handoff.
> Root owns dispatch/review boundaries. No helper worker is implied by this plan.

**Goal:** provide one real isolated message-WS adapter for trusted disabled atomic
composition, retaining asynchronous parent work and reusing parent REST.

**Architecture:** add a separately named native-async host constructor over the
existing v2 core; compose a shared parent REST client with that real host. Main
owns real lease/attempt/job admission through a private constructor port. Keep
the complete Runtime callback, actual Worker proof and parent drain distinct.

**Tech Stack:** ESM, existing Node Worker APIs, pinned Lark SDK 1.76.0, current
Owner/Journal/Credentials/AuthorityTracker/Store, node:test, existing esbuild.

## Global constraints

- Implement the [design](../specs/2026-11-15-isolated-feishu-adapter-design.md)
  after its review. These unchecked tasks are a plan, not completed work.
- Production default remains legacy; no env/UI/CLI/model atomic selector or
  fallback, supervisor, reconstruction timer/budget, automatic resend or adoption.
- Real qualified Owner precedes resources; actual registry claims the exact host
  before start; original authority proof/lease/attempt governs actual start post.
- Existing sync constructor and v2 wire stay compatible: 1MiB/frame, ordinary
  128 outstanding / 2MiB encoded bytes, reserved terminal/disposed 8KiB each,
  depth 12 / 4096 nodes / 2048 keys; no lifetime credit cutoff or sequence wrap.
- IDs are nonempty/well-formed/NUL-free <=512 UTF-8 bytes; isolated appSecret is
  nonblank/well-formed/NUL-free <=8192 bytes, validated before REST/identity and
  passed without trimming. Do not widen the reviewed generic credential API.
- New callback timeout defaults to 60000ms, integer 5..60000, constructor-only.
  Existing start/disposal defaults and ranges, REST 20s and refresh limits remain.
- Async observer completion requires native Promise raw fulfillment **void**,
  checked in its first intrinsic observer. No thenable/raw-object assimilation.
- IPC ACK is flow credit, not Feishu remote ACK, durable admission or a business
  receipt. Current SDK handler returns before parent persistence; keep that fact.
- Retain original parent promises beyond timeout/abort/Worker exit. Known
  receipts of admitted work survive later revocation; no new dispatch after it.
- Fake credentials/SDK/REST/model only, temporary files/loopback/owned Workers,
  serial `--test-concurrency=1`. Never kill an occupant, choose fallback ports,
  run actual Electron/loader/profile probes, or treat skips as support.
- Implementation tests use standalone Node; packaging/context regression needs
  Node >=24. Preserve main's node22 and context-worker's node24 bundle targets.
- Packaging uses only a dedicated temporary `CINGCING_BUILD_DIR`; no existing
  dist/reload/install/real API/auth/config/permission/production state operation.
- Owner activation gates (loader/domain/storage/bootstrap/no mixed legacy) stay
  unavailable until separately established. No host-global lease is introduced.

## Files and dependency order

| Task | Source                                                                                        | Tests / fixtures                                                                                                 |
| ---- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 1    | narrow internal attempt producer in `src/runtime.mjs`                                         | new `test/runtime-ws-attempt.test.mjs`; existing `test/fixtures/plugin-atomic-fixture.mjs` only if needed        |
| 2    | shared private host core + new constructor in `src/feishu-ws-host.mjs`; worker wire unchanged | new `test/feishu-ws-async-host.test.mjs`; `test/fixtures/feishu-ws-isolated.mjs`; existing host/worker tests     |
| 3    | new `src/feishu-rest.mjs`; extraction from `src/feishu.mjs`                                   | new `test/feishu-rest.test.mjs`; existing `test/feishu.test.mjs`                                                 |
| 4    | new `src/feishu-isolated.mjs`                                                                 | new `test/feishu-isolated.test.mjs`, new `test/fixtures/isolated-feishu-adapter.mjs`                             |
| 5    | disabled bridge in `src/main.mjs`; narrow Runtime guard propagation                           | new `test/plugin-isolated-adapter.test.mjs`; current plugin-owner integration fixtures/tests                     |
| 6    | `scripts/build.mjs`, narrowly `docs/architecture.md` and `docs/releasing.md`                  | new `test/feishu-isolated-build.test.mjs`, new `test/fixtures/feishu-ws-bundle-smoke.mjs`; existing bundle tests |

Each task ends with its own local commit and root review; later tasks cannot
invent a missing producer or substitute fake permission. Tasks 1–2 APIs must be
reviewed before the consumer uses them. No generic Runtime scheduling refactor,
core schema, journal protocol or Credentials public API change is planned.

## Task 1: Exact owned Runtime attempt producer

**Consumes:** actual Runtime, its owned attachment, real Store.subscribeCommitted
and existing shared AuthorityTracker (no second project authorization policy).
**Produces:** in `runtime.mjs` only:

```ts
// INTERNAL, same module/factory provenance, synchronous and callback-free:
runtimeWsAttemptIdentity({runtime,attempt}):
  Readonly<{projectId:string,appId:string,generation:number}>
assertRuntimeWsAttemptCurrent({runtime,attempt}): void
```

Token creation/retirement stays private. Its record includes exact Runtime,
project/pending slot and captured private intent nonce, expected committed
transport generation, live/closed/broken flags. Fake/copy/foreign module/runtime
or retired tokens fail with fixed `transport_attempt_unavailable`; no I/O permit
is returned. Canonical Owner/credential/project checks still come from main and
the reviewed modules, not this identity assertion.

- [ ] Add a real owned-Runtime fixture case capturing `configured.attempt` from
      the trusted fake factory. Use existing actual Owner/Store fixture; no plain
      object pretending to be Runtime/Attempt. A baseline test starts as:

```js
const f = await fixture(t);
await f.seed();
const h = f.start(),
  live = await h.ready;
await live.recovery;
const attempt = f.callbacks[0].attempt;
assert.equal(
  runtimeWsAttemptIdentity({ runtime: live.runtime, attempt }).projectId,
  "p",
);
const pausing = live.runtime.setStatus("p", "paused");
assert.throws(
  () => assertRuntimeWsAttemptCurrent({ runtime: live.runtime, attempt }),
  { code: "transport_attempt_unavailable" },
);
await pausing;
```

- [ ] Add pending-identity/queued-start barriers: pause/archive, replacement,
      rebind and close retire **before** their first queue/await. A queued older
      connect keeps its captured intent and cannot mint a fresh current token after
      cancellation. Resume creates a distinct explicit token, never revives old.
- [ ] Add committed-generation ABA and failed-observer cases. Observe actual
      commits synchronously; metadata/health changes not changing generation do not
      retire an attempt. Observer failure marks broken before any assertion returns.
      Add clone/getter/Proxy/foreign-module negatives with zero callback execution.
- [ ] RED:

```sh
node --test --test-concurrency=1 test/runtime-ws-attempt.test.mjs
```

- [ ] Implement WeakMap producer and minimal owned intent capture in existing
      entry methods; preserve legacy signatures/behavior. Pass the opaque token only
      in owned factory construction. A private owned attachment notification may
      report retirement to main; it grants no permission and takes no route Boolean.
      Do not detach network operations from Runtime.serial or add retry scheduling.
      Cover all existing connectNow callers: start/startNow captures each candidate
      intent before its queued startup work; connect captures before serial; bindNow
      binds its newly persisted project to the existing initialization signal/check;
      explicit active setStatus carries its new intent through setStatusNow. Pause,
      archive, rebind and close retire older work before awaiting. Do not add a new
      connect call to rebind/policy/target-selection workflows or silently recapture
      authority to keep an obsolete scope alive.
- [ ] GREEN the same command, then relevant legacy authority/default-target
      tests serially. Record actual counts/collisions without retrying until green:

```sh
node --test --test-concurrency=1 --test-name-pattern='authorization|queued|operator default-target|replacement|close' test/runtime.test.mjs
```

- [ ] Commit `feat: bind isolated WS construction to owned Runtime attempts`.

## Task 2: Bounded native-async WS observer host

**Consumes:** existing actual worker protocol/registry brand and captured trusted
guards. **Produces:** `createFeishuWsAsyncHost` with the exact design signature;
existing `createFeishuWsHost` and worker wire remain unchanged.

- [ ] Add actual Worker/fake-SDK cases in `test/feishu-ws-async-host.test.mjs` and
      the existing isolated fixture. Start with an event gate:

```js
const pending = deferred();
const f = await asyncHostFixture(t, { onEvent: () => pending.promise });
await f.start();
await f.eventEntered;
assert.equal(f.eventAckCount(), 0);
pending.resolve();
await f.exactEventAck;
assert.equal(f.eventAckCount(), 1);
```

Define this test helper in that test/fixture, backed by real Worker messages
and exact seq byte accounting, not a mocked host ACK method. Test counters
never enter the production protocol.
Its test-only return contract is `{host,start,eventEntered,exactEventAck,
eventAckCount}`; the two signals are native promises and eventAckCount reads
a bounded test SharedArrayBuffer. The fixed fake worker records canonical seq
and matching actual received ACK there; no unknown test reply type/public ACK
method is added to v2. Join actual Worker/port cleanup before removing temp files.

- [ ] Add native fulfilled nonvoid mutable receipt:

```js
const receipt = {},
  p = Promise.resolve(receipt);
receipt.then = (resolve) => {
  thenCalls++;
  resolve();
};
// onEvent returns p: expect callback_failed, no event ACK, thenCalls === 0.
```

- [ ] Add synchronous throw/void, native reject/hidden then getter, custom
      thenable, raw object, observer-constructor getter reentry, close during callback
      invocation and microtask-before-ACK retirement. Required installed callbacks
      must return native Promise<void>; absent optional observers are explicit absence.
- [ ] Hold one canonical callback while connected health completes, so pre-ready
      incoming waiting on Runtime.serial cannot deadlock readiness. Assert max one
      event plus one observation invocation; queued encoded bytes/count include every
      ordinary type. Reject the first over-budget frame, never allocate another queue.
- [ ] Test 128-frame and exact encoded-byte boundaries, health/fault contention,
      reserved terminal slots, duplicate/out-of-order ACK completion, foreign/late/
      cross-generation frames, 400 drained events and sequence exhaustion.
- [ ] Test callback timeout with deterministic timer/barrier control. It fences
      and terminates Worker, but the original callback promise remains pending in
      the parent owner job set; late fulfillment sends no ACK. Independently withhold
      actual exit and terminate fulfillment in physical-disposal tests.
      Check timers clear on success/failure/dispose without discarding active native
      callbacks; guard nonvoid/thenable/throw results cannot authorize ACK/start.
- [ ] RED:

```sh
node --test --test-concurrency=1 test/feishu-ws-async-host.test.mjs
```

- [ ] Share a private core rather than copy the host. Charge exact seq/byte
      records, validate/retain original native promises, and use captured intrinsics:

```js
// Inside a retained callback record, before any wrapper resolution:
apply(intrinsicThen, nativeResult, [
  (raw) => {
    if (raw !== undefined) return failCallback(record, "callback_failed");
    acknowledgeIfCurrent(record); // guard -> local recheck -> captured native post
  },
  () => failCallback(record, "callback_failed"),
]);
```

The named helpers are private to the host core. `failCallback` fences once and
disposes; `acknowledgeIfCurrent` never runs after timeout/dispose/retirement and
cannot be called by routes. Guard nonvoid/thenable results also refuse/consume.

- [ ] Invoke captured beforeStartPost after workerFactory and observer setup;
      recheck local state before initial credential post. Capture actual
      Worker.prototype.postMessage/Reflect.apply before checks; do not allow a fake
      method getter between final guard and post. Registry provenance includes both
      constructors and still refuses a start-admitted host claimed afterward.
- [ ] GREEN new file, then unchanged foundation/registry commands:

```sh
node --test --test-concurrency=1 test/feishu-ws-async-host.test.mjs test/feishu-ws-host.test.mjs test/feishu-ws-worker.test.mjs test/plugin-ws-registry.test.mjs
```

- [ ] Commit `feat: retain bounded native async WS observer completion`.

## Task 3: Extract reusable parent REST without changing legacy behavior

**Consumes:** existing Feishu REST implementation/quiet logger.
**Produces:** `FeishuRestClient` in new `feishu-rest.mjs`, its existing REST methods
and `getBotIdentity`; constructor-only `ownRequest(invoke)` is optional for legacy
and required by the isolated composition. Legacy class extends this REST base,
new isolated class never extends FeishuConnection.

- [ ] Pin existing payload/error/recipient/document/media behavior using
      `test/feishu.test.mjs`; add `test/feishu-rest.test.mjs` for an independent REST
      instance with no WSClient construction, identity botId validation and private
      underlying request lifetime beyond TIMEOUT. Use actual native fake SDK promises.
- [ ] Add a delayed method-getter/credential admission case: revoke before actual
      SDK invocation and expect zero calls; expire a queued operation's 20s dispatch
      deadline with fake timers and expect zero late calls when its barrier releases.
      If already invoked, keep original promise owned and preserve its actual result,
      without retry or a false cancellation claim.
- [ ] RED new file before extraction:

```sh
node --test --test-concurrency=1 test/feishu-rest.test.mjs
```

- [ ] Move REST code once. Keep legacy compatibility fields and WS code in
      FeishuConnection; keep the isolated raw REST object private. Add a private
      `sdkCall(operation, receiver, methodName, payload)` helper: capture method and
      strict plain args before admission, sanitize capture errors, then call existing
      bounded policy with ownRequest around the original native invocation. Its final
      invoke closure checks a private operation dispatch-open record without getters.
      Timeout closes that dispatch state but not an already entered SDK operation.
- [ ] Preserve existing public operation code/message formatting, 20s wait,
      UUID and target semantics, media/file/document partial receipts, and quiet SDK
      configuration. Do not add any SDK retry wrapper or alter SDK retry settings.
- [ ] GREEN both files; compare exact fake SDK payloads/call counts:

```sh
node --test --test-concurrency=1 test/feishu-rest.test.mjs test/feishu.test.mjs
```

- [ ] Commit `refactor: share parent Feishu REST transport without WS inheritance`.

## Task 4: Compose one real isolated adapter with explicit methods

**Consumes:** async host, REST base, private ConnectionUse contract.
**Produces:** new `createIsolatedFeishuAdapter` in `src/feishu-isolated.mjs`, exact
`{connection,wsHost}` pair and the design's literal connection allowlist.
The injected test port and later real main port have the same exact contract:

```ts
interface ConnectionUse {
  prepareRest(install: (appSecret: string) => void): Promise<void>;
  startWs(botId: string): Promise<void>;
  request(invoke: () => Promise<unknown>): Promise<unknown>;
  observe(invoke: () => Promise<void>): Promise<void>;
  assertCurrent(): void;
  beforeStartPost(): void;
}
```

- [ ] Create `test/fixtures/isolated-feishu-adapter.mjs` with real Worker/fake SDK,
      fake parent REST request gates/counters and explicit trusted fake ConnectionUse.
      This helper tests adapter mechanics, not production authority; Task 5 supplies
      actual Owner/Credentials/Tracker provenance. Never fake registry/exit evidence.
- [ ] RED new tests:

```sh
node --test --test-concurrency=1 test/feishu-isolated.test.mjs
```

- [ ] Prove zero request/Worker start at construction, exact registry track before
      connect, one identity query before one start, repeated connect joins once and
      failed connect never restarts. Reject raw FeishuConnection/subclass construction
      paths, missing use ports, unknown schema or mismatched app/attempt.
- [ ] Implement literal closures for the 13 design REST methods, nonsecret
      options.appId, bounded call stages and client.im.message.get/list only. No raw
      Client, arbitrary property traversal or prototype method enumeration. The
      read facade requires the exact still-live private call context; delayed/direct
      get/list without it refuses before dispatch.
- [ ] Normalize captured Runtime results in their FIRST native fulfillment
      observer: message own-data status received/duplicate/ignored → private void;
      exact `{status:"unsupported",messageId}` with a well-formed nonempty <=512-byte
      ID → private void for existing recorded unsupported media (no Agent/download);
      message undefined, unsupported objects and rejections → failure/no ACK;
      health/error raw void → private void. Do not await/resolve a raw result before
      validation, and do not treat a status DTO as persistence authority.
- [ ] Tests: actual worker canonical text/media/null sender IDs/metadata projection
      match shared parser; foreign source/generation rejected; no business REST method
      in worker commands and no parent SDK WSClient constructed. Send/text/media/doc
      payloads and TIMEOUT/MISSING_RECEIPT uncertain outcomes match legacy exactly.
- [ ] Implement cached getConnectionSnapshot/getHealthSnapshot mapping and real
      correlated refresh. Test stale/missing health never looks refreshed; idle is
      unknown, failed is blocked, retired local state never remains connected, and
      logger/handler faults never imply SDK retry-loop termination.
- [ ] close fences before await; validate original host evidence exit AND
      terminate before its native void fulfillment. Unknown proof rejects/retains.
      Parent callback/REST jobs remain a distinct owner responsibility, so close
      cannot deadlock on a callback queued behind the Runtime operation closing it.
- [ ] GREEN new file plus REST/async-host focused tests. Commit
      `feat: compose a message-only isolated Feishu adapter`.

## Task 5: Bind actual lease/start/parent jobs in disabled main

**Consumes:** actual Owner/gate/registry/Tracker/Credentials, Task 1 tokens and
Task 4 pair. **Produces:** private main ConnectionUse, not a public capability;
source-selected new atomic factory construction only. No production default wire.

- [ ] Add `test/plugin-isolated-adapter.test.mjs`, using real temporary
      Owner/Journal/Store/AuthorityTracker, actual Worker/fake SDK and fake host/REST/
      Orca transport. Existing atomic fixture migrates to the new atomic constructor
      argument shape; legacy fixture signatures/options remain unchanged.
      Seed established introduction and historical accepted/uncertain bootstrap,
      target/source and budget records so existing explicit startup work is not
      mislabeled as an adapter side effect. Assert these records stay unchanged.
- [ ] RED:

```sh
node --test --test-concurrency=1 test/plugin-isolated-adapter.test.mjs
```

- [ ] In owned Runtime connect, create/pass the actual attempt and callback
      descriptor. Skip the legacy generic appSecret get only for this owned branch;
      main captures original authority proof from the actual project/attempt before
      construction. Create pair synchronously without secret/network, track actual
      wsHost, bind exact pair privately, and reject any unbound start.
- [ ] Import/re-export createIsolatedFeishuAdapter as a named main export so the
      packaged main contains this parent code. Trusted tests explicitly supply that
      function as atomic config.connectionFactory; default activation never selects
      it and the export provides no Domain/Qualification/bootstrap evidence.
- [ ] Main ConnectionUse.prepareRest captures the real lease with that **same
      proof**, then short withValue invokes only the synchronous REST constructor
      callback returning void. Keep lease through lifetime; no request may nest
      within that callback. Identity uses request afterward. startWs uses another
      short withValue callback to guard/invoke the exact host.start, retain its native
      readiness Promise and return void immediately; await readiness OUTSIDE the
      credential queue, recheck then resolve void. Never recapture after ABA.
      beforeStartPost checks main admission/Owner, Credentials current, LAST passive
      Runtime attempt and the private admitted start record; host then rechecks local
      state before actual native post. No caller's project/scope/start Boolean works.
- [ ] Main request bridge registers the original SDK job before invoking it.
      Short withValue admission invokes it and returns void immediately,
      then metadata completion and HTTP completion remain distinct. If post-admission
      checks refuse, do not discard a later real receipt from an already entered
      request; no second invocation follows. Queue/timeout before invocation refuses
      with zero SDK calls. No filesystem Journal transaction spans HTTP await.
      Unsupported return/observer failure after actual SDK invocation retains an
      unknown request and blocks Owner release, rather than resolving a fake void;
      test a real pending native request and an unsupported fake SDK return separately.
- [ ] Add the real queue-cycle control: emit an early canonical message waiting
      for Runtime.serial, then connected health whose observe verifies the same
      credential lease. Health and readiness must complete without releasing fake
      permissions or holding the namespace queue across readiness. Pause/close at
      each short-admission boundary still prevents a late initial credential post.
- [ ] Main observe bridge owns the full promise before verify's first await,
      verifies then guards before captured callback, and lets normalization produce
      only native void. Supply original captured Runtime functions, not current
      generic run wrappers: normalization must inspect the raw native fulfillment
      before any owner-job resolver sees it. Test the mutable receipt through this
      real main→adapter path, not just the host in isolation.
      Register main's committed-authority retirement observer after
      Tracker and Runtime committed observers; faults retire all scopes and block
      shutdown rather than being swallowed by Store listener handling.
- [ ] On valid pause/archive/replacement/rebind/close intent, and app credential
      update initiation, retire old attempts/pairs synchronously before queued work.
      The app-key map is private and exact; no inference from token/onboarding keys.
      Update failure never silently reactivates an old connection. Retirement requests
      actual disposal and retains its result; it is not a cessation certificate.
- [ ] Propagate the internal check through incoming/sessionInput/media and the
      incoming-triggered flush (`flushNow` already accepts check). Add the missing
      pre-Agent/control/REST dispatch checks only; retain current group/@/owner policy,
      source/target correlation, receipts and accepted/uncertain records. A stale
      callback failure cannot enqueue new diagnostic writes. Do not split the ordinary
      message transaction from flush or change default/manual initialization policy.
- [ ] Replace only atomic connection generic-proxy wrapping with literal captured
      methods/read facade. Preserve Task6 private send/publish/finish/reply completion
      credits for exact admitted receipts; snapshots/reads grant no such credit.
      Main only releases the private lease after actual host evidence and its connect
      job settlement, while actual callback/REST jobs remain retained through Owner
      drain. No public port, scope or raw secret is returned.
- [ ] Matrix: owner/authority/app/group/binding/credential ABA or actual attempt
      change at factory→connect, identity await, workerFactory reentry, pre-start post,
      observer installation, queued input/command and pre-ACK microtask; expect zero
      new SDK post/Agent/REST/mutation after refusal. Positive controls preserve exact
      admitted receipt after pause, pending host credential ACK normal drain, actual
      WS exit/terminate independence and healthy connect once.
- [ ] Hold a real message admission transaction, then Agent send/flush separately:
      ACK stays held until the complete callback. Close/timeout terminates WS but
      Owner stays held for pending parent work; release only after actual settlement
      and existing finalization/seal. Verify no retry, duplicate business calls,
      greeting/bootstrap or target changes are caused by adapter construction/health.
      Re-deliver one canonical message ID on two distinct valid v2 sequences: both
      flow credits settle once, but actual Runtime dedup admits one delivery/Agent
      call and preserves its original target. Do not simulate success with a mock
      incoming result for this end-to-end case.
- [ ] GREEN new file, then exact existing disabled/legacy regression sequence:

```sh
node --test --test-concurrency=1 test/plugin-isolated-adapter.test.mjs test/plugin-owner-integration.test.mjs
node --test --test-concurrency=1 --test-name-pattern='close|worker lock|startup|reconnect|registration' test/plugin.test.mjs
node --test --test-concurrency=1 test/credential-completion.test.mjs test/transport-credentials.test.mjs test/runtime-ws-attempt.test.mjs
```

- [ ] Commit `feat: bind disabled isolated WS adapter to current owned credentials`.

## Task 6: Package the real worker without touching live output

**Consumes:** reviewed adapter/host/worker and existing build contract.
**Produces:** independent `feishu-ws-worker.mjs` bundle in the selected output,
with unchanged main/context/UI/docs artifacts and no activation/install command.

- [ ] Add `test/feishu-isolated-build.test.mjs`. It creates its own empty temp
      directory and invokes scripts/build.mjs with that CINGCING_BUILD_DIR only;
      do not rely on a default output path. Before build changes, assert the new
      artifact exists: RED must be the missing worker artifact, not a live reload.
- [ ] Add the ESM/node22 worker build using the existing main-compatible banner.
      Keep main node22/context-worker node24 builds and dependency assertions, CLI,
      manifest version matching, owned-output protections and exact public-doc list.
      Verify worker metafile has ws worker/parser/SDK dependencies and **no parent
      feishu-rest/feishu-isolated/Runtime/main/Store/model modules**. Do not assert
      SDK's own internal WS discovery HTTP code is absent.
- [ ] Create fixed test-only `test/fixtures/feishu-ws-bundle-smoke.mjs`: import
      runFeishuWsWorker from the built module URL supplied only via trusted test
      workerData, then call it with the literal fake SDK and actual parentPort.
      Worker env/argv stay empty, payload credentials fake. Importing must not run
      the real SDK; the worker entry's direct-run guard remains correct.
- [ ] Actual Worker smoke: one start, connected health, canonical event/ACK,
      guarded async handler, dispose and actual exit/terminate; no REST/network/model.
      Main/context-worker clean imports, reused output doc whitelist/private-doc
      removal and absence of checkout node_modules fallback remain verified.
      Assert the built main's named factory export exists without invoking default
      activation or mixing source/bundle WeakMap qualifications. The fake Worker
      smoke is packaging/mechanism evidence, not bundled Owner/loader qualification.
- [ ] GREEN in dedicated output through tests, never `npm run build` to default:

```sh
node --test --test-concurrency=1 test/feishu-isolated-build.test.mjs
node --test --test-concurrency=1 test/bundle.test.mjs test/managed-executor-build.test.mjs
```

- [ ] Update only architecture/releasing documentation with the new artifact,
      disabled selection and remaining gates. Do not add these internal spec/plan
      files to the package public-doc whitelist.
- [ ] Commit `build: package isolated Feishu WS worker with offline smoke proof`.

## Handoff and finite limits

For every task, report exact red/green commands, commit, failed/isolated counts,
whole-job/physical-exit evidence and limitations; no all-green inference across
runs and no initial owner_busy masking. Stop a repeated unsupported contract and
report the exact missing producer instead of introducing truth flags/fallback.

After all six root reviews, provide an integration audit: complete callback ACK
boundary, actual start credential guard, parent REST/raw-promise ownership,
registry identity, receipt preservation and packaged artifact paths. This is
still **offline source only**. Root separately assigns real loader qualification,
genuine bootstrap/settlement, filesystem/migration acceptance and any eventual
cutover. Supervisor policy/retry and durable-before-remote-ACK redesign are
separate work, not unfinished steps secretly enabled by this adapter plan.
