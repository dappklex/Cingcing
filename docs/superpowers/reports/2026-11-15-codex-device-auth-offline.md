# Thin Codex device auth: offline unit

Date: 2026-11-15. Scope is the specifically assigned unmounted interactive unit, not the rest of A3. Design/source inputs: [pilot design](../specs/2026-11-15-managed-pilot-auth-route-design.md), [pinned source investigation](2026-11-15-codex-auth-storage-source-evidence.md), [A0 schema evidence](2026-11-15-codex-auth-contract-evidence.md).

## Delivered API and private contracts

Only new files:

- [src/codex-device-auth.mjs](../../../src/codex-device-auth.mjs)
- [test/codex-device-auth.test.mjs](../../../test/codex-device-auth.test.mjs)
- [private fixture](../../../test/fixtures/codex-device-auth.mjs)
- This report.

`buildCodexDeviceAuthConfig(requirements)` validates bounded descriptor-safe JSON with the **actual A0 requirements response shape**. It requires explicit `requirements.cliAuthCredentialsStore` = null (no required override) or ephemeral, plus an explicit allowedLoginMethods list containing chatgpt and only known methods. Missing/null requirements, absent fields, denied/unknown modes and empty/unknown methods refuse. This is intentionally a conservative consumer subset of upstream optionality. It returns only this fixed nonsecret text:

```toml
cli_auth_credentials_store = "ephemeral"
forced_login_method = "chatgpt"
```

It neither writes config nor proves effective policy. No invented effective-mode/account-ID field is read from config/read. The other export is:

```js
createCodexDeviceAuth({
  transport, requirements, assertEligible, onChallenge, checkAccount,
  clock, grantDeadline,
}) // -> {start, status, cancel, revoke, close}
```

All ports are captured only at trusted construction. Transport's own data properties supply one opaque incarnation object and captured subscribe/request/assertCurrent/close functions. This is an explicit **new unmounted private port**, not a claim that existing CodexStdio, a DTO or a real registry already implements/proves it. No production consumer imports this unit. One incarnation can construct only one auth unit, including after close; no reset/retry method. Different facades cannot reuse the same incarnation object. Fresh objects are not proof of genuine distinct processes; actual registry/assembly qualification remains separate.

- `assertEligible(fixedConfig)` is a mandatory synchronous primitive-void assertion from the future trusted assembly, checked before actual request/publication and after awaits. It must bind the actual effective config/policy/authority/child. The fixture's assertion is synthetic only. Missing it, returning a proof DTO/true/native Promise or throwing refuses before auth-start. It is **not** a new public proof issuer or a stable upstream field. Current required-mode precedence, policy acceptance, authority ABA notification and exact actual-child association are not implemented here.
- `transport.subscribe(fn)` synchronously installs the source callback and returns a synchronous primitive-void unsubscribe function. It delivers `(notification, originalIncarnation)` from the captured source; that second argument is private local source metadata, never an upstream JSON field. `transport.assertCurrent(incarnation)` must synchronously assert exact current child. Initial/post-login `account/updated` may be processed but never substitutes for correlated completion. A changed account mode fences the flow. This selected unit is not a general app-server RPC/event dispatcher: unsupported notifications fail closed; later adapter qualification must supply its exact scoped notification subscription.
- `transport.request(method, params)` is called through the captured function after final current checks, with no intervening await or mutable property lookup. It supplies an **already producer-owned, observable native Promise** for that specific original request result; request-ID parsing/correlation below this port is not implemented/proven by the unit. Each original is registered before invocation. Start is exactly account/login/start(type=chatgptDeviceCode), followed only after matching success by account/read(refreshToken=false), and at most one exact loginId cancellation while that login is still pending. There is no account/logout or business/thread/turn request.
- `onChallenge({loginId, verificationUrl, userCode})` is a trusted synchronous primitive-void private callback. It alone receives the canonical frozen challenge. URL must equal the pinned default source-derived https://auth.openai.com/codex/device; loginId must match the source's canonical UUIDv4; userCode is nonempty printable text, at most256 UTF-8 bytes, never trimmed/truncated. These are local conservative consumer limits, not upstream schema claims. No generic event/status/result/logger/model/DB route receives the code. Real operator interaction/approval provenance is not supplied by the fixture.
- `checkAccount(canonicalAccountRead)` is an explicit synchronous primitive-void predicate, after strict stable ChatGPT account shape validation and before final current checks. The fixture checks a synthetic email and mode; it does not prove an actual account/workspace ID or operator choice. Missing account, requiresOpenaiAuth=false, a mode-only body, malformed plan/type, a contradictory predicate or reentrant revoke refuses. Experimental workspaceRouting is not consumed; no credential/token getter exists.
- `transport.close()` must be an already producer-owned observable native Promise fulfilling **raw undefined** only after original process exit and all pipe closes. The fixture independently controls fake exit and fake pipe closure before producing that receipt. This is not OS/process qualification. A signal, cancel ACK, `{stopped:true}`, rejection or timeout is not a valid physical receipt.

`start()` returns the same privately rejection-owned Promise on duplicate calls; it never issues another start. Its only success data is `{status:"auth-flow-completed", configuration:"configured", productionEligibility:"unqualified"}`. This is a local flow fact, **not** an opaque production readiness capability and not a live gate input. The local configured account predicate/authority/config/process producer gates still need qualification before any future adapter consumer. `status()` carries only fixed status/code, historical flowCompleted, physicalStopped, retained counts and cleanup confirmed/unconfirmed; it contains no challenge, email, raw error or credential.

## Ordering, bounds and ownership

Subscription precedes auth-start. Completion must have the exact start result's loginId and original incarnation; missing/wrong/unsolicited success cannot authenticate. One early completion during the actual start invocation can be retained until the original start receipt proves its ID; a second early completion refuses. Duplicate matching terminal notifications do not create another account read. Normal account-updated metadata cannot itself trigger that read. Failure/revoke/close is absorbing; late success cannot publish a challenge or configured result, including after a local regrant. Callback reentry closes/revokes before any subsequent publication. A previously returned local completion fact remains historical when a later account change retires its use.

The auth deadline is fixed at construction +300,000 monotonic ms. The original trusted grantDeadline is supplied, capped at construction +900,000ms and never regenerated by start/progress/account checks. Both timers are armed before async work; auth completion clears only the auth timer, while the original grant still fences/stops the child. Shorter grants govern pending auth too. Clock rollback/nonfinite time fails closed. Expiry and explicit cancel/revoke/close synchronously fence, clear timers, remove the subscription where confirmed, optionally issue the exact pending-login cancel, and independently request owned physical close. They do not wait for model/request/close work.

Raw source results are validated inside the captured **first intrinsic Promise observer**, without await/resolve assimilation. Shadowed then is never read. Plain objects/arrays are copied through bounded own data descriptors before serialization; getters, proxies, custom prototypes, functions and noncanonical arrays refuse. Result/requirements JSON is capped at16KiB, notifications8KiB, depth12, visited nodes1024, object/array own keys512 and notification count128. Only one early completion is retained. Private immutable copies reach trusted callbacks/current checks. These caps bound classified data, not the internals of an arbitrary opaque Promise; future actual transport wire caps/source ownership still apply.

Unsupported thenables are not invoked. A native promise whose constructor/species prevents observer installation stays an **unknown retained original**; it is not repaired by mutating it or retrying catch/then. The producer must own rejection before exposing it. The fixture preowns each source at creation, and the poisoned-native negative poisons only after producer preownership. This does not promise that the unit can consume an arbitrary already-unowned poisoned rejection, nor does fixture preownership qualify a future real SDK/transport producer. No global unhandled-rejection listener or Promise replacement is installed.

`cancel/revoke/close` return an immediate bounded status snapshot, not a wait for physical work. Cleanup is confirmed only when fenced, the actual raw-void close source is confirmed, the subscription was released and **every original request/parent-source job** is observed settled. Pending start/cancel/read, thrown request/unsupported opaque originals, observer installation failure and unknown unsubscribe remain retained even after fake physical exit. A supported original rejection is settled evidence for that request only, never physical stop. A declared synchronous guard throwing an ordinary native Error is finished guard work, not a fabricated pending async source; a thrown native Promise remains a separate retained original. Constructor clock errors are mapped to fixed private errors. The single close source can later settle and update status; no automatic retry/replay or forgotten-resource release occurs. A failed/unsupported physical receipt stays unconfirmed. This unit has no Owner/registry release API or durable revoke store, so no persistence/ownership-release claim is made.

## Test evidence and disclosed intermediate failures

Only this focused test file was run. The fixture executes this real state machine against controlled private sources; no SDK/CLI/app-server is spawned. Its request and default response paths are validated by Ajv against **the unchanged exact frozen A0 entries**, with strict consumer-specific negative cases injected deliberately. No schema or constraints were rewritten, no new dependency added and no existing tests weakened.

Chronology, retained honestly:

1. First run could not import the absent module (ERR_MODULE_NOT_FOUND); this was only a missing-file failure, not behavioral evidence.
2. With an explicit API skeleton, the focused successful-flow test failed on actual missing start invocation,0 vs1. The skeleton was replaced by the implementation.
3. First full run:33 tests,32 pass,1 fail. The missing-loginId fixture had inserted undefined, which is not JSON, so it tested protocol-invalid rather than actual omitted correlation. Changed it to omit the property; the strict data rejection was retained.
4. Expanded40 run:37 pass,3 fail. The regressions exposed a constructor clock accessor, unnecessary cancellation after proven completion and rejection of the real normal initial/account-updated notification. Implemented descriptor capture, no redundant cancel and source-faithful account-updated handling.
5. The new one-incarnation/second-construction regression failed before the module-local one-use reservation was added.
6. The subsequent48-test run passed. Final review added three clock/guard-ownership regressions: the focused run had1 pass/2 fail, exposing constructor clock-error prose and an ordinary synchronous authorization Error being incorrectly retained as a never-settled async source. Fixed sanitization and distinguished finished native Error guard work from thrown pending promises.
7. Final run: **51 tests,51 pass,0 fail**, serial, approximately216ms. No broader suite was run.

```sh
node --test --test-concurrency=1 test/codex-device-auth.test.mjs
node --check src/codex-device-auth.mjs
node --check test/codex-device-auth.test.mjs
node --check test/fixtures/codex-device-auth.mjs
git diff --check
```

The final syntax and diff checks passed. Positive and negative controls cover exact schema-compatible public calls, subscription ordering, duplicate/no replay, challenge limits/origin/accessors, requirements/extra credential DTO refusal, private guard refusal/reentry, exact IDs/incarnation, early/wrong/missing/failed/conflicting completion, both deadlines, rollback, explicit account predicate, revoked authority across awaits, ordinary native/shadowed-then and rejected/raw/poisoned/mutable-thenable sources, secret-prose sanitization, lost replies, held cancellation/parent callbacks, independent fake exit/pipe close and invalid physical receipts.

## Remaining gates and scope

No host token broker, secret namespace, A1/A2, Main/Runtime, routing, DB, native transport, CLI config writer, MCP registration or live-eligibility behavior changed. No tests/build beyond the listed new serial unit, real account/login/network/model, actual credentials/customer state or deployment. No user login request is appropriate: the report supplies no actual challenge and no qualified operator interaction. Root must review before assigning a real adapter consumer or changing any live gate.

The next assembly work must prove actual original AuthorityTracker/approval/actor/audience/version, effective config acceptance before auth writes, same actual owned process and rejection-owned observable request source, supported account/operator predicate and private challenge delivery. It must preserve the separately reviewed activation fence and durable outbound/uncertainty contracts. This report implements none of those producers and does not turn synthetic predicate/physical receipts into their evidence.

## Timer failure correction after independent review

Independent review found a P2 in the original timer ports: fence became absorbing before unchecked clearTimeout calls, so a thrown clear leaked its error and skipped pending-result rejection, unsubscribe and physical close; unchecked constructor installs could lose the controller after claiming the incarnation. Ten causal regressions were added first and **all10 failed** against the original source, including both first/second installation before/after actual scheduling, both clears throwing under cancel/revoke/close, independent second clear, clear during successful account checks and a thrown preowned native timer source.

The correction records each timer installation attempt before entering the trusted clock port. Once construction has claimed the incarnation, an install failure now returns an immutable **already fenced controller**, whose start Promise is rejected with fixed CLOCK_UNAVAILABLE/not_submitted, so the caller can inspect retained ownership; it does not throw raw prose or silently permit a new attempt. The second timer is not installed after an earlier failure. A failed install without a returned handle remains uncertain, even when a fixture knows it threw before scheduling: the unit cannot infer absence of a side effect from a throw. No handle/proof-repair API or implicit retry was added.

Fence rejects the pending result before cleanup and independently attempts each timer clear, unsubscribe, exact pending cancel and physical close. A clear is attempted at most once; throwing/nonvoid clear does not release its timer record, including when another timer or the child has stopped. Clock-source promises retain their separate original observation/ownership. Known successful synchronous clear can release a timer only if its callback is not currently executing; an executing callback retains the hold until its own finally completes. Otherwise only the **original one-shot callback actually ending** is a late completion receipt. A timer whose install never returns a handle and whose callback never appears stays unconfirmed; mere deadline passage or repeated close cannot fix that fact. `status.pendingTimers` exposes the remaining bounded timer holds; cleanup additionally requires those holds to be empty.

If the auth-timer clear fails after correlated account checks, the known flowCompleted fact remains historical but configured publication is rejected with fixed CLOCK_UNAVAILABLE; further cleanup still runs. An internal publication flag keeps the original auth deadline effective until successful final publication, distinct from that historical fact. Final eligibility/current checks occur after the trusted clear. No protocol/storage/producer gates changed, and there is no global rejection handler or actual clock/SDK/process production qualification here.

Verification for this correction: targeted ten regressions **10/10 green**, then the entire focused file61/61 pass. An additional timer-clear/deadline regression was checked against the old completed-based deadline predicate (two predicate lines temporarily restored): it failed with missing expected rejection, demonstrating why historical completion cannot bypass the final publication deadline; the corrected publication predicate was then restored. Final `node --test --test-concurrency=1 test/codex-device-auth.test.mjs` **62/62 pass,0 fail** (about199ms), both changed .mjs files `node --check`, local report links and `git diff --check` passed. No intermediate green was fabricated; the original10 red outcomes included raw synthetic install/clear prose and the skipped cleanup behavior. No fixture, existing protocol/schema, consumer, actual CLI/login/network/model/build/deploy or broader tests changed/executed. Only the auth module, its focused test and this report are corrected for rereview.
