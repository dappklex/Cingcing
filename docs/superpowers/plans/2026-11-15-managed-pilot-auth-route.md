# P0 Managed Pilot Authentication and Incremental Route Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement one explicitly assigned task at a time, with TDD and independent review checkpoints. Do not start helpers, other phases, live actions or implementation from this documentation-only assignment.

**Goal:** Produce one genuinely new, authorized read-only Codex conversation that handles two explicit owner inputs incrementally and records their original-channel delivery receipts without duplicated prompt/history or execution.

**Architecture:** First qualify the pinned authentication protocol and produce private profile/approval authority, then authenticate the actual owned app-server and synchronize authority retirement before mounting a single exclusive Runtime route. Keep the existing ledger/controller/process registry and two read-only MCP tools. Review the sending ledger/migration separately from model completion.

**Tech Stack:** Node service with verified node:sqlite capability, pinned Codex 0.167.0 app-server, existing ContextService/MCP, original AuthorityTracker/Owner/Core Store, existing Feishu REST receipts, real temporary SQLite and controlled fake processes in future tests.

## Global Constraints

- Governing [spec](../specs/2026-11-15-managed-pilot-auth-route-design.md), existing project-conversations design and managed executor plan retain all ownership/source/authority/receipt gates.
- Original design-only work wrote this plan/spec. The later assigned A0 ran only the bounded schema generator and its new offline schema tests; see the linked evidence below. No A1/later implementation, provider serving process, credentials, customer state, network/model call, build or deployment was executed.
- Root source baseline is 5fc3d1e; use source objects when the group worktree is older. Preserve history; never resolve an unrelated report conflict by dropping reviewed content.
- Private native executable/profile/model/contract/account/cost identities are producer-owned; no model/IPC executable, env, path, factory or auth=ready override.
- Native Promise brand, a stored ID, an SDK/credential lease for Feishu, an IPC ACK and a physical stop receipt are different facts.
- No old canonical/journal task adoption, legacy TUI auth copying, inherited auth env, current-selection retargeting, fallback execution, automatic unknown retry or fake sent.
- Original tracker remains the project ABA authority; no second tracker or copied projection field list. Opaque proofs stay in their issuing process.
- One production context DB/owner/reservation authority is used for all pilot work; alternate DB/home/profile paths cannot bypass orphan/workspace reservations. Current input retained losslessly or explicit input_budget refusal; 8192-byte contract, 128KiB text and actual builder wire budgets remain.
- Images/resume/compact/reset/mutable-workspace capabilities remain unavailable; fixed original 15min grant is not refreshed during auth/open/two turns.
- Future test commands are SERIAL/NARROW only. Root assigns actual integration/build/live windows separately.
- Each task ends in its own commit and independent review. A missing specified contract yields a fixed unavailable finding, not a guessed API.

## Phase A: smallest independently reviewable producer prerequisites

### Task A0: freeze actual account/config wire and credential-sink evidence

**Files:** Create test/fixtures/codex-0.167.0-auth-contract.json, test/codex-provider-auth-contract.test.mjs and docs/superpowers/reports/2026-11-15-codex-auth-contract-evidence.md; do not edit the old selected schema fixture.

**Consumes:** The known stable generator command and pinned installed package/binary identities in spec §2.1; existing test/fixtures/codex-0.167.0-contract.json provenance.
**Produces:** Immutable auth-specific definitions keyed by actual method discriminators, exact request/response/events/config field provenance and qualified authMethodId/storage choices; or a precise auth_contract_unqualified result. No live readiness producer yet.

- [x] Inspect actual installed/package identity again; if it differs, stop with exact hashes rather than upgrade. In this later assigned task only, generate schemas in a fresh private temp directory using the pinned native executable with arguments app-server generate-json-schema --out DIR, empty controlled environment/private HOME/CODEX_HOME, shell=false, ≤10s and combined stdout/stderr16KiB.
- [x] Confirm actual exit AND stdio close before cleanup; bound generated regular files to32MiB, no symlink following or customer paths. Do not start app-server mode, invoke login/account methods, or run a model. Store original full schema digests in provenance; curate by method discriminator and transitive refs without guessed type names/rewritten constraints.
- [x] Determine whether stable definitions cover the selected account readiness/exchange/completion route and an eligible memory-only or dedicated existing secure-store sink; freeze cancellation/logout/refresh only where actually supported, otherwise qualify fenced-close behavior rather than guessing those RPCs. Binary strings are not conformance. If the credential sink/config is not defined/provable, record precisely which pinned primary source is missing and stop A3, leaving fixed unavailability.
- [x] Write executable fixture-schema assertions for method presence, required fields, discriminator branches, incompatible/unknown fields and response/account identity types, using actual frozen definitions/Ajv. Include malformed response/unknown method controls, not textual grep tests or a made-up ready Boolean.
- [x] Run node --test --test-concurrency=1 test/codex-provider-auth-contract.test.mjs; document true characterization outcomes. No artificial red is needed for an existing correct upstream schema; consumer tests in A3 must fail before the consumer exists.
- [ ] Commit the bounded source input/evidence only. Review exact authMethodId and sink eligibility BEFORE implementing any auth RPC. If unsupported, root assigns a bounded pinned-source lookup; do not send the user a blind login request.

**A0 characterization result (2026-11-15):** [evidence](../reports/2026-11-15-codex-auth-contract-evidence.md), new auth fixture and 19/19 schema tests completed; root review remains required. All five original identities matched; the generator exited 0 with both pipes closed, stdout/stderr 0 bytes, 322 JSON files/3,751,081 bytes and unchanged complete schema hashes. The first controller attempt rejected native auxiliary bootstrap symlinks before schemas, then the precisely bounded retry succeeded; the report discloses both. No auth/account/model call ran.

**A3 remains blocked by a precise source dependency:** public login/read/cancel/logout wire shapes are frozen, but chatgptAuthTokens is explicitly internal-only. The requirements enum file/keyring/auto/ephemeral does not qualify config selection or an eligible memory-only/secure-store implementation. Root must separately assign pinned-primary-source configuration/backend/refresh/logout lifetime investigation; do not implement a guessed sink or ask for a blind login. account/read and login-completed also lack required account-ID/login-ID evidence, which the future state machine must respect. A0 does not select a profile authMethodId, model/account or billing route.

**Pinned-source follow-up (root review pending):** [source evidence](../reports/2026-11-15-codex-auth-storage-source-evidence.md) identifies official commit086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a, matching schemas/native identity and actual effective-mode/config/backend/save/refresh semantics. Recommended next auth consumer is the public same-child device-code flow with explicitly effective ephemeral storage. This branch needs a qualified operator challenge/account association and private actual-child policy/config proof, **not** the optional host-secret export/parent token-custody machinery; root should assign only this reduced A3 branch after review. Do not interpret source qualification as a ready capability or enable experimental workspaceRouting to invent required account identity. No implementation/auth/login was performed; original A0 sink unknown was a schema-only finding and is now narrowed to actual producer/integration qualification.

### Task A1: trusted profile and original-authority approval producer, unmounted

**Files:** Create src/managed-pilot-profile.mjs, src/managed-pilot-authority.mjs, test/managed-pilot-profile.test.mjs, test/managed-pilot-authority.test.mjs, test/helpers/managed-pilot-fixture.mjs. No Core Store schema/collection additions, approval persistence, Runtime/worker/provider gate enabled.

**Consumes:** Real Core Store, the original createAuthorityTracker instance and real Owner/domain association; nonsecret approvedRecords supplied only at unmounted trusted construction and manifest schema from spec §4; actual operator approval provenance is NOT supplied by this phase.
**Produces:** createManagedPilotProfiles({records}).get(profileId), createManagedPilotAuthority({store,tracker,owner,domain,profiles,approvedRecords,retire}), capture({approvalId}), assertCurrent(proof), transition({approvalId,status}), retire(proof,reason), close(). Private proof identity is module-local; source-input admission is only mounted in B.

The new fixture helper creates temporary real Core Store files, seeds only synthetic projects and passes synthetic approvedRecords/manifests directly through the unmounted constructor, uses actual AuthorityTracker and the existing Owner/domain qualification construction pattern, and exposes producer, tracker, store, approvalId and cleanup. It does not claim real credential/bootstrap readiness.

- [ ] Write tests first for a correct implicit owner target/default effective Feishu brand and a foreign/cross-producer proof. Example after helper creation:

```js
import test from "node:test";
import assert from "node:assert/strict";
import {createPilotFixture} from "./helpers/managed-pilot-fixture.mjs";
test("original authority ABA never revives a pilot approval", async t => {
  const f = await createPilotFixture(t);
  const proof = f.producer.capture({approvalId: f.approvalId});
  assert.equal(f.producer.assertCurrent(proof).scope.agentId, "owner");
  await f.store.transact(s => { s.projects[0].allowedChatIds = []; });
  await f.store.transact(s => { s.projects[0].allowedChatIds = ["fixture-group"]; });
  assert.throws(() => f.producer.assertCurrent(proof), {code:"AUTHORITY_CHANGED"});
});
```

- [ ] Run node --test --test-concurrency=1 test/managed-pilot-profile.test.mjs test/managed-pilot-authority.test.mjs; verify missing producer/behavior is the relevant failure.
- [ ] Implement spec §4 manifest bounds, exact schemas and no secrets; add no persisted approval collections or live operator entry. approvedRecords requires status=approved|disabled|revoked and is privately copied at constructor time. Use existing assertPluginOwnerDomainActive({owner,domain}), original tracker capture/assert and private WeakMaps. Do not accept shape-only owner/proof/decision DTOs.
- [ ] Prove only constructor association/current original authority: a decisionRef string, persisted JSON record, ID or revision cannot mint an approval. Real operator approval provenance stays approval_source_unqualified until a separately reviewed actual assembly provides it; no public DTO/MCP/IPC or live route exposes A1.
- [ ] Add committed owner/app/brand/endpoint/actor/group/target/workspace/binding changes, profile/account/cost revision changes, ABA, missing/unknown status, exact absorbing lifecycle, rejected reapproval by same ID/new revision/copied JSON, failed underlying Store commit, close/reentrant retire and boot-local proof tests. Allowed transitions: approved→approved(same immutable record)/disabled/revoked, disabled→disabled/revoked, revoked→revoked; all other transitions refuse. Unknown registry or decision evidence refuses.
- [ ] Verify constructor/manifest never spawns provider, reads host secrets, grants MCP or uses mode=fixture as live authorization. Run the same two files serially, syntax/diff checks; commit and STOP for review.

**A1 review decision:** correctness of unmounted private constructor association/current authority and absorbing status only; no persisted decisionRef or fixture is operator approval evidence. endpointId/sourceAudience remain immutable local associations: verify actual project appId/effective brand/owner and selected target/revision, require existing ownerChatId to match if present, and leave absent owner-chat/actual endpoint/canonical Runtime source provenance unqualified for B/assembly. No synthetic Core fields or old-message proof; A1 output is not live eligibility. It does not qualify A2 cross-process retirement, real auth or managed dispatch. A0/A1 may be assigned independently by root; this worker creates no helpers.

## Phase A2: original-authority synchronization before live consumer wiring

### Task A2: precommit retirement barrier and exact private service attachment

**Files:** Create src/managed-authority-relay.mjs and test/managed-authority-relay.test.mjs; narrowly modify src/core.mjs, src/authority-tracker.mjs, src/context-process.mjs, src/context-worker.mjs, src/context-control.mjs / src/context-protocol.mjs and their targeted tests. Root reviews the Core Store contract BEFORE source changes.

**Consumes:** A1 producer and the original tracker; exact owned child/fork boot identity; nonsecret profile/approval metadata. It does not yet accept or transfer credentials.
**Produces:** Constructor-only createManagedAuthorityRelay({store,tracker,owner,domain,approvals,service}) association; fixed private attachment/retire/ack frames, per-approval incarnation and a local worker policy.check implementation bound to parent-issued attachment. The relay provides attach({approvalProof}) → parent-local attachment after exact worker-boot ACK, retire({attachment,reason}) and close(); the worker obtains its own module-local attachment record from the authenticated fixed fork frame. Future A3 uses a dedicated fixed custody subprotocol, never a raw send or arbitrary control method. No admin/MCP route or second project tracker.

- [ ] Write real temporary Store/original-tracker + separate fake-child tests holding immediately before turn/start and before authority commit. A committed owner/app/allowlist A→B→A must never permit an old approval; postcommit-only notification is the RED control.
- [ ] Add a narrow trusted beforeCommit({before,draft}) hook after validated draft callback and before file publication; seal a private canonical candidate, pass frozen snapshots, and publish exactly the authorized candidate rather than a draft retained/mutated by a callback. It returns a fixed fence outcome to the SAME transaction, never recursively awaits Store.transact, and any forced blocked metadata is validated again. Existing writeGate Owner registration still owns the complete write. Share the original projection through one INTERNAL authority-tracker helper; do not duplicate its field list.
- [ ] Implement local retirement before first await, exact-child fixed fence messages, worker synchronous deny/revoke before ACK and ACK identity checks before normal commit. Old ACK/request IDs cannot revive a scope; status/retire/stop remain responsive while provider pending.
- [ ] Implement spec §4.2's explicit emergency security-revoke commit when synchronization is unknown: persist revoked/blocked locally, retain original unknown provider/IPC resources and deny further use. Ordinary owner/app/profile switching must not become newly usable after lost ACK.
- [ ] Test retained-draft mutation while awaiting ACK cannot change the published/disk candidate; commit failure leaves old scope retired; close/disconnect/reentry, spoofed child/boot/approval/nonce, stale/future/duplicate ACK, delayed secret reply, missing custody receipt, unknown fields, model/admin HTTP attempts, lost response and pending model/source ownership. Do not hold a credential namespace/control queue across model completion.
- [ ] Test literal worker projection fields actor/channel/endpoint/target/version and exact source binding, while parent opaque proofs never serialize. Only reviewed trusted construction can install attachment ports; unknown/unattached production stays unavailable.
- [ ] Run node --test --test-concurrency=1 test/managed-authority-relay.test.mjs test/authority-tracker.test.mjs test/context-control.test.mjs test/context-process-receipts.test.mjs. Commit for independent concurrency review.

**Required review finding:** normal commit linearization is after fence ACK, emergency revoke is persistently blocked, already-admitted effects remain uncertain/auditable and no path synthesizes physical stop. If this cannot be proved, do not mount B or enable the live config.

## Phase A3: authenticate the actual owned process

- [ ] Bound exact-boot retirement ACK by one fixed monotonic 5,000ms deadline starting at the synchronous local fence. Progress/late ACK cannot extend/revive it. On missing/invalid/late ACK, the current Core transaction uses its explicit emergency durable revoke/blocked outcome without awaiting model, physical stop, cleanup or the pending ACK; no recursive Store.transact. Independently initiate owned stop and retain original jobs/reservations. Inject revoke commit failure: retain local fence and report durability_unknown, never durable-revoked/stopped. Prove a permanently pending model/cleanup cannot delay revoke persistence beyond this ACK decision plus actual local storage I/O.

### Task A3a: provider credential custody and same-transport authentication

**Files:** Create src/managed-provider-credentials.mjs, src/managed-provider-auth.mjs, src/codex-provider-auth.mjs, test/managed-provider-credentials.test.mjs, test/managed-provider-auth.test.mjs, test/codex-provider-auth.test.mjs and test/fixtures/fake-codex-auth.mjs; narrowly extend src/codex-managed.mjs / src/codex-stdio.mjs only for the qualified pre-thread auth step, plus test/codex-managed.test.mjs. No public init/control auth fields; the A2 attachment's private custody subprotocol is the only narrow control extension allowed.

**Consumes:** Reviewed A0 wire/sink evidence, A1 local association/profile proofs (actual operator provenance is an independent live-assembly prerequisite), qualified A2 exact-boot attachment, existing process registry and controlled source/secret ownership. The concrete existing host-secret transport is Main host.call("secrets.get"/"secrets.set"), not an undocumented RuntimeClient token export; an approved interactive flow instead begins from explicit flow approval and its own qualified completion.
**Produces:** Parent credential lease and a DIFFERENT service-local auth-run capability associated with one owned child/boot/approval/profile; authenticated-process proof only after account readiness on the same transport/home. No opaque parent object crosses IPC.

Proposed private interfaces, whose names/types are fixed for this plan:

- createManagedProviderCredentials({owner,domain,approvals,profiles,hostSource,completionScope}) → capture({profileId,approvalProof}), withCredential(lease,dispatch), retireProfile({profileId,reason}), close(); lease is opaque and dispatch is a captured primitive-void custody port, not arbitrary provider/model code.
- createManagedProviderAuthBroker({owner,domain,authority,profiles,credentialSource,attachment}) → prepare({approvalProof,profileId}) returning a parent-local opaque lease; revoke(lease); close().
- createCodexProviderAuth({attachment,profileRegistry,clock}) → bindRun(privateCustodyReceipt) returning a service-local opaque authLease; consume(authLease,{transportIdentity,privateHomeIdentity,registryIdentity,sendQualifiedAuthRpc}); assertCurrent(authLease,processProof); revoke(authLease).
- privateCustodyReceipt can be constructed only by the authenticated exact-boot attachment, never a public DTO constructor. sendQualifiedAuthRpc is a fixed internal adapter port using only A0-qualified methods; it is not arbitrary request(method,args).

- [ ] First write a fake-owned-process test that emits a valid initialize and requires the exact A0-qualified auth exchange/readiness BEFORE accepting thread/start. Assert no thread/start with absent/wrong account, stale profile or missing parent custody receipt; record only method/order/counters.
- [ ] Run node --test --test-concurrency=1 test/managed-provider-credentials.test.mjs test/managed-provider-auth.test.mjs test/codex-provider-auth.test.mjs; confirm the consumer/auth gate is absent.
- [ ] Implement the separate provider:<profileId> credential adapter (when selected), with actual trusted operator write intent/read/source completion and version retirement before asynchronous calls; no app-key alias or raw-host-call ready flag. Then implement separate parent/worker private proof issuers, actual registered credential/read/send lifetimes and fixed budgets64KiB credential/8KiB metadata; no secret in argv, config, model input, DB, errors or ordinary logs. Extend only the A2 attachment's dedicated fixed custody subprotocol in context-process/context-worker/context-control/context-protocol, without public init/action overrides. The credential source must have a real supported host API/provenance for the approved provider account; if none exists, waiting_credentials is truthful. Do not alias app:<projectId> or copy auth.json. A real Main host-source/bootstrap/completion association is a prerequisite: the offline credential-bootstrap issuer or a raw void reply cannot qualify it; if missing, report credential_source_unqualified for a separately reviewed actual producer.
- [ ] Insert the qualified exchange in the SAME app-server after initialize and before thread/start; require the exact approved account/source association and qualified memory-only or dedicated existing secure-store sink from A0 review. No helper auth process receipt or status string is accepted as proof. Only typed auth metadata is public. If A0 establishes account/read is only local configuration, label process_auth_configured; never claim upstream verification from it, and test real-access failure as blocked without retry.
- [ ] Test literal source fixtures for denied, malformed/missing completion, wrong-account response, auth refresh request, thrown/raw/poisoned unsupported producers, source rejection, cancellation, timeout and late callback; retain original unknown work independently of private wrapper rejection. Normal trusted private handoffs are preowned and constructor/species-protected before callbacks.
- [ ] Use actual registry/process close evidence for delayed opening, TERM/KILL/pipe-close failure and auth failure; no release on kill ACK or deadline. Verify invalid/unknown auth RPC cannot escape the fixed port.
- [ ] Test account/profile/authority retirement before/after every auth await, 5min maximum approved challenge without credential-queue holding, and original15min grant not refreshed. Interactive challenge UI is fixed-status-only until its qualified host action/URL provenance exists.
- [ ] Run the three new files plus test/codex-managed.test.mjs serially. Commit and stop. If A0 cannot prove an eligible credential sink or supported host credential source, report the exact gap rather than adding plaintext cache or inherited env.

### Task A3b: production config consumes proof, never a mode shortcut

**Files:** Narrow src/managed-provider-config.mjs, src/managed-conversation-executor.mjs; modify their two targeted test files. No live routing.

**Consumes:** A3a service-local auth capability, reviewed profile/approval and original executor receipt protocol.
**Produces:** Genuine live eligibility tied to one auth-run/process; fixture tests preserve their separate constructor path.

- [ ] Red tests: {auth:"ready"} / {mode:"live"} / unknown capability / foreign process are rejected before thread/turn submission; an actual branded auth-run capability with matching profile/approval proceeds only through same-process auth readiness; if the protocol returns mode only, use only the explicitly reviewed source/account binding predicate from A0 rather than inventing a returned account ID.
- [ ] Replace existing fixture-only checks with explicit two-branch validated eligibility, NOT deletion. Bind auth run to executable/model/contract/profile/approval, run original input budget preflight and keep registry's sole launch reservation. Do not reserve twice.
- [ ] Preserve prepared/submitting/accepted/terminal atomic ordering and all current fault semantics. Revoke after actual accepted/completed retains historical facts; block future use and sending. New auth failures cannot create fake accepted/contract/stop receipts.
- [ ] Run node --test --test-concurrency=1 test/managed-provider-config.test.mjs test/managed-conversation-executor.test.mjs; retain two-turn contract-once and all uncertainty/expiry regressions. Commit for review.

## Phase C1: durable target/delivery ledger, reviewed before B

### Task C1: immutable target + pending/sending/sent/uncertain ledger

**Files:** Create src/managed-outbound-store.mjs, test/managed-outbound-store.test.mjs; narrowly extend ConversationStore's canonical migration transaction and managed admission/completion joins.

**Consumes:** Immutable admitted target and matching completed result/outbox, not current UI selection.
**Produces:** ConversationStore.managedOutboundState({runtimeOwner}) backed by src/managed-outbound-store.mjs; beginAttempt({outboxId,approvalId,approvalRevision,targetDigest,attemptId}) → {attemptId,shouldSend}; recordReceipt({attemptId,targetDigest,externalMessageId,receiptId}) and markUncertain({attemptId,code}); readStatus({outboxId}). These are trusted internal consumers of separately validated private approval/request evidence, not public proof-by-field APIs. The factory uses the existing DB connection; it does not open a second unowned DB.

- [ ] Before source changes, root reviews the proposed v4→v5 schema in spec §7 and confirms current root version has not changed. Migration preserves every row; never edit schema version ad hoc if another migration landed.
- [ ] Red/green real SQLite tests for atomic migration, DDL rollback/reopen, previous pending rows blocked without target, one logical final, immutable endpoint/owner/chat/Agent target, CAS beginAttempt, commit-before/after-response-loss and no new permission from unknown.
- [ ] Reserve capacity for at most two known-receipt completion records (8KiB each) before send; fixed limit refusal cannot occur only after the side effect. Implement one canonical transaction and JOIN to the existing result/outbox; do not duplicate provider completion. Public status never reports sent from local completed. Keep source/approval/providerTurn/generation linkage and no secrets.
- [ ] Run node --test --test-concurrency=1 test/managed-outbound-store.test.mjs test/managed-executor-store.test.mjs. Commit/migration review; backup/full compatibility checks are a later root integration prerequisite, not executed by this plan worker.

## Phase B: one source, one incremental execution path

### Task B: exclusive Runtime route and atomic managed admission

**Files:** Create src/managed-runtime-route.mjs, test/managed-runtime-route.test.mjs; narrowly modify src/runtime.mjs incoming/flush, src/main.mjs trusted composition, src/core.mjs route disposition validation, src/managed-executor-store.mjs for immutable send-target admission, and targeted tests.

**Consumes:** Reviewed C1 schema/target store and qualified A1/A2/A3 attachment, current verified Runtime source/connection/attempt and managed controller IPC.
**Produces:** A route object that privately captures the qualified Runtime input, admits it once or refuses; durable per-source disposition and service managedDispatch receipt. It must not trust a public JSON event as source proof.

- [ ] FIRST implement the per-audience pre-enrollment activation contract in spec §6.1: synchronously block legacy admission/sessionInput/prompt/flush/journal/send at actual closures, persist activation intent, retain earlier work, and check Core messages/history/events/deliveries plus SQLite canonical/tasks/enrollment/reservations under the same original-authority fence. Fixed monotonic 5,000ms barrier deadline; retained/unknown work, prior use or ambiguous attribution refuses without clearing/adopting/relabeling/scope suffixes. A storage/read/barrier failure never opens the managed lane. Review any required B activation metadata/migration before edits; this is not A1 persistence.
- [ ] Red/green activation race: persist a legacy Core delivery and hold its journal append before SQLite commit, observe SQLite empty, attempt activation, prove no enrollment/submit; release or lose append response in either order and retain legacy ownership/receipts without freshness revival. Also hold admission/flush across the fence, all legacy statuses, Core-only events/history, ambiguous attribution/ABA, restart/lost activation receipt, new arrival while activating and a genuinely unused positive audience. Recheck exact fence/generations/both-store results at final enrollment with no opportunity for a new old-lane side effect; no model/cleanup wait or automatic replay.
- [ ] Red test: one canonical owner event cannot call both managedDispatch and legacy orca.send/ContextJournal.record; an unknown managed response cannot fall back. Use real temporary JSON/SQLite stores and actual controller with a controlled provider.
- [ ] Place the check after verified canonical source/ID checks and before runtime.mjs:1554 media dispatch, :1556 legacy text normalization/limit and :1557 sessionInput, as well as :1594 prompt creation and flush's journal append. Capture actual original source/connection/attempt provenance and descriptor-safe event body; derive actor/channel/endpoint/Agent/target from approval plus verified source. Preserve sourceKey=original messageId under the existing project/channel key; never replace it with a new hash/prefix or eventId fallback. Keep verified endpoint/chat/event observations separately and do not fabricate tenant metadata.
- [ ] Persist immutable managed route intent before the JSON→SQLite await; service admission atomically appends canonical task/dispatch/original send target and enforces maximum two new distinct dispatches for the approval; duplicates/unknowns cannot create another permission or reset that budget. Duplicate/lost response queries same source key; committed shouldSubmit remains the only provider permission.
- [ ] Keep existing source-key uniqueness and new-conversation guards. An already journaled source and fake fresh channel suffix cannot become executable. Commands/media/recovery/backfill and exhausted-budget inputs in the approved scope are durable managed-blocked dispositions, never legacy fallback or legacy /clear/stop side effects; selection/unknown reply conflicts visibly refuse. Only unenrolled audiences use normal legacy behavior.
- [ ] Prove two turns on one thread: exactly one developer contract confirmation; provider items=current canonical body+reference IDs, no ownerPrompt/history/CLI/token. 100/1000 old ledger/journal rows do not enter input or schedule tasks. Oversize current input refuses rather than truncating.
- [ ] Test source identity/body conflict, wrong actor/group/app/endpoint/target, ABA across admission/submit, profile/account switch, two controllers and workspace aliases, first/second Store commit failure/response loss, bootstrap/follow-up/native polling and disable/close races. Unenrolled inputs keep the legacy behavior; enrolled unknown, disabled or unsupported sources never use it. Include leading/trailing whitespace and text accepted by the managed byte budget but rejected by legacy character limits to prove no pre-route normalization/truncation occurs.
- [ ] Run node --test --test-concurrency=1 test/managed-runtime-route.test.mjs test/context-journal.test.mjs test/managed-executor-store.test.mjs test/managed-conversation-executor.test.mjs. Commit for independent source/ownership review. Do not perform real validation yet.

## Phase C2: receipt-based sender after B

### Task C2: actual owned REST send bridge with truthful receipts

**Files:** Create src/managed-outbound-sender.mjs, test/managed-outbound-sender.test.mjs; narrow Main/Runtime composition and the C1 delivery/receipt transaction, not the legacy delivery executor. No general-purpose completion journal is assumed to exist.

**Consumes:** C1 shouldSend permission, exact original target/authority/connection/app lease, captured owned REST method and qualified native source handoff.
**Produces:** At most one send invocation per permitted attempt; validated original SDK message ID → sent, unknown → retained uncertain; late receipt idempotent transaction/query recovery.

- [ ] Red tests with actual temporary SQLite and controlled REST: commit sending BEFORE send, no call on lost permission receipt, one attempt, no callback/text-time candidate inferencing, original endpoint fixed under selection/owner/app changes.
- [ ] Use exact captured connection REST method, not Runtime.deliver/terminal completion. Final synchronous authority/lease/attempt checks precede captured send with no reentrant lookup/await; register the underlying request before invocation and retain it beyond wrapper timeout.
- [ ] Record genuine message ID even if authorization changes after invocation; a lost receipt-commit reply queries/reapplies the exact attempt/receipt key. Actual persistence failure retains a bounded validated receipt in the owned completion record with durability_unknown and the old durable sending intent still blocked; restart without a committed receipt normalizes it to uncertain, never sent or a resend permission. Do not pretend a new durable journal exists when the store failed.
- [ ] Test SDK error/timeout/observer failure/missing receipt, original pending after wrapper failure, malformed or foreign receipt, DB failure after successful SDK response, close/revoke during request, fixed safe diagnostics, no fallback/new UUID/target. Unknown physical/native work blocks Owner release.
- [ ] Run node --test --test-concurrency=1 test/managed-outbound-sender.test.mjs test/managed-outbound-store.test.mjs plus root-selected existing sender/receipt regressions. Commit for independent review. No live send in this task.

## Phase D: concrete two-turn validation and stop

**Files:** Root records a new public-safe report under docs/superpowers/reports after execution; this documentation-only assignment executes none of it.

- [ ] Root checks prior authorization for exact fresh audience, endpoint/actor/Agent/workspace, account auth route, explicit model and real cost scope; ask Feishu only for missing concrete items. No secret/key in chat and no generic “continue development?” approval.
- [ ] If A0/A3 supplies a specific qualified owner login action, ask that action then; do not invent login URLs or infer private-home auth from existing TUI. If a hard spending cap is required but unenforceable, do not run.
- [ ] After A–C review, root schedules bounded integration/backup/build separately. Verify exact service Node/CLI/input hashes, private owner/workspace reservation and no stale orphan. No public feature flag is added to bypass this attachment.
- [ ] Two explicit harmless owner inputs only: one init contract/thread, two canonical admissions, two actual accepted provider IDs and matching terminal facts; second turn proves conversation continuity/authorized tool read without repeated legacy prompt/history.
- [ ] Verify actual original-channel sending intents/SDK receipts independently for both, no duplicate output; report envelope bytes, scope/read behavior and only provider usage actually observed.
- [ ] Revoke and stop after validation; require actual process/stdio close before reservation release. Unknowns remain orphaned/uncertain, never reexecute in legacy.
- [ ] Root reviews outcome before expansion. Fixed15min expiry and restart/no-resume limitations stay visible; permanent replacement requires a separate reviewed continuity/migration phase.

## Self-review and next dispatch

Dependency order: A0/A1 → A2 → A3a/A3b → C1 → B → C2 → D; C1 is a separate ledger/migration review, not deferred behind the route that needs it.

Spec coverage: A0 covers missing auth/config evidence; A1 covers trusted-construction local profile/record association and original authority, while actual operator provenance remains a future assembly gate; A2 covers the real cross-process commit race; A3 covers actual-process auth/custody; B covers exclusive canonical incremental input; C covers durable original-target receipts; D covers user-specific real validation. No unsupported auth method payload or storage enum was invented. Parent and worker proof types are distinct and all new source ports are named explicitly.

**Next dispatch recommendation:** A0 source-contract freezing and A1 unmounted producer are the first review units; do not hand an implementer the whole switch at once. Root may assign their independent prerequisites in parallel using its own coordination, but this worker spawns none. Missing protocol/host-source evidence is an engineering finding with a fixed unavailable state; it does not become a user failure or permission to remove gates.
