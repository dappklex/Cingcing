# Worker-local interactive auth consumer checkpoint

2026-11-21. Offline mechanism only; production declaration and live eligibility remain unavailable by default. No real Codex, account/login, external network, model, credentials, customer state, build or deployment was used. The fake app-server connects only to the actual temporary ContextService's loopback MCP endpoint.

The accepted producer `2120c3c` remains immutable. Root `34fa3b2` was merged normally at `2850515`, and accepted Main/facade root `10bef9e` at `ce68d6e`; no history reset occurred. This consumer does not edit Main, Runtime, facade/route, Core, SQLite schemas, C1, sender/C2 or relay retirement/persistence hunks.

## Implemented private path

1. [ContextProcess](../../../src/context-process.mjs) supplies `claimContextInteractiveAuthService(service)` only for the original same-module service. `declare(source)` consumes the genuine parent [Source](../../../src/managed-interactive-auth-source.mjs), including its original relay/attachment/profile/Owner/domain association and currentness. `revoke(source)` is deny-only. Neither is a generic action, model tool or public readiness DTO. Declaration reserves its original protected decision before Owner callbacks, has one fixed five-second receipt deadline, and cannot be regranted after close/ABA. A post attempt with missing evidence remains outcome_unknown, not retry permission.
2. The new [private protocol](../../../src/managed-interactive-auth-protocol.mjs) binds original boot, attachment, source and nonce. Its only frames are declaration/association receipt, challenge/private callback receipt, and revoke. Frames are exact bounded own-data snapshots (64 KiB maximum); the actual send uses a detached frozen null-prototype wire value built before the last authority/liveness check. There are no serialized Owner references, public authentication-ready fields, executable overrides or generic raw-send port. Unknown/inherited actions, getters, Proxies and forged worker brands refuse with fixed errors.
3. [Worker](../../../src/context-worker.mjs) handles this channel separately from the generic control queue. [ContextControl](../../../src/context-control.mjs) associates the declaration with the **actual original A2 attachment entry and full immutable binding**. Its realm-local provider/config/run brands cannot be minted from copied JSON. Retirement/close synchronously fence that entry, cancel auth and refuse future opens; control/status/retire/stop remain responsive while auth, a parent callback or the fake model is pending.
4. [Executor](../../../src/managed-conversation-executor.mjs) gives the private run the existing controller launch ID, exact registry, scoped token descriptor and original Date.now grant deadline. The registry remains the sole launch reserver. No second authentication process, grant or renewed deadline is introduced. The original five-minute auth deadline is grantDeadline minus ten minutes; the fifteen-minute lease includes executable verification, private-home/version work, policy reads, login and use.
5. [Interactive auth](../../../src/codex-interactive-auth.mjs) factors the reviewed standalone engine behind a genuine worker-run consumer. Both constructors retain fixed nonsecret argv, private HOME/CODEX_HOME, streaming executable hash/FD checks, original stdio request ownership, expiry and cleanup. The standalone path still rejects foreign MCP. The worker path consumes the exact same service-local descriptor via the existing MCP guard; [managed open](../../../src/codex-managed.mjs) checks config and the exact two-tool inventory **before thread/start**, and keeps existing subsequent checks.
6. The same transport performs config/read with the intended cwd, requirements, one correlated device login, actual account predicate check, and postlogin policy reread. Only a known completion of the original parent private challenge callback can release its extra thread fence; callback completion is not account/login success. Thread admission additionally requires original same-process source-correlated auth, policy, account, entry and lease checks. Two fake turns use the one resulting controller handle/thread, with the contract once and only the second current text in turn two.

The parent callback remains owned by the original Parent Source/Owner independently of worker/process cleanup. A repeat challenge joins only if its entire canonical digest matches; a nonce reused with changed code/run/login/deadline fences without invoking the sink again. Maps retain digests/correlation, not raw challenge codes. Actual callback work is registered before dispatch; unsupported/unobservable or nonvoid sources retain uncertainty, are never assimilated into success and are not globally swallowed.

Cleanup still requires the actual owned probe/app-server/stdio/private-home/FD/timer evidence. The executor joins the original open continuation only **after** a fulfilled genuine engine cleanup receipt; rejected/unknown cleanup does not wait for model completion or release a workspace. An actual stopped worker does not complete an unknown parent source. The standalone unsupported-source tests deliberately end their containing Node process after reporting the retained Owner hold; that exit is not an Owner release receipt.

## Evidence and causal failures

The new [consumer test](../../../test/context-worker-interactive-auth.test.mjs) uses real temporary Core Store, original Tracker/Owner/relay/A2 entry, actual original ContextProcess worker, real temporary SQLite and actual stdio running only the [fake app-server](../../../test/fixtures/codex-interactive-app-server.mjs). The fake checks the exact two-tool inventory and invokes the actual temporary service's conversation_read using the SDK client. Synthetic profile/account/approval data does not qualify any operator, account or deployment.

Preserved intermediate records, not discarded failures:

- `/tmp/cingcing-worker-auth-consumer-red.log`: initial 0/1, missing private consumer entry.
- `consumer-first.log`: a test polling list omitted the actual blocked terminal state, so an env-whitelist fixture failure surfaced as an eight-second poll failure. The test now recognizes blocked and inspects its evidence; no product deadline changed. `consumer-second.log` exposed the fake executable's missing scoped token env allowlist entry; only that fixture allowlist was corrected.
- `consumer-third.log` and `consumer-mcp.log`: first positive 1/1, then 1/1 including actual readonly MCP calls.
- `/tmp/cingcing-worker-auth-consumer-matrix1.log`: 8/9; a pending-parent stop was incorrectly orphaned because the final open continuation had not run after **known successful engine cleanup**. Joining that original continuation only under its genuine physical cleanup receipt corrected this, without waiting on unknown/model work. Matrix2 then 13/13 including protocol; matrix3 12/12 before the later controls.
- `/tmp/cingcing-worker-auth-protocol-red.log`: 3/4; inherited action names caused a raw TypeError. A null-prototype action table and fixed outer failure mapping corrected it.
- `/tmp/cingcing-worker-auth-challenge-red.log`: 0/1; a changed challenge with the same nonce was ignored. `/tmp/cingcing-worker-auth-challenge-green.log`: 1/1 after canonical digest comparison, retaining the original pending parent job.
- `/tmp/cingcing-worker-auth-unknown.log`: 3/3 for the original slow-open lease and the two actual-worker unsupported-parent-source probes. The latter use bounded standalone Node children (eight seconds, 16 KiB combined output, controlled env, actual exit and pipe close); parent-source uncertainty remains explicit after physical worker close.

Final command on Node `v25.2.1`:

```sh
node --test --test-concurrency=1 \
  test/context-worker-interactive-auth.test.mjs \
  test/managed-interactive-auth-protocol.test.mjs \
  test/codex-interactive-auth.test.mjs \
  test/managed-interactive-auth-source.test.mjs \
  test/context-control.test.mjs \
  test/context-control-authority-correction.test.mjs \
  test/context-process.test.mjs \
  test/context-process-receipts.test.mjs \
  test/managed-conversation-executor.test.mjs
```

**236/236 passed**, zero failed/cancelled/skipped, `/tmp/cingcing-worker-auth-final-serial.log` (58.67 s). New coverage is 16 real-worker consumer controls plus four protocol/brand controls; the remainder preserves related standalone auth, producer, control, process and executor behavior. The slow-open test matches the challenge run ID to the actual launch row and proves its deadline was not renewed, without waiting fifteen real minutes. Its temporary SQL scan rejects the synthetic challenge/account/config/token-field strings. The two-turn test proves actual MCP completed items, not just fabricated inventory metadata.

After removing unused imports from the new test, the two new test files were run again with the same serial flag: **20/20 passed**, `/tmp/cingcing-worker-auth-final-new20.log` (9.18 s). No behavioral source change followed the 236-test run.

Every changed/new JavaScript module passed `node --check`; `git diff --check` and report local-link checks passed. No full suite, build, actual native executable or deployment check was run.

## Source identity and remaining gates

The fixed upstream source contract remains Codex 0.167.0 commit `086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a`, with the unchanged frozen A0 wire schemas and reviewed stable-input trust contract. The tests hash/execute only the synthetic app-server; they do not requalify the installed native artifact or future bundle selection. Changed core fingerprints at this checkpoint (SHA-256):

| File | SHA-256 |
| --- | --- |
| codex-interactive-auth.mjs | a17456480145a95f569c971fa092e4395904ab343efbb0aa5b5878df5bc146be |
| codex-managed.mjs | e755348f95d3e7f30a288c4797ad57c0a5ada04613c0ebb4dff827e895db3912 |
| context-control.mjs | c5881de9b8e438c589eed08112bf096a20e632a3cd461ce1000aa5a29d3195e4 |
| context-process.mjs | 61aa5a5a43989a0999cbd030ffda8e1ee7b5f9ef91048dac13cd25b20edc76ad |
| context-worker.mjs | fb7c4a77ebae3354ac81add96e94176762c64dfc7f46898ca64cbf8eee5b9a3d |
| managed-conversation-executor.mjs | 3bb58647f1bc16a58c0f727b9ea7bf9b5cb8c47004c6d1bb37c32c09172f0729 |
| managed-interactive-auth-source.mjs | 03db0bdb72737ee6751595bb644c8947d79046dcb395d16928a882c9c7ff1e5a |
| managed-interactive-auth-protocol.mjs | 69fbc35237e692d7fa4a89c142b81a4f45fc66a06966d89717593aa0996216a2 |

Still unqualified, with no fallback enabled here:

- Actual operator/cost approval provenance and an explicitly selected real account predicate; production declaration is absent by default. Fixture predicate data is not that approval.
- Actual private assembly of the accepted Main/profile/source with the original entry/fork and deployed fixed executable/home/cwd/env, trusted stable administrator/cloud inputs and absence of an independent config_server. RPCs do not attest those assumptions or protect against concurrent hostile administrator edits.
- The separately owned fresh-audience activation/Runtime route, canonical source gates, C2 outbound receipts/sender and real two-turn live validation. This checkpoint does not wire or authorize them.
- Native/packaged import/build qualification and physical failure behavior under the actual deployed provider. Real account/login/network/model/deploy effects require root's independent review and applicable explicit live authorization.

Ready only for root independent source/integration review; no additional phase was started.

## Root integration and original auth-deadline correction (2026-11-21)

Root integrated the consumer over f0b13d8 without removing the accepted C2 original-source exports, canonical Store/ledger/outbound captures, same-owner checks or full source-key validation. The sole textual conflict was the import block; both the C2 imports and worker-local interactive-provider claim are retained. This is source integration only, not deployment or live qualification. The earlier hash table describes the worker snapshot, not this corrected root tree.

Independent review found that the parent private source checked only the original 15-minute grant, allowing an original challenge processed at six minutes to invoke its sink. The source now derives the immutable auth cutoff as original grantDeadline minus 600000ms. It checks that cutoff after Owner/currentness callbacks immediately before actual sink invocation and before resolving challenge decision. Parent challenge receipt posting independently checks the same original cutoff after its final currentness callback. Already-admitted late callback completion still settles its original completion/Owner hold, but cannot restore an expired decision or permit. No new timer, deadline renewal, retry, replay or cleanup certificate is added.

Causal evidence: `/tmp/cingcing-auth-worker-deadline-red.log` records 0/2 actual-worker tests (six-minute delayed processing and Owner reentry across cutoff), both incorrectly invoking the sink once. `/tmp/cingcing-auth-deadline-red2.log` records 0/3 source tests (arrival, Owner reentry, admitted late completion). The first source-test draft `/tmp/cingcing-auth-deadline-red.log` also had an unintended clock rollback in its completion setup; it is not substituted for the corrected causal run. `/tmp/cingcing-auth-permit-selective-red.log` records 0/1 after selectively removing ONLY the parent final receipt cutoff; the exact production check was restored. This distinguishes parent permit admission from source completion.

Validation on corrected root source: `/tmp/cingcing-auth-deadline-integration.log` has 190/190 passes, zero failures/cancellations/skips, for codex-interactive-auth, managed-interactive-auth-source, managed-interactive-auth-protocol, context-worker-interactive-auth and managed-conversation-executor (including C2 original-source controls), concurrency1. One additional parent-permit regression was added afterward; `/tmp/cingcing-auth-deadline-final-focused.log` has 5/6 passes after final test formatting: the sole failure was initial fixture owner_busy before the source Owner-reentry assertion. That result is preserved, not relabeled all-green. The exact failed setup case was invoked once separately and passed 1/1 in `/tmp/cingcing-auth-deadline-isolated.log`; no fallback port, occupant kill or full rerun was used. These are distinct overlapping runs, not a claimed 191-case full run. Syntax checks and diff whitespace checks passed. Only controlled fixture providers, temporary stores and original owned local IPC were exercised; no live account, model, external network, build or deployment. Changes await independent root review and remain uncommitted.
