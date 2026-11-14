# Same-Plugin Parent Ownership Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. A dispatched worker must follow its assigned scope and report to root; no helper agents without an explicit dispatch.

**Goal:** Introduce the approved atomic plugin-parent ownership boundary and namespace credential journal without activating them or disturbing the running legacy plugin.

**Architecture:** A private parent-owned deterministic IPv4 TCP reservation excludes all participating writers. One immutable namespace root holds credential intents across actual state-directory changes. Normal release requires writer seal/drain and actual exit of every parent-owned WS worker; successor bind proves only that covered local cessation under the verified protocol.

**Tech Stack:** Existing Node ESM, node:net/fs/crypto/worker_threads, node:test, bounded IPC fixtures and fake host secrets; no new dependency or SQLite parent lock.

## Global Constraints

- Implement exactly [approved design 595cb42](../specs/2026-11-14-plugin-owner-boundary-design.md). Read its evidence, migration and resource exclusions first. Root source navigation baseline is `6a7006f`; before each implementation task integrate root's current reviewed dependencies in the assigned child, preserving unrelated work. Do not overwrite the parallel sender metadata/parser fix.
- This assignment writes this plan only. Future implementation steps are authorized engineering work, not commands run while writing this plan. Current production remains untouched throughout offline tasks.
- Immutable mapping: `49152 + SHA256(UTF8("cingcing-owner-v1\0" + canonicalRoot)).readUInt32BE(0) % 16384`; numeric `127.0.0.1`, `exclusive:true`, no reusePort, handle adoption/sharing or independent abort-signal disposal. Acquisition deadline 10000ms. Hash collisions intentionally refuse availability.
- No alternate port/address/backend, PID stale unlink/TTL authority, SQLite parent fallback, lock-only child, raw close route or host-global secrets lease. Same-namespace custom actual roots share the namespace reservation and journal.
- Host evidence is Electron43.8.6/Node24.22.1/macOS arm64 RunAsNode, not actual plugin-loader qualification. SQLite3.53.4 capability exists but same-process raw-FD close defeats its owner role; other OS-process raw readers do not cause that observed release. Do not change engines or create an all-FD audit prerequisite.
- No real credentials/messages/model/API/external network, live/config changes, cleanup/migration/deploy, full suite or build in these offline tasks. Test only temporary private files, local loopback and fake hosts. Run each targeted command serially with `--test-concurrency=1`; do not overlap commands.
- Real loader ownership qualification and one-time quiescent legacy migration are separate activation gates. A technical implementation choice does not require another user permission question; root review at task boundaries and actual activation evidence remain required by the approved design.
- No observation of a bind, timer, SDK close, kill ACK or equal secret settles a remote effect. Preserve accepted/uncertain tasks, original targets, credential residue and transport budgets.

## Files and dependency map

| File | Responsibility |
| --- | --- |
| New `src/plugin-owner-domain.mjs`, `test/plugin-owner-domain.test.mjs` | Trusted namespace/actual-root identity, fixed port mapping and qualification gates |
| New `src/plugin-owner.mjs`, `test/plugin-owner.test.mjs`, `test/fixtures/plugin-owner-peer.mjs` | Private real TCP reservations and single close orchestrator |
| New `src/credential-bootstrap.mjs`, `test/credential-bootstrap.test.mjs`; `src/credential-journal.mjs`, `test/credential-journal.test.mjs` | Separate opaque bootstrap issuer; namespace journal and retained local durability-failure fence |
| New `src/credential-completion.mjs`, `test/credential-completion.test.mjs`; `src/transport-credentials.mjs`, `test/transport-credentials.test.mjs` | All-key get/set wrapper, local leases and acknowledged write epochs |
| New `src/plugin-write-gate.mjs`, `src/plugin-ws-registry.mjs`, respective `.test.mjs` files | Direct writer sealing/drain and retained actual WS exit evidence |
| Modify `src/core.mjs`, `src/main.mjs`, `src/runtime.mjs`, `src/lifecycle.mjs`; tests `test/core.test.mjs`, `test/plugin.test.mjs`, new `test/plugin-owner-integration.test.mjs` | Optional Store gate, all-writer audit, closed callbacks, disabled atomic composition |
| Modify `src/feishu-ws-host.mjs` only if a focused disposal test proves a missing exit field/contract; existing `test/feishu-ws-host.test.mjs`, `test/feishu-ws-worker.test.mjs` | Reuse existing offline WS host evidence; no adapter/parser/protocol rewrite |
| New `docs/superpowers/reports/2026-11-14-plugin-owner-acceptance.md` | Actual evidence, remaining activation gates and no-livewire status |

No changes to native sessions, managed controller/SQLite schema, incoming routing,
card behavior, sender parser or WS frame schema. Existing transport-only adapter
wiring/packaging remains the separately reviewed transport plan; do not silently
claim the offline WS host replaces today's in-process Feishu SDK.

## Shared interfaces (trusted module construction only)

Define these names in the tasks below; do not expose them through HTTP/CLI/panels.
No public argument may select an owner root, qualification or shutdown callback.

```ts
createOwnerDomainResolver({verifyPlatformEvidence,verifyMigrationEvidence}):
  {resolveOwnerDomain, qualifyOwnerDomain}
resolveOwnerDomain({namespaceOwnerRoot, stateDirectory}): Promise<Domain>
// Domain is frozen/private: canonical namespaceRoot, actualRoot, distinct ports.
qualifyOwnerDomain({domain, platformEvidence, migrationEvidence}): Qualification
// Evidence comes from trusted installation/test ports; forged/plain JSON rejected.

acquirePluginOwner({domain, qualification, shutdown}): Promise<Owner>
// namespace reservation first; optional actual-root reservation second.
Owner.assertActive(): void
Owner.beginDrain(): void // synchronous/idempotent; permanently rejects new work
Owner.close(): Promise<void> // joins; only method that can finally close sockets
// shutdown is trusted assembly with the six methods specified in Task 2.

createCredentialBootstrapIssuer({verifyFreshNamespaceEvidence,
  verifyPreJournalSettlementEvidence}): BootstrapIssuer
// Each verifier: (evidence,{namespaceRoot,owner}):boolean; it must recognize the
// exact namespace and completion/freshness scope, not just an evidence shape.
BootstrapIssuer.issue({owner,domain,evidence}): OpaqueBootstrapProof
BootstrapIssuer.assertCurrent(proof,{owner,domain}): void
BootstrapIssuer.consume(proof,{owner,domain}): void // once, no clearing/reset
// INTERNAL journal constructor consumer, same-module issuer provenance:
consumeCredentialBootstrapProof({issuer,proof,owner,domain}): void

// Task 3 prelude: INTERNAL owner-module follow-up, not public Owner methods.
assertPluginOwnerDomainActive({owner,domain}): void
// Exact issued Owner/Domain, active and physically held before/after verifiers;
// trusted constructor association only, never an I/O permit or retention proof.
retainOwnerForCompletion(owner, completionPromise): OpaqueOwnerRetention
assertOwnerCompletionRetained(retention): void

createCredentialCompletionScope({owner,domain,hostSecrets,retentionPorts}): CompletionScope
CompletionScope.bindJournal(journal): void // exactly once, same owner/domain
CompletionScope.verifyProof(proof,{owner,domain,intent}): void
CompletionScope.setWithIntent(intent,{key,value}): Promise<void>
CompletionScope.drain(): Promise<void> // failed/unknown completion retains owner

createCredentialJournal({owner,domain,bootstrapIssuer,bootstrapProof?,completionVerifier}): Journal
Journal.assertUsable(): void // local durability latch + owner state, no disk claim
Journal.read(): Promise<Snapshot>
Journal.begin(key): Promise<Intent> // serialized durable write before host set
Journal.ack(intent): Promise<void> // ordinary active-owner operation only
Journal.completeAck(intent,fulfilledProof): Promise<void>
// INTERNAL exact-intent metadata completion; permits retained normal draining,
// not new host operations or bypass of fault/seal/loss checks.
Journal.unreconciled(intent): Promise<void>
Journal.drain(): Promise<void> // rejects while local durability fence is latched
Journal.seal(): void
// INTERNAL Task4 producer prelude; exact same-module factory provenance:
assertCredentialJournalAssociation({journal,owner,domain,completionVerifier}): void
credentialIntentIdentity({journal,owner,domain,intent}): Readonly<{key,epoch,writeId}>
// Callback-free/no I/O; direct shared-fault/seal checks, allowed during verifying
// and normal drain. Identity only, never active permission or disk-writing proof.

// INTERNAL Task4 dispatch prelude; actual factory Tracker/proof only:
assertAuthorityTrackerProofCurrent({tracker,proof,projectId}): void
// Callback-free committed epoch/active/closed/broken check, no Store reads or I/O.
// Identity/current projection only, not a standalone host-operation permit.

createTransportCredentials({owner,journal,authority,hostSecrets,completionScope}): Credentials
Credentials.get(key): Promise<string|null>
Credentials.set(key,value): Promise<void>
Credentials.capture({projectId,authorityProof}): Promise<OpaqueLease>
Credentials.verify(lease): Promise<void> // shared journal read + synchronous check
Credentials.assertCurrent(lease): void
Credentials.withValue(lease,fn): Promise<unknown> // trusted private WS init only
Credentials.release(lease): void
Credentials.close(): Promise<void>

createPluginWriteGate(): WriteGate
WriteGate.assertAdmission(): void
WriteGate.beginDrain(): void // stops new work, permits draining owned writes
WriteGate.runWrite(fn): Promise<unknown> // tracked; refuses after sealing
WriteGate.drain(): Promise<void>
WriteGate.sealAndDrain(): Promise<void> // synchronously seals before await
WriteGate.isSealed(): boolean

createPluginWsRegistry(): WsRegistry
WsRegistry.track(host): void // before host.start; retain pending/active/retired
WsRegistry.stopAndConfirm(): Promise<void>
WsRegistry.isStopped(): boolean

// Task 5 INTERNAL factory provenance prelude; no public host API or wire change.
claimFeishuWsHostForRegistry(host, registryIdentity): CapturedHost
// Same-module real factory WeakMap only; first claim refuses used/start-admitted,
// fenced/unknown, foreign/copied/other-module hosts or another registry's claim.
// registryIdentity is the registry constructor's private stable opaque object.
// CapturedHost is frozen {dispose,getDisposalEvidence}, original closure captures.
// Same-registry repeats return the original handle even after its host starts or
// disposes; this grants no new start authority. track must refuse after drain.
// not_started is acceptable ONLY after captured dispose fulfills and permanently
// fences startup; its unconfirmed grade never becomes actual worker-exit proof.
// A start-admitted factory failure/empty/false facade without a real owned handle
// remains cleanup_unconfirmed; it is not evidence that no allocation occurred.
```

`authority` is the existing shared `createAuthorityTracker(store)`, with unchanged
capture/assertCurrent/close API. Credentials leases are opaque WeakMap identities,
not provider revisions or persisted secrets. Snapshot/Intent use Task 3's exact
format. Lifecycle hooks are internal ports, not caller-supplied “sealed” Booleans.

## Task 1: Immutable domains and explicit installation gates

**Files:** create `src/plugin-owner-domain.mjs`, `test/plugin-owner-domain.test.mjs`.
**Produces:** Domain and Qualification consumed by owner/journal; qualification is
an opaque module identity tied to exact domain, backend v1 and installed runtime.
Trusted proof verifiers are injected only through createOwnerDomainResolver at
trusted construction, not via routes. Each verifier returns true only for its
recognized evidence, with unknown/throw/thenable treated as unavailable.
The namespace root is installation-configured, normally the canonical existing
default state root; `options.stateDirectory` cannot redefine the secrets namespace.

- [ ] Write red tests for realpath relative/symlink aliases, two distinct actual
  roots sharing one namespace, same-port hash collision, wrong/unknown backend,
  forged/stale qualification and absent migration/platform evidence. Test case
  aliases on the target filesystem; skip unsupported OS-specific alias creation
  explicitly, never infer coverage from a skip.

```js
const platformProof = Object.freeze({}), migrationProof = Object.freeze({});
const {resolveOwnerDomain,qualifyOwnerDomain} = createOwnerDomainResolver({
  verifyPlatformEvidence: p => p === platformProof,
  verifyMigrationEvidence: p => p === migrationProof,
}); // fake trusted ports; real loader/migration are Task 7 activation gates
const a = await resolveOwnerDomain({namespaceOwnerRoot: ns, stateDirectory: rootA});
const b = await resolveOwnerDomain({namespaceOwnerRoot: ns, stateDirectory: rootB});
assert.equal(a.namespaceRoot, b.namespaceRoot);
assert.equal(a.ports[0], b.ports[0]); // same namespace is always acquired first
assert.throws(() => qualifyOwnerDomain({domain:a,
  platformEvidence:{ok:true}, migrationEvidence:{ok:true}}),
  {code:'owner_capability_unavailable'}); // untrusted lookalikes
```

  Tests create ns/rootA/rootB with mkdtemp/mkdir and cleanup through t.after.
- [ ] Run `node --test --test-concurrency=1 test/plugin-owner-domain.test.mjs`;
  confirm failure is missing domain/gate behavior, not a fixture error.
- [ ] Implement realpath/mkdir checks and the exact v1 hash; reject non-directories,
  canonicalization uncertainty and runtime move/retarget. Deduplicate identical
  ports within this same owner's required set only; never deduplicate another
  occupant into permission. Unsupported cross-network-namespace state sharing
  refuses. Do not add normalization by unconditional lowercasing.
- [ ] Implement qualification using trusted verifier ports and private proof
  identity. Existing legacy worker.lock, alive or apparently dead, cannot authorize
  migration. An explicit fake verified quiescent proof is required in tests; no
  unlink, kill(pid,0), TTL or marker deletion in the module.
- [ ] Run the same command green; verify zero secret/Store/network operations
  during refused qualification. Commit only this task's files with message
  `feat: define immutable plugin ownership domains and gates`.

## Task 2: Private parent TCP owner capability

**Files:** create `src/plugin-owner.mjs`, `test/plugin-owner.test.mjs`,
`test/fixtures/plugin-owner-peer.mjs`.
**Consumes:** qualified Domain. **Produces:** Owner, with no raw server property,
raw close method, release endpoint or serialization-based ownership evidence.
`shutdown` has these exact internal methods, implemented for real in Task 5:
`stopAdmission():void`, `drainOwnedWork():Promise<void>`,
`stopWsAndConfirm():Promise<void>`, `persistFinalFacts():Promise<void>`,
`sealAndDrain():Promise<void>`. It also provides synchronous
`assertReleaseReady():void`, which verifies the real gate and registry, not route
input. Missing hooks refuse before listening. Test ports are explicit fake
construction; real integration must use Task 5's assembly.

- [ ] Write red tests with actual net.Server and subprocess peers: two same-PID
  instances, two processes synchronized at acquisition, worker_thread contender,
  unrelated occupied port and forced hash collision. Assert one owner only and
  no fallback factory invocation. Peer fixtures import this actual module, use
  the same derived port, bounded stderr and IPC deadlines, and await close/exit.

```js
const owner = await acquirePluginOwner({domain, qualification, shutdown});
await assert.rejects(acquirePluginOwner({domain, qualification, shutdown}),
  {code:'owner_busy'});
assert.equal(Object.hasOwn(owner,'server'), false);
owner.beginDrain();
assert.throws(() => owner.assertActive(), {code:'owner_not_active'});
```

- [ ] Run `node --test --test-concurrency=1 test/plugin-owner.test.mjs` red.
- [ ] Bind numeric 127.0.0.1/exclusive:true, namespace first, no reusePort/abort
  signal/handle adoption. Accept and immediately destroy clients without payload
  parsing or replies. Fail EADDRINUSE as owner_busy; bind errors as owner_bind_failed.
  Partial acquisition closes only never-published startup handles. Ten-second
  timeout fences late listening and retains unresolved handles until actual close;
  it cannot return an owned capability or start a second reservation.
- [ ] Implement close ordering: synchronously beginDrain/stopAdmission, await
  drainOwnedWork and stopWsAndConfirm, persistFinalFacts, sealAndDrain, then call
  assertReleaseReady before private listener close. Reject and retain listeners
  and module-owned references on any unknown drain/exit/seal result; repeated
  close joins the same Promise, with no automatic release on timeout. No error
  handler may call raw close on an active owner. Startup abort before publication
  is the only partial-acquisition path without initialized writers/workers.

```js
// Private close path; beginDrain/stopAdmission run before the first await.
owner.beginDrain(); shutdown.stopAdmission();
await shutdown.drainOwnedWork();
await shutdown.stopWsAndConfirm();
await shutdown.persistFinalFacts();
await shutdown.sealAndDrain();
shutdown.assertReleaseReady();
// Only module-private code can now close its retained reservation servers.
```

- [ ] Add red→green deferred-hook tests: each hook blocks while a contender stays
  refused; after final seal and actual exits, new owner succeeds. Test listen/error
  races, normal close, confirmed owner-process kill, late callback fencing,
  client connect/close and ordinary same-process file open/close. Empty shutdown
  ports in the TCP fixture still implement all six methods; integration does not
  assume that proves writer/WS behavior.
- [ ] Re-run green. Commit `feat: reserve plugin ownership in the parent process`.
  No main wiring, no production mode change, no SQLite/PID fallback.

## Task 3: Namespace-root journal with explicit filesystem durability

**Files:** create `src/credential-bootstrap.mjs`, `test/credential-bootstrap.test.mjs`,
`src/credential-journal.mjs`, `test/credential-journal.test.mjs`.
**Consumes:** Task 1 Domain and Task 2 active Owner, neither a bootstrap producer; **produces:** Journal. Fixed path is
`domain.namespaceRoot/credential-intents.json`, never domain.actualRoot. Metadata:

```ts
Snapshot = {version:1, keys:Record<string, {
  epoch:number, writeId:string|null,
  phase:'acknowledged'|'writing'|'unreconciled'
}>}
Intent = opaque // private key, epoch, writeId and owner-instance association
```

Keys at most 512 UTF-8 bytes, epochs nonnegative safe integers (exhaustion refuses),
write IDs UUIDs, journal envelope at most 1MiB; reject capacity rather than evict
entries or reset epochs. No secret, secret hash, host error prose or fabricated
provider revision. Domain/Qualification proves mapping/platform/quiescent ownership
eligibility, **not** the settlement of remote host writes. Task 3 alone supplies
the separate bootstrap issuer below; Tasks 1–2 APIs remain unchanged.

### Task 3 prelude: Required internal retained-owner completion dependency

This narrow follow-up to `src/plugin-owner.mjs` and new
`test/plugin-owner-completion.test.mjs` is **separately reviewed after Task 2 and
before journal integration**. Root approved declaring this dependency; Task 1–2
public APIs and assignment remain unchanged. It is not a route or extra public
Owner method. The private owner module is the producer; credential-completion
assembly in Task 4 is its sole credential consumer. Do not pretend assertActive
can distinguish normal draining from released/lost ownership.

The offline bootstrap issuer additionally consumes the internal
`assertPluginOwnerDomainActive({owner,domain}):void` producer from this same module
instance. Public `owner.assertActive()` alone cannot establish the supplied
Domain's association with that actual issued Owner. This adds no public Owner
method, route, raw handle, domain override or host-I/O authority.

- [ ] Provide/test the active-only association assertion: validate actual Owner
  WeakMap provenance and `record.domain === domain`, current Task1 qualification,
  phase owned and physically held/listening reservations before **and after**
  synchronous verifier callbacks. Reject forged/copied/cross-module owners,
  foreign/equal-but-distinct Domains, loss/drain/release and callback reentry.
  Wrong tuple/provenance is `owner_capability_unavailable`; current lifecycle or
  qualification refusal is `owner_not_active`, with admission fenced. Keep this
  separate from the existing read-only retention assertion: normal drain may
  still complete an already-admitted pin, but never passes this active-only gate.
- [ ] Specify and test the two completion ports above. While Owner is still active,
  retainOwnerForCompletion registers an opaque pin against that exact acquired
  owner/domain and a private completion Promise **before any host I/O**. Reject
  admission after drain, seal/release initiation or known ownership loss. The
  Promise's private resolve/reject functions never leave the completion assembly.
  Revalidate current qualification after native/custom observer setup, then check
  active phase and pending pin again before returning it; a then getter/callback
  can synchronously invalidate evidence. Failed registration retains the failed
  pin rather than publishing permission or silently deleting unknown work.
- [ ] assertOwnerCompletionRetained checks the original owner/domain and live
  reservation lifecycle during normal draining; it refuses known loss, release
  initiation, foreign/forged retention or a settled/invalid pin. It never returns
  or trusts a caller-provided Boolean/JSON/PID, raw socket or fabricated hold flag.
- [ ] At the existing private release boundary, Owner must wait for every such
  admitted pin to fulfill successfully in addition to its existing shutdown
  ports. Rejected/unknown pins remain retained failure records and block release,
  even after promise rejection is consumed; no finally deletion or timeout-based
  release. Listen ownership cannot be sealed/released beneath a pending pin.
  The consumer's success means durable exact-intent metadata completion, not
  merely a fulfilled host Promise or a caller saying cleanup is done.
- [ ] Run `node --test --test-concurrency=1 test/plugin-owner-completion.test.mjs`
  red→green for active admission, normal-drain retention, foreign/fake pins,
  rejected/never-settling pins, loss/seal refusal and actual contender exclusion.
  Commit `feat: retain private owner completion pins during normal drain` only
  after root independently reviews this internal extension. If Task 2 does not
  yet supply these ports, report this precise dependency before Task 3 integration;
  do not change its public API, invent a loss assertion or weaken owner checks.

### Task 3A: Separate bootstrap issuer, before journal initialization

- [ ] Write red tests for an opaque, namespace- and owner-bound one-use bootstrap
  proof. `issue` must synchronously verify owner.assertActive and one of two
  recognized opaque evidence classes: genuinely fresh namespace (no prior keys
  or outstanding host writes), or complete verified pre-journal host-write
  settlement for that exact namespace. Trusted verifier ports are injected at
  issuer construction, not passed by routes; false/unknown/throw/thenable refuses.
  Mere migration/quiescence Qualification, an empty actual-root directory, a
  successful bind, equal current secret or arbitrary Boolean is insufficient.

```js
const fakeFreshProof = Object.freeze({}), fakeSettledProof = Object.freeze({});
const namespaceRoot = domain.namespaceRoot; // private temporary namespace fixture
const issuer = createCredentialBootstrapIssuer({
  verifyFreshNamespaceEvidence: (e,c) => e === fakeFreshProof && c.namespaceRoot === namespaceRoot,
  verifyPreJournalSettlementEvidence: (e,c) => e === fakeSettledProof && c.namespaceRoot === namespaceRoot,
}); // opaque fixture identities supplied by this test, not real host attestations
assert.throws(() => issuer.issue({owner,domain,evidence:qualification}),
  {code:'credential_bootstrap_unavailable'});
const proof = issuer.issue({owner,domain,evidence:fakeSettledProof});
assert.deepEqual(Object.keys(proof), []);
issuer.assertCurrent(proof,{owner,domain});
issuer.consume(proof,{owner,domain});
assert.throws(() => issuer.consume(proof,{owner,domain}));
```

- [ ] Run `node --test --test-concurrency=1 test/credential-bootstrap.test.mjs` red.
- [ ] Implement private WeakMap proof identities bound to the canonical namespace
  root, exact owner instance, issuer instance and recognized evidence class. No
  serialized proof, caller timestamps or reused owner handle grants authority.
  Assert before initial journal commit; consume once on initialization attempt.
  Reject both evidence issued for another namespace at mint time and proof copies
  used under another namespace/owner/issuer. Test current-owner proof rejection
  during draining, after restart and on reuse. Existing valid or corrupt journals cannot be overwritten by
  bootstrap; this producer initializes an eligible absent journal only.
- [ ] Run green; keep this as a small independently reviewable commit
  `feat: issue namespace-bound credential bootstrap proofs` before Task 3B.
  Production verifiers stay unavailable until their real evidence source is
  reviewed. If freshness or complete pre-journal host settlement cannot be
  established, report credential_bootstrap_unavailable and do not initialize.
  This is an activation evidence blocker, not permission to invent a host-global
  lease, reset action or quiescence-as-settlement shortcut.

### Task 3B: Journal storage and local failure containment

Fresh initialization consumes Task 3A's proof through its matching issuer.
The internal consumeCredentialBootstrapProof port validates factory-issued issuer
identity via the producer module's private map and invokes its captured private
consume closure, never a caller-supplied public method. Public issuer shape and
evidence semantics remain unchanged; foreign module issuers/proofs are refused.
The constructor-injected completionVerifier is a trusted synchronous closure
(eventual bound CompletionScope.verifyProof), accepting only primitive undefined.
At each metadata boundary it must assert exact owner/domain/intent/fulfilled-proof
provenance and private retained ownership before and after any trusted callbacks.
Missing/throw/thenable refuses; this is no caller Boolean, raw retention return or
new I/O permit, and cannot bypass fault/seal/canonical identity/epoch checks.
Missing/corrupt/unknown journal in an existing namespace still refuses.

- [ ] Red tests use two actual roots with one namespace root and same fake key:
  begin from rootA, reopen under rootB, see same writing intent. Assert no rootB
  journal exists. Cover symlink journal, invalid version/epoch/shape, missing file,
  capacity, two in-process begin calls serialized, and forged/old Intent ack.
  Parse only strict own-data metadata fields; use prototype-safe key storage and
  Object.hasOwn, so a key such as __proto__ cannot mutate journal structure.

```js
const intent = await journalA.begin('app:shared-fake-id');
const snapshot = await journalB.read(); // owner handoff, not two live owners
assert.equal(snapshot.keys['app:shared-fake-id'].phase, 'writing');
await assert.rejects(journalB.ack(intent)); // old owner's opaque identity
```

- [ ] Run `node --test --test-concurrency=1 test/credential-journal.test.mjs` red.
- [ ] Implement a private serialized journal writer: reread authoritative journal,
  validate, reserve next epoch/writeId and atomically commit writing before host
  I/O; never hold the journal filesystem transaction across the host await.
  Use a unique temp in the same namespace directory with wx/0600, write full
  bytes, fsync file, close, rename over the journal, then fsync the containing
  directory. No cross-filesystem replace or reuse of a temp pathname. Publish
  acknowledgment only after all required durability operations succeed.

```js
import * as fs from 'node:fs/promises';
const file = await fs.open(tempPath, 'wx', 0o600);
try { await file.writeFile(serialized); await file.sync(); }
finally { await file.close(); }
await fs.rename(tempPath, journalPath); // same canonical namespace directory
const directory = await fs.open(namespaceRoot, 'r');
try { await directory.sync(); } finally { await directory.close(); }
// A failed stage must not return a committed acknowledgment or permit host I/O.
```

- [ ] Inject failures at open/write/file-sync/close/rename/directory-sync.
  **Counterexample:** host set fulfills; ack temp is synced and renamed over the
  journal; directory fsync fails; the attempt to persist unreconciled also fails.
  The visible journal may now say acknowledged. Do not assert that the old
  writing intent necessarily remains on disk or that catch restored it.
- [ ] Retain a sticky **process-local namespace durability-failure fence** on
  any failed/unknown journal commit, including the private completion commit. Latch it synchronously before propagating
  error or attempting best-effort metadata repair; call the existing
  owner.beginDrain immediately. This permanently invalidates that Owner's active
  capability without changing Tasks 1–2 APIs. Journal.assertUsable throws
  journal_durability_unconfirmed before consulting visible bytes. Retain owner/listeners and reject
  Journal.drain with journal_durability_unconfirmed so normal shutdown cannot
  release ownership just because tracked writes have settled.
- [ ] Keep the latch private for the entire owner/journal lifetime. Every ordinary
  journal read/begin/ordinary ack and every Credentials get/set/capture/verify/withValue or
  synchronous assertCurrent must check Journal.assertUsable and owner state,
  including operations on **other keys**. No read of a visible acknowledged file,
  later successful filesystem access, new wrapper/journal instance on the same
  owner, or cached lease may bless the failed operation or clear the fence. A
  recreated journal still meets the same permanently draining owner. Diagnostic
  state is fixed code/stage only; no reset method exists. Best-effort repair can
  fail and is not the safety mechanism.
- [ ] Add the exact counterexample test: assert file content is acknowledged
  after successful ack rename, inject failed directory sync plus failed
  unreconciled persistence, and assert same-key/other-key get and set, reconnect,
  lease capture/verification and already captured lease all refuse with zero new
  host calls/WS construction. Fresh journal/wrapper objects using the same owner
  also refuse; drain/owner.close cannot release the listener while faulted.
  Cover failure before rename as well, without relying on the visible phase.
- [ ] This fence is **not durable**, not encoded as a claimed committed phase,
  and does not survive whole-process death. Keep it distinct from real persisted
  writing/unreconciled records. Do not claim it repairs power-loss semantics or
  guarantees a successor sees the old writing bytes. A deliberate process stop
  is not journal settlement. Consume errors without secret/key/body logging.
- [ ] Add subprocess crash boundaries before/after durable intent and ack commit;
  a successor sees old acknowledged state, a blocking writing/unreconciled state,
  or an exact new acknowledgment recorded only after fulfilled host completion.
  A successor has no access to the old process-local latch. It revalidates the
  shared journal under new ownership: an exact structurally valid ack generated
  by this all-writer protocol only after that host set fulfilled is evidence of
  that completed write, even if the old caller never received ack success. A
  valid recovered ack is not inferred from acquisition or an equal secret and
  is not evidence that the old directory fsync succeeded. Accept it only under
  the separately qualified atomic-replace/recovery semantics and exact write-ID/
  epoch rules; malformed, torn or otherwise uncertain recovery refuses.
  If host completion was unknown, no legitimate code may have generated that
  write's ack: the durable pre-host intent remains writing/unreconciled or recovery
  is unavailable. Such residue needs the separate exact-intent settlement path,
  never a new get/set/reconnect/reset. Test these cases separately from the
  fulfilled-host/visible-ack/local-latch case. Unknown local commit grants the
  **current** caller no permission and no host retry. This tests process crash,
  not proof against power loss. Qualify actual filesystem atomic replace/fsync
  semantics; unsupported directory fsync/rename durability is
  journal_durability_unavailable, not a swallowed warning or weaker fallback.
- [ ] Re-run green. Commit `feat: persist credential intents at the namespace root`.
  No host credential calls or settlement/reset route in this task.

## Task 4: All-writer credential wrapper and local leases

**Files:** create `src/credential-completion.mjs`, `test/credential-completion.test.mjs`,
`src/transport-credentials.mjs`, `test/transport-credentials.test.mjs`;
audit integration sites for Task 6.
**Consumes:** owner, Journal, existing authority tracker, trusted hostSecrets
`{get(key):Promise<string|null>,set(key,value):Promise<void>}`. Set fulfillment
must mean verified host-operation completion under the reviewed host contract,
not request dispatch/acceptance. If that distinction cannot be established,
credential_settlement_unavailable prevents acknowledgment; do not invent receipt
semantics. Fake tests explicitly model completed vs pending operations.
**Produces:** existing get/set compatibility plus the lease API above; no host-
global lease or claimed provider revision. Apply to every namespace key, including
app secrets, bridge token:<id> and lifecycle credentialRef keys, not app: only.

- [ ] Red tests have fake host call counters and barriers: read journal immediately
  before every get/set/capture/withValue; block key with writing/unreconciled state
  before any host call. Reject reconnect/set replacement attempts under residue.
  Assert local A→B→A writes invalidate the original lease before the first host
  await and failed writes never acknowledge. Unknown epoch/capacity/owner/source
  refuses without a worker or host write.

```js
await journal.begin('app:shared-fake-id');
await assert.rejects(credentials.set('app:shared-fake-id','FAKE-REPLACEMENT'),
  {code:'credential_write_unreconciled'});
assert.equal(hostCalls.set, 0);
await assert.rejects(credentials.get('app:shared-fake-id'));
assert.equal(hostCalls.get, 0);
```

- [ ] Run `node --test --test-concurrency=1 test/credential-completion.test.mjs test/transport-credentials.test.mjs` red.

### Task 4 normal-drain completion contract

The separately reviewed producer prelude brands actual Journals in a private
WeakMap. Association binds exact owner/domain and captured verifier function;
intent identity accepts only that Journal's still-writing opaque token. Both
synchronous ports reject getter/Proxy reentry without invoking callbacks, check
shared fault/seal directly, and deliberately do not call ordinary assertUsable or
reject solely because completionVerifier is running. Scope must independently
read the serialized authoritative journal before admission; completeAck retains
all disk/commit/retention checks. No public Journal/Owner method or I/O permit is
added by these internal constructor-only identity ports.

- [ ] Construct CompletionScope with the reviewed internal retention ports and
  the actual trusted hostSecrets port. Pass its verifyProof closure to the journal
  as completionVerifier, then bind that exact journal once. Refuse different owner,
  namespace or journal binding; Credentials consumes the same scope. Proofs are
  private WeakMap identities, not fields accepted from a route or restored file.
- [ ] In setWithIntent, check normal admission and the journal fault state,
  validate the exact durable pending intent/key/epoch/writeId, and create the
  private retention Promise/pin immediately before dispatch. No await or queued
  dispatch occurs between the final active check/pin admission and the one
  hostSecrets.set invocation. New remote host operations cannot start after drain.
  The scope itself observes the actual host Promise; callers cannot mark an
  intent host-completed or request a completion proof.
- [ ] Only after verified host fulfillment does the scope privately mint a proof
  tied to original owner, canonical namespace, journal/intent/key/epoch/writeId and
  retained pin. It calls Journal.completeAck, which allows **metadata only** for
  that exact already-admitted write during normal draining. This is deliberately
  distinct from ordinary Journal.ack/read/begin, which still require active owner.
- [ ] Journal.completeAck checks no durability latch and not sealed, then verifies
  the private fulfilled proof and assertOwnerCompletionRetained. It performs an
  internal exact-intent metadata reread/serialized commit; it does not invoke
  ordinary Journal.read/assertUsable (their active check would strand the write).
  Check retained ownership and proof at commit boundaries, including before
  rename/publication. The disk entry must match the exact writing intent; no
  other key/epoch can be modified, no get/secret/WS work is authorized. Consume
  the proof once. Only after file+directory durability succeeds may the scope
  resolve its private completion Promise and retire the pin successfully.
- [ ] Unknown/rejected host completion never mints fulfilled proof or writes ack;
  retain a rejected/unresolved pin and writing/unreconciled state. Durability
  failure on completion still latches the existing namespace fault immediately,
  refuses the completion path even during normal drain and retains Owner. Seal,
  release/loss, mismatched intent/proof or fault refuses metadata finalization;
  neither an active-check exception nor a caller Boolean can override this.
- [ ] Known pre-host refusal/cancellation is separate from host fulfillment. Test
  drain between durable begin and setWithIntent admission: no pin or host call
  starts and no host-completed ack is minted. Existing intent remains blocking
  writing/unreconciled; do not reset it or manufacture completion. If a pin was
  admitted but dispatch provably refused/cancelled, reject and retain that pin
  rather than resolving it as a successful ack. This conservative path is not a
  general settlement/reset API. A future separately reviewed not-dispatched
  reconciliation, if desired, cannot be disguised as host-completed metadata.
- [ ] Add a deferred-host normal-close regression: durably begin, start the one
  host set and capture its admitted pin, then call Owner.close. Ordinary
  begin/get/capture/withValue/new set/WS operations now refuse. Resolve the
  original host Promise; assert exact ack completes and directory fsync finishes
  **before** the pin resolves and the listener is released. Owner.close then
  completes with successor acquisition possible and zero replay/new host calls.
- [ ] Add negatives with the same close ordering: never/unknown host completion,
  post-rename directory-sync failure plus failed repair, sealed journal and
  forged/stale proof: while reservations are still held they remain retained,
  no fake ack/successful pin is claimed, and later same-/other-key operations
  refuse. Separately inject known ownership loss: assert finalization refuses
  before metadata writes and never claims a physically lost reservation is held.
  Add the pre-host refusal case above, including counters that distinguish host
  invocation from queued-but-never-dispatched work. These tests use real owner
  reservations and fake host barriers; teardown must confirm actual process/exit.

- [ ] Implement namespace serialization for host operations: owner.assertActive,
  durable journal read/validation, immediate local lease invalidation, durable
  intent, then CompletionScope.setWithIntent once. Normal draining permits only
  the admitted fulfilled write's private completeAck path; it cannot start new
  host work. Host reject/unknown result blocks the key and retains its failed pin.
  Ack or unreconciled-persistence failure still latches the namespace-local
  durability fence and calls owner.beginDrain before returning; the private path
  cannot bypass that fault. Visible bytes may be acknowledged after rename, so
  safety comes from the retained local fence, not a surviving writing record.
  Never retry possibly completed set.
  get/capture/withValue also reread; leases hold values privately for trusted
  consumption only, never argv/env/logs/error payloads. verify rereads and then
  calls synchronous assertCurrent (which checks the same local latch/owner);
  all publish/WS handoff sites recheck after awaits. Fresh get after restart captures new
  local proof, not persisted proof.

```js
// Inside the serialized namespace wrapper; all values remain private.
journal.assertUsable();
owner.assertActive();
await journal.read();                 // validate/block existing pending key
invalidateLocalLeases(key);           // module-private helper, before host await
const intent = await journal.begin(key);
// The scope owns dispatch, observation of fulfillment, private proof creation,
// completeAck and pin settlement. It never accepts a caller completion Boolean.
await completionScope.setWithIntent(intent, {key, value});
// On normal drain, this admitted call may finish exact metadata; no new call may
// enter the scope. On fault/unknown result it throws fixed sanitized failure and
// retains its failed pin; no finally-release or generic acknowledgment fallback.
```

  Define invalidateLocalLeases privately in transport-credentials.mjs and fixed
  sanitized failures in credential-completion.mjs. No new public route/API is added.
  Credentials.close stops admission and awaits CompletionScope.drain before
  journal drain/seal. That assembly is the drainOwnedWork consumer of the internal
  retained-owner producer; failed/unknown completion prevents release rather than
  being swallowed. Ordinary assertCurrent still checks active owner/local latch;
  a successful normal-drain ack does not revive a credential lease.
- [ ] Cross-root crash regression: subprocess A begins fake set, fake provider
  outside A retains the pending request, kill A and observe exit, then B selects
  a different actual root and reused fake project ID. Journal read blocks every
  credential operation/WS capture. Complete old fake host request late; B cannot
  manufacture an ack. Also simulate host success with failed ack persistence.
- [ ] Explicitly implement **no general residue clearing API**. Settlement remains
  unavailable without independently reviewed exact host-operation completion
  evidence; ordinary set/reconnect, equal value and successful bind are not it.
  This is safe incomplete activation capability, not a fabricated implementation.
- [ ] Re-run both Task 4 test files green; commit `feat: fence every namespace credential writer`.

## Task 5: Actual WS exits and direct main writer drain/seal

**Files:** create `src/plugin-write-gate.mjs`, `src/plugin-ws-registry.mjs`,
`test/plugin-write-gate.test.mjs`, `test/plugin-ws-registry.test.mjs`;
modify `src/core.mjs` and `test/core.test.mjs` for an optional constructor gate.
Reuse existing `src/feishu-ws-host.mjs` and its two test files.
**Produces:** real shutdown ports for Task 2; do not substitute a callback-only
“stopped” receipt. Existing Store(file) callers remain compatible when the new
mode is not composed; new-mode main must always supply the gate.

- [ ] Red tests run real temporary file transactions with a deferred write/rename
  and two processes: beginDrain rejects new work, but pending writes can finish
  under retained owner; sealAndDrain prevents all later runWrite calls and waits
  already tracked writes. Throwing/late callbacks cannot escape into a post-seal
  write. Store.transact delegates the entire queued draft/write/sync/rename/
  publication lifecycle to runWrite, not just the draft callback.

```js
const gate = createPluginWriteGate();
const store = new Store(file,{writeGate:gate});
await store.load();
await gate.sealAndDrain();
await assert.rejects(store.transact(s => {s.worker={status:'late'}}));
```

- [ ] Run `node --test --test-concurrency=1 test/plugin-write-gate.test.mjs test/core.test.mjs` red.
- [ ] Implement gate as tracked promises, not a network mutex. beginDrain closes
  ordinary operation admission synchronously; runWrite remains available for
  already-owned receipt/finalization paths until sealing. Runtime/main entry and
  async I/O checks must prevent new business/credential work during this phase;
  runWrite itself is not authorization. sealAndDrain seals synchronously and
  waits tracked writes; no new diagnostic writes after that point.
- [ ] Red WS tests register the actual offline host **before** start, exercise
  actual Node Workers with fake SDK, and hold active/pending/retired exits. Registry
  retains every host; dispose Promise fulfillment alone with no exit evidence
  stays blocked, as does exit alone without requested termination fulfillment.
  Use existing getDisposalEvidence fields: state, grade, runId, instanceId,
  generation, exitObserved, terminationConfirmed, exitCode. A not_started host
  qualifies only after disposed startup is permanently fenced and cannot later
  create a Worker; never convert its unconfirmed grade to a made-up exit.
- [ ] Run `node --test --test-concurrency=1 test/plugin-ws-registry.test.mjs test/feishu-ws-host.test.mjs test/feishu-ws-worker.test.mjs` red.
- [ ] Implement stopAndConfirm with retained identities and actual trusted host
  evidence. Created workers require grade isolated_worker_terminated plus exit
  and termination confirmation. Cleanup deadline rejects/retains registry and
  owner, never drops references or releases a reservation. New registration after
  draining refuses before start. Do not parse SDK logger prose or private fields.
- [ ] Re-run both commands green and compose the real six shutdown ports from
  gate/registry in a private test assembly. owner.close must remain blocked while
  any real worker or write remains unresolved; once all exits/final writes settle,
  successor can acquire and late old callbacks perform zero mutations.
- [ ] Commit `feat: seal plugin writers and require actual owned WS exits`.

## Task 6: Disabled integration and exact writer audit

**Files:** modify `src/main.mjs`, `src/runtime.mjs`, `src/lifecycle.mjs` only where
needed for the wrapper/gate/retained resources; tests `test/plugin.test.mjs`,
new `test/plugin-owner-integration.test.mjs`; retain all parser/routing behavior.
**Consumes:** all earlier modules. **Produces:** a trusted internally selected
atomic composition, production-disabled until Task 7. No user/model-facing flag.

- [ ] Red integration fixtures inject a fake qualified namespace and explicitly
  select atomic composition through trusted test construction. Start listener
  ownership before Store.load/secrets/Runtime/lifecycle/bridge/registration.
  Assert an unqualified fixture has zero calls/writes. Legacy production entry
  remains unchanged during offline development; do not actually start it here.
- [ ] Run `node --test --test-concurrency=1 test/plugin-owner-integration.test.mjs` red.
- [ ] Route the existing main secrets adapter through Credentials. Audit at least
  main reconnect appSecret, Runtime.recover token get/set, Runtime.connectNow app
  get, Runtime.bindNow app/token set, Lifecycle checkpoint credentialRef set and
  binding get. Audit with `rg -n 'secrets\.(get|set)' src` and
  direct host calls with `rg -n 'secrets.get|secrets.set' src`; only the trusted main
  host port may perform raw host credential calls. Registration checkpoint status
  cannot overwrite or acknowledge shared journal residue in a per-root Store.
- [ ] Wire the gated Store and guard direct writes: main refreshHealth, diagnostic,
  startup settings, context-service settings/failure facts and final lifecycle;
  Runtime.change, writeConnection and async connection/native callbacks; lifecycle
  registration/cancellation callbacks; bridge and panel/event/timer entry paths.
  Write guarded connection-file receipts under the same retained write gate.
  Add fake host/Store counters to prove every refusal has zero bypass calls.
- [ ] Make release synchronously stop admission/authority/timers/routes, then join
  recovery/nativePoll/health jobs, Runtime/lifecycle/bridge/context cleanup and
  Credentials.close/Journal.drain while ownership is held. A latched journal
  durability failure makes drain reject and retains the owner/listener; cleanup
  must not catch that rejection and continue to release. Registry supplies actual
  WS exits. Persist final facts only through private finalization, seal Journal
  and gate, drain, then assertReleaseReady. Unknown jobs/exits/host writes or fence
  persistence retain the owner and explicit diagnostics; no finally raw close.
- [ ] Real existing in-process Feishu connections are **not** relabeled worker
  isolation. New-mode WS constructions must register the reviewed host factory
  before start. Actual adapter async callback/ACK adaptation and worker packaging
  are prerequisites from the transport plan, not implemented implicitly here.
  With that wiring absent, keep integration disabled/capability-unavailable; do
  not claim testing an offline host equals stopping all production WS resources.
- [ ] Red→green tests: old callbacks after successor acquisition, failed health
  persistence, pending credential set, rootA/rootB reused key, two activation
  instances, close/reload before listening, stale marker/quiescent gate, bypass
  attempts from HTTP/CLI/panels and direct Store paths. Preserve accepted/uncertain
  records, default/chat selections, budgets and original outbound origins exactly.
- [ ] Re-run the integration file; then serial targeted legacy compatibility:
  `node --test --test-concurrency=1 --test-name-pattern='close|worker lock|startup|reconnect|registration' test/plugin.test.mjs`.
  No full suite/build. Commit `feat: compose disabled atomic plugin ownership`.

## Task 7: Separate qualification and activation acceptance report

**Files:** create `docs/superpowers/reports/2026-11-14-plugin-owner-acceptance.md`;
fixtures/tests from Tasks 1–6 only for failed evidence. No production activation,
legacy cleanup, permission changes, config or build command is part of this task.

- [ ] Record exact tested code/runtime/OS/filesystem and red/green counts per task;
  distinguish temporary RunAsNode/socket evidence from actual loader integration.
  Reference design probes without claiming they qualify the new implementation.
- [ ] Run implemented owner fixture serially under bundled Electron, for example
  `ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca --test --test-concurrency=1 test/plugin-owner-domain.test.mjs test/plugin-owner.test.mjs`.
  Additional supported OS/runtime claims require their own results; skips are not
  passing evidence. Never run an actual plugin-loader qualification that would
  stop/reload or alter the current legitimate production instance in this task.
- [ ] Write the actual-loader acceptance procedure for a separately coordinated
  isolated host: verify same-parent listener/resource ownership, no raw auto-close
  on plugin context disposal, full worker exit/barrier and private namespace root
  mapping. If no safe isolated loader exists, mark this gate unverified rather
  than probing the running production plugin or inventing a Boolean attestation.
- [ ] List remaining release prerequisites explicitly: supported filesystem file/
  directory sync semantics; actual loader qualification; complete writer audit;
  reviewed WS factory/async callback/packaging integration; trusted journal
  bootstrap issued by Task 3A from genuine fresh-namespace or verified complete
  pre-journal host-write settlement evidence (quiescence alone never suffices),
  qualified visible-ack crash recovery and exact unresolved-intent settlement
  where residue exists; actual operator/host verified stop of every legacy writer and prevention of relaunch.
- [ ] Document the cutover rule: disabled atomic code remains nonparticipating
  legacy operation, so it cannot coexist with an activated atomic writer. A future
  participating production build must use TCP ownership for **every** entry path
  and remove legacy fall-through before cutover; this is not a hot toggle. Rollback
  to PID-only versions likewise needs full quiescence. Do not roll back Store,
  journal, budgets, decisions or business receipts to make qualification pass.
- [ ] Document trusted successor evidence: only actual acquired domain capability
  may CAS a correctly attributed parent_ws_thread cessation fence; no fake JSON,
  PID or host-process-attestation dependency. Independent child fences, host writes
  and remote task/receipt uncertainty remain untouched. No bootstrap/resend/model
  retry is triggered by owner acquisition or cleanup reconciliation.
- [ ] Commit report `docs: record atomic owner offline acceptance and activation gates`;
  report remaining gates to root. Root assigns activation acceptance/cutover
  separately; do not invent another general user approval step for ordinary code.

## Finite stop conditions and genuine interventions

There is no unresolved product choice blocking offline Tasks 1–6. Internal file
names, caps and lifecycle ports above are implementation choices, not new user
permission gates. Fail the current task and report a genuine unsupported contract
instead of adding fallback architecture when actual filesystem/loader behavior
violates the approved protocol. Unresolved credential settlement has no safe
universal automatic recipe: leave that key unavailable unless root separately
reviews exact completion evidence; an arbitrary reset action is not an answer.
The installation's real namespace identity and verified quiescent cutover require
actual host/operator evidence. Those are uncovered **activation** gates, not a
reason to stop writing/testing the offline modules or to touch production now.
