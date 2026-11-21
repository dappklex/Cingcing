# Worker interactive auth: original-parent source review unit

2026-11-16. **Producer/helper only; worker consumer is not installed.** Root explicitly requested this separate review commit before consumer integration. No real Codex, account/login, network/provider, model, secrets, customer state, build or deployment was used.

Root `c3344cf` was merged normally as `7ee847f`. The two relay/helper-test conflicts were resolved using root's versions, verified to include our exact-profile A3 association checks plus root's newer B helpers/tests. No history reset occurred. This change does not edit Main/Runtime/facade/route, Core, SQLite schemas, C2, worker/control/process/protocol, executor or existing A3 modules. The only existing source hunk adds the profile helper; root's separate retire/close operation-retention correction is untouched and remains independently owned.

## Exact internal APIs

- `claimManagedAuthorityInteractiveProfile({relay,attachment,service,owner,domain})` in [managed-authority-relay](../../../src/managed-authority-relay.mjs) verifies the actual same-module relay/attachment and exact original parent service/Owner/domain references. It returns `{profile, attachment}`: the **original immutable A1 profile object**, not a reconstruction by equal IDs, plus the existing original fork claim. All caller references are captured before current-authority/Owner callbacks; passive checks run again afterwards. Parent Owner/domain never enter a declaration. This is association/currentness, not operator, auth or live eligibility.
- `createManagedInteractiveAuthSource({relay,attachment,service,owner,domain,startupInputs,accountPredicate,onChallenge})` in [managed-interactive-auth-source](../../../src/managed-interactive-auth-source.mjs) returns a module-local opaque object. A copied/foreign-module object or foreign equal-looking service cannot supply the internal source. No executable/config/path override, mode lease, readiness Boolean or public action exists.
- `claimManagedInteractiveAuthSource({source,service})` obtains the private port only for the actual original service. Its frozen declaration contains source/boot/attachment identity, original binding/profile, immutable startup assumptions and account-selection data. It contains no Parent Owner/domain/callback and no production eligibility claim. Future dedicated original-fork transport must consume this genuine local source; copying its JSON into a generic action is not an authorized producer.
- Private port methods are `assertCurrent`, `beginRun({runId,grantDeadline})`, `assertAccount(accountSnapshot)`, `challenge({runId,loginId,verificationUrl,userCode})`, `close`, and `status`. `assertManagedInteractiveAccountSelection({predicate,account})` is a pure bounded exact comparison utility, **not** a branded entry, account attestation or auth permit.

The startup assumptions are the previously reviewed pinned-source trust contract, not an RPC mode assertion: fixed source commit, trusted stable administrator inputs, no independent config_server. Source construction does not qualify actual deployment inputs. Actual production source construction remains absent/unavailable.

## Account selection contract

This first producer requires all three predicate fields explicitly: nonempty bounded `email`, a pinned supported `planType` excluding `unknown`, and `workspaceName` as bounded nonempty text or literal null. All three must also be **own observed fields** of the actual ChatGPT account reply and match exactly. Missing observed workspaceName does not become null. No trimming/substring/regex/default/any-account selection is performed. Extra predicate/account fields, accessors, Proxies, missing/ambiguous fields and unknown plan selection refuse.

This is intentionally conservative about the optional public workspaceName field: a reply omitting it cannot satisfy this producer, rather than inventing workspace provenance. Literal null matches only an explicit observed null. The declaration does not claim a unique remote account/workspace ID; none is fabricated. The entire pinned PlanType enumeration is cross-checked against the unchanged frozen A0 schema by tests. No real selected account values or operator approval have been authorized; fixture values do not establish them.

## Lifetime and finite ownership

One source is reserved per original attachment before any Owner callback can reenter construction; failed/closed incarnations have no reset/regrant path. One run with its original finite deadline and one login/challenge are permitted. A repeated identical run/deadline joins; a different or renewed deadline refuses. `beginRun` accepts only an existing trusted-consumer deadline within the original fifteen-minute maximum, with rollback/expiry checks before **and after** current-authority callbacks. This unit does not itself prove that a supplied deadline came from the controller: the subsequent genuine worker consumer must pass the actual existing controller Date.now/grant deadline, not create another grant or translate it into performance.now.

The challenge job is registered before Owner retention and before invoking the sink. Private arguments bind runId/loginId and the frozen public device challenge tuple. Duplicate identical challenge joins the original promise pair without invoking the sink again; a conflicting challenge digest fences the source. Raw code is dropped from the job after known completion; only its private digest/correlation facts remain. No challenge, token, account selection, config or login material is written to Core/SQL/model/logs by this module.

A preowned/species-protected completion promise retains the **actual original parent Owner** before sink dispatch. A synchronous primitive void or first-intrinsic-observed native raw-void completion is the only parent-job completion receipt. Callback rejection, unsupported thenable/nonvoid value or observer installation failure fences the decision and retains uncertainty; native brand alone is not ownership or generic observability. The producer must already own its original rejected promise before handoff. No repair/mutation of arbitrary promises and no global rejection swallowing are provided.

`close` is synchronous and deny-only. It rejects pending decisions without awaiting a model, sink or physical process. A late original void can finish the original parent work, while its decision remains refused. Callback completion is necessary but never sufficient for actual device login, actual account response, thread admission or physical fork/process stop. The original relay/Owner retains physical work separately. `status.parentCleanup` reports only parent callback ownership; it never claims worker cleanup/live readiness.

## Tests and causal failures

[Tests](../../../test/managed-interactive-auth-source.test.mjs) use real temporary Core Store, original AuthorityTracker/Owner and an original ContextProcess instance whose controlled fork is the existing fixture. The [fixture helper](../../../test/helpers/managed-interactive-auth-fixture.mjs) supplies synthetic constructor approvals, not operator provenance. Four unsupported-source controls run in [bounded standalone Node children](../../../test/fixtures/managed-interactive-source-probe.mjs): explicit execPath, shell=false, controlled PATH/LANG/TMPDIR, 8s deadline, 16KiB combined output bound, original close event including stdio closes. They prove retention/no new unhandled rejection, not successful Owner release; process exit itself is never reported as an Owner completion receipt.

Preserved intermediate evidence:

- `/tmp/cingcing-worker-auth-source-red.log`: 0/2, missing helper/stub source unavailable. First implementation 2/2, then expanded matrix 9/9.
- `/tmp/cingcing-worker-auth-source-capture-red.log`: 0/2, a late Owner callback installed getters in retained helper/run input and those getters were re-read. Capturing helper references and private run data before callbacks corrected both; expanded 11/11 in `/tmp/cingcing-worker-auth-source-capture-green.log`.
- `/tmp/cingcing-worker-auth-source-deadline-red.log`: 0/1, a callback crossed the original deadline and currentness still returned. Rechecking the same clock/deadline after the last Owner callback corrected it; no renewal or added permission.
- Two expanded runs initially had 14/18 because the standalone fixture containment check assumed the parent's macOS temp directory. A controlled child with no TMPDIR selected `/tmp`, so merely canonicalizing `/var` was insufficient. The test now supplies explicit controlled TMPDIR and canonicalizes before checking/removing its own fixture after close. On failed containment, no deletion was attempted; bounded synthetic diagnostic temp directories from those failed runs were retained, not adopted or claimed clean. There was no product timeout/ownership relaxation.

Final producer command:

```sh
node --test --test-concurrency=1 test/managed-interactive-auth-source.test.mjs
```

**19/19 passed**, zero failed/cancelled/skipped, `/tmp/cingcing-worker-auth-source-final19.log`. Includes exact profile/original-service/Owner/domain, descriptor/Proxy, account field/enum, ABA, one-run/deadline, duplicate/conflicting challenge, reentry, pending job-before-callback, late void and four unsupported-source cases.

Related unchanged helper command:

```sh
node --test --test-concurrency=1 --test-name-pattern='A3 passive|B attachment claim captures|B passive attachment Store|Store assertion' test/managed-authority-relay.test.mjs
```

**5/5 passed**, `/tmp/cingcing-worker-auth-relay-related.log`. All five changed source/test/fixture modules passed `node --check`; report links and `git diff --check` passed. No full suite or build was run. Prior A3/size/MCP test records remain historical and unchanged.

## Explicit review checkpoint / remaining consumer work

Root approved this exact synchronous supported-field predicate route and required a separate producer review before consumer integration. Helper names/file ownership were sent to Main worker `ctx_d0d9d857cf07`; no retire/close or Main hunks were edited. The producer alone neither starts auth nor makes controller profiles usable.

After review, the original-private fork channel still needs to bind this source to the **actual ContextControl entry**, realm-local immutable worker profile and original controller registry/grant/deadline, correlate retained challenge completion, consume the same-process A3 transport/account recheck, and require the exact ContextService two-tool MCP config/inventory before thread. Original entry retirement, worker-stop physical receipt and parent-job ownership must remain independent. Standalone A3 behavior must remain unchanged. No operator/account/deployment/source qualification or live route has been enabled by this review unit.
