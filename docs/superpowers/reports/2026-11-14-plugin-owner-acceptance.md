# Plugin owner boundary: offline acceptance and activation gates

Recorded 2026-11-15 for Task 7 of the [approved plan](../plans/2026-11-14-plugin-owner-boundary.md).
The [owner design](../specs/2026-11-14-plugin-owner-boundary-design.md) and amended
[transport contract](../specs/2026-11-14-transport-supervision-design.md) govern.

**Result:** reviewed offline implementation and the corrected bundled-Electron
Owner/Domain fixtures have evidence below. **Production activation is not
accepted. Actual plugin-loader qualification has zero executed cases.** No
production ownership transition, namespace migration, real credential operation,
WS adapter activation or automatic recovery is authorized by these results.

## Exact code and artifact scope

Root `721b5d9` was normally merged into the existing credential worktree as
`5b5eb93fb6616c7e4d980fc6201888d8a168841f`, preserving worker/root histories.
Task 7 changes no production implementation. The separately committed test-only
candidate, pending root review, is `31e7d99558a3462a3ec397dc36d5cd00b4fb4df3`: its sole file is
`test/plugin-owner.test.mjs`. This report is committed separately. Root's full
suite evidence is at implementation commit `56bc6f2`, not a claim that every
later documentation/native-arena/harness commit had that same full run.

Public installed artifacts were read directly; no checkout was substituted.
Let `C=/Applications/Orca.app/Contents`, `R=C/Resources`.

| Public identity                 | Observed value                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Info.plist version / identifier | Short version and bundle version `1.4.255`; `com.stablyai.orca`                                                                 |
| R/orca-local-build.json         | Build `1.4.255-ccd4592634f5aeca03c58b80a36c619432211fa7-arm64`; commit `ccd4592634f5aeca03c58b80a36c619432211fa7`; darwin/arm64 |
| Direct RunAsNode versions       | Node `24.22.1`, Electron `43.8.6`, V8 `15.0.245.31-electron.0`, libuv `1.52.1`; darwin/arm64                                    |
| OS public version               | `/System/Library/CoreServices/SystemVersion.plist`: macOS `27.0`, build `26A428`; kernel release `27.0.0`                       |
| Kernel version from os.version  | `Darwin Kernel Version 27.0.0: Tue Aug 11 21:02:16 PDT 2026; root:xnu-13432.1.9~1/RELEASE_ARM64_T8112`                          |

| Artifact (relative to C)                                                      |       Bytes | SHA-256                                                            |
| ----------------------------------------------------------------------------- | ----------: | ------------------------------------------------------------------ |
| MacOS/Orca                                                                    |      53,744 | `a8261a4d81e63dcea907943e07eec7053dc664dd0e4d0d375c5ba4fc58799ae6` |
| Info.plist                                                                    |       8,382 | `3a56bb0c17e8fb13c698badc11293f9ea693676795b2c06c2671409353be529a` |
| Resources/orca-local-build.json                                               |         838 | `853bf536e053bea70a9ca9a0edbc0e6acff98aacc9b49bf89f3880dada80bfa8` |
| Resources/app.asar                                                            |   8,936,336 | `775a14d8ea00402283834e80d028a366c7bcebc0726669e867e875c50d46e6b7` |
| Resources/app.asar/out/main/index.js (logical archive entry)                  |   6,681,495 | `80de76bf5931776a4cc6412e5ef3223ffc02621f4acdaeebe1ddf95cf3786e79` |
| Resources/app.asar.unpacked/out/main/plugin-host-entry.js                     |       8,773 | `73b46ec4c4918285296d469e359730b74c2af470544769b751a7e1ceeb8723b8` |
| Resources/app.asar.unpacked/out/main/chunks/orcad-retained-source-xcMLm5K6.js |   2,636,238 | `bba249d334632f1b876bdebde6c41ab27c13e5186190568020c903b384341996` |
| Frameworks/Electron Framework.framework/Versions/A/Electron Framework         | 195,671,024 | `c1e83b7cfb26b2b353b4b47554301b9878fba6b6b72944064fa389a569b4b400` |

Hash/version evidence: `/tmp/cingcing-task7-installed-artifacts.json` and
`/tmp/cingcing-task7-runtime-and-fork-facts.log`. Archive content was extracted
in memory by the read-only ASAR header procedure in the
[installed-loader review](../specs/2026-11-14-installed-orca-loader-review.md).
These hashes identify bytes on disk, not code-signing authenticity, the loaded
build of the current application, or its running plugin process/runtime.

The new fixtures used real temporary directories selected through a controlled
TMPDIR under the system temporary area. The Domain test output explicitly says
`case-insensitive alias exercised`; it also exercises native realpath, symlink
aliases/retargets and directory replacement. Historical Task 1 describes this
temporary filesystem as case-insensitive APFS. This task made no new mount-type
or storage-device qualification: these observations do not establish the actual
production journal volume, directory-fsync semantics, crash atomicity, network
filesystem support or power-loss durability. Other OS/runtime/network namespaces
have no acceptance claim here.

## Task 7 experiment, failure, authorized harness repair and exact reruns

The initial requested command used the installed executable, controlled
environment keys **only** ELECTRON_RUN_AS_NODE and TMPDIR, no inherited user
environment, and fixed arguments:

```text
ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca --test --test-concurrency=1 test/plugin-owner-domain.test.mjs test/plugin-owner.test.mjs
```

It exited 1: **40/57**, zero skips/cancellations, 15,852.501583ms. Domain was
19/19; Owner was 21/38. All 17 failed fork-based cases exited **3 before ready**,
not owner assertions or an initial owner_busy collision. Log/meta:
`/tmp/cingcing-task7-electron-owner-domain.log` and
`/tmp/cingcing-task7-electron-owner-domain.meta.json`.

A single bounded, idle-only peer diagnostic retained at most 4KiB of output and
observed `helperExecPath:""`, exit 3, no ready, and stderr:

> [single-instance] Another Orca instance is already running for this userData profile; exiting this launch after requesting the existing window.

This unexpectedly reached the application's single-instance path. **A possible
existing-window/profile interaction is UNKNOWN, not zero side effects.** The
investigation did not request a plugin lifecycle action, read profile contents,
inspect credentials/messages or intentionally operate the GUI. It cannot prove
that the application's reported window request had no effect. Probes were
stopped and the failure was escalated; no singleton bypass, alternate profile,
helper executable or production operation was attempted. Diagnostic evidence:
`/tmp/cingcing-task7-electron-peer-diagnostic.log`.

The earlier direct runtime inspection exposed the actual intrinsic fork wrapper:
its environment/execPath patch is guarded by a **string modulePath** check. The
fixture passes a **URL**, uses `execArgv:[]` and originally `env:{}`, so that
string-only patch is bypassed. Before the subsequent stop steering arrived,
root's narrowly authorized single controlled comparison had already completed:
the same idle URL peer with child env exactly `{ELECTRON_RUN_AS_NODE:"1"}`
produced ready, exit 0 and stdio close; ordinary Node with child env `{}` did
the same. Logs: `/tmp/cingcing-task7-controlled-peer-electron.log` and
`/tmp/cingcing-task7-controlled-peer-node.log`. The idle comparison creates no
Owner/socket and is not itself cross-process ownership evidence.

Root then reviewed that new URL-guard evidence and explicitly authorized the
test-only repair and the following finite reruns. Commit `31e7d99` changes only
the fixture fork branch to:

```js
env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};
```

Worker-thread env stays `{}`; ordinary Node fork env stays `{}`. No parent env,
secret, alternate execPath/profile/port, production qualifier or fallback is
introduced. Original URLs, arguments, deadlines and ownership assertions remain.
Synthetic stderr is retained with a 16KiB byte cap; an early fork failure is
reported after its stdio close. Fixture teardown joins actual child exit **and**
ChildProcess close before removing temporary roots. The original total output
budget still applies. No production resource API changes were made.

| Exact authorized corrected run                                                                                                                         | Result                                                      | Evidence                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | --------------------------------------------------------- |
| Bundled executable, serial `--test-name-pattern='^subprocess real contender is refused while parent owns$'`, owner file                                | 1/1, exit 0                                                 | `/tmp/cingcing-task7-electron-peer-corrected.log`         |
| Once: full bundled Owner/Domain command above                                                                                                          | **57/57**, exit 0, zero skips/cancellations, 2,169.502083ms | `/tmp/cingcing-task7-electron-owner-domain-corrected.log` |
| Standalone Node, serial `--test-name-pattern='subprocess real contender\|two real process contenders\|only confirmed owner-process death'`, owner file | 3/3, exit 0                                                 | `/tmp/cingcing-task7-node-peer-compatibility.log`         |

Pipes in the table regex are Markdown-escaped. Controlled run metadata is
`/tmp/cingcing-task7-corrected-runs.json`. All reruns were serial; there was one
full rerun **after a concrete authorized fixture change**, not repeated attempts
until green. No occupied listener was killed and no alternate owner port chosen.
Owned synthetic peers are stopped/awaited by their fixtures. Node syntax,
Prettier and diff checks pass. No further runtime qualification probes followed.

The corrected 57/57 establishes these implemented temporary RunAsNode fixtures
on these exact runtime/OS bytes, including their controlled subprocesses and
worker threads. It neither rewrites the original 40/57 nor qualifies an actual
Orca plugin loader, host namespace, real WS adapter or production bootstrap.

## Reviewed Tasks 1–6: provenance and preserved failures

Short SHAs below resolve unambiguously in this repository; arrows distinguish
worker commits from reviewed root copies. Historical evidence is read from the
listed reports/logs and coordinator-provided review results, not rerun here.
Suite counts overlap; neither rows nor isolated reruns may be summed into a
single all-green invocation.

| Task                                                 | Worker → reviewed root commits                                                             | Evidence and counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1, immutable domain/qualification                    | `594365f` → `214e502`                                                                      | Missing-module and stale-proof reds; 19/19 green. `/tmp/cingcing-owner-domain-report.md`, `cingcing-owner-domain-{red,stale-red,green}.log` under `/tmp`.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2, private TCP Owner                                 | `3461db8` → `d464e78`; reentry `cfe24e9` → `30b2bed`                                       | 34/34 original green; four reentry cases red then 4/4 and 38/38 green. First full correction attempt **37/38**, initial owner_busy before assertActive, preserved in `/tmp/cingcing-owner-assert-reentry-first.log`. Reports `/tmp/cingcing-plugin-owner-report.md`, `/tmp/cingcing-owner-assert-reentry-report.md`.                                                                                                                                                                                                                                                                 |
| 3 prelude, retained completion                       | `857a105` → `d32a1aa`; `af4efd7` → `503b605`                                               | 20/20 completion initially; observer-revocation red 0/3, corrected 3/3; final completion/domain/owner **30/19/38** all pass. `/tmp/cingcing-owner-completion-report.md`, `/tmp/cingcing-owner-pin-producer-report.md`.                                                                                                                                                                                                                                                                                                                                                               |
| 3A, bootstrap issuer and private consumer            | `a42182d` → `8b29be8`; `2b14a0f` → `34bfd7c`                                               | Root issuer 51/51, private-consumer 57/57. Prelude first attempt **55/57**, two initial owner_busy cases; subsequent serial 57/57 is separate. `/tmp/cingcing-bootstrap-root.log`, `/tmp/cingcing-bootstrap-consumer-root.log`, `/tmp/cingcing-task3b-report.md`. Root also reported broader **137/138**, initial Owner collision, with an isolated pass; not a clean 138-case invocation.                                                                                                                                                                                           |
| 3B, namespace journal and corrective fences          | `a977b95` → `b52b4ab`; `c7ed167` → `63babd0`                                               | Initial red 0/39; later journal **53/55**, two initial owner_busy; combined **197/198**, bootstrap initial owner_busy; three isolated collisions 3/3. Corrective probes 0/2→2/2, permanent controls 1/5→5/5, journal **60/60**. Corrective combined **118/119**, bootstrap initial owner_busy; exact isolated 1/1, tightened FD controls 2/2. `/tmp/cingcing-task3b-report.md`, `/tmp/cingcing-journal-correction-report.md`; original logs remain there.                                                                                                                            |
| 4, CompletionScope/Credentials and passive authority | `8b3b786` → `f14a568`; `62c05d5` → `afd0afe`; `d366d0a` → `68e85f4`; `3a929af` → `c83caa6` | Producer 125/125; initial consumers 47/47. Corrective raw 0/3→4/4; dispatch 1/5 and coupled 0/3 reds; passive producer 0/6→10/10; combined focused 11/11; final corrected files **70/70**. Broader **281/282**, initial bootstrap owner_busy; isolated 1/1. Independent **42/43** initial collision plus isolated 1/1 stays separate. `/tmp/cingcing-task4-report.md`, `/tmp/cingcing-task4-correction-report.md`, `/tmp/cingcing-task4-correction-final.log`.                                                                                                                       |
| 5, gate and actual WS registry                       | `9c4c1d1` → `9d7d029`; `c837dbf` → `5cf4a3e`; `70de2f2` → `9aa016c`                        | Prelude reds 0/3, green 44/44 then unknown-factory 47/47; gate red 19/30→37/37; registry red 44/55→66/66. Final two commands **103/103**. Root related Runtime integration **430/430**. `/tmp/cingcing-plugin-owner-task5-report.md`, `/tmp/cingcing-task5-root-integration.log`.                                                                                                                                                                                                                                                                                                    |
| 6, disabled atomic composition and main correction   | `3ede745` → `75acc7b`; `824f324` → `56bc6f2`                                               | Original constructor red 0/3, integration 24/24; independent main findings then reproduced. Corrected final integration **40/41**, one initial atomic_owner_busy; single isolated panel case 1/1, subsequent mandated legacy 20/20. Original runtime credential/Git 76/76 and Lifecycle 28/28 remain historical. `/tmp/cingcing-task6-correction-integration-final.log`, `/tmp/cingcing-task6-correction-panel-isolated.log`, `/tmp/cingcing-task6-correction-legacy-final.log`; detailed [writer audit and intermediate failures](2026-11-15-plugin-owner-disabled-integration.md). |

Root's credential/gate/WS/Runtime integration at the reviewed Task 4/5 stage was
**500/500**, `/tmp/cingcing-task4-task5-root-integration.log`; root checks passed.
The earlier foundation full run **1776/1779** had two unchanged Codex fake
handshake leaves plus their parent; isolated 1/1 and 20/20, then a separate serial
1779/1779 are recorded in the development backlog. Its initial cause was not
proven and is not retroactively classified as a passing run.

Latest reviewed Task 6 root full serial result, **at `56bc6f2`**, is
**2007/2008**, zero skips/cancellations, 474,536.74825ms:
`/tmp/cingcing-task6-reviewed-root-full.log`. The sole failure was the existing
journal `ack rename success plus dir-sync failure and refused repair can leave
visible acknowledged bytes` fixture, whose child reported INITIAL `owner_busy`
before behavior. One exact isolated rerun passed **1/1**:
`/tmp/cingcing-task6-journal-collision-isolated.log`. Root check passed:
`/tmp/cingcing-task6-root-check.log`. No full rerun was done and **this is not a
single all-green 2008/2008 result**. No full suite/build was run in Task 7.

## Unmet activation gates

| Gate                                  | Current evidence / required remaining work                                                                                                                                                                                                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Actual loader and runtime association | Installed-source review plus RunAsNode fixtures; **zero dynamic actual-loader cases**. Prove the disposable host's loaded build/runtime and actual builtin resolution, parent ownership and handle release semantics. Current running application/plugin association is unverified.                                                     |
| Immutable installation domain         | Resolver fakes validate the mechanism only. Trusted installation mapping must bind canonical host profile/effective publisher.id namespace and every actual state root, independent of caller-selected stateDirectory. Aliases must converge; replaced/retargeted roots refuse. No model/route/JSON/Boolean may attest it.              |
| All participating writers             | Task 6 audits main, Runtime, Lifecycle, Store, connection-file Git/permission work, receipts, native/context/recovery/diagnostic/status continuations and routes. Qualify that complete inventory against the **actual participating production build and interfaces**; temporary fixtures cannot attest unknown direct/bypass writers. |
| Filesystem durability/recovery        | Qualify target-volume wx/private full writes, file fsync/close, same-directory atomic rename and directory fsync; fail closed if unsupported. Validate visible-ACK crash recovery under those exact assumptions. Temporary successful calls do not prove power-loss durability.                                                         |
| Real WS adapter                       | Reviewed WS foundation/registry exists; production async Runtime completion/ACK, parent authorization, REST/bot identity, private credential handoff and worker packaging remain separate, unimplemented integration prerequisites. Do not label an in-process FeishuConnection as isolated worker evidence.                            |
| Genuine bootstrap and residue         | Production freshness/settlement verifiers remain unavailable. Require exact-namespace genuinely fresh history or complete pre-journal host-write settlement evidence. If residue exists, preserve it until exact evidence is separately reviewed; no reset/adopt/equal-value route.                                                     |
| Legacy cutover                        | Verify **all** legitimate legacy writers stopped and prevent relaunch/downgrade/mixed mode before any participating writer starts. PID checks, stale unlink, TTL and a successful listener bind cannot exclude a nonparticipating old version.                                                                                          |

The [installed secrets contract](../specs/2026-11-14-installed-orca-secrets-contract-review.md)
derives the namespace format from host userData/plugins-data/effective
publisher.id/secrets.json.enc, not an actual project's state directory. No real
path/key/value was read here. Fulfilled own set means its normal installed host
operation completed; it does not mean durable host-vault fsync, continuing value
equality, global exclusion, or cancellation of earlier unknown writes. The
inspected backend exposes neither a fresh-namespace certificate nor a complete
pre-journal settlement barrier. **Quiescence, cold restart, child exit, null get,
equal bytes, empty directory, new bind or reconnect cannot supply those facts.**

Journal intent/epoch/ack/unreconciled metadata remains at the immutable namespace
root across different actual state roots. A local durability/unknown-close fence
is process-local, not itself durable settlement. In particular ACK rename can
be visible although directory fsync and repair failed: current process/new
wrappers still refuse. After crash, a protocol-produced exact ACK is distinct
from unknown host completion, but recovery remains conditional on qualified
atomic-storage/all-writer assumptions; do not infer the old sync succeeded or
invent an ACK for writing/unreconciled residue. No fallback SQLite/PID backend or
host-global lease is introduced or required.

## Finite actual-loader acceptance procedure — not executed

Root assigns this separately after a supported disposable isolation mechanism
is established. The isolated host must prove its catalog, userData, settings,
runtime channels and synthetic namespace are disjoint from production; do not
invent an isolation CLI flag, launch against production, or reuse a real plugin.
Use one tiny synthetic trusted plugin, temporary roots, fake host ports and no
real credentials/SDK/API/model. If isolation cannot be established, stop with
that exact gap rather than probing the current application.

1. **Bind evidence to the running artifact and exact incarnation.** Record
   loaded build/entry hashes and actual child runtime/builtin resolution. Arm a
   trustworthy exact-incarnation exit observer **before** the lifecycle trigger,
   then use a fresh held-fixture challenge proving that incarnation is live after
   registration. A reviewed host observer is one option, not mandatory access
   to a private ChildProcess API. The installed-loader review documents a macOS
   kqueue EVFILT_PROC/NOTE_EXIT candidate with successful EV_RECEIPT registration
   plus the held handshake; permission/registration/incarnation races remain to
   qualify. PID lookup, kill(0), ESRCH, restart replies, disconnect, silence or
   timeout are not death proof. No observer was registered in this task.
2. **Exercise actual loader ownership.** Create the Owner in that plugin
   process's main thread, not a WS thread/helper. Same-process/module, thread and
   second-process contenders must receive EADDRINUSE for the exact numeric
   namespace-first domain, including aliases/collisions. Panel/context disposal,
   module completion and WS-thread exit must not release the parent reservation
   while admitted protected JS can still mutate the synthetic state. A single
   contrary case falsifies support; an error callback cannot repair dual writers.
3. **Prove normal close and reentry.** Defer a fake admitted host set, real temp
   Store/connection-file writes, context startup and actual WS exit/termination
   separately. Stop admission synchronously, refuse new entry/callbacks, join
   those whole jobs, exact fulfilled metadata ACK and all actual WS exits, persist
   final facts, seal/drain, then release. Exercise late registration returns and
   invalid context/disposer results. Failed/unknown completion, writer persistence
   or cleanup must retain ownership; no timeout release. Verify old captured
   callbacks have zero effects after a successor acquires.
4. **Exercise isolated host lifecycle abnormal stop.** Test deactivate/reload/
   unload/service disposal, including a never-fulfilling deactivate and the
   installed supervisor's hard-stop path. Observe actual prior process exit with
   step 1; a new bind must follow qualified normal release or whole-parent death.
   No raw-handle auto-disposer may release while protected JS keeps executing.
   Preserve fake unknown host intent even if the successor binds; independent
   context children require their own actual cessation evidence.
5. **Close the installation/storage/credential gates.** Audit the exact intended
   production interfaces/packaged worker, immutable domain source and target
   filesystem, genuine namespace bootstrap branch and any exact residual intent.
   Use separately scoped evidence for real historical host effects; these fake
   loader cases cannot mint it. Bound IPC/output/teardown and require actual
   exits/close, with failure/inconclusive outcomes retained, never silently skipped.
6. **Record cutover and rollback constraints.** Before an eventual participating
   production build, stop and prevent relaunch of every legacy writer. Every
   production entry must acquire Owner and use the journal/gated composition;
   remove legacy fall-through. This is not a hot flag or a rolling mixed-version
   deployment. Rollback to PID-only versions also requires verified quiescence.
   Preserve Store, namespace journal, budgets, decisions, origins and accepted/
   uncertain receipts; never roll them back to make qualification pass.

This is a finite evidence procedure, not a new general user-approval workflow.
Unsupported loader/storage contracts remain explicit activation blockers, not a
reason to add alternate architecture or manipulate production during this task.

## Precisely scoped successor evidence

Under qualified handle semantics, immutable same-domain mapping, all-writer
participation and no mixed legacy versions, actual same-domain Owner acquisition
has two covered causes: prior normal seal/drain plus **all parent-owned WS thread
exits before listener close**, or termination of the **whole prior parent OS
process**. It can attest no future JS from those covered parent-owned threads;
it does not attest clean remote completion. A separately captured same-process
exact WS factory exit **and** terminate fulfillment can also supply its retained
local cessation evidence.

Future transport reconciliation may CAS **only** the exact attributed
`parent_ws_thread` fence: protocol/canonical domain, predecessor owner/run,
worker/attempt/generation and resource kind must match, and the CAS must still
win. Use the actual opaque acquisition/retention producer, never copied JSON,
PID, a bind Boolean or a nonexistent mandatory host-process-attestation API.
Missing/legacy attribution stays blocked. This report implements no CAS route.

Independent context/service children, outstanding host writes, source authority,
credential residue, spent budgets and remote task/receipt uncertainty are
unchanged. Acquisition never grants bootstrap, greeting, resend, rebind/adoption
or model retry. No secret null/equality check or local cleanup fence clearing
settles those independent effects. The amended transport contract replaces the
obsolete host-global lease/covered-WS verifyTermination proposals without waiving
any actual-loader, bootstrap, storage, writer or legacy migration gate.
