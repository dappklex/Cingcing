# Task 6: disabled owner integration and writer audit

Date: 2026-11-15. Baseline: root `f865277`, normally merged into this
credential worktree as `e9cb318`; no history reset or rewrite. Scope is Task 6
of the approved owner-boundary plan, not Task 7 activation.

## Selection and authority

`activatePlugin(host, options = {})` and the default plugin export retain the
legacy path and existing options. The separate trusted JS constructor
`createAtomicPlugin(host, config, options)` returns `{ready, close}`. There is
no route, environment variable, option flag, CLI command, or automatic fallback
selecting it. An unavailable new composition never falls back to the PID lock.
The legacy stale-PID path remains unchanged and is **not** made safe by this
work; quiescent migration remains mandatory before any future activation.

The constructor requires actual factory-issued Domain/Qualification, an actual
bootstrap issuer, and a trusted synchronous `issueBootstrapProof(owner)` closure
which produces its one-use proof only after acquisition of that exact Owner.
It does not supply production verification evidence. Configuration is copied
from strict own-data properties; copied qualifications/proofs do not work.
`projectBaseDirectory` is an optional absolute trusted JS composition path for
isolated fixtures, not a user-facing ownership toggle.

The real Owner is acquired before host credential access, Journal admission,
Store.load, Runtime/Lifecycle, bridge, or context startup. Journal admission
precedes Store.load. Every atomic Store receives the reviewed write gate.
The returned Store facade refuses new transactions after admission closes and
cannot redirect `file`; the underlying Store still enforces its actual gate.
Raw credential ports, Scope, proof, Journal, gate, registry and receipt/finalizer
ports are not returned through Runtime, routes, or composition options.

## Exact credential writer audit

Audit commands:

```sh
rg -n 'secrets\.(get|set)' src
rg -n 'secrets.get|secrets.set' src
```

| Site                                                               | Atomic dependency                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| main legacy secrets adapter                                        | Remains exclusively legacy. Atomic mode captures the trusted raw host RPC privately, once, without the legacy consent retry loop.                                                                                                                                                                                |
| main private `secretCall`                                          | Only atomic raw credential producer; unwraps the exact native RPC response inside its first intrinsic Promise fulfillment callback before forwarding a primitive string/null or void. Mutated thenable receipts are refused without calling their `then`. Fixed errors contain no key/value/path/raw host error. |
| main reconnect `secrets.set(app:id)`                               | Same corrected public Credentials view as Runtime/Lifecycle; no separate host setter or namespace-residue reset.                                                                                                                                                                                                 |
| Runtime.recover token get/set                                      | Corrected public Credentials, including the non-app token key.                                                                                                                                                                                                                                                   |
| Runtime.connectNow app get                                         | Corrected public Credentials. Owned allocation additionally captures a genuine project authority proof/lease; exact app must identify one current active project.                                                                                                                                                |
| Runtime.bindNow app/token sets                                     | Corrected public Credentials for both keys.                                                                                                                                                                                                                                                                      |
| Lifecycle checkpoint onboarding-app set, binding credentialRef get | Corrected public Credentials. A late provider result during normal drain may retain exact resource identity metadata, but cannot start a fresh host credential write.                                                                                                                                            |

The namespace Journal is never acknowledged/cleared by per-root status changes.
The cross-root crash fixture leaves a writing intent, then demonstrates zero
host/worker/model calls for app, token and onboarding keys in another actual root.
No settlement/reset/adoption route was added.

## Whole writer and continuation inventory

| Writer or continuation                                                                                     | Retention and fence                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| main initial settings/worker facts, health refresh, diagnostic, final facts                                | Real gated Store; entire health/diagnostic promises tracked before their first await. Failed persistence leaves the gate/fault blocking release. Final facts use only a private shutdown transaction before seal.                                                                                                                     |
| main panel/command/HTTP entry, async discovery, statusBar, panels.post/disposal, timer/nativePoll/recovery | Synchronous admission checks and retained whole jobs. Captured handlers recheck after asynchronous work; disposal Promise<void> is joined. Timers, authority and routes stop synchronously. Raw native reads remain retained even after a stop race resolves.                                                                         |
| main context replacement/start/control/failure/close                                                       | Entire pending factory is retained, including its eventual service. Late startup after close is actually closed before release and cannot publish ready facts. The service port fences controls; unknown close results refuse release. A factory which never settles retains the Owner.                                               |
| bridge listen and close                                                                                    | Whole startup retained before await; close before listen joins eventual actual server closure. Existing bridge close waits pending HTTP requests. Old endpoint/control callbacks cannot regain business admission.                                                                                                                    |
| Runtime async methods, serial operations, connection callbacks, native synchronization, receipts           | Private WeakMap attachment tracks whole AsyncFunction/serial entry plus protected native/Orca/connection ports. New business calls still require active admission during drain; private receipt credits are tied to an exact still-pending owned job, not a caller Boolean. Inherited async context is unusable once its job settles. |
| Runtime.writeConnection                                                                                    | One actual gate operation covers lstat, mkdir/chmod, `.gitignore`, Git subprocesses, info/exclude read/write, token file and final chmod. Endpoint/token/project path are captured before awaits. Original prototype entry also consults private ownership. Git index/environment and symlink protections remain unchanged.           |
| Lifecycle registration, URL notifications, provision, checkpoint, bind                                     | Entire original pipelines retained independently of abort races, including ignored AbortSignals and late provider results. Individual mkdir/Git operations enter the real gate. Private late receipt permits only exact metadata checkpoint; no new credential write, notification, model task or bind is admitted after drain.       |
| Lifecycle final cancellation                                                                               | Only this instance's owned active onboarding rows are cancelled/review-marked, with associated unsubmitted bootstrap rows; accepted history, targets, origins and unrelated old resource rows are not reclassified.                                                                                                                   |
| WS hosts, including retired hosts                                                                          | Actual reviewed registry tracks factory-issued hosts **before start**. Stop synchronously fences later start; release awaits actual worker exit **and** termination confirmation. Raw in-process FeishuConnection is explicitly refused.                                                                                              |

Ordinary job rejection is not a claim that a remote operation succeeded; its
actual underlying operation is separately retained. Critical writes and cleanup
failures latch a fixed local fault; gate and credential faults retain their own
reviewed fences. No atomic `allSettled` result is used as release evidence.
The legacy close implementation remains separately legacy.

## Shutdown contract

The actual Owner's six hooks perform these operations in order:

1. Close admission/authority/timers and callback generations synchronously,
   begin gate drain, stop Runtime/Lifecycle, start registry stop before any await.
2. Join all retained jobs, main cleanup, Lifecycle/Runtime tails, connection
   facade closes, Credentials.close, Journal.drain and Store gate drain.
3. Join that registry stop's actual exit/termination evidence.
4. Persist only private local final facts/resource cancellation through the gate.
5. Seal Journal and gate; drain them.
6. Require sealed/stopped producers, no pending job, and no local fault.

Only the reviewed Owner orchestrator can release its listener. Unknown host
completion/pin, physical close, worker exit, write, final persistence or cleanup
retains ownership. There is no raw listener close, stale unlink, timeout-as-exit
proof, or finally-release shortcut in the atomic path. Already admitted exact
host fulfillment can finish durable metadata through the reviewed normal-drain
completion pin; new host calls cannot start during drain.

## Evidence and intermediate failures

All fixtures use temporary files, fake credentials/REST/SDK/model ports and real
factory-produced Owner/Store/Journal/Tracker/WS registry. WS fixtures use an
actual Node Worker. Retention assertions include an independent process trying
the exact owner ports. Fault fixtures run in owned child processes and terminate
only those fixture processes after evidence; no existing occupant is killed and
no fallback port is chosen.

Initial integration RED: 0/3, missing constructor
(`/tmp/cingcing-task6-red.log`); base GREEN: 3/3. Lifecycle late-checkpoint RED
exposed a missing private nested receipt context; corrected green: 2/2
(`/tmp/cingcing-task6-lifecycle-green.log`). Raw RPC receipt RED: 1/2, a mutated
raw receipt's `then` executed once and incorrectly released; validation moved
inside the raw native fulfillment observer, GREEN 2/2 with `thenCalls=0`
(`/tmp/cingcing-task6-rpc-green.log`).

Intermediate integration runs 17/18 and 22/23 were a deterministic implementation
error: a private drain helper named `join` shadowed path.join, breaking the
default project directory. It was renamed `drainJobs`, and the isolated case
passed. These are not infrastructure or owner_busy failures. An early fake
health callback also incorrectly called `.catch` on void; it and the owned
test-runner deadline were corrected before the actual worker test passed.

Adding the final preservation assertion initially produced 23/24 because the
test seed had not created settings before assigning dailyBudget; the fixture
now initializes that complete metadata record. This was a test setup failure.

Original implementation verification before the main correction below (all
commands exited 0; these passing tests did not cover the newly reviewed gaps):

| Command                                                                                                                            | Result                                                                          | Log                                              |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------ |
| `node --test --test-concurrency=1 test/plugin-owner-integration.test.mjs`                                                          | 24/24, including accepted/uncertain history, selections and budget preservation | `/tmp/cingcing-task6-integration-acceptance.log` |
| `node --test --test-concurrency=1 --test-name-pattern='close\|worker lock\|startup\|reconnect\|registration' test/plugin.test.mjs` | 20/20, after final integration run                                              | `/tmp/cingcing-task6-legacy-acceptance.log`      |
| `node --test --test-concurrency=1 --test-name-pattern='Git\|plain folder\|symlink\|credentials' test/runtime.test.mjs`             | 76/76 including subtests                                                        | `/tmp/cingcing-task6-runtime-focused.log`        |
| `node --test --test-concurrency=1 --test-name-pattern='close\|checkpoint\|provision\|cancellation' test/lifecycle.test.mjs`        | 28/28                                                                           | `/tmp/cingcing-task6-lifecycle-legacy.log`       |

The regex pipes above are escaped for Markdown tables only. Prettier checks on
all seven changed/new files and `git diff --check` pass. No full suite, build,
deployment, real host credential call, customer state or remote API was used.

Earlier Task4 281/282 and reviewer 42/43 initial owner_busy disclosures remain
historical; this report does not turn those runs into all-green claims.

## Main correction after independent review

The independently reviewed Runtime/Lifecycle half is unchanged. The original
three main probes were rerun against this worktree before correction, using
only their fixture import redirected to the current checkout. They confirmed:

- While initial Store.rename was held, close stopped admission but startup then
  registered 22 routes, ready fulfilled, and close retained the Owner in error.
- Synchronous first registration closing the genuine Owner was followed by 21
  more registrations; none of the 22 returned resources had been disposed.
- An admitted context factory returning undefined during close allowed listener
  release with its actual synthetic Worker still alive.

The private main composition now checks admission after initial-state persistence
and every startup await, before/after registration, before recovery/timers, and
before ready publication. Registration methods are captured before the final
admission check, so a method getter closing the Owner cannot dispatch afterward.
The synchronous startup capability callback is also bracketed by admission
checks; final facts are only attempted for a Store whose load actually completed,
so cancelling before any loaded writer does not fabricate a final transaction.
An exact synchronous registration return must contain an own data `dispose`
function; it is captured immediately and retained even when stop already ran
inside the call. Its late return is disposed and joined. Missing/async/unsupported
returns or failed/unknown disposal latch failure; they cannot attest no resource.
Disposal still requires void or a native Promise fulfilled with void.

Known startup cancellation rejects ready with `atomic_startup_cancelled` **only
after** Owner.close actually succeeds; failure cannot be converted into that
code or a release certificate. Pre-resource cancellation performs zero later
registrations/host calls/model starts. The same constructor/legacy default and
options remain, with no activation toggle or fallback.

Context factory results are validated in the retained critical startup's first
native Promise fulfillment observer. The supported result is a plain non-Proxy
object with own data endpoint (nonempty string, at most 4096 characters), control
and close functions. Captured methods are bound to that exact result and forwarded
through a private wrapper, without assimilating a raw thenable result. Missing,
null or malformed service results after an admitted factory attempt are unknown
allocation outcomes, **not** the optional not-started cleanup case: they latch
failure and retain the Owner. Supported cleanup must still return a native
Promise fulfilled with void; unknown completion holds ownership. This is shape
validation, not a new production context provenance/exit qualification API.

Permanent tests include the real initial Store.rename barrier, synchronous panel
and command reentry, lookup reentry, six unsupported registration/disposal cases,
and actual isolated synthetic Worker context cases (undefined/null/bad-close/
bad-control, valid awaited exit, unknown close). Invalid-return fixtures capture
the live worker at Owner.close, then explicitly terminate and await **only their
own Worker** for teardown. Independent port contenders prove owner retention;
the fixtures never label a fake service as an actual production context process.

Correction RED evidence: the first seven permanent cases recorded six failures
and one existing bad-close pass, then kept the test process alive because the
bugs retained owners; only that owned runner and test child were terminated.
Those seven cases then passed 7/7. The additional lookup test failed 0/1 before
capturing the method ahead of admission and passed 1/1 afterward. Explicit clean
cancellation-code assertions failed 0/4 before the typed cancellation path and
passed 4/4 afterward. Those targeted red/green runs had no initial owner_busy
collision; the final larger run's collision is reported separately below.
An added startup-capability callback case also failed before the early admission
check (Owner incorrectly retained; only its own runner group was terminated) and
passed 1/1 after it. Logs are
`/tmp/cingcing-task6-correction-capability-{red,green}.log`.
The six added registration/disposal contract cases were also checked against an
untouched temporary `git archive 3ede745` snapshot with only current tests/fixture
copied in: 0/6 as expected (ready incorrectly accepted). All six pass on corrected
source, including in the final larger run. Baseline evidence is
`/tmp/cingcing-task6-correction-registration-baseline-red.log`; the focused
contract run passed 8/8 in `/tmp/cingcing-task6-correction-contracts.log`.

Original probe outputs after correction (all three processes exited 0):

- startup: ready cancelled, close released, zero late registrations/disposals;
- registration: ready cancelled, close released, zero later calls, exactly one
  returned resource disposed;
- context empty: close retained with live Worker, followed by observed exit of
  that fixture Worker during explicit teardown.

Probe logs: `/tmp/cingcing-task6-correction-original/*.red.log` and `*.green.log`.
Permanent red/green logs: `/tmp/cingcing-task6-correction-red.log`,
`/tmp/cingcing-task6-correction-first-green.log`,
`/tmp/cingcing-task6-correction-lookup-{red,green}.log`, and
`/tmp/cingcing-task6-correction-cancel-code-{red,green}.log`.

Final correction verification:

- Integration command from Task6: **40/41**, with one initial
  `atomic_owner_busy` before the synchronous-panel case reached registration;
  `/tmp/cingcing-task6-correction-integration-final.log`, also preserved as
  `/tmp/cingcing-task6-correction-integration-40of41-ownerbusy.log`.
- That exact panel case was run once in isolation and passed 1/1;
  `/tmp/cingcing-task6-correction-panel-isolated.log`. No occupant was killed,
  alternate port selected, or full file repeated until green. An earlier
  40-case run passed 40/40 before the last capability-callback case/guard was
  added; the latest 41-case run is not described as all green.
- Mandated serial legacy command, run afterward: 20/20;
  `/tmp/cingcing-task6-correction-legacy-final.log`.
- Prettier on the four changed files and `git diff --check` pass.

No Runtime/Lifecycle, reviewed producer API, production loader or activation
change is part of this correction. Existing limitations below remain gates.

## Remaining gates and limits

This is source-selected **offline integration**, not live wiring or activation.
Production default remains legacy. No production async ACK/REST/bot-identity WS
facade or worker packaging is supplied; the fixture cannot qualify it. Actual
plugin-loader ownership/exit behavior, immutable namespace/migration evidence,
fresh namespace/pre-journal host-write settlement, filesystem/platform acceptance
and the no-mixed-legacy barrier remain Task7 gates. Static artifact analysis or
RunAsNode cannot satisfy actual-loader qualification.

Context cleanup testing uses an explicit deferred service/close fixture; no real
context child/plugin/model is started by these tests. Its actual child-exit
contract remains the reviewed context-process implementation, not WS registry
evidence. A permanently pending startup/cleanup retains ownership rather than
inventing bounded cancellation. A successful local bind/release does not prove
remote writes, receipts, models or independent children settled, nor host-global
exclusion or power-loss durability. The known concurrent force-add-after-Git-
check window remains; credential-file protection is not an atomic Git lock.
