# P0: trusted managed pilot admission, authentication and incremental route

Date: 2026-11-15. **Proposed design for root review only; no implementation or live authorization is created by this document.** Companion [phased plan](../plans/2026-11-15-managed-pilot-auth-route.md).

## 1. First assignment and acceptance boundary

**Assign two bounded prerequisites first:** A0 freezes the actual Codex 0.167.0 authentication/config protocol; A1 creates the trusted-construction nonsecret profile/local approval-association producer, initially unmounted and without proving actual operator approval. A1 does not enable the existing live gates and does not need an account or model call. Review A0/A1 independently before the authentication consumer. The dependency order is A0/A1 → A2 authority synchronization → A3 same-process authentication → C1 durable original-target ledger → B exclusive ingestion → C2 receipt-based sender → specifically approved two-turn validation. C1 is reviewed separately and must exist before B can atomically persist a send target.

The first online deliverable is ONE genuinely new audience, ONE logical owner Agent, ONE approved workspace, ONE new-owned read-only Codex thread, two explicit owner messages and their correlated original-channel replies. It must initialize its short contract once and submit only current canonical input/reference IDs subsequently. Preserve the current legacy conversation and its history. This bounded pilot is a step toward permanent large-prompt replacement; passing it is not general migration, restart/resume support or unrestricted long-term execution.

Development of this path is already authorized as P0. Root reviews the proposed producer contracts before assigning source work; no new generic permission/feature-flag decision is required to write offline fixtures/code. Account use, additional cost, specific pilot audience and actual external validation require the concrete approvals in §10 if not already recorded.

## 2. Source baseline and evidence

Read-only assessment uses immutable root **5fc3d1e**, not the worktree's older source. A previous normal merge attempt conflicted only in the SDK audit report and was aborted; no root/source history was rewritten. Repository paths with line numbers in this document refer to that root:

| Evidence | Current fact |
| --- | --- |
| src/runtime.mjs:1047–1080,1594; src/core.mjs:493–499 | Online owner input still repeats ownerPrompt, recent 12 records and communication CLI instructions. Pi's shorter path does not qualify a managed Codex path. |
| src/runtime.mjs:3272–3307,3376; src/main.mjs:439–470 | ContextJournal records before legacy orca.send; starting the context service attaches this journal, not a managed online router. |
| src/context-journal.mjs:29–61 | record independently appends and returns canonical/task IDs; it is not managed admission. |
| src/context-control.mjs:24–39; src/context-worker.mjs:31–58 | Production has empty profiles, unavailable policy and strict databasePath-only initialization; trusted fixture managedOptions are not a production authority entry. |
| src/managed-provider-config.mjs:124–127; src/managed-conversation-executor.mjs:359–364 | Live resolution and the controller independently refuse non-fixture authentication. Preserve both until real proof consumers are reviewed. |
| src/codex-managed.mjs:71–125,593–621 | Fresh private CODEX_HOME, allowlisted env, fixed initialize then thread/start; no auth producer/option. An existing TUI login is not proof this process is authenticated. |
| src/codex-context-mcp.mjs:46–137; src/context-tools.mjs:12–44 | Two exact readonly tools, scope held by the service; actual registration/config/inventory checked before tools=true. No admin tools needed. |
| src/managed-executor-store.mjs:243–250,327–380 | Enrollment refuses old conversations; admission refuses source keys already journaled. Do not bypass these with scope aliases. |
| src/conversation-store.mjs:619–709,739 onward,844–857 | Durable input snapshot, submission/accepted receipts and completed result/outbox exist; outbox target currently lacks an external sending state machine. |
| src/authority-tracker.mjs:8–33,40–99,105–140 | Original tracker covers committed owner/app/brand/channel/allowlist/target/binding changes, including ABA; opaque process-local proofs cannot be serialized into a worker. |
| src/core.mjs:211–241 | Committed notifications occur AFTER disk publication. Postcommit IPC notification alone leaves a service submission race. |
| src/main.mjs:321–327 | Host call routes secrets.get/secrets.set exist, but no provider-specific account credential/refresh producer is registered; the generic API alone is not an account-export contract. |
| src/native.mjs:44–90 | The installed RuntimeClient is a transport bridge to existing runtime operations, not evidence of a supported provider-token export. Its client.js was read as text only (14011 bytes, SHA-256 ecdbad98f17e5d1a9e261e19ca11b918f6ce21641de13716f15e7b1c5f0ca7b3); no module imported or RPC invoked. |
| src/transport-credentials.mjs:378–405 | Existing project app:<projectId> lease is for Feishu credentials, not provider account authentication. |

The [architecture](2026-11-12-project-conversations-design.md) and [executor plan](../plans/2026-11-13-managed-conversation-executor.md) continue to govern privacy, no adoption/replay, single writer, receipt semantics and failed-stop ownership. This slice consumes the implemented executor/registry; it does not redo Tasks1–6.

### 2.1 Installed CLI facts, without execution

Read only the installed npm package and native binary, never user configuration/auth files. Symlink resolution is .local/bin/codex → /opt/homebrew/bin/codex → /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js. The wrapper package declares 0.167.0; the platform package declares 0.167.0-darwin-arm64. This is package metadata, not a newly executed runtime/version attestation.

| Static installed input | Bytes | SHA-256 |
| --- | ---: | --- |
| @openai/codex/bin/codex.js | 9154 | e14fc83739c13c1074b12bd1acce4010c893c7f6fbfc1593b4a31d74cabb57af |
| @openai/codex/package.json | 1082 | a673c6cd2211c83378ebd3d24f08285a94322fd6b588255396c0f675ef74b1b5 |
| @openai/codex/README.md | 3334 | ba4e1f69ff48386e72a9c5e1edaf76aad64a475c2d51af79ccba6d1128261ba7 |
| platform package.json | 517 | ae7c0ae7cd386c4d9e62b5700c91eb37cd0c4023ef20b1483d9f9e313f24c9fd |
| vendor/aarch64-apple-darwin/bin/codex | 270815376 | 030316ecfbb41f4e7946e584b0063ef333b7a36cd312ba349f2f6869e39b62cc |

The installed README describes both ChatGPT sign-in and API-key setup; it does not establish the user's account, plan, chosen billing route or private app-server auth state. The wrapper at lines215–257 copies its supplied environment and execves/spawns the platform binary. The future service should pin the native executable directly to avoid wrapper/descendant ambiguity; existing version/registry checks still apply. Hashes assume a trusted installation/filesystem, not protection against hostile same-user executable replacement.

Static binary token matches were found for account/read, account/login/start, account/login/completed, account/logout, account/chatgptAuthTokens/refresh, chatgptAuthTokens, apiKey, cli_auth_credentials_store and ephemeral. **Presence of strings proves neither request fields, stability, credential sink nor supported external-auth behavior.** No exact login payload is approved here from strings or memory.

The repository's selected fixture test/fixtures/codex-0.167.0-contract.json does not contain the complete account/login/read definitions. Its generator provenance records stable command **codex app-server generate-json-schema --out DIR** and upstream schema hashes 021462a9bacd117f4cd40c256a4888619d059cec6a65b795198d521ba660e554 / f2576ca5d46be4cfb159906264fbc173efcfcc917ea8fdc38323770e7b657b5a. It does contain InitializeCapabilities.explicitGatewayOauth, described as gateway-specific; this is not general proof of login suppression or authentication. A0 must resolve this exact gap before A3 code selects auth RPCs/storage settings. No CLI, generator, account API or network was executed during this design.

### 2.2 A0 generator characterization completed, still no eligible auth sink

The bounded assigned A0 extraction is recorded in [the auth evidence report](../reports/2026-11-15-codex-auth-contract-evidence.md), with the exact five verified input hashes, generator command/physical completion, complete output manifest and 19 passing offline schema assertions. It generated 322 JSON files (3,751,081 bytes), with both complete schema hashes unchanged from §2.1. This later generator-only run supersedes no-execution statements about the original design work; no account/model RPC or auth consumer ran.

Actual public wire shapes include apiKey, managed chatgpt and chatgptDeviceCode login, account/read, cancel/logout and gateway-specific OAuth. **chatgptAuthTokens is explicitly internal-only and must not be chosen as a public memory-only exchange.** configRequirements/read enumerates file/keyring/auto/ephemeral but does not prove the effective config key, backend write behavior or cleanup. Config itself permits extra properties and does not explicitly type cli_auth_credentials_store. account/read lacks a required stable account ID; login-completed lacks required login correlation. Freeze these limits rather than invent stronger receipts.

A0 completes schema characterization with auth_contract_unqualified/credential_storage_unqualified for A3: root needs separately pinned primary-source backend/configuration/lifetime evidence before selecting an eligible route. There is no qualified authMethodId/storage choice or live readiness capability yet, and no concrete user login action follows from this source gap.

### 2.3 Pinned source follow-up: smallest recommended interactive branch

The [bounded source report](../reports/2026-11-15-codex-auth-storage-source-evidence.md) ties installed 0.167.0 to official commit 086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a using the annotated release tag, matching full schemas and native embedded commit identity. It supplies the missing conditional semantics: cli_auth_credentials_store is a real config key; effective Ephemeral selects a process-local Map, bypasses persistent commit locks/fallback, and is used by managed device-code token save/refresh. Stronger managed requirements can override configured mode. This closes the primary-source lookup gap, not the actual producer qualification or all-process no-secret-write proof; see the report for exact hashes/lines and limits.

Recommend public account/login/start(type=chatgptDeviceCode) with explicitly effective ephemeral storage on the same private owned app-server. Interactive login obtains credentials inside that child; it need not implement the optional host-secret export/custody branch below. Root must scope A3's next assignment accordingly after review. Correlated actual loginId/run/authority, effective config acceptance, intended-account/operator provenance and physical cancellation/stop remain necessary; no consumer or live gate changes occur here. The source-only experimental optional account/read.workspaceRouting is not a new stable required account-ID contract. No challenge exists yet and no user login is requested.

## 3. Options and selected path

1. **Recommended: new-owned app-server + qualified auth exchange on THAT transport + trusted approval + exclusive route.** Reuses owned ledger, registry, MCP and result reducer; never imports old TUI auth/history or invents readiness. Authentication method is chosen only from A0 evidence and an already-approved account route.
2. Reuse the interactive TUI account/session: not selected. There is no qualified same-owner bridge or provider credential export here; sharing CODEX_HOME or copying auth.json does not create one.
3. API-key-only immediate activation: not selected as a default. A supported key exchange may be the smallest A3 implementation if that account/billing route is approved, but changing a subscription workflow into API billing is a real user decision. No automatic fallback.

Keep schema extraction, private authority/profile production, authentication, routing and outbound ledger as separate reviewable commits. Stop at any unsupported wire/storage contract with fixed provider_auth_unavailable and a precise evidence finding; do not bypass it with mode=fixture or auth=ready.

## 4. A1: trusted profile and approval producer

### 4.1 Nonsecret manifests and private proofs

Proposed new modules:

- src/managed-pilot-profile.mjs: immutable trusted manifest validation; no environment scanning, arbitrary file loading or secret reads.
- src/managed-pilot-authority.mjs: consumes the already-created original tracker, the real Core Store and the real Owner; produces private approval handles and transition fences.
- A1 receives profiles and approvedRecords ONLY through unmounted trusted construction; it does not add Core Store collections, persist approvals or implement an operator approval entry. Actual operator approval provenance is a separate future assembly gate, approval_source_unqualified until proved.

A Profile record has exactly profileId, revision, provider="codex", providerVersion="0.167.0", executableIdentity={realpath,sha256}, modelId, contractVersion, contract, accountRef, authMethodId and costApprovalId. The trusted constructor owns the actual executable/model/contract values; model/IPC args cannot replace them. Contract ≤8192 UTF-8 bytes, IDs ≤512 bytes, modelId ≤200 bytes, canonical realpath ≤4096 bytes; no unknown keys/accessors/proxies. contract is short role/audience/tool behavior, never the communication CLI directory, project history, auth metadata or user body. No magic "latest" model or ambient config fallback. accountRef is a nonsecret approved account reference, not a token.

An Approval record has mandatory status="approved"|"disabled"|"revoked" and binds approvalId, approvalRevision, decisionRef, scope={projectId,channelId,agentId}, sourceAudience={externalChatId,chatType}, actorId, endpoint={endpointId,appId,brand,ownerId}, targetId, bindingRevision, workspaceRealpath, profileId/profileRevision, contractVersion, costApprovalId and maximumExplicitSubmissions=2. For A1, decisionRef is audit metadata only: neither its value nor persistence proves an actual operator decision. approvedRecords is captured, validated and privately copied once at trusted construction; this establishes only a local record association and current original authority. A1 does not prove who approved it, and no public DTO/MCP/IPC constructor can mint a record/proof. A future actual operator/verified-owner producer and its assembly must prove that provenance independently before any live use; otherwise approval_source_unqualified. Raw resources/credentials and opaque proof objects are never persisted.

Internal API (future implementation, not an existing interface):

- createManagedPilotProfiles({records}) → frozen registry: get(profileId) returns an immutable validated manifest.
- createManagedPilotAuthority({store,tracker,owner,domain,profiles,approvedRecords,retire}) → producer.
- producer.capture({approvalId}) → opaque frozen local approvalProof; producer.assertCurrent(approvalProof) → immutable approved projection.
- Input/source admission is not an A1 API: B's qualified Runtime producer captures the original verified connection/attempt/event and obtains a private input receipt; public JSON events cannot mint it. The route consumes that receipt with producer.assertCurrent(approvalProof), derives fixed scope/sourceKey/body/reference identities and never trusts model-supplied chat/actor/endpoint.
- producer.transition({approvalId,status}) → private local lifecycle transition, never minting/reapproving an approval; producer.retire(approvalProof,reason) synchronously fences the handle before requesting owned cleanup; close() retires all. The producer is unmounted and none of these ports is a public administrative DTO API.
- Private provenance exports accept the actual producer/handle identity via WeakMaps; no shape-correct Boolean/DTO may mint a proof.

capture requires a current original tracker proof and a constructor-associated record whose status is approved; this is not actual operator-approval provenance. It pins every listed identity and the profile revision. assertCurrent uses that exact original tracker proof, Owner active state and the immutable approval/profile association, never a new current proof recaptured after awaiting. Application absence of brand uses the existing effective Feishu default; unsupported brand rejects. Missing bindingRevision is interpreted by the existing Runtime semantics as0 (nonnegative safe integer), without making a committed null→0 transition restore an old tracker proof. An implicit owner target does not require invented targets/defaultTarget fields; later Runtime source/sender binding uses the actual same connection object and options.appId, not fictitious top-level connection.appId/brand. Group requires current allowlist; p2p requires exact verified owner-chat provenance. No shared peer read is silently granted.

Committed A→B→A retires the old handle permanently through the original tracker. Profile/account/cost approval changes also retire dependent handles through this producer's private association; this is not a second project-authority tracker. Lifecycle rules are exact: approved→approved is idempotent only for the identical immutable record; approved→disabled/revoked is allowed; disabled→disabled/revoked is allowed; revoked→revoked is allowed; disabled/revoked→approved and revoked→disabled are refused. Identity changes under an existing approvalId conflict rather than reapprove; no revision increment, copied JSON or fresh capture revives a retired record. Boot-local proofs are not restart adoption: future durable metadata is auditable only and requires a fresh genuinely qualified operator attachment and eligibility check after restart. Existing old enrollment/session/reservation rules remain unchanged.

### 4.2 Cross-process authority is a real implementation gate

Original opaque proofs stay in the parent. A plain worker snapshot/version integer alone is not authority; a callback check in a different process cannot synchronously call the original tracker. Choose the following **precommit retirement barrier**, rather than claiming postcommit notification is sufficient:

1. Narrow trusted Core Store beforeCommit port receives frozen, descriptor-safe before/candidate snapshots AFTER the draft callback and validation, BEFORE disk publication; no model/CLI port can install it. Seal a private canonical candidate first: hook code and a retained original draft reference cannot mutate the bytes/state being authorized. The actual serialized bytes and published in-memory snapshot must come from that same private candidate, with emergency blocked metadata validated before resealing.
2. Affected projects are derived using the original AuthorityTracker's projection field list via one internal shared helper in src/authority-tracker.mjs, not a copied allowlist or second tracker. Include profile/approval transitions explicitly.
3. Producer synchronously closes affected local handles/issuance before its first await, then sends a per-boot, per-approval retirement through the exact owned context child. Worker synchronously fences new opens/auth/submit/tool grants and revokes old grants before acknowledging. Status/retire/stop bypass waits for model completion. Receipts are bound to exact child/boot/approval incarnation and cannot revive an epoch.
4. Start one fixed monotonic 5,000ms retirement-ACK deadline at local fence creation, never refreshed by progress, retries or callbacks; only a valid exact-boot acknowledgment received before that deadline permits a normal authority-changing commit to publish. No callback can grant another request between final local guard and actual captured IPC send. Existing admitted work is retained as such, not "not submitted."
5. Lost/failed/late acknowledgment or the fixed deadline is authority_sync_unconfirmed: local issuance remains closed; initiate owned stop, retain unknown process/request/resource ownership, and refuse any new managed use. A security revoke must still be recorded locally via the explicit emergency durable commit outcome of the current transaction, with the affected managed scope permanently blocked. That persistence does not await physical stop, cleanup, a model, the original pending ACK or another queue containing that work; launch owned cleanup independently and retain its receipts. If persistence itself fails, report durability_unknown and retain the synchronous local fence/ownership rather than claim a durable revoke or stopped. That path cannot change owner/app to a new usable scope without a new qualified attachment.
6. Store commit failure does not unretire old handles or auto-resume the service. After successful commit the original tracker observes the real new state; any fresh scope needs a new operator-approved attachment, not regrant by fingerprint equality.
7. Parent disconnect or producer close fences all attached worker scopes; already-admitted external inference cannot be unsent. Stop confirmation and workspace release still require the actual registry receipt, never IPC ACK or TTL.

The precommit hook/emergency path are **proposed narrow Core Store contracts requiring independent review before A2 implementation**, not existing APIs or permission to weaken security-revoke persistence. The hook must not call/await another Store.transact (that would deadlock behind the current transaction); it returns a fixed fence outcome to the current transaction, which validates any forced blocked/revoked metadata again before publication. Hook failures may neither restore an old managed approval nor suppress a security revocation; ordinary owner/profile changes can publish only with affected managed approvals remaining retired when the remote fence is unknown. Failure to prove all mutation paths (including approval/profile changes) pass the barrier leaves live policy unavailable. A1 only produces/locally retires handles; A2 provides and tests the cross-process barrier before routing is mounted.

## 5. A0/A3: real provider-auth producer

### 5.1 Exact contract gate

A0 is a small, offline contract-freezing task, now characterized as recorded in §2.2: run only the known stable schema-generation command in an empty private temporary home with a bounded child and no provider/model/account request. Freeze method-discriminator-reachable request/response/error/event definitions needed by the selected account-read/exchange route, plus cancel/logout/refresh where supported and effective auth-storage configuration, wherever the generated artifact actually defines them; record file hashes, flags and unsupported branches. Do not guess Rust type names or payload fields. Full generated artifacts must stay out of customer data and be bounded to 32MiB total; stdout/stderr 16KiB combined, ≤10s, actual exit and pipe close before deleting temporary files.

If the stable output does not define a usable account readiness/exchange/storage contract, return auth_contract_unqualified with the missing item and obtain a pinned primary-source contract in a separate bounded source task. Binary strings, an existing desktop login and a new private wrapper are not substitutes. This is an engineering dependency, not a request for the user to paste a secret or log in blindly.

### 5.2 Same actual process, before thread/start

Future src/managed-provider-credentials.mjs owns the dedicated profile-scoped host-secret source (where that selected method needs one); src/managed-provider-auth.mjs owns the credential lifetime; src/codex-provider-auth.mjs maps only the A0-qualified wire methods. Narrow openCodexSession internal construction supplies an opaque authenticated-start capability, not a public auth DTO or arbitrary request callback.

Proposed internal API:

- Parent createManagedProviderCredentials({owner,domain,approvals,profiles,hostSource,completionScope}) provides capture({profileId,approvalProof}) → local opaque credentialLease, withCredential(credentialLease,dispatch) → owned custody-completion Promise, retireProfile({profileId,reason}) and close(). Only the trusted captured dispatch receives the secret and must return primitive void; its invocation/IPC completion is not model/auth/physical-stop completion. The key is privately derived, never a caller key.
- Parent createManagedProviderAuthBroker({owner,domain,authority,profiles,credentialSource,attachment}) provides prepare({approvalProof,profileId}) → parent-local opaque lease OR fixed waiting_credentials/approval_required; this says only that a qualified credential route is available.
- Service createCodexProviderAuth({attachment,profileRegistry,clock}) provides bindRun(privateCustodyReceipt) → a DIFFERENT service-local opaque authLease, then consume(authLease,{transportIdentity,privateHomeIdentity,registryIdentity,sendQualifiedAuthRpc}) → authenticated-process proof after readiness on THAT transport.
- Service assertCurrent(authLease,processProof) → void; both parent/service revoke their own local lease and synchronously fence further use before owned stop. The exact-boot A2 attachment alone issues privateCustodyReceipt; no parent opaque object crosses IPC or is accepted by DTO shape.
- A trusted operator auth action may expose only fixed status/challenge kind and expiry; the qualified host UI handles account interaction. No raw credential/challenge payload enters ordinary Feishu messages or model inputs.

The actual adapter sequence becomes registry launch reservation → version probe → private 0700 home/config → same app-server initialize → qualified auth exchange/readiness → validated config/MCP inventory → fresh thread/start → ready. No separate helper process's login receipt is reused as proof of this app-server's auth. No thread/start or turn/start occurs before auth proves the approved credential-source/account association and method on this process. If the qualified response exposes account identity, compare it exactly; if it exposes only auth mode, do not invent a remote account ID: A0 review must explicitly qualify the approved credential-source binding plus provider acceptance as the account evidence, or keep account_identity_unqualified. A contradictory returned account identity always refuses. Authenticated readiness alone is not a session/accepted/stop receipt.

Readiness claims are limited by A0 semantics: if account/read only reports cached/local configuration, processProof records process_auth_configured, not upstream_auth_verified. Only a documented provider verification result or the later approved real successful turn can establish remote access. A qualified local proof permits that bounded approved attempt; it is not a promise the account/model/billing is valid forever. An authentication failure produces a fixed blocked result, no invented accepted/completed evidence and no automatic retry.

The new auth payload crosses only a dedicated, fixed private parent/service custody channel bound to an already-owned child, request ID, approval incarnation, profile/account revision and purpose. It is not part of public init/managedEnroll/Dispatch args, HTTP/MCP schema or a filesystem config path selected by a caller. Parent captures the original shared authority and secret-source lease, registers work BEFORE access, makes final synchronous current checks, and sends only the fixed requested auth payload via the captured owned IPC boundary; service validates its attachment before its qualified auth RPC. The A2 barrier prevents later commits racing this handoff. Metadata and actual secret-read/send settlement remain separate owned jobs.

Do not reuse app:<projectId> Feishu leases. For an explicitly approved key-based flow, the concrete existing entry is captured host.call("secrets.get"/"secrets.set") at Main:321–327, behind a NEW dedicated provider:<profileId> credential adapter and trusted operator entry; it needs its own version/intent/read/settlement provenance, not a raw call relabeled as ready. The actual Main host-source/Owner/bootstrap/completion association must be qualified: src/credential-bootstrap.mjs explicitly supplies offline construction, and Main:1714–1727 requires a real bootstrap proof; neither can be repurposed as a production provider proof from a fixture or void host reply. If root lacks a qualified real source, report credential_source_unqualified and assign that exact source producer rather than bypassing it. An interactive qualified flow instead starts only from its explicit flow approval and obtains account completion on the owned transport; no fabricated preexisting secret is needed. Implement the selected source with separate profile/account revision; no string key/secret-manager alias becomes an authority proof. If a supported ChatGPT external-token source is absent, classify it unavailable; do not read ~/.codex, copy auth.json, query an existing browser/TUI, inherit tokens or silently switch to API billing. An API-key exchange is eligible only with its A0 schema and approved account/cost route.

**Credential sink:** prefer A0-proven memory-only/ephemeral account storage in the actual app-server; an existing supported OS secure-store route is also eligible only if A0 proves its dedicated namespace, account association and revoke/cleanup semantics, followed by root review. This does not authorize reading/exporting the user's existing TUI/browser auth. Static occurrence of "ephemeral" does not qualify that setting. If the pinned supported route necessarily writes plaintext auth credentials, stop with credential_storage_unqualified and a specific source finding before implementing it; no new disk auth cache is approved here. Existing service config may store only bearer env-name/MCP endpoint, never bearer value/provider credential. JS/RPC strings cannot be guaranteed erased; owned byte buffers can be zeroed and references dropped after settlement, while uncertainty retains ownership until actual process close. This is not same-OS-user confidentiality.

Local capability retirement is not an upstream account logout/revocation guarantee. Do not log out a shared account or delete another runtime's credentials on stop; use remote logout only if A0 proves its isolated scope and that action is specifically approved. Unsupported refresh/cancel is handled by fenced close and retained uncertainty, not a guessed RPC.

Credential max64KiB and auth metadata max8KiB are local budgets, not claimed provider limits; refusal is explicit and never truncates. Protocol request deadlines retain existing transport bounds; an approved interactive challenge can wait at most 5min, without holding a credential namespace or control queue and without refreshing the original MCP/session grant deadline. The fixed 15min grant still governs open/use/stop, and there is no transparent token/thread renewal in this pilot. Expiry, account/profile change, authority retirement, disconnect and close stop new publication/submission immediately; confirmed/unknown physical cleanup is retained separately. A lost auth response never means ready and never authorizes a business retry.

A live config cannot be enabled by deleting line363 or setting auth=ready. Only after A0/A1/A3/A2 review may providerConfig accept a genuine local auth capability and the controller/adapter consume its same-process proof. Fixture mode remains a trusted test constructor only. Images/resume/compact/reset/mutable workspace capabilities stay unavailable.

## 6. B: exclusive incremental Runtime admission

### 6.1 Audience activation fence before enrollment

SQLite emptiness alone is not freshness. Runtime first persists Core events/messages/deliveries (src/runtime.mjs:1570–1636), while flush later awaits ContextJournal.record before publishing contextRecord (src/runtime.mjs:3272–3286). A paused append or its lost reply can leave a legacy delivery in Core while SQLite still appears empty. All legacy statuses, including completed/blocked/cancelled, count as prior use; no status rewrite can make the audience fresh.

Before managed enrollment or new input permission, the future B producer must synchronously fence **that exact audience** (original project/endpoint/app/chat/channel/actor/Agent/target plus current original-authority proof). Persist a local activation intent while keeping issuance closed. Block new legacy admission/sessionInput/prompt assembly and legacy flush/journal/send for that scope, including final guards inside their actual transaction/append/send closures; do not just switch a flag after an awaited check. Retain every previously admitted parent operation/legacy delivery and its original physical/journal receipt. Earlier work may have already crossed an external boundary and cannot be undone or relabeled. A fixed monotonic 5,000ms activation-fence receipt deadline bounds waiting for local admission/flush barriers; never await model completion/stop to make the activation decision. Any retained/unknown in-flight work refuses activation and stays owned, even if SQLite is still empty. Late replies can update only their original legacy receipt, never create managed permission.

Under the closed fence, reconcile Core messages/history, events and deliveries **and** the real SQLite canonical/tasks/dispatches/enrollments/reservations for that exact audience. Resolve source/target provenance, including completed legacy work, duplicate keys and an append whose reply was lost. Missing/ambiguous/pruned attribution, storage failure, nonempty prior use or unknown barrier receipt yields activation_nonfresh/activation_unconfirmed and no enrollment. Do not clear records, drain them into managed execution, adopt a journaled task, generate scope suffixes, relabel legacy as managed or use a copied empty DB. New arrivals during activation get a durable blocked disposition, never a legacy fallback or automatic later replay.

Only proven empty state in **both stores**, zero retained legacy operations and current authority allow a private activation receipt. Its final publication/enrollment guards must revalidate the same fence, Core/source generation and exact SQLite result, with no intervening opportunity for legacy admission/flush; reopening the old lane invalidates the receipt. Persist the future B disposition/fence linkage before cross-store enrollment; response loss/restart retains activation_unknown and cannot auto-enable or adopt. An absent/failed durable activation record never authorizes execution. This is a new B integration/migration review requirement, not A1 approval persistence or an already implemented port.

Mandatory regression: commit a legacy Core message/event/delivery, pause its ContextJournal append **before SQLite commit**, start activation, and show zero managed enroll/submit even though SQLite is empty; release or lose the append reply in both orders and show no second submission or freshness revival. Also hold an earlier legacy admission/flush across the fence, test all Core statuses/ambiguous event attribution and authority ABA, and prove an actually unused audience with no in-flight work can activate. No old conversation is erased or imported.

### 6.2 Exclusive new input route after activation

At the verified inbound identity boundary, after canonical source/ID checks but BEFORE runtime.mjs:1554 media dispatch, :1556 legacy text normalization/length checks, :1557 sessionInput and any legacy prompt delivery or ContextJournal.record:

1. Match one registered approval using current owner/endpoint/chat/Agent/source authority. Within that approved audience, commands, media, recovered historical messages, unknown reply routing and an exhausted two-dispatch budget produce a durable managed-blocked disposition, never a legacy fallback or /clear side effect on the old TUI. Only unenrolled audiences retain ordinary legacy routing. The pilot does not claim to implement managed /compact or /clear; operator stop uses the existing qualified private stop path.
2. For this single-endpoint pilot, preserve the CURRENT store key: sourceKey is the verified original messageId inside the fixed projectId/channelId identity; require messageId and do not substitute eventId, a newly prefixed hash or a fabricated scope. Store the verified app/endpoint/chat provenance and eventId separately. A tenant ID may be recorded only if actually verified; no guessed tenant joins or cross-endpoint observation merge is introduced. Sender/chat values come from the verified event and approval, not model args/current UI selection.
3. Claim/persist route disposition for that source before any cross-store await: managed intent with immutable approval/target, or legacy. Known managed, pending or unknown managed receipt NEVER falls back to legacy. Repeated source uses the original route, including after disabling pilot.
4. Service admission atomically counts new distinct dispatches against this approval's maximum of two; duplicate returns do not consume another slot, while rejected/unknown admissions do not open fresh submission capacity. Send managedDispatch before any ordinary journal append: after C1 migration, service atomically appends canonical/task/dispatch/original send target; response loss is queried by the same stable key, not a second submission permission. Existing journal keys remain rejected, not adopted.
5. Provider items come only from ledger current+reference IDs via buildInput. Short contract is confirmed once per actual new thread/generation. No ownerPrompt, recent history, full command directory, CLI capability token or auth payload is added.
6. Route receipt is an admission receipt; acceptedCursor advances only on actual matching accepted ID, result only on terminal identity. Runtime's legacy bootstrap/follow-up/polling cannot inject into this managed scope. The original unrelated legacy conversation remains unchanged.
7. Fixed original actor/channel/app/endpoint/target/profile/authority references are rechecked at admission and every asynchronous boundary; superseded approval or source conflicts block visibly. No fabricated fresh channel/Agent suffix may make an old conversation appear eligible. A disabled/retired managed scope remains blocked for its already-classified sources; changing enable state cannot replay them through legacy.
8. UI/status uses explicit managed states, source/dispatch IDs and local result/pending delivery, never sent from completed. No broad public enable flag or model/admin MCP command.

Proposed source files: src/managed-runtime-route.mjs plus narrow Runtime incoming/flush decisions, Main trusted composition, Core Store route-disposition validation, ContextControl/Process dedicated private attachment, managed-executor-store atomic target admission. New tests must cover crash/response-loss at BOTH JSON route-store and SQLite admission boundaries: never execute both routes, never consume a one-shot provider permission twice. Existing unenrolled inputs use the unchanged legacy branch.

## 7. C: separately reviewed original-target outbound ledger

Do not bolt completed result onto Runtime.deliver or infer sent from matching text/time. Keep provider completion and Feishu delivery as separate facts. First ship durable ledger/migration offline, then connect the captured current project REST send under the original endpoint authority; it does not require finishing unrelated WS/native/image work.

Propose a separately reviewed **SQLite v4→v5 migration** after checking root's actual version at assignment. No schema change is authorized by this document. Keep at most two pending known-receipt completion records of ≤8KiB each for this pilot; capacity is reserved before SDK invocation, loss of persistence is explicit and never a success. Persisted existing outbox/result size bounds continue to apply. It preserves every existing row atomically and adds:

- managed_send_targets: dispatch primary key, immutable JSON of approved project/channel/Agent/conversation/owner/app/brand/endpoint/externalChatId/chatType/target binding/version plus original source identity and approval reference.
- managed_deliveries: outbox primary key, unique logical key, state pending|sending|sent|uncertain, attemptId, attemptedAt, fixed target hash/reference, externalMessageId, receiptId, blockedCode and a durable validated-receipt record sufficient for idempotent commit recovery; no provider auth/MCP secret.
- The original managed_outbox stays the local completion intent; a joined delivery state supplies actual transport status. Preexisting pending rows without a qualified target are blocked, never backfilled from current desktop selection.

Exact transitions:

- Create pending only from matching local completion + immutable admitted target; one managed-turn final logical key.
- Recheck original shared authority, current exact connection/app lease, endpoint and audience; commit pending→sending with one attempt ID BEFORE captured actual SDK send.
- Only a confirmed current invocation permission with shouldSend=true can call once. Commit-before-response-loss means send=0 and retained sending/uncertain, not a new attempt.
- A validated actual SDK message ID on the original request records sent; late auth loss cannot erase a real receipt. Commit its exact validated receipt in the delivery transaction; a lost commit response is reconciled by the same attempt/receipt key, never another send. If persistence actually fails, retain the bounded known receipt in the owned completion record, expose durability_unknown and keep the prior durable sending attempt blocked; do not claim a new durable journal magically survived a failing store. Restart without a committed receipt treats the original sending intent as uncertain.
- Timeout, transport loss, missing/malformed receipt, crash after sending intent or SDK observer uncertainty → uncertain; no resend/new UUID/recipient swap. Read-only diagnostic candidates cannot convert it to sent.
- Stop/revoke blocks future sends; already-admitted external effects remain auditable. Physical drain/Owner release does not follow from a timer or a local status write.

Proposed src/managed-outbound-store.mjs and src/managed-outbound-sender.mjs consume immutable outbox/target and an exact, owned REST invocation port; schema migration belongs to ConversationStore's canonical transaction. Use the existing validated Feishu send payload/UUID behavior and receipt boundaries, not an arbitrary URL/chat proxy. This sender requires the same observed-native-request ownership guarantees as the reviewed REST integration; unknown underlying work remains owned even if its private wrapper rejects. No fake sent/callback or alternate delivery path.

## 8. Required qualification, by layer

A0: exact stable auth/config schemas or an explicit unsupported finding; hashes/provenance, no implied experimental support.

A1: unmounted trusted-construction records plus actual temporary Core Store/original tracker; mandatory approved/disabled/revoked status, exact absorbing transitions and metadata-is-not-approval countercontrols; forged/cross-producer proof, owner/app/brand/endpoint/actor/chat/target/workspace/profile mismatch, ABA, disabled approval, close/reentry, failed persistence, same authorized default owner/brand positive controls. No real credentials.

A2: actual parent Store/tracker + separate fake context child; pause immediately before service turn/start, change owner/app/allowlist A→B→A before commit, prove fence ack precedes commit and zero later sends; lost ack emergency revoke persists blocked and retains unknown resources; no long model/credential queue cycle, no stale proof regeneration.

A3: same owned fake app-server + real transport/registry; auth before thread/start, exact account mismatch, source missing/expired/revoked, login/refresh response loss, credential absence from argv/config/DB/model/logs, memory-sink evidence, fixed-time cancellation, delayed open and failed close retaining ownership. Actual known accepted/result facts are not rewritten on auth failure.

B: two real temporary ledgers, controlled provider, exact source route: duplicates, append/reply loss, canonical conflict, 100/1000 old rows, two controllers/workspace aliases, private/group isolation, unsupported input budgets, current input unchanged, initial contract once, no legacy send/journal injection. Never use a fixture Boolean as authority.

C: real temporary SQLite migration/rollback/reopen; attempt persistence and response-loss faults, one SDK invocation, original-target retention, real/late receipt versus error/unknown, DB failure after SDK receipt, revoke/close races, no current selection/fallback replay. Existing old pending/uncertain deliveries untouched.

No current test was run. Future execution is serial and targeted per the plan; root chooses integration windows. Passing fakes does not approve real account auth, model costs, OS process lifetime or platform delivery.

## 9. Real two-turn evidence and rollback

Only after independent review of A–C and concrete approvals:

- Record pinned service Node/CLI/model/account-reference/profile/approval/cost scope and a fresh audience with no old ledger/session conflict; never log credentials.
- Use two owner-controlled harmless text requests, maximum two explicit submissions, one new process/thread, one short contract receipt; second request tests retained conversation state and uses a bounded scoped read only when needed.
- Record source→route→canonical→dispatch→submission→actual accepted thread/turn→terminal→original sending attempt→validated message ID for BOTH turns.
- Verify the second input excludes rule/history/CLI duplication; read-tool output is bounded and audience-scoped. Report actual envelope bytes and any provider usage actually exposed, not guessed token/cost savings.
- Fixed 15min expiry and lack of resume are visible. Revoke/drain after the two-turn pilot; retain state and receipts. Unknown stop keeps reservation/orphan and blocks another process.
- Rollback is disable approval + revoke scope/auth capability + confirmed stop/retained orphan; never restore old JSON snapshots or route the same unknown source back to legacy.
- Permanent production replacement additionally needs reviewed restart/auth-renewal/compaction and migration semantics; no fake continuity by silently opening another thread.

## 10. Concrete user decisions versus engineering work

Already authorized: highest-priority P0 design/development; offline fixtures/TDD after root assignment; new-owned/read-only first slice; preserving legacy/history; current-only input and scoped tools; engineering decomposition. Do not ask whether to continue coding.

Infer from an existing explicit approval when present: project/owner endpoint, workspace and intended audience, provider preference, account/model/cost limits. Validate actual binding when composing; this document read no live state and cannot assert those records exist.

Ask through root's Feishu channel only for genuinely missing concrete items:

1. Which exact fresh audience/Agent/workspace may perform the two-turn pilot, if not already approved; make clear old private history is preserved and not automatically imported.
2. Which approved Codex account and authentication route (existing supported ChatGPT entitlement versus separately billed API credentials), exact model and permission for two real turns plus needed read-tool/inference activity; two turns is not a hard monetary cap, and current pricing/account entitlement was not researched here.
3. If the pinned qualified auth flow returns a specific owner-action requirement, ask the user to complete that exact supported official/host login action. Do not ask to paste any token/key into chat or to log in blindly before the bridge exists.

The missing auth schema, custody/lifetime implementation, policy relay/barrier and sender migration are engineering tasks, not user failures. If the user requires a hard spend ceiling and the qualified provider/account cannot enforce it, do not run the live pilot under a pretend dollar limit. No new generic OS sandbox or separate-user deployment requirement is introduced; existing same-user trusted-code limits remain honest.

## 11. Self-review and status

The recommended path has explicit subphase boundaries, exact proposed ports, source-backed gaps, an emergency-revoke race boundary and a separate outbound migration/receipt task. A0's auth_contract_unqualified is a concrete closed dependency, not permission for implementers to guess missing API fields. No production source was changed and no tests, process probes, native CLI/provider/Electron, credentials/state reads, network/model, build, install or deploy action was executed. Only these new spec/plan documents may be committed; root review precedes implementation assignment.
