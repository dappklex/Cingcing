# Phase B Core metadata producer — independent review checkpoint

Status: **producer only, consumer NOT implemented or authorized by these facts**. This is the separate small producer commit requested by root reply `msg_a51e920d6be7`, before the Runtime route consumer. Root86ccef0 was normally merged as2686680, preserving PNG and packaging history. It adds optional Core validation, a real temporary JSON Store test file and this exact contract; no SQLite schema, A2 barrier algorithm, Runtime/Main/controller/context/sender/auth code changed.

## Data contract

Existing Core store version stays1. Absent `managedRuntimeRoutes` stays absent and preserves legacy behavior. Once present the exact envelope is `{version:1, activations:[]}`. Maximum64 permanent activations and1048576 UTF-8 bytes of actual JSON encoding, including names, escaping and all nested fields; no truncation, pruning, capacity reset, caller limits or automatic migration. Invalid metadata fails with fixed `MANAGED_ROUTE_INVALID`, without values/error prose. Store load checks structure, transactions check structure plus monotone history before and after the existing A2 beforeCommit boundary. Existing fsync/rename/publication semantics are reused unchanged.

Activation has exactly these18 fields:

| Field                            | Contract                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| activationId                     | Nonsecret linkage ID, immutable; NOT the private process-local activation capability                                                                         |
| approvalId / approvalRevision    | Immutable ID / safe integer>=1                                                                                                                               |
| scope                            | Exact `{projectId,channelId,agentId}`; all immutable IDs                                                                                                     |
| sourceAudience                   | Exact `{externalChatId,chatType}`; chatType p2p/group; channelId must be literal private:/group: plus this original externalChatId                           |
| actorId                          | Immutable ID, equal to captured endpoint.ownerId                                                                                                             |
| endpoint                         | Exact `{endpointId,appId,brand,ownerId}`; immutable IDs and fixed brand feishu (current A1 pilot contract)                                                   |
| targetId / bindingRevision       | Immutable ID / safe integer>=0                                                                                                                               |
| workspaceRealpath                | Immutable absolute normalized path, well-formed/NUL/control-free, no edge whitespace,<=4096 UTF-8 bytes; validation performs NO realpath or filesystem proof |
| profileId / profileRevision      | Immutable ID / safe integer>=1                                                                                                                               |
| contractVersion / costApprovalId | Immutable IDs                                                                                                                                                |
| state / code                     | Exact states/codes below, never authority/freshness/auth Booleans                                                                                            |
| enrollmentId                     | null or ID; known ID never cleared/replaced; a known late receipt can fill null on a non-activating record, including terminal records                       |
| sources                          | Append-only array, maximum2 total original source intents over this activation's entire lifetime                                                             |

IDs are nonempty well-formed/NUL/control-free strings<=512 UTF-8 bytes. Tuple/linkage IDs have no edge whitespace. Original sourceKey/eventId preserve ordinary leading/trailing spaces exactly, without normalizing or hashing the original store key. They still reject control characters, matching C1 metadata. There is no eventId substitution for messageId, tenant fabrication, source body, raw auth/token, ownerPrompt or model arguments in these rows.

Activation array ordering is append-only. activationId, stable `(projectId,channelId)` audience and `(approvalId,approvalRevision)` incarnation are unique. Existing rows cannot disappear/reorder/change their14 identity fields, even after project deletion/recreation/restart. Stable audience uniqueness deliberately does not reset on Agent/target/app/actor changes. Arbitrary new scope/suffix JSON does NOT prove a real fresh audience; original A1/Runtime and both-store checks remain mandatory in the future consumer.

## Activation transitions

New transaction records must start `activating` with code `activation_pending` and null enrollmentId. Bulk import/creation of enabled, blocked or unknown records is refused. A loaded valid historical state is a fact only and does not reconstruct any private permission.

| Old state          | Allowed next state                               |
| ------------------ | ------------------------------------------------ |
| activating         | activating, enabled, blocked, activation_unknown |
| enabled            | enabled, blocked, activation_unknown             |
| blocked            | blocked only, same code                          |
| activation_unknown | activation_unknown only, same code               |

`enabled` requires fixed code `enabled` and nonnull enrollmentId. `activation_unknown` requires fixed code `activation_unconfirmed`. `blocked` uses only a fixed code from the closed set below. Once known enrollmentId never changes; a late known enrollment receipt does not change terminal state or open admission. Existing accepted/admitted source facts remain recordable after close; this is not a stop/submission/replay permit.

Closed blocked-code set (also used by managed blocked sources):

```text
activation_pending activation_nonfresh activation_unconfirmed
authority_changed
profile_changed account_changed closed capacity_exhausted disabled
unsupported_input source_conflict target_denied waiting_credentials
input_limit reference_denied store_unavailable
```

No SDK/model/error prose or dynamic status names enter the set.

## Source intent contract and transitions

Each source has exactly7 fields:

```text
sourceKey eventId inputDigest route state code dispatchId
```

sourceKey is the original verified messageId under this activation's fixed project/channel; eventId is null or original observed ID. inputDigest is immutable64-character lowercase SHA256 metadata for detecting exact immutable original input/target/reference conflicts; this producer does NOT compute or qualify it. The future source producer must derive it from its captured canonical input, never trust a caller's digest as provenance. route is managed or legacy and never changes. sourceKey/eventId/digest/route never change and source order cannot shrink/reorder; duplicate sourceKeys within the audience are refused.

| Old source state | Allowed next state                     |
| ---------------- | -------------------------------------- |
| pending          | pending, admitted, blocked, unknown    |
| admitted         | admitted only                          |
| blocked          | blocked only                           |
| unknown          | unknown, admitted (known receipt only) |

Managed pending/admitted/unknown codes are respectively `managed_pending`, `managed_admitted`, `managed_unknown`; blocked uses the closed set. Pending/blocked require null dispatchId; admitted requires nonnull dispatchId; unknown may retain/fill an exact known dispatchId. A known ID cannot change/clear. Same-state code cannot change. New managed intents start pending or blocked only; pending can be created only under enabled activation. An activating record structurally contains only blocked managed arrivals, including on load. A terminal record can add only blocked new managed arrivals; already retained pending/unknown work can settle to an actual admission fact without reopening the activation.

Legacy facts use `legacy_pending`, `legacy_recorded`, `legacy_fenced`, `legacy_unknown` for the four source states and always null managed dispatchId. Any legacy source fact prevents enabled activation. These rows may describe retained earlier legacy work, not authorize a new old-lane action. Future consumer provenance must distinguish the original retained legacy operation from a new arrival; schema validation cannot do that.

At capacity do not delete or overwrite an old source/activation. The consumer must refuse new admission; scope/approval fencing must keep later sources from legacy fallback even when no per-source slot remains. The two-intent bound is conservative and includes blocked intents; it is not a promise that two later valid requests will still fit after unsupported inputs consumed slots. No budget/permission can be recovered by changing a status, project lifecycle or known receipt.

## Not implemented / mandatory next producer work

No metadata field or loaded state issues freshness, Runtime/attempt provenance, approval, auth, enrollment, shouldSubmit, provider acceptance, terminal completion, remote sent/ACK, physical stop or any I/O permission. In particular admitted means a locally recorded managed dispatch admission fact, not accepted Cursor or a provider result. Late known receipts do not authorize another dispatch. Even structurally valid hand-authored metadata cannot mint the original private proof.

The future consumer still needs a synchronous exact-audience legacy admission/flush/journal/send fence, original verified Runtime input+attempt, retained original legacy operations,5000ms monotonic local barrier bound and same-authority Core/SQLite freshness reconciliation. Same canonical transaction must recheck freshness+enroll under the same private activation identity. No copied empty database or fake scope suffix, unknown response/restart adoption, legacy fallback, old task scan or replay. Persisted IDs/status never recreate process-local fence generations or proofs. Actual auth assertion is still unavailable; production route stays unavailable, with no fake-to-live alias.

Root approved ownership of later narrow ContextControl/Process/Protocol freshness/enroll/dispatch plumbing, atomic max-two/sendTarget linkage and ContextJournal check after every registration await/immediately before append. NONE of these are part of this producer commit; C1 sendTarget and A2 algorithms remain unchanged. No auth/context/SQLite API was invented here.

## Evidence

Meaningful initial red: `node --test --test-concurrency=1 test/core-managed-runtime-routes.test.mjs`,11 failed/1 passed, including “Missing expected rejection” for a version2 field previously accepted by generic Core validation. Additional focused reds expose control-bearing workspace and impossible persisted activating/pending rows before their small strictness fixes. All logs are private under `/tmp/cingcing-managed-route-metadata-*.log`.

Current serial command:

```sh
node --test --test-concurrency=1 test/core-managed-runtime-routes.test.mjs test/core.test.mjs test/core-managed-authority.test.mjs
```

Result:51/51 passed,0 failures/skips (15 new metadata +20 existing Core +16 existing A2 Core tests). Real private JSON files/fsync/rename/restart are used with synthetic fields; no Owner/socket/SQLite/provider/model/auth/SDK/network/user state/build/deployment was involved. Cases cover capacity64/+1 and2/+1, actual delete/recreate/restart, exact tuple/source/digest/route identity, late facts without revival, unknown schemas and typed states, source whitespace/control handling and JSON-escaping byte inflation (32 large rows fit,64 refuse without truncation). This is not Phase B ingress/activation qualification and does not claim Core+SQLite atomicity.

The A2 hook/retirement algorithm is untouched; only private optional data validation is inserted at its existing validated-candidate boundaries. Legacy initial state and exported Store APIs are unchanged. Independent review of this exact metadata producer is required before route consumer implementation, as root explicitly requested; the overall Phase B task remains incomplete.

## Private canonical storage checkpoint (following root `msg_79f382c32491`)

The Core producer above was independently accepted clean. This later checkpoint adds only the private storage association and the already approved complete C1 target forwarding; the fork protocol and Runtime route consumer are still absent. Schema remains5. No stored marker, approval suffix, auth capability, public control action, HTTP/MCP/CLI endpoint or production selector is added.

The genuine `ManagedExecutorStore` instance now has three trusted-only methods:

```js
inspectManagedAudienceFreshness({
  activationId, scope, workspacePath, approvalId, approvalRevision,
  authorizationVersion, providerProfileId, actorId, target, sendTarget
}) // -> frozen {snapshot, association}
enrollFresh(association, check) // -> {enrollmentId, conversationId, enabledAfterSeq}
admitPilot(input, association, check) // -> existing dispatch admission receipt
```

`scope` is the exact `{projectId,channelId,agentId}` tuple, `target` is `{ownerId,endpointId}`, and `sendTarget` is the existing complete eight-field C1 metadata. Original approval ID/revision, actor/owner, target Agent and literal source audience must agree. Workspace is canonicalized by realpath. All arguments are copied before the current check; caller mutation during the check cannot change canonical body, references, actor, source, authorization version or either target. `association` is an empty frozen object recognized only by the original instance's WeakMap, never JSON/restored metadata. It captures the original immutable request and one observation, not authority or submission permission. The future fork producer must additionally retain the original exact A2 attachment object and recheck that object at the transaction callback; this checkpoint does not invent that producer or authenticate `check`.

The read-only observation uses a canonical BEGIN IMMEDIATE transaction but creates no conversation/message/task/enrollment/reservation. It contains version1, exact scope/workspace, registered channel kind/main Agent, channel max source seq, counts for all Agents in the audience (messages/tasks/dispatches/enrollments/sessions), same-workspace launches/processes/reservations and same-approval enrollment, plus SQLite data_version/total_changes. These counters conservatively detect even unrelated committed ABA on another connection and own-connection writes; they are not a host-wide freshness theorem. Existing empty registration is permitted; any captured prior execution/message/enrollment/reservation fact refuses. Unknown read errors never grant freshness.

Inspection first retains a deny-only process-local claim for `(projectId,channelId)`, shared by original-module genuine DB handles located by canonical file path/inode. That claim blocks ordinary enrollment, ordinary admit (including another controller/store connection) and public ConversationStore append. The managed store alone receives a private append closure from the trusted ConversationStore factory; it cannot bypass the store's own admission checks. This prevents an Agent suffix or a reachable raw generic C1 path from evading the pilot claim. The registry is bounded to64 database namespaces with64 audience records each, no delete/reset; hardlink aliases do not grow the path maps, replaced/conflicting file identities fence rather than adopt. This is not cross-process/cross-physical-DB exclusion, a replacement for the existing service ownership lock, or durable authorization. A restart does not recreate the WeakMap association. The future Runtime persisted-intent fence must refuse adoption and legacy fallback after restart; generic C1 storage by itself cannot reconstruct pilot identity from unmarked historical rows.

`enrollFresh` consumes its one final attempt synchronously, before invoking `check`. Inside one BEGIN IMMEDIATE transaction it requires a synchronous void check, the same association/claim, the same realpath, a byte-for-byte-equivalent observation and no prior execution facts; it then creates the enrollment in that transaction. Failure leaves the deny fence and consumes the association, without any partial enrollment. Typed refusals are `activation_claimed`, `activation_unconfirmed`, `activation_nonfresh`, and existing validation/target errors. Unsupported native Promise checks are rejected and their rejection consumed without thenable assimilation.

`admitPilot` requires that exact instance's successfully enrolled association, original complete target and synchronous current check before writes. It compares exact duplicates before counting canonical dispatches for the original approval; two new unique dispatches are the maximum, including every status, with third refused as `dispatch_budget`. A body/reference/identity/target conflict remains `admission_conflict` or `target_denied`, never another grant. Canonical message/task/dispatch/target/C1 target persistence stays in the existing single transaction. Generic unrelated C1 admission remains unchanged, including its original three-delivery tests. The controller's ordinary dispatch accepts/forwards the complete sendTarget unchanged, and preserves these fixed storage error codes; it still cannot admit into the claimed audience through its generic path.

Meaningful reds: the initial seven storage tests all fail because the private methods do not exist (`/tmp/cingcing-managed-freshness-red.log`); the controller forwarding test fails `invalid_arguments` before its one-field shape extension (`/tmp/cingcing-managed-sendtarget-forward-red.log`). Three additional capture/current-check controls passed on first inspection and are reported as probes, not fabricated reds. Current-source serial regression:

```sh
node --test --test-concurrency=1 test/managed-executor-freshness.test.mjs test/managed-executor-store.test.mjs test/managed-outbound-store.test.mjs test/managed-conversation-executor.test.mjs test/conversation-store.test.mjs
```

146/146 passed,0 failed/skipped, including10 new real temporary SQLite freshness/admission tests and one new controller target-forwarding test. The provider in existing controller tests is the controlled fake ChildProcess fixture, not Codex or a physical-exit qualification. Current log is `/tmp/cingcing-managed-freshness-final.log` (private0600). `node --check` on changed modules/tests and `git diff --check` are the remaining static checks before commit. No full suite, build, real SDK/provider/model/auth/network/user state/deployment or old native experiment ran. The full Phase B task remains incomplete; next is the original-attachment-bound private fork producer and its policy/current-source guards, reviewed before the Runtime route consumer. Actual auth remains unavailable and the production route must stay unavailable.

## Exact-controller producer checkpoint (root `msg_4d2fceb57c44`)

The private storage commit2945c34 was independently accepted clean (`msg_16e696b91d4b`). Following the separate producer approval, `managed-conversation-executor.mjs` now exports INTERNAL `claimManagedPilotController(controller)`. A module-private WeakMap accepts only the original controller issued by that same module instance. Copied/prototyped facades and another module instance refuse `capability_unavailable`. Repeated claims return the same frozen port with individually frozen captured functions; the public controller object, constructor options and ordinary actions gain no method/flag. Claiming is identity/access only, never authority/auth, verified Runtime source or a submit permit.

The exact synchronous private port contract is:

```js
port.inspect(request, originalCheck) // -> original frozen {snapshot, association}
port.enrollFresh(association) // -> {enrollmentId, conversationId, state:"enabled"}
port.dispatchPilot(association, input) // -> existing controller admission receipt
```

`request` and `input` have the exact storage/C1 shapes above. The producer captures the original actual admin's three functions once; no later facade lookup selects the store. It captures `originalCheck` ONCE at inspection. Later calls cannot replace it with another callback or restore it by activationId/JSON. The same actual private freshness association is recognized by both that original store instance and this controller's WeakMap. At most64 observations (including failed/unknown ones) are retained per controller; no history delete/reset. The same workspace/scope/approval/incarnation/target/profile input is captured before any original-check callback. A finite descriptor-only deep copy freezes all nested records, rejects accessors/proxies/sparse or extended arrays/cycles/non-data values, and caps512 visited values/depth8,32 array elements,64 record fields,512KiB scalar UTF-8 bytes and2MiB actual escaped JSON. These transport/copy bounds do not replace storage or provider current-input budget checks.

Inspection checks original currentness before/after the fact-only SQLite observation. Final enrollment consumes its controller state before any callback (`observed -> enrolling -> enrolled|failed`) and calls the original store's `enrollFresh`. Its canonical transaction runs the original check, the captured controller policy in strict synchronous-void mode, then the SAME original check again. Controller closed/disabled state is tested around the check as well, so a trusted callback's close/revoke cannot return permission. Policy receives the original immutable activation authority; later enrollment facts are consulted for lifecycle, never recaptured as a new authorization. A controlled corrupted enrollment scope therefore cannot retarget the policy or admission. A failed enrollment retains its record/deny fence and cannot retry/reopen. Native unsupported Promise rejections are observed; unsupported custom thenables are not assimilated or inspected through their `then` getter. Fixed guard exceptions are sanitized as `activation_unconfirmed`; known authority/disabled errors remain fixed typed codes.

Dispatch copies the complete original input/target before callbacks, reuses the original association/check and executes the policy/currentness checks INSIDE the canonical `admitPilot` transaction. Callback retirement/close, invalid association/target or failed canonical commit queues nothing. The shared queue helper queues ONLY an actually committed nonduplicate dispatch admission. This is a local admission fact, NOT `shouldSubmit`: the unchanged existing run pipeline must separately commit its actual submitting permission before provider invocation. Exact duplicate/lost-response replay returns the same canonical dispatch and cannot queue another run; third unique dispatch refuses. Normal unrelated generic dispatch uses the same prior scheduling behavior and remains unrestricted by the private cap. A claimed audience still refuses generic dispatch/enrollment, with no fallback path introduced here.

Twenty new private-producer tests use real temporary canonical SQLite and the existing explicitly controlled fake provider fixture. They prove exact factory/module/controller provenance, public surface isolation, forged/copied/restored/other-controller associations, captured input and authority immutability, absent policy, policy/current-check native rejection consumption, uninvoked then getter, getter/sparse-array refusal, callback revoke/close fencing, in-transaction policy-write rollback for enrollment AND dispatch, complete target commit rollback,64/+1 retained association capacity, and two unique inputs on one thread/one contract with duplicate/third refusal. Their fake ChildProcess close receipts do NOT qualify physical stop or live authentication.

Meaningful initial producer red:11/11 fail because the internal claim does not exist. Additional isolated reds found guard-prose leakage, sparse extended-array acceptance, mutable captured method objects, and recaptured corrupted enrollment scope; each was corrected before current acceptance. Private logs are `/tmp/cingcing-managed-pilot-controller-{red,sanitize-red,array-red,frozen-red,recapture-red}.log`. Added controls that passed immediately are described as probes, not fabricated reds.

Current-source serial command:

```sh
node --test --test-concurrency=1 test/managed-executor-freshness.test.mjs test/managed-executor-store.test.mjs test/managed-outbound-store.test.mjs test/managed-conversation-executor.test.mjs test/conversation-store.test.mjs test/context-control.test.mjs test/context-control-authority-correction.test.mjs
```

190/190 passed,0 failures/skips; private0600 log `/tmp/cingcing-managed-pilot-controller-final.log`. No actual Codex/provider/model/auth/SDK/user data/build/deployment/full suite or old native experiment ran. This checkpoint does not modify A3, A2 synchronization algorithms, ContextControl/Process/Protocol, Runtime/Main or SQLite schema. The existing production auth policy/fixture-only run gate remains unavailable; there is no fixture-to-live alias.

Still required BEFORE Runtime consumer: original-attachment-associated private fork freshness/enroll/dispatch producer, then independent review, the actual per-audience durable legacy fence/current verified Runtime attempt and both-store activation reconciliation. The current relay `assertCurrent(attachment)` returns only `{liveEligibility:"unqualified"}` and does not assert that an arbitrary requested binding/service belongs to that attachment. The next producer needs a minimal internal exact attachment-to-service/binding association assertion or captured port, rather than reconstructing association by DTO/activationId. This report claims neither that missing association nor production eligibility, cross-process/restart exclusion, source provenance, remote receipt or full Phase B completion.

## Original A2 attachment association prelude (root `msg_b7a1af1ca7ea`)

Reviewed root8cbe9c4 was normally merged asd1fcfa1 to reuse its actual `attachmentAssociations` WeakMap/A3 passive producer. The only merge conflict was this report's already accepted prefix versus the two later B checkpoint appendices; both accepted evidence and later appendices were preserved. No reset, rewritten history, production/native execution or independently edited A3 source was used.

New INTERNAL signature:

```js
claimManagedAuthorityAttachment({relay, attachment, service})
// -> frozen {bootId, attachmentId, binding, assertCurrent}
// captured assertCurrent(): void, at EVERY actual consumer boundary
```

Descriptor-safe exact input, original-module actual relay/proof WeakMap recognition and exact ORIGINAL genuine service reference are mandatory. The original existing association record now captures service, child boot and the relay's existing current function at construction. The extension reuses that record/proof entry, with one cached frozen claim per original entry; no second brand/lookup registry, independent phase, public relay method, options, action, HTTP/MCP/CLI port, auth readiness flag or route is added. Another relay/module/attachment/service, copied facade/proof, missing/unknown/getter/Proxy input, retired/closed/broken entry or service mismatch refuses fixed `AUTHORITY_CHANGED`. Input references are captured before callbacks, not reread afterward.

The claim returns only original immutable nonsecret correlation data and an individually frozen bound check, without Owner, service, tracker, source proof or raw process handle. Original approval revision and authorization version remain independent (tested7 versus3), with no field repurposing. Returning the original recursively frozen binding leaks no mutable policy reference. The same entry claim is idempotent but every claim revalidates currentness; caching does not grant a later permission. Claiming and the captured check both invoke the existing relay current function and then recheck passive exact entry/service/boot/binding identity plus active/retired state after trusted callback reentry. Close/retire during verification cannot return a handle/current success. Snapshot IDs/full binding are NEVER a reconstructable proof; consumers must retain the exact original objects and invoke the captured current check again immediately at each actual boundary, and after other trusted callback reentry. This is identity/current association only, not operator/auth/source/freshness/submission or I/O eligibility.

The original A2 attach/ACK/retire/deny barrier, methods, queues and stop algorithm are byte-identical after removing this new export and replacing the extended association initializer with the original initializer. The A3 passive association helper itself is byte-identical and keeps its no-callback contract. This does not introduce a live auth composition: root's reviewed auth modules remain separate and worker-local/source/operator qualification remains unavailable.

Meaningful red:9/9 new producer tests fail for the absent internal export, log `/tmp/cingcing-managed-attachment-claim-red.log`. First green attempt was7/9: two tests failed INITIAL `owner_busy` in unchanged fixed-port Owner fixture setup before the claim, preserved in `/tmp/cingcing-managed-attachment-claim-green.log`; no occupied listener was inspected/killed, no alternate production port or acquisition fallback was selected. Exactly those two cases passed in one separate bounded availability recheck (`/tmp/cingcing-managed-attachment-claim-availability-recheck.log`). Do not relabel the first invocation as9/9.

Final current-source serial regression:

```sh
node --test --test-concurrency=1 test/managed-authority-relay.test.mjs test/context-control-authority-correction.test.mjs
```

56/56 passed,0 failures/skips, including all9 new exact-service/foreign-relay/module/copied-proof/descriptor/immutable-binding/revoked/close/claim-reentry/current-reentry controls and the existing A3 passive association case; private0600 log `/tmp/cingcing-managed-attachment-claim-final.log`. These fixtures use synthetic metadata, temporary Core/SQLite, local Owner listeners and owned fixed fixture forks; no real SDK/auth/model/API/user messages/build/deploy or old native experiment. Actual fixture child close is awaited; JSON identity snapshots are not physical cleanup evidence. Static syntax/diff and the exact A2-body preservation check are performed before commit. Full Phase B remains incomplete: next is the original-fork-only private protocol/control producer consuming these exact objects, then Runtime consumer after independent checkpoints, never DTO-based association or live fallback.

## Original-fork-only B producer checkpoint

This source-only checkpoint wires the accepted exact-controller and original-A2 association producers into a fixed PRIVATE fork channel. Runtime/Main consumers and live/auth composition remain absent. `CONTROL_ACTIONS`, HTTP/MCP/tool inventory, SQLite schema5, sender and all A2 attach/retire/barrier algorithms remain unchanged. No real provider/SDK/model/account/user state/build/deploy or old native experiment ran.

INTERNAL `claimContextManagedRouteService(service)` recognizes only this module's original `startContextProcess` service object. Its frozen functions have these exact signatures:

```js
inspect({relay, attachment, activationId}, originalActivationCheck)
  // -> frozen {association, decision: Promise, completion: Promise}
enrollFresh(association)
  // -> frozen {decision: Promise, completion: Promise}
dispatchPilot(association, {sourceKey, body, references}, originalSourceCheck)
  // -> frozen {decision: Promise, completion: Promise}
```

`association` is a private empty frozen object recognized only by the original service port's WeakMap. It is available immediately to retain ownership while waiting; it is NOT inspected/enrolled eligibility or a JSON/restored proof. `decision` is a timely, current, validated RPC result or fixed typed refusal. `completion` means ONLY the original RPC's correlated receipt: it can retain a validated committed late admission/enrollment FACT after decision timeout/currentness loss. It is NOT provider/turn completion, auth, shouldSubmit, remote delivery/ACK or physical cleanup. Both native promises have pinned species and rejection observers before exposure. Receipt data is deeply frozen before either observer can see it.

At inspection the port reserves its original activation/packet before callbacks, claims the exact original relay/attachment/SERVICE association and captures its immutable binding/current check. Another original object/check under the same activationId refuses instead of recapturing. That original activation check is retained across stages; every actual post and timely reply decision checks the captured A2/current service and callback currentness, including after callback reentry. Dispatch additionally REQUIRES the original per-source synchronous check. Source data is copied before any callback; actor, target, complete C1 sendTarget, authorization version and profile are derived by the child from its original A2 entry, never accepted as source payload overrides. Exact duplicates return the SAME original packet and never post again; changed source parameters refuse, including after the original failed/unknown packet. A pending/failed original cannot be retried with a new callback.

The new channel is `managed-route-v1` with literal version1 and ONLY inspect/enroll/dispatch. Frame fields are exactly channel/version/bootId/nonce/action/activationId/attachmentId/binding/input. Input is null for inspect/enroll; dispatch input is the three canonical-source fields above, with original sourceKey preserved exactly, body<=200000 UTF-8 bytes and<=32 exact reference records. Actual escaped frame JSON is<=2097152 bytes. Replies repeat only the seven correlation headers plus exactly one fixed result/error; result is snapshot-only, existing enrollment receipt or existing dispatch admission receipt,<=32768 bytes. No opaque proof, credential, auth-ready field, model text, caller method selector or arbitrary error prose is accepted/returned. Descriptor-safe fixed schemas reject accessors/proxies, sparse/extended arrays, unknown fields/actions/versions and unsafe types. Node decodes private object IPC BEFORE receiver validation; these accepted-frame/queue bounds are NOT a hard pre-allocation or whole-process memory cap.

Parent limits are64 lifetime activation records, two distinct source packets each,128 outstanding messages and2097152 total outstanding encoded bytes. There is no queue/factory/limit override or capacity reset. At most256 stage/source flights are retained under these caps. Matching duplicates do not consume another slot. Byte/entry credits are returned only for the exact original pending object after a valid matching reply, actual ChildProcess close, or a synchronous proven-never-posted refusal; attempted failures retain them. Foreign/duplicate/malformed replies cannot settle/remove it. Timeout, send-callback failure or post throw after attempted send settles only decision as unknown and RETAINS the original request/completion and references. Actual original receipt may still settle completion; actual child close without receipt rejects it unknown, while records/failure facts remain retained. No timeout, PID, reply or rejected promise is physical stop proof; the original A2 Owner retention/service close evidence stays authoritative.

The5000ms monotonic activation window starts at the original inspection flight and is NOT renewed at enrollment. Parent enrollment uses the remaining ORIGINAL deadline, with sticky expiry; child also retains its own original5000ms inspection/enrollment fence. Post-commit late enrollment IDs remain recordable and linked before observers, but cannot open further admission after expiry. Each later dispatch receipt has its own fixed5000ms decision bound, never a task/provider lifetime/release timer. Root's future Runtime legacy-drain barrier must begin earlier at its actual admission fence and is still mandatory; these local windows do not replace it or assert cross-process clock identity.

The child captures the original actual attachment entry object and full immutable binding, original controller association, enrollment receipt and source jobs. It does not reconstruct them from activationId/IDs/full binding on restart. Canonical enrollment receipt linkage into existing stopScope/retire bookkeeping occurs synchronously BEFORE any observer await. Actual retirement/close during policy reentry refuses in the canonical transaction; a retirement after commit preserves the original late receipt while revoking the recorded enrollment. One owned native promise is installed before callbacks for every stage/source, including reentrant duplicates. At capacity/expiry/unknown it retains facts/fences and never calls generic enrollment/append/dispatch or legacy fallback. Ordinary raw generic paths remain refused for the claimed audience by the accepted storage guards. Registry/channel metadata must already be registered under the actual trusted activation fence BEFORE inspection; inspection itself stays read-only and never fabricates registration/freshness.

Evidence: five initial pure-protocol reds (missing validators), six initial real-SQLite child-control reds (missing private handler), six initial actual-fork reds (missing branded port). Further meaningful reds exposed uninstalled duplicate promise observation, renewable activation windows, missing per-source check, and mutable shared receipts; corrected with permanent controls. Source-capture inspection encountered one immediate read during the child's legitimate SQLite writer (`database is locked`); the test now waits the explicit controlled submit phase before its read, without production changes or a longer sleep. First wider regression117/118 exposed an OLD stale default-policy assertion: root8cbe9c4 already calls `bound()` before policy and refuses unattached input as `authorization_revoked`. Only that test assertion/name was corrected. The NEW actual default worker test separately proves that a valid LOCAL fixture attachment still reaches `policy_unavailable`, creates no enrollment and cannot alias fixture authentication to live.

Final serial command (no full suite/build):

```sh
node --test --test-concurrency=1 test/context-managed-route-protocol.test.mjs test/context-protocol.test.mjs test/context-control-authority-correction.test.mjs test/context-control.test.mjs test/context-process.test.mjs test/context-process-receipts.test.mjs test/managed-authority-relay.test.mjs test/context-journal.test.mjs
```

118/118 passed,0 failures/skips; private0600 `/tmp/cingcing-managed-route-private-fork-final.log`. Targeted actual-fork coverage includes real default worker denial; genuine/foreign service and attachment; held/spoofed/cross-incarnation/late replies; original deadline/clock-restoration refusal; rejected source guard with0 unhandledRejection; callback retirement before post; callback input mutation/reentrant duplicate identity; two committed inputs on ONE owned fixture provider thread, ONE contract receipt, TWO actual canonical results and no duplicate/third submit. Provider is the fixed offline synthetic Node fixture, not Codex or a qualified account; local fixture sockets/IPC and temporary stores are the only transport/storage used. The first117/118 is recorded in earlier tool output; its capture path was replaced by the final acceptance log, so no separate historical full-run log is claimed. The narrower red/intermediate failure logs remain private and are not relabeled as green. Syntax/diff checks cover all changed modules/fixtures.

Still incomplete before Runtime consumer: independent private-fork review; source-key-only READ reconciliation for an actually lost reply (current API retains late original receipts but never reissues unknown dispatch); actual verified Runtime input/attempt producer plus durable exclusive legacy fence/Core+SQLite activation and100/1000-history tests. Missing genuine worker-local A3/operator/source composition remains an explicit production gate. No live readiness or full Phase B completion is claimed.


## Original-source readonly reconciliation checkpoint

Root approved this narrow producer in `msg_e880356b0899`; the preceding storage, controller, original attachment and private fork checkpoints are independently accepted. This checkpoint adds a fourth private `managed-route-v1` action, `lookup`, without changing public CONTROL_ACTIONS, HTTP/MCP/CLI, schema, auth policy, Runtime/Main or the provider gate. It does not complete Phase B or qualify live auth.

Exact INTERNAL signatures:

```js
// Original ManagedExecutorStore instance only:
lookupPilotDispatch({sourceKey}, association, check) // -> null | frozen {dispatchId,messageId,taskId}
// Captured exact-controller port:
lookupPilotDispatch(association, sourceKey)          // -> same result
// Original ContextProcess service port:
lookupPilotDispatch(association, sourceKey)          // -> frozen {decision,completion}
```

All three retain the exact original enrolled association and original source intent; a source key alone is never sufficient to reconstruct it. Store intent capture occurs inside the original admission transaction AFTER its existing enrollment/authorization/currentness/target checks and BEFORE its duplicate lookup. This preserves original `enrollment_unknown`/`authorization_changed` refusal priority and callback order. At most two distinct captured intents are retained even when a subsequent canonical write rolls back. The controller and private fork likewise retain their original immutable full source, not a replacement supplied to lookup. No extra dispatch grant is created, restored or inferred from a null result.

The Store requires known autocommit before AND after the original trusted current check. This refuses reentry into an uncommitted canonical transaction, including lookup of an earlier committed source while another source is being admitted. One joined SQLite SELECT then checks original owner, enrollment, scope, workspace/profile, approval/version, lifecycle, canonical unique enrollment/source, full original normalized body/references/actor/target snapshot and SHA256, canonical message conversation/project/channel/Agent/source/body, task-to-message linkage, exact router target and complete ORIGINAL C1 send-target JSON bytes plus SHA256. Deliberately corrupted foreign targets and semantically equal reordered target JSON with a recomputed digest refuse. Test-only corruption occurs in an owned temporary database with the immutable trigger restored afterward; normal production target mutation remains forbidden. Null means exactly that this original retained source has no committed dispatch in that read snapshot. Other missing/inconsistent facts refuse rather than becoming absence. Lookup performs no write, BEGIN, COUNT, admission, queue, provider/readTurn, permission update or state reset.

The exact captured controller checks its original activation policy/currentness, including after callback reentry. The child requires its actual original A2 entry, full binding, enrolled controller association and retained source job. The parent requires its exact original service/association/source packet; the wire input is only `{sourceKey}` and the successful reply is only null or the three IDs. No caller-selected ID lookup, arbitrary query, auth-ready DTO or new generic control action exists. One cached lookup packet per source is retained; duplicate calls neither post again nor restore capacity. New queries after authority loss/restart refuse. An already admitted original lookup reply may settle its original completion with historical IDs after retirement, but cannot reopen activation or grant another submission. A cached null is never retried and never causes legacy fallback.

The existing accepted-frame bounds remain128 pending /2097152 encoded bytes,64 lifetime activations and2 source intents each. The fourth stage increases the finite maximum retained stage/source flights from256 to384 (64 inspect +64 enroll +128 dispatch +128 lookup); it does not increase outstanding credits, source intents or dispatch count. Original receipt correlation, native rejection observation, timeout/unknown retention and actual-child-close rules remain unchanged. A lookup receipt is a canonical historical fact, not model/turn/Feishu ACK, physical stop or authority. Positive tests use the actual original owned fixture fork, real temporary SQLite and the already qualified controlled fixture executor path; there is no fixture-to-live alias.

Meaningful initial reds are preserved privately: missing Store lookup4/4; missing controller lookup3/3; missing fourth protocol action1/1; child incorrectly taking dispatch branch2/2; missing original-fork port3/3. Additional permanent reds exposed a missing canonical conversation link, active-transaction reentry, and acceptance of a recomputed reordered target digest. Separate correction tests preserve the original admission refusal codes. Logs are0600 under `/tmp/cingcing-managed-lookup-{store,controller,protocol,control,fork}-red.log`, with focused link/transaction/original-digest red logs alongside them. The first broader run was287/288: the new controller's duplicate comparison lacked its `isDeepStrictEqual` import; this was corrected and the failing log retained as `/tmp/cingcing-managed-lookup-first-regression.log`. The following run was288/288. A final source correction moved intent capture after existing authorization checks, with a new preservation control; this is not represented as an unchanged historical run.

Final current-source serial command:

```sh
node --test --test-concurrency=1 test/managed-executor-freshness.test.mjs test/managed-executor-store.test.mjs test/managed-outbound-store.test.mjs test/managed-conversation-executor.test.mjs test/context-managed-route-protocol.test.mjs test/context-protocol.test.mjs test/context-control-authority-correction.test.mjs test/context-control.test.mjs test/context-process.test.mjs test/context-process-receipts.test.mjs test/managed-authority-relay.test.mjs test/context-journal.test.mjs
```

289/289 passed,0 failures/skips,39315ms; private0600 `/tmp/cingcing-managed-lookup-final.log`. The preceding288/288 log is retained separately at `/tmp/cingcing-managed-lookup-288-green.log`. Coverage includes deliberately lost COMMITTED dispatch reply followed by exact three-ID lookup with one canonical dispatch/provider submit; rollback followed by null without retry or a restored third intent; authority loss before lookup refusing; and an admitted lookup's original late receipt surviving retirement without another dispatch. There was no real provider/SDK/model/auth/account/user data/network/build/deployment/full suite or old native experiment. Targeted syntax/diff checks are required before this separate producer commit.

Remaining review gate: independent lookup producer review BEFORE Runtime consumer. The actual registered Runtime source/attempt producer, durable exclusive route fence, Core+SQLite activation/currentness reconciliation, retained legacy-work accounting and100/1000-history consumer controls remain to implement. Worker-local genuine A3/operator/source composition remains unavailable; production defaults must refuse. Queue-worker send-result diagnostics are separately owned and are not edited here.


## Exact A2 attachment → original Core Store assertion prelude

Root approved `msg_465023af200a` after consumer investigation identified that equal binding/snapshots cannot prove Runtime and the A2 relay share the SAME durable Core fence. New INTERNAL passive signature: `assertManagedAuthorityAttachmentStore({relay,attachment,service,store}):void`. The existing original `attachmentAssociations` record now captures its constructor Store reference. The assertion recognizes the same original relay/proof entry and exact service AND Store object; active original entry is mandatory. No Store method/read, Owner/current verifier callback, I/O, new proof/permission, public relay method, DTO, hook/barrier/retirement algorithm or A3 producer is added/changed. Existing genuine current checks remain separate and mandatory. A future Main facade cannot be accepted merely because its snapshot equals the raw Store; its genuine private association remains a separate composition prerequisite.

Two initial tests failed for the absent export (`/tmp/cingcing-managed-store-association-red.log`). Actual equal-content foreign Store, copied Store/service/relay/attachment, foreign module and retired entry refuse `AUTHORITY_CHANGED`. Descriptor getters/Proxy, mutated public Store.snapshot and a current verifier that would throw are never invoked; actual original identity succeeds passively with zero reads/callbacks. The two new tests plus related original attachment and readonly lookup controls passed13/13, zero failures/skips, serially with `node --test --test-concurrency=1 --test-name-pattern='B passive attachment Store|B attachment Store assertion|B attachment claim|B original|B readonly' test/managed-authority-relay.test.mjs`; private0600 `/tmp/cingcing-managed-store-association-green.log`. The readonly fixture provider/forks and temporary stores are offline controls, not real auth/model/SDK/API. No Main/live/native/build/deploy/full suite ran.

This prelude is a separate source/test/report commit; uncommitted B consumer Core/Runtime/new-route/tests and its narrow fixture extensions remain separate. Consumer must capture Runtime's ORIGINAL constructor Store and known intrinsic Core methods, recheck public Runtime.store identity before/after trusted callbacks and before effects, and refuse on mismatch without a new diagnostic/fallback write. Root will independently review the producer before merge; root explicitly authorized continuing the consumer after local verification rather than waiting for another routine approval.


## B Runtime consumer: offline implementation checkpoint

This checkpoint consumes independently accepted Core/storage/controller/attachment/fork producers, readonly lookup777a762 (Root preliminary source read found no blocker; its separate independent review was still pending the last notification) and the separate exact-Store prelude3828cb7 (root acceptedb38085f). Root msg_cb2298e2d944 explicitly authorized proceeding with the consumer while lookup review continues; no final independent lookup acceptance is inferred. It adds `src/managed-runtime-route.mjs`, its focused tests, narrow Runtime input/flush guards and Core legacy-publication validation. Main is deliberately unchanged/unmounted: no actual worker-local A1/A2/A3/operator assembly or qualified facade-to-original Store association exists. Root explicitly retained that separate prerequisite. No flag, option, public route, auth-ready DTO or fixture alias activates production. This is an OFFLINE consumer implementation, not a live pilot or replacement claim.

### Exact internal interfaces and provenance

`createManagedRuntimeRoute({runtime,relay,attachment,service})` accepts only descriptor-safe exact construction fields. Genuine original A2 relay/attachment/service and original ContextProcess factory provenance are required; `assertManagedAuthorityAttachmentStore` additionally requires the exact Runtime constructor Store to be the relay's actual original Store. Equal JSON, foreign Store, mutable Runtime.store, a copied service/attachment or a replacement public Store.transact cannot supply that association or a durable write ACK.

The frozen controller has `activate(): Promise<{state,activationId? ,code?}>` (one original joined decision, or typed refusal), `close(): Promise<void>` (same joined A2 retirement receipt, new local admission stopped synchronously) and `drain(): Promise<void>` (original activation/source/metadata receipt work only; failed/unknown writes refuse, never a physical-release receipt). `activate` single-flight is installed BEFORE any trusted Store write-gate callback, as is the single capacity-refusal job. These methods are internal service orchestration, never model/admin tools. Close does not claim process exit or remote cancellation from an ACK; original A2/registry/Owner physical ownership remains separate. Rejected or unknown jobs and immutable receipt facts remain referenced; no TTL/delete/reset/finally-close is introduced.

New INTERNAL Runtime producer `claimRuntimeManagedRoute({runtime,consume})` recognizes only its original module's actual owned Runtime and permits one consumer installation for this pilot Runtime. It captures the ORIGINAL constructor Store and known intrinsic Core snapshot/transact methods. Its captured port contains that exact Store identity, snapshot/transact, deny-only refuseWrites and audience-fence operations; no caller JSON receipt/method selector supplies permission. It is not exposed by Main, HTTP/MCP/CLI or Runtime options/fields. The consumer and source checks revalidate Runtime.store identity before/after trusted callbacks and before effects. A mismatch is sticky even if the public field is restored. Identity failure refuses source/effects and diagnostics, and cannot write either the original or substituted Store. A future Main facade cannot use snapshot equality; it needs a genuine separate private association and remains unavailable here.

Only the ACTUAL registered current connection's onMessage closure can create the private source token. It captures original Runtime attempt/connection/generation/app and a descriptor-only, recursively immutable canonical event observation (depth12/nodes8192/fields1024,1MiB aggregate string and actual encoded snapshot limits). Callback checks must be synchronous void; native rejected check results are observed before refusal. An incoming DTO, recovery call, eventId fallback, copied/foreign object or reconnect cannot mint/revive that token. Runtime uses the ORIGINAL observed event snapshot for routing/auth/body even if a mutable incoming wrapper substitutes another chat/DTO. SourceKey remains the original messageId, with eventId separately persisted and a stable-key SHA256 of the original event. No model/credential/CLI/history payload is added to that identity.

The route runs after source/actor/group canonical checks and BEFORE media processing, legacy nonempty/trim/sessionInput, prompt construction or ordinary Journal append. Registered authorized text preserves leading/trailing whitespace. Commands, reply/thread references and media are unsupported managed dispositions, not legacy side effects; operator recovery/unverified inputs never gain managed authority and the audience fence prevents fallback. Actor/mention/target/app/owner/group/profile/approval currentness remains the original A1/A2 authority's responsibility, not schema authentication. Received/duplicate means only an actual original canonical admission plus current registered handler decision, never model completion/sent. Both decisions recheck after their awaits; retirement during a Core receipt or while a duplicate waits keeps admitted history but returns ignored rather than a new authorized success.

### Activation, atomic linkage and retained work

Before the first await, activation installs a deny-only audience fence, then persists the approved immutable activation identity in the existing v1 Core metadata. All64 lifetime activation records/history survive state changes; no project deletion/recreation or new scope suffix resets them. The original monotonic5000ms deadline starts at this fence, is never renewed and bounds the decision even if Core rename/IPC remains pending. Timeout returns activation_unknown, retains the original operation and queues only deny facts; it does not prove cleanup or authorize a new attempt. A missing current connection persists only a blocked fact and cannot reopen legacy.

Under that fence, original Core messages/history/events/deliveries/decisions and project history are reconciled across ALL statuses. Missing/ambiguous/pruned attribution, including missing project on an event, is unknown/nonfresh. Attributed unrelated audiences/projects remain independent. SQLite inspection/final enrollment use the same original opaque association and original activation check; the accepted canonical transaction rechecks all canonical/task/dispatch/enrollment/reservation/process facts, then enrolls without adopting anything. Core's canonical publication validation prevents a new legacy input/delivery/event for the fenced audience or an unattributable record, including duplicate-ID insertion or retargeting an existing identity. Existing late receipt field updates remain legal and do not become new admission. No SQL schema or original A2 barrier algorithm changes.

Runtime retains already-entered legacy input and actual Journal/Agent requests before any await. Their synchronous final guards and Journal's accepted post-registration/pre-append check prevent later effects; an already committed late Journal/Agent receipt is recorded on its ORIGINAL delivery before further send is refused. Rejection/uncertain source is not quiescence. The bounded128-operation tracking overflow becomes sticky activation-unconfirmed; it does not drop unrelated legacy business admission or infer native cleanup. Activation never waits for a model or holds Runtime's global serial queue. Tests cover a legacy input held BEFORE any Core/canonical row, a Journal append held while SQLite is empty, a rejected Journal result after Core rows disappear, and an Agent request held across activation.

Each new managed source has its immutable Core pending/blocked disposition committed BEFORE fork dispatch. The private source map also reserves a maximum of two intents before callbacks/awaits, so held publication cannot accumulate extra private sources. Excess inputs join one durable audience capacity refusal without deleting the first two facts or creating a third grant. Actual C1 unique dispatch receipt is the only queued execution path; generic unrelated C1 contracts are unchanged. Dispatch response loss uses ONLY readonly lookup of the SAME retained source. Null is never retry/reset/fallback; new lookup after retirement is refused. Original admitted late IDs can update unknown→admitted as history, including after terminal activation, without reopening it. Actual received receipts remain referenced in memory if Core I/O is unknown. Snapshot/transaction identity and unknown-write failures seal further Runtime writes/diagnostics so a later diagnostic cannot fabricate/overwrite the failed write's ACK. This is not an atomic cross-store transaction, cross-DB lease, restored authorization or arbitrary external-file tamper proof.

### Input/qualification facts and limits

The controlled two-turn path uses one actual owned fixture provider thread/process (separate from the ContextService child) and one SQL contract-confirmation receipt. The fake provider's ACTUAL submit arguments are measured as exactly one text item containing only current(messageId/seq/body)+references; recorded fixed keys, body SHA256/bytes and wire bytes exclude ownerPrompt/history/CLI/auth text. 100 AND1000 old Core records plus actual canonical queued journal tasks in another audience do not enter that input or get scheduled. This is a fake provider/controlled local fork, not a real Codex account/model or production qualification. Outbox remains the existing local C1 pending intent; no Feishu send/remote ACK or sent result is inferred.

Root correction `msg_fad2f9cfabde`: upstream canonical parser AND part validator already enforce50000 characters. The requested positive above that limit was unreachable without changing sender, which remains byte-identical. Acceptance instead uses an exact whitespace-preserving50000-character ASCII positive within the managed budget, and50000 Han characters that are canonical-valid but exceed128KiB and refuse with managed input_limit before provider invocation. Managed byte/actual JSON/wire builder limits remain distinct from upstream character limits; arbitrary text above the canonical limit is NOT claimed accepted. Images/resume/auth/operator/facade/live gates are not relaxed.

### Red/green and failure disclosure

Initial16 missing-constructor reds preceded implementation. The first implementation pass was11/16: its enrollment receipt attempted an illegal non-null activating state and some new test expectations needed correction; those were diagnosed. The next16/16 passed. Later causal reds found duplicate success after retirement, missing5000ms decision on a held Core publication, Core duplicate-ID/retarget laundering, equal-foreign-Store and fake-transact ACK laundering, source-snapshot rerouting into a legacy group (actual legacy invocation1 versus expected0), missing original-current rechecks after waits/receipt callbacks, unattributable global events, held-publication source capacity and trusted write-gate activation reentry. Each has a permanent focused control and green log. Known pre-mutation authority refusal stays distinct from unknown I/O failure; later admitted facts are preserved rather than fabricated as failures/completion.

One intermediate new group setup failed because the dedicated fake child serialized an undefined ordinary registration result without a result property. That failed invocation was5pass/1fail/1cancelled and remained open because teardown was registered too late. Only the captured OWN test command was terminated; its external exec returned1, and no successful normal fixture/Owner physical cleanup receipt is claimed for that failed invocation (nor PID absence as proof). No live process was touched. The fixture now normalizes undefined→null exactly like the real worker and installs teardown before startup; the isolated group recheck1/1 and subsequent complete acceptance use normal captured service close. A first filesystem fault-test attempt tried to mock an immutable ESM namespace binding; it failed setup with Cannot redefine property and was corrected to the actual mutable Node default object plus syncBuiltinESMExports. No production injection seam was added.

A broader pre-final run passed581/581. After additional causal currentness/provenance/capacity/reentry controls, a subsequent58+529 pass was preserved before the last global-event-attribution correction. Those historical logs are not relabeled as current-source acceptance. Final current-source acceptance:58/58 new consumer cases passed in22240ms and529/529 existing selected regression cases passed in39779ms, zero failures/cancellations/skips in either invocation (587 total). Final scope includes the original missing-project event attribution correction; the earlier58+529 acceptance remains historical evidence rather than a substitute for this run.

Current exact commands, all concurrency1:

```sh
node --test --test-concurrency=1 test/managed-runtime-route.test.mjs
node --test --test-concurrency=1 test/context-journal.test.mjs test/managed-executor-store.test.mjs test/managed-conversation-executor.test.mjs test/runtime.test.mjs test/runtime-ws-attempt.test.mjs test/core-managed-runtime-routes.test.mjs test/core.test.mjs
```

Private0600 acceptance logs are `/tmp/cingcing-managed-runtime-consumer-acceptance.log` and `/tmp/cingcing-managed-runtime-regression-acceptance.log`. Focused red/green logs use `/tmp/cingcing-managed-runtime-{boundary,deadline,store-identity,source-snapshot,final-currentness,unattributed,inflight-cap,activation-reentry}-*.log`; the report names actual outcomes, not all intermediate logs as green. Syntax checks and git diff --check cover all changed source/tests. No full repository suite, build, live/customer state, recovery/replay, external SDK/API/model/credentials, native/image experiments, dependency or deployment ran.

This checkpoint stops for independent consumer source/ownership review. Remaining LIVE prerequisites are actual original operator/endpoint/source/account/cost authorization, genuine same-worker A3 authentication/policy and Main facade-to-original Store association, qualified single production context DB/Owner/reservation authority, and separately reviewed original-target outbound C2 integration. Main is unmounted and actual default worker enrollment refuses waiting_credentials despite a genuine LOCAL controlled attachment. No existing sent/uncertain business queue or historical task is edited/scanned/executed.
