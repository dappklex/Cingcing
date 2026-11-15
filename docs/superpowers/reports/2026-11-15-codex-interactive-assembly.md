# A3: same-owned-process interactive authentication mechanism

2026-11-15. **Unmounted, offline qualification only.** No real Codex, login, network, model, credentials, customer state, build or deployment was used. This is implementation of the public device-code branch, not the obsolete host-secret/token-broker branch. B-owned control/process/protocol/enroll/dispatch/Journal/Core, Runtime, C1, sender, Main and production provider configuration are unchanged.

## Scope and separate review units

Base history: normal root `86ccef0` merge `a35c89c`, then approved pinned-source report `a8e65b6`. No reset/rewrite or whole-root dependency merge was needed.

- `ac45117`: INTERNAL passive A2 attachment association assertion and focused regression. No Owner callbacks, Store reads, IO, permission or new proof.
- `e4fc368`: additionally bind to the **exact original immutable profile object** captured from the genuine A1 projection. Equal profile IDs/revisions/contract versions, a copied profile or another genuine registry cannot replace executable/model/contract/account metadata. This is separate from the genuine captured relay.assertCurrent check, which remains mandatory.
- Following implementation commit: new [private assembly](../../../src/codex-interactive-auth.mjs), narrow [managed-session](../../../src/codex-managed.mjs)/[stdio](../../../src/codex-stdio.mjs) integration, [offline tests](../../../test/codex-interactive-auth.test.mjs) and [actual fake subprocess](../../../test/fixtures/codex-interactive-app-server.mjs).

## Actual construction and evidence boundary

`createCodexInteractiveSession(...)` accepts only trusted private constructor inputs: genuine immutable profiles, exact A2 relay/attachment/Owner/domain, approved workspace, the existing process registry, an explicit startup-input trust contract, private challenge/account callbacks and optional private test clock/request budget. It returns `open/cancel/revoke/close/status`. It does not accept a transport, ready/effective-mode DTO, arbitrary argv/environment, executable override or auth fallback. Inputs are descriptor-safe snapshots; mutable caller clock/input records cannot replace captured ports after Owner reentry. `productionEligibility` stays **unqualified**.

The startup-input contract fixes source commit `086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a`, trusted stable administrator/cloud inputs and no independently configured config_server. These are explicit deployment assumptions, **not** RPC attestations or facts established about this computer. The source equation and managed-source precedence are the independently reviewed [source report](2026-11-15-codex-startup-policy-source-evidence.md). Unknown/contradictory declarations refuse. The runtime checks cannot exclude hostile concurrent administrator or executable replacement outside that trust contract.

Before spawning the approved executable, the assembly checks its canonical path, bounded regular-file bytes (512MiB maximum after the executable-bound correction below), SHA-256 and same-FD identity/size/mtime, retaining the FD until confirmed close. The approved profile is immutable and must be exactly A1's profile. Version discovery still requires `codex-cli 0.167.0`. **Tests approve/hash only the synthetic executable**, not the installed native Codex; no real native binary was run or requalified.

Interactive startup uses fixed supported argv:

```text
-c cli_auth_credentials_store="ephemeral"
-c forced_login_method="chatgpt"
-c model_provider="openai"
app-server --listen stdio:// --strict-config
```

A fresh 0700 private directory supplies **both HOME and CODEX_HOME**; `config.toml` is created wx/0600 with fixed nonsecret auth/provider keys. The child environment is a fixed PATH, LANG, HOME and CODEX_HOME allowlist, with no inherited provider credentials/profile/issuer/workload overrides. The macOS Node fake additionally exposes the OS-added `__CF_USER_TEXT_ENCODING`; its test distinguishes that platform addition from the explicitly supplied environment. This is not an OS sandbox or arbitrary same-user code confidentiality claim.

After real stdio initialize/codexHome validation, **the same transport** sends the original correlated `config/read({cwd: intendedWorkspace, includeLayers:false})` and `configRequirements/read` requests. Omission of cwd is deliberately forbidden in the fixture: thread-agnostic config would miss repository layers. Effective storage must be ephemeral, forced login ChatGPT, provider openai, actual allowed login methods exactly ChatGPT, and selected requirements compatible. Custom provider definitions, endpoint/workspace/catalog overrides and unknown non-null requirements conservatively refuse; this initial subset can refuse otherwise harmless administration rather than silently qualify it. Full config/origins are bounded private data only, not logs/DB/model/UI payloads.

Only then is the reviewed `createCodexDeviceAuth` constructed. Its notification subscription precedes exactly one start; its original request/notification loginId and exact Stdio incarnation must match. The explicit account predicate uses supported public account fields, not an invented remote account ID. After completion/account checks, config **and requirements** are re-read on that same transport/cwd; compatible new observations are evaluated, not assumed immutable forever. The fresh thread is opened only afterwards, validates openai/model/cwd/ephemeral/read-only ownership, and two actual fake turns share it. The short developer contract occurs once in thread/start; later turns contain only their current text.

## Ownership, deadlines and causal defects fixed during development

Actual Stdio request promises are created, species-protected and given an intrinsic rejection observer **before** timers, writes, callbacks or escape. The device-auth adapter captures the same original request sources and transport incarnation. Shadowed `then` is ignored by intrinsic observation; arbitrary poisoned/unobservable producer promises are not repaired or newly qualified. Existing device-auth unsupported/poisoned-source tests remain unchanged. Public/private rejection handling uses fixed errors, not remote prose.

An Owner completion is registered before asynchronous open. It is not fulfilled by wrapper rejection, cancellation, signal acknowledgement, elapsed time or a request timeout. Executable FD, parent deadline timers, auth's retained requests/sources/timers, actual probe/app-server close and private-home cleanup all participate. Unknown cleanup rejects the cleanup attempt and retains the Owner completion. If an original callback/timer later genuinely finishes, an explicit close/status observation can recognize that original receipt; the earlier failed cleanup promise stays failed, without retry/replay or invented settlement.

The **original five-minute authentication** and **fifteen-minute grant** deadlines begin at open admission, before filesystem/version/config work. Device-auth receives the original grant deadline; parent admission timers cover pre-auth setup and post-login policy/thread setup. Deadlines never refresh. Cancellation/revoke/close fence synchronously; expiry prevents future open/requests/turns. Clock rollback/nonfinite/throwing sources refuse; timer install/clear uncertainty retains ownership and does not skip physical cleanup.

Two substantive integration defects were exposed and corrected:

1. A pending pre-auth config request reached the original deadline, but generic open_failed overwrote the reason. The fixed expiry is now preserved; lost auth receipt also preserves outcome_unknown rather than claiming auth was not submitted.
2. A cancelled **version probe** was still alive while old managed close saw no app-server and removed its home. Exact red test observed ENOENT while the TERM-ignoring probe was alive. A private onOwnedProbe port now binds the original stop source before registry callbacks; close awaits that same probe's actual close before deleting its directory. Stops share their original receipt, including unconfirmed failures. No timeout or model deadline was enlarged.

The poisoned/unsupported challenge-callback control separately demonstrates physical process stopped **does not** mean parent callback work completed. Original late settlement, not a wrapper error or signal, permits final Owner release.

## Qualification and intermediate results

Preserved logs (all synthetic/offline):

- `/tmp/cingcing-a3-association-red.log`: missing private helper, 0/1; green 4/4 in `/tmp/cingcing-a3-association-green.log`.
- `/tmp/cingcing-a3-profile-association-red.log`: new exact-profile association input refused until implemented; corresponding green 4/4 in `/tmp/cingcing-a3-profile-association-green.log`.
- `/tmp/cingcing-a3-integration-red.log`: actual temporary Store/Owner/A2-child/SQLite registry established, stub assembly rejected AUTH_CONFIG_UNAVAILABLE, 0/1.
- Initial bring-up also encountered version_probe_failed at a 1s fixture budget, a macOS-injected env-key assertion and a wrong A0 notification validator key. The fake now handles version discovery before loading validators; the regular request fixture budget is the preexisting managed-test 5s, below the unchanged 10s production default. The initial version failure is not asserted to be conclusively timed to validator compilation. No production timeout was increased. Corrected first positive: 1/1.
- `/tmp/cingcing-a3-matrix-first.log`: 15/16, original-deadline error mapping failure; fixed focused deadline/positive 2/2. Expanded second matrix 19/19.
- `/tmp/cingcing-a3-probe-lifetime-red.log`: 0/1, concrete private-home removal before probe physical stop; corrected focused 3/3 in `/tmp/cingcing-a3-probe-lifetime-green.log`.
- `/tmp/cingcing-a3-proxy-red.log`: constructor touched a Proxy descriptor trap before rejection; fixed focused 2/2 in `/tmp/cingcing-a3-proxy-green.log`.
- One extra clock test initially asserted physical process stopped immediately after **open wrapper** rejection. That premature assertion prevented advancing the deliberately retained original timer during teardown, so its controlled runner was terminated, not reported green. Adding a finally that releases the original scheduled fixture callback exposed the exact premature close_unconfirmed assertion in `/tmp/cingcing-a3-clock-debug.log`; ordering the assertion after the separately awaited cleanup attempt corrected the test, without changing the physical-stop requirement. Clock controls then 3/3 in `/tmp/cingcing-a3-clock-green.log`.
- Before the last descriptor/input-capture additions, the three-file related serial run passed **179/179**, `/tmp/cingcing-a3-final-focused.log`.

Final command/results are recorded below after completion. No full suite, app build, Electron, provider-native CLI, actual login/network/model or production state was used.

## Exact remaining assembly gates / next usable seam

This is real mechanism code exercised through actual Node stdio children and actual existing registry/temporary SQLite/Core/Tracker/Owner producers; it is **not** a fake effective-mode lease. It remains deliberately unmounted:

1. Root's deployment assembly must qualify actual installed native identity and stable relevant startup inputs/administration/no independent config_server. Local observations cannot certify source completeness or hostile-admin atomicity.
2. A genuine operator-approved challenge sink/flow intent, intended account predicate, selected account/model/cost/audience and private shutdown registration must be supplied. The tests' constructor-approved records and synthetic user verification are not operator approval. No new request for login/billing is established by these offline facts.
3. Actual service-side worker composition must bind its current exact-boot attachment, original approved profile, process reservation/registry, ContextService grant/MCP descriptor and shutdown. Parent-local attachment identity is never serialized as a proof. The new standalone auth constructor currently opens the tools=false path; existing openCodexSession contextMcp support is unchanged. Connecting that scoped descriptor to authenticated provider construction is a narrow remaining worker-composition seam, not permission to accept arbitrary model tokens/DTOs. No B-owned worker/control code was modified concurrently.
4. No Main/Runtime admission, old-journal execution, audience activation, auth readiness capability or live eligibility was enabled. The existing default remains unavailable. Root should review this unit before assigning the actual private worker/consumer integration and any live two-turn run.

No API-key/internal-token fallback, host credential namespace or secret broker was introduced. Exact account/workspace identifiers unsupported by the public schema are still unsupported.

## Final verification

```sh
node --test --test-concurrency=1 test/codex-interactive-auth.test.mjs test/codex-device-auth.test.mjs test/codex-managed.test.mjs
```

**182/182 passed**, zero failed/cancelled/skipped, 56.49s; `/tmp/cingcing-a3-final-verified.log`. Includes **30 new actual-source/private-assembly controls**. The separate A2 helper focused command (`A3 passive|trusted attachment keeps|attach captures`) passed 4/4. No owner_busy occurred in these A3 runs; no port fallback, occupant kill or acquisition retry was used. The explicitly disclosed terminated clock-fixture runner was our own hung test process, not another occupant or production service.

`node --check` passed for all five implementation/test/fixture modules; Markdown local links and `git diff --check` passed. No existing tests/assertions were edited for green; new fixtures were corrected as described above. The original A0 auth schema is unchanged, SHA-256 `ddd9415174664c7ea4eba461645a90e7b27fb4f7b0aad1f1ef7e53ff8f3df7ca`.

Final reviewed-input/source hashes (SHA-256):

| File | SHA-256 |
| --- | --- |
| src/codex-interactive-auth.mjs | e0d8ad68168e137cd1d3ed267e778cbf3594618d0c7072cccb6f0b4b1c391317 |
| src/codex-managed.mjs | afdc6fc0d6e0e429e6b11ee527c4f64c2cd83279d5ceb52fea818db739781e56 |
| src/codex-stdio.mjs | 11668e58ed0c3adfae0868de3448b37d1eb91aec42ee51ed22c9ee55bdc22a3c |
| test/codex-interactive-auth.test.mjs | 46901fa50e045f78f1bce0690c6af7ea9b86afeb7f19c6ffbf2a803d68ca5c3e |
| test/fixtures/codex-interactive-app-server.mjs | 02b1da92fa8a7ac21147209fa27f1fe738c44e431a0f2822698802deb858a7f1 |

These are this offline integration's source hashes, **not** a new installed-native identity or hostile-decoder/runtime qualification.


## Independent correction: executable artifact bound

The reviewer identified a real integration blocker: the pinned installed Codex 0.167 Darwin arm64 native artifact is **270,815,376 bytes**, so the initial 128MiB admission ceiling rejected it before hashing. That size is the supplied independently reviewed artifact fact; this correction did not execute, re-read or rehash the installed binary, or claim a new native identity qualification.

The internal fixed executable cap is now **536,870,912 bytes (512MiB), inclusive**. The cap has no constructor override and remains finite. This changes only executable-file size admission: it does not change any image arena, pixel, input, wire or process budgets. The exact approved canonical path/SHA-256 and same-FD dev/ino/size/mtime checks, 64KiB streaming buffer, actual FD close ownership, deadlines and source/authority guards are unchanged. A file being within this cap is not a trusted executable or permission to launch it; the original identity checks remain mandatory.

New causal controls use the actual verifier through the same private assembly. Fixed-size metadata at 270,815,376 and 536,870,912 bytes must reach a controlled first-read barrier, whereas 536,870,913 bytes must refuse before reading; all close their original fake FD once. A virtual zero-stream of exactly 270,815,376 bytes additionally passes the complete streaming size/hash/identity path and reaches the existing fake app-server handshake, using at most the verifier's 65,536-byte read buffer rather than a giant allocation or large physical file. This is a deliberately synthetic FD/data source, not an OS FD or the actual native byte/hash proof. Separate real-file read controls corrupt the digest or change the observed inode, and still refuse before any version/app-server request. No real native executable was run.

Before the source correction, the six new controls were **3 passed / 3 failed**: pinned-size metadata, exact-cap metadata and full pinned-size streaming were rejected by the old ceiling; +1, digest and inode refusals already passed. Log: `/tmp/cingcing-a3-executable-bound-red.log`. After the five-line source change, **6/6 passed** in `/tmp/cingcing-a3-executable-bound-green.log`; there was no assertion relaxation, timeout increase or broad source change.

Current correction source SHA-256: `91b3fe23cd61d6669b08dcfd7f0ac9dbae6f6661a289e47857c88404f797934c`; test SHA-256: `2aaf97addcae2ea98eb7f247993bbad9e2c913486369ff3b35767221bc21c1b3`. Prior implementation hashes/counts above remain historical evidence for their original commit. Actual deployment, operator/account and worker assembly gates remain unqualified and unchanged; this correction authorizes no live test or activation.

Correction final command: `node --test --test-concurrency=1 test/codex-interactive-auth.test.mjs` — **36/36 passed**, zero failed/cancelled/skipped, 19.87s, `/tmp/cingcing-a3-executable-bound-final.log`. Both changed modules passed `node --check`; local report links and `git diff --check` passed. No broader suite, real-native probe, build or deployment was run for this bounded correction.

## Independent correction: standalone effective MCP prestart fence

Protocol review found that the standalone path could accept an effective nonempty `config.mcp_servers`, then skip the separate context descriptor/inventory checks because it has no context descriptor. Rejecting an eventual MCP notification is too late: the prestart policy must prevent thread construction.

`checkPolicy` now accepts only an **absent** `mcp_servers` field or an **empty object map** in this standalone scope. Any nonempty map refuses, including an entry marked disabled; null, array, string and numeric values also refuse. The check operates on the existing bounded descriptor-safe private copy and is used for both original same-transport/cwd policy reads: before login and again after known authentication, before thread/start. It adds no new callback, authority producer, token input, MCP allowlist or inventory bypass. Future exact ContextService composition remains a separate reviewed integration; existing context-MCP tooling/worker code is unchanged.

Causal tests use actual fake stdio replies with an enabled foreign command declaration, a disabled declaration and four malformed shapes in each of the first/post-login replies. First-reply cases assert zero login/challenge/account read/thread and no auth state-machine construction; second-reply cases assert exactly one login/challenge/account read, preserved `flowCompleted=true`, two config reads and **zero thread/start**. All confirm actual registered child close/cleanup. Three positive controls cover both replies absent, both empty, and absent followed by empty, with tools=false and one fresh thread. No MCP command is executed by the fake, and no real provider/SDK/network/model action was used.

Red `/tmp/cingcing-a3-mcp-policy-red.log`: **3 passed / 12 failed**, all twelve refusals incorrectly fulfilled open. Green `/tmp/cingcing-a3-mcp-policy-green.log`: **15/15 passed**, without changing assertions or relying on late notifications. The prior **36/36** executable-bound record and commit `a5f7c0f` remain unchanged historical evidence. Current assembly source SHA-256: `46932282060d651f157eeffa62223b9cc2e0ea81ca8163b9a2d9823f0f939d06`.

No B-owned file, production gate, native artifact size policy, wire/input/image budget, live auth source, build or deployment changed. The actual deployment/operator/account/worker assembly gates remain open for root review.

Correction final command: `node --test --test-concurrency=1 test/codex-interactive-auth.test.mjs` — **51/51 passed**, zero failed/cancelled/skipped, 26.87s; `/tmp/cingcing-a3-mcp-policy-final.log`. All three changed source/test/fixture modules passed `node --check`; report local links and `git diff --check` passed. No broader suite was rerun for this isolated policy correction.
