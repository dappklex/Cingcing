# Managed pilot A2: private authority retirement barrier

2026-11-15. Offline implementation, ready for independent review only. A1 remains an immutable ancestor; `bb121d8` separately adds the approved passive identity assertion. No Main, Runtime, provider-auth, route, database/schema, C1, outbound, MCP inventory or build changes. No real credentials, customer state, Codex, account login, model, SDK/network or deployment were used.

## Producers and exact interfaces

1. [`managed-pilot-authority.mjs`](../../../src/managed-pilot-authority.mjs): INTERNAL `assertManagedPilotAuthorityAssociation({producer,store,tracker,owner,domain})` compares exact captured references in the original module WeakMap. It returns primitive void, without getters, callbacks, Store reads, I/O or a new proof. This is association only; existing A1 proof/lifetime checks are still mandatory. A copied producer or a genuinely equal foreign Store/Tracker refuses.
2. [`core.mjs`](../../../src/core.mjs): optional constructor-only `beforeCommit({before,draft})`, with descriptor-only private snapshots recursively frozen before invocation. Result is exactly `{kind:'allow'}` or `{kind:'blocked',projectIds}`. Native hook sources are first-observed with the captured intrinsic; arbitrary thenables/accessors are not assimilated. A pending/unobservable source stays retained, with only one unknown hook source admitted. The 5,000ms hook decision bounds an unavailable trusted hook; late allow cannot undo persisted denial. Hook producers must themselves own any unsupported original rejection; this is not a generic repair of poisoned promises.
3. **Separate constructor-association producer:** [`managed-authority-relay.mjs`](../../../src/managed-authority-relay.mjs) exports INTERNAL `createManagedAuthorityRelayHook()`. Its function has a same-module WeakMap brand. Core records the supplied function once; INTERNAL descriptor-safe `getStoreBeforeCommitHook({store})` returns only its passive identity, with no setter/Store read/callback. Capture by another Store makes the association permanently ambiguous. The relay reserves `binding` before Owner callbacks and performs the final identity comparison and `bound` publication synchronously. Plain, copied, foreign-module, unhooked, reused and double-bound cases refuse. An unbound hook permits legacy writes while no relay can issue; after binding it never returns to unbound. Closed/broken hooks use Core's deny-only emergency path, rather than falling back to allow.
4. `createManagedAuthorityRelay({store,tracker,owner,domain,approvals,service})`: consumes exact original A1 association, original Tracker, actual Owner/domain and the actual context-process factory service. `attach({approvalProof})` publishes a frozen parent-local opaque attachment only after a matching child/boot/nonce/binding-digest ACK and final currentness checks. `assertCurrent(attachment)` reports only `liveEligibility:'unqualified'`.
5. INTERNAL `retireApproval({approvalId,reason})` is the trusted A1 constructor callback bridge. Pending attachment/source registration precedes external callbacks. The bridge synchronously fences known pending/attached entries; missing-entry retirement also prevents later same-incarnation attach. Its Promise<void> is an ACK decision, **not** durable revocation or physical stop. It never calls Store.transact. A1 construction must forward its captured retire notification to this port; no production assembly is mounted here.
6. `beforeCommit` uses the one original Tracker projection helper, including already locally-retired records with a still-pending/original failed ACK. It never recursively writes Core. Public-to-the-trusted-assembly `retire({attachment,reason})` separately persists permanent deny outside the hook; failed storage returns fixed `DURABILITY_UNKNOWN`, with old issuance still locally fenced. `close()` fences synchronously and retains stop/physical receipts.

## Commit and deny semantics

Core seals the callback's draft into an unaliased candidate before the hook. A retained callback draft cannot change that candidate while ACK is pending or after publication. Any forced denial is revalidated/resealed; disk serialization and in-memory publication use the same canonical JSON bytes.

Optional `managedAuthorityFence = {blockedProjectIds,allBlocked}` is deny-only, absent unless needed. Every transaction, including no-hook transactions, enforces exact schema and monotonicity against the last committed state. At most 64 distinct exact IDs are stored; overflow preserves the existing IDs and sets absorbing `allBlocked:true`. This is **not** a 64-project product limit. Whitespace aliases are not normalized. Removal, downgrade, project deletion/recreation and reopen cannot clear a tombstone. No reset/unblock endpoint exists; recovery would require separately qualified work.

The original [`authority-tracker.mjs`](../../../src/authority-tracker.mjs) field table is shared through `managedAuthorityChanges`/`managedProjectBlocked`; no second tracker/table exists. An individual tombstone changes only the affected project's effective projection; global denial changes all. Capture/currentness refuse blocked projects, including after restart. Worker restart has no attached policy and adopts no old attachments/journal/tasks.

A normal authority switch publishes after exact retirement ACK. At the original monotonic 5,000ms decision deadline, missing/invalid/late ACK instead produces a durable project/global block in the **current** sealed transaction. Physical stop/model completion is not awaited for that write. A failed disk write preserves the last committed state/Tracker epoch, but never reopens the local approval. A failing deny-only hook cannot suppress an unrelated legacy receipt transaction with no changed authority projection.

## Exact child and worker policy

[`context-process.mjs`](../../../src/context-process.mjs) supplies only a factory-branded INTERNAL fixed authority port. There is no raw-send method, executable/entry override or new public control action. The worker mints its boot ID; requests bind that boot, actual owned ChildProcess, attachment incarnation, nonce and SHA-256 of the fixed nonsecret binding. Wrong/future/duplicate/extra ACKs cannot satisfy another request. Unknown original requests remain bounded and retained after the decision timeout; no retry/replay occurs.

The fork-only `managed-authority-v1` channel is not in `CONTROL_ACTIONS`, HTTP or MCP. Its descriptor-safe exact schema binds project/channel/Agent, actor, app/effective Feishu brand/owner, local endpoint association, source audience, target/revision, workspace, approval/version and profile/contract/cost references. Frames are at most 32KiB; identity fields are at most 512 UTF-8 bytes, canonical absolute workspace paths at most 4096. A parent-local opaque proof is never serialized.

[`context-control.mjs`](../../../src/context-control.mjs) installs the gate only through trusted construction. A retire frame synchronously marks the exact entry denied and attempts all matching token revokes before ACK, then starts/retains stop jobs independently. Pending enrollment publication is checked again. Exact actor/channel/Agent/endpoint/version/workspace/profile mismatches refuse. Its attachment gate is ANDed with the independently supplied base policy: the real production default remains `policy_unavailable`, with empty live provider profiles. A1's local metadata cannot turn this into real auth or operator/source provenance.

Bounds: 64 attachment/incarnation records per relay/worker (matching A1's existing record bound), 64 remembered local retirement IDs with absorbing local all-retired overflow, and 128 authority request records including unknown originals. Existing ordinary IPC admission/deadlines stay separate. Local/grant fencing does not retract an already accepted provider input.

A successful retirement ACK is not a physical cleanup receipt. Owner retention is registered before attachment I/O. Physical completion requires both an affirmative controller close receipt (`true` or exact `{state:'stopped'}`) and the actual ChildProcess `close` event. `orphaned`, missing/error receipts, exit/signal/terminate alone never release the pin. Public legacy `service.close` behavior is preserved; the stricter private stop/physical port carries the new evidence requirement. Cleanup may remain uncertain; no false stopped/workspace-release claim is made.

## Evidence

Final serial command (no full repository suite):

```sh
node --test --test-concurrency=1 \
  test/core-managed-authority.test.mjs test/core.test.mjs \
  test/managed-authority-relay.test.mjs test/authority-tracker.test.mjs \
  test/context-control.test.mjs test/context-process-receipts.test.mjs \
  test/managed-pilot-authority.test.mjs test/managed-pilot-profile.test.mjs
```

Final joint result: **146 tests: 145 passed, one initial `owner_busy`, zero cancellations/skips**, recorded unchanged in `/tmp/cingcing-a2-final-verified.log`. The held-attach-close fixture failed during initial Owner acquisition, before its behavioral assertions; it is not counted as a passing joint run. Exactly one separately bounded validation of that unreached case then passed **1/1**, in `/tmp/cingcing-a2-held-attach-once.log`, using:

```sh
node --test --test-concurrency=1 --test-name-pattern='held attach ACK followed by close' test/managed-authority-relay.test.mjs
```

There was no fallback port, occupant kill, acquisition retry inside a fixture, loop-until-green or second full-suite retry. Syntax checks and `git diff --check` pass. SQLite/mock-timer experimental warnings are retained. Earlier joint runs of 136/136 and 144/144 passed before the final capture-reentry regression/correction; they are not substituted for the final joint result.

Tests use real temporary Core files, real original Tracker/Owner/domain fixtures, real temporary SQLite, a dedicated actual Node context child and a synthetic provider child with actual OS exit/pipe-close receipts. The provider never runs Codex/auth/model/network. Its accepted synthetic submit remains pending while tests prove status, token revoke and retirement ACK responsiveness; a held physical stop keeps close/Owner completion pending until its actual acknowledgment/exit. The fixed production worker entry is not configurable: the test mocks the fork dependency only to select its dedicated fixture, asserting the production path first.

Permanent causal regressions include retained-draft mutation; 64/+1 overflow with 70 projects; fence downgrade/removal/delete-recreate/reopen and disk-write failure; owner/app/allowlist ABA/no regrant; missing/foreign proof and equal foreign producers; pending attach ACK then A1 transition/close; missing-record retirement; original pending ACK still included in a later Core barrier; wrong ACK identity/root; revoke with pending model/held physical stop; orphan close receipt plus real child exit; private frame accessor/identity/path refusal; unhooked/plain/foreign/reused/closed hook; constructor reentry and reuse during callbacks; retirement while capturing an original proof, with no late post and original A1 handle retired; passive accessor with no callbacks/reads; hook timeout and raw mutable fulfillment.

Red/intermediate evidence is preserved, not represented as success:

- `/tmp/cingcing-a2-core-red.log`: 1 pass/9 failures before Core/Tracker support; first green Core/Tracker/Core baseline was 40/40.
- `/tmp/cingcing-a2-association-red.log`: missing approved helper export; focused association control then 1/1 green (`bb121d8`).
- Relay scaffolding initially had missing module, then five mock-namespace setup failures; these were fixture failures, not semantic proof. A later 13-case run had an incorrect fixture channel argument (`agentId` instead of actual `mainAgentId`); corrected using the real Store contract.
- `/tmp/cingcing-a2-bridge-red.log`: 0/3 before the approved bridge. Its unsupported missing callback retained a real failed Owner pin/test listener, so the exact owned test leaf was terminated after the failure record; that is not a successful Owner.close/cleanup receipt. No production/foreign occupant was stopped. Corrected bridge cases are green.
- `/tmp/cingcing-a2-integration-first.log`: 43/46 when a tentative public-close strengthening broke three existing transport-failure tests. Public legacy close was restored; only the private physical receipt remains strict.
- `/tmp/cingcing-a2-retired-barrier-red.log`, `...physical-red.log`, `...legacy-receipt-red.log`, `...frame-red.log`, `...hook-association-red.log`, `...constructor-options-red.log`, `...capture-reentry-red.log`, and `...capture-local-proof-red.log` preserve actual failing assertions before their narrow fixes. Subsequent focused green assertions and the final joint/one-case results are reported above, including the initial acquisition failure.

## Remaining gates

This qualifies only the unmounted offline A2 composition/retirement mechanism. Actual operator approval provenance, canonical Runtime source/endpoint observation, A3 custody/auth/account/config/owned-process qualification, actual Main Owner/ALS assembly, activation freshness across Core plus SQLite, the exclusive new-audience route and durable outbound delivery are not implemented or enabled. Attachment/profile references are local association, not proof of provider auth or live readiness. Real production consumers must install the exact branded hook/bridge and retain current original authority/Owner checks; a DTO, default Feishu app lease, fixture policy or successful ACK cannot substitute. No new user choice or live action was inferred.
