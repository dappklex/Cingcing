# A1: immutable profiles and local approval association

Date: 2026-11-15. Unmounted offline implementation for the corrected [A1 spec](../specs/2026-11-15-managed-pilot-auth-route-design.md) and [plan](../plans/2026-11-15-managed-pilot-auth-route.md). This is **local constructor association/current original authority**, not actual operator approval, Runtime source provenance, provider authentication or live eligibility.

## Files and API

New files only, plus the two explicitly approved source-boundary sentence alignments in the existing spec/plan:

- [profile registry](../../../src/managed-pilot-profile.mjs) and [profile tests](../../../test/managed-pilot-profile.test.mjs)
- [local authority](../../../src/managed-pilot-authority.mjs) and [authority tests](../../../test/managed-pilot-authority.test.mjs)
- [private real Core/Tracker/Owner fixture](../../../test/helpers/managed-pilot-fixture.mjs)
- This report.

`createManagedPilotProfiles({records})` returns a frozen registry with `get(profileId)`. Records are bounded, exact-schema, deeply copied/frozen server metadata; no caller references survive. Unknown IDs, duplicate IDs, unsupported provider/version, malformed revision/hash/path/model/contract and unknown credential fields refuse with fixed errors. ExecutableIdentity is syntax-checked immutable metadata, **not a file/hash/build verification**; no executable is opened/executed. The model/account/authMethodId/cost references do not prove access, billing or authentication. Contracts are preserved, not truncated, and neither history nor communication CLI text is assembled by this module. Values come from trusted nonsecret construction; this is not a generic secret detector for arbitrary strings.

`createManagedPilotAuthority({store,tracker,owner,domain,profiles,approvedRecords,retire})` exposes:

- `capture({approvalId})`: one frozen opaque proof per currently associated approved record; repeated current capture returns the same identity.
- `assertCurrent(proof)`: immutable local projection, including frozen profile and explicit liveEligibility/operatorProvenance/runtimeSourceProvenance all **unqualified**. Profile/decision metadata is not an actual approval receipt.
- `transition({approvalId,status})`: private synchronous local lifecycle only; exact schema, no replacement identity/revision/profile fields. Returns fixed local status metadata, never a live permission.
- `retire(proof,reason)`: fences before invoking the captured owned retirement port and returns the privately owned completion Promise. Reasons are the fixed operator_stop/authority_changed/profile_changed/account_changed/cost_changed/closed set.
- `close()`: synchronously fences every entry before callbacks, returns the same rejection-owned join on reentry/repetition, and attempts all captured entries even after one callback fails.

Internal exports `getManagedPilotProfile`/`assertManagedPilotProfileRegistry` check genuine module-local registry identity. Shared bounded data helpers validate data only. `assertManagedPilotApprovalCurrent({producer,proof})` requires the actual local producer and proof through private WeakMaps; a matching facade, copied JSON or another producer's proof fails. **None of these exports is an I/O, operator, credential, source or live-readiness permit.** No existing live consumer or gate was changed to accept them.

## Original authority, defaults and the approved source boundary

The actual Core Store class/private state, actual original Tracker proof and actual `assertPluginOwnerDomainActive({owner,domain})` are required. The existing passive original Tracker guard validates real issuer/project/current epoch; no copied projection list or second epoch tracker exists here. Each approved record pins its original project proof at construction and never recaptures an epoch to repair it after an await/change. The actual Store's current project and Tracker-returned snapshot must agree at checks, including after Owner qualification callbacks. This point-in-time source-consistency check prevents an accidentally paired real foreign Tracker, initially equal, from hiding this Store's authority ABA; it is not a new authority projection or proof of production Main assembly. Committed observation retires a stale record before subsequent capture, including A→B→A. Health-only changes in the correctly paired Store/Tracker and failed real Store disk commits preserve current proofs.

Association compares actual project appId/owner/actor/effective brand, selected target and binding revision. Omitted brand means Feishu; unsupported explicit brand refuses. Missing/null bindingRevision follows existing `??0`; a real null→0→null commit still invalidates the original Tracker epoch. Selection follows Runtime's existing rules: no/default-owner is implicit without invented targets/defaultTarget fields; missing custom selections refuse; a custom target with the exact owner tuple canonicalizes to owner. Workspace resolution compares the selected actual directory's realpath against the immutable approved workspaceRealpath. This checks path association, not process/reservation ownership or a workspace inode security boundary.

Root explicitly approved this narrow interpretation after the source gap was reported: **endpointId and sourceAudience are immutable constructor-approved local associations only**. Existing ownerChatId must match when present; its absence is not verified p2p provenance. No fake endpoint/owner-chat fields are inserted into Core, no endpoint ID is inferred from labels, and no old message is used to invent a fresh source. Group association requires current allowlist and current owner/actor; no peer read/tool grant is created. Actual endpoint observation, verified canonical Runtime connection/event/actor provenance and actual operator provenance remain unqualified for B/assembly. Corresponding spec/plan sentences were aligned, not expanded into another producer.

The existing APIs already present in this isolated branch suffice; no root merge or Core defaults/validation change was necessary. Prior reviewed commits remain immutable. No database migration, Core collection, approval persistence, A2 barrier, Main/Runtime/worker/IPC/auth/routing or native module changed. No existing Core tests were required because Core was unchanged.

## Status/revision and lifetime

Status is mandatory approved/disabled/revoked. Allowed transitions are exactly approved→approved (idempotent immutable identity), approved→disabled/revoked, disabled→disabled/revoked and revoked→revoked. Disabled/revoked→approved and revoked→disabled refuse. Explicit retirement, observed authority change and close also fence local record issuance; no new capture/revision/copied JSON can repair that producer's retired record. There is no identity/profile update API. Mutating caller records cannot alter pinned account/model/cost/profile metadata; replacing a registry with incompatible revision fails association. A real account/profile/cost change must retire the old association before a future qualified assembly constructs a new one. This unit does not observe a nonexistent mutable host account producer.

These are process-local absorbing states, not durable global approval tombstones or restart adoption. A separately constructed producer is a different local namespace and cannot accept an old proof; trusted re-construction of metadata is still not actual operator reapproval. Future assembly must supply that missing provenance rather than infer it from a decisionRef or status string. The maximumExplicitSubmissions=2 field is fixed metadata here; the actual admission counter remains the separate service integration gate.

Before an opaque proof is published, a private native completion Promise is created with rejection ownership at creation and a pinned nonconfigurable constructor/species, then registered with actual `retainOwnerForCompletion`. Capture/check reentry cannot leak a proof while retention registration is pending. Owner drain can therefore retain retirement callback work already admitted by that capture. Callers/assembly must retain the producer through its Owner drain and invoke close as part of shutdown; the fixture does this through the real Owner hooks.

The captured retire port is declared primitive-void synchronous completion or an **already producer-owned observable native Promise fulfilling raw undefined**. First intrinsic observation checks raw fulfillment before resolving the private completion; no thenable assimilation or arbitrary source mutation/repair is performed. Callback rejection, throw, unknown raw source, poisoned observer installation or nonvoid fulfillment produces fixed PILOT_RETIRE_UNCONFIRMED and prevents actual Owner release. Unknown originals are retained in the private entry; the existing Owner retains failed/pending completion state. The port's physical cleanup semantics are **not** inferred from callback/ACK completion: actual registry/Owner shutdown must separately confirm all physical resources. This A1 unit launches none.

## Bounds and tests

Local implementation budgets (not provider limits):32 profile records,64 approval records,512KiB copied JSON envelope,8192 visited data nodes, depth12,1024 own keys per collection/object. IDs≤512 UTF-8 bytes, model≤200, paths≤4096, contract≤8192; positive exact/+1 contract-byte and collection-cap controls are included. Each record has at most one local proof and one retirement callback/completion; no capture-generated unbounded history. Accessors, proxies, custom prototypes/arrays, functions, malformed Unicode and unknown fields refuse before evaluation/serialization of caller objects. Mutable callback thenables are never upgraded into void success.

The tests use real temporary Core JSON stores, fsync/rename commits, original Tracker instances and real Owner/domain reservation/qualification factories. Platform/migration verifier evidence is synthetic test evidence, not production bootstrap qualification. Actual loopback Owner reservation listeners are used; no HTTP/Feishu/provider connection or actual external account is called.

Five negative lifetime cases run in bounded standalone Node children because a deliberately failed actual Owner cannot truthfully release its reservations: rejected/raw-thenable/mutable-fulfilled/poisoned sources and all callbacks after the first failure. Each uses explicit process.execPath, shell=false, only a fresh test TMPDIR,5s deadline and16KiB combined stdout/stderr; actual exit and both pipe closes precede parent-owned-root deletion. Final cases all exited normally without using timeout kill. Normal child exit is test teardown, **not** a successful Owner.close receipt: before exit the real Owner.close is observed failed and same-domain acquisition is deliberately owner_busy. No occupant was killed and no port fallback/acquisition retry exists.

Evidence, including environmental/fixture failures:

1. API-skeleton behavioral red:2 tests failed on mutable profile alias and missing current local association; real Owner acquisition succeeded in that run.
2. Initial implementation:41/41 pass.
3. Added genuine-registry/forged-Store/reentry tests each failed before its corresponding fix. A later46-test run was45 pass/1 failure from **initial Owner acquire owner_busy**, with an explicit diagnostic; no acquisition retry/fallback/occupant kill occurred. It is separate from application assertions and is not erased by later results.
4. First five standalone cases:four fixture-path assertions failed because the empty child environment used /tmp while the parent had a different TMPDIR, plus one **initial child owner_busy**. The fixture now supplies only a fresh parent-owned TMPDIR and deletes only that known root after child/pipe close. No source behavior was changed to hide those fixture/environment outcomes; the corrected five cases passed5/5. Four known directories from closed initial children were explicitly removed; no glob/customer state was cleaned.
5. Subsequent full run52/52 pass. A real foreign-Tracker/current-Store ABA regression then failed before adding the current snapshot-consistency check; its focused run plus the health-only positive control passed2/2.
6. Final fully captured serial run: **53 tests,53 pass,0 fail**,1076.6ms. Complete output is `/tmp/cingcing-pilot-a1-final-859cec02.log`; a prior tool yield supplied only partial output and was not used as a final summary. This was a final bounded evidence run after source/fixture corrections, not an acquisition retry-until-green.

```sh
node --test --test-concurrency=1 test/managed-pilot-profile.test.mjs test/managed-pilot-authority.test.mjs
node --check src/managed-pilot-profile.mjs
node --check src/managed-pilot-authority.mjs
node --check test/managed-pilot-profile.test.mjs
node --check test/managed-pilot-authority.test.mjs
node --check test/helpers/managed-pilot-fixture.mjs
git diff --check
```

All final syntax checks and local links/diff checks passed. Coverage includes original authority ABA/revisions, Core disk failure vs health, real Owner/domain and foreign proof/registry/Tracker refusals, implicit owner/default brand/revision0, actual target selection, mandatory absorbing statuses, metadata copy/revision conflicts, reentrant Owner checks/capture/close, owned pending callbacks and poisoned/nonvoid failure paths without false release. No broad suite/build/CLI/login/model/SDK/network/customer state/secrets/deploy, no helper workers and no live feature flags.

Ready for independent root review only. The original authority precommit relay, actual operator/endpoint/source/profile-change assembly, provider eligibility and durable outbound integration remain separate gates; neither fixture data nor these opaque local proofs closes them.
