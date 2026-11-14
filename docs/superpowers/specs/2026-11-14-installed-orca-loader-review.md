# Installed Orca trusted-worker ownership prerequisite review

Date: 2026-11-14. Read-only investigation for the owner-boundary activation gate.
This is evidence and a proposed qualification procedure, not an implementation,
activation approval or completed loader qualification. The approved
[owner design](2026-11-14-plugin-owner-boundary-design.md) and
[implementation plan](../plans/2026-11-14-plugin-owner-boundary.md) remain unchanged.

## Finding

The installed **Orca 1.4.255 darwin/arm64** artifact starts a trusted plugin worker
as a distinct Node child OS process, not a plugin VM sharing Electron main's JS
heap. That plugin child is the proposed owner listener's **parent process** for
its own WS worker_threads; Electron main is its supervisor, not the listener
owner. The loader delegates builtin resolution to Node. Static inspection found
no host registry that independently closes a plugin-created net.Server while
allowing that plugin process to keep executing. This is evidence for the design,
not a runtime proof that such a release cannot occur.

Normal supervisor disposal requests the plugin's exported deactivate, then
forces **SIGKILL after 2 seconds**, and its dispose Promise waits for ChildProcess
exit. A long or failed plugin drain cannot veto that abnormal whole-process stop.
Successful future bind can therefore establish the design's local predecessor
boundary only under the already specified backend/version/loader qualifications;
it cannot establish host credential completion, independent child exit, task
completion or receipt delivery. Credential journal residue remains necessary.
No architecture change or host-global lease is proposed.

## Artifact identity and how it was read

Only installed application resources, repository source/designs, and CLI skill
reference output were read. No running plugin inventory/logs, user state,
credentials, environment values or messages were read. No socket or loader probe,
RunAsNode process, plugin command/test/check/reload, API or build was run.

The paths below use `R = /Applications/Orca.app/Contents/Resources`:

| Evidence | Value / exact path |
| --- | --- |
| Installed version | `/Applications/Orca.app/Contents/Info.plist`: CFBundleIdentifier `com.stablyai.orca`; CFBundleShortVersionString and CFBundleVersion `1.4.255` |
| Build stamp | `R/orca-local-build.json`: buildId `1.4.255-ccd4592634f5aeca03c58b80a36c619432211fa7-arm64`, commit `ccd4592634f5aeca03c58b80a36c619432211fa7`, platform `darwin`, architecture `arm64` |
| Packed archive | `R/app.asar`, 8,936,336 bytes, SHA-256 `775a14d8ea00402283834e80d028a366c7bcebc0726669e867e875c50d46e6b7` |
| Main bundle (I) | logical `R/app.asar/out/main/index.js`, 6,681,495 bytes, SHA-256 `80de76bf5931776a4cc6412e5ef3223ffc02621f4acdaeebe1ddf95cf3786e79` |
| Worker entry (W) | `R/app.asar.unpacked/out/main/plugin-host-entry.js`, 8,773 bytes, SHA-256 `73b46ec4c4918285296d469e359730b74c2af470544769b751a7e1ceeb8723b8` |
| RPC implementation (D) | `R/app.asar.unpacked/out/main/chunks/orcad-retained-source-xcMLm5K6.js`, SHA-256 `bba249d334632f1b876bdebde6c41ab27c13e5186190568020c903b384341996` |

These are installed artifact hashes, not proof of code-signing authenticity or
of the currently running app's loaded build. No source checkout was substituted
for this artifact. Runtime association with this exact build remains a gate.

The ASAR was parsed as bytes in Python without executing its code: read the
four little-endian header words, decode the JSON of length word[3], locate
`files.out.files.main.files['index.js']`, seek `8 + word[1] + int(offset)`, read
`size` bytes and verify the SHA above. W and D are marked unpacked in the archive
header and were read at the corresponding installed unpacked paths. I is minified;
locations below are **zero-based UTF-8-decoded string character offsets**, not byte
offsets or guessed original-source line numbers. Named functions/search anchors
permit independent verification without formatting or rewriting the bundle.

Version-matched documentation was obtained with the installed
`R/bin/orca skills get orca-plugin-authoring`, and references `host-api.md` and
`workflow.md` using `--reference references/<name>`. These read-only commands were
used; no plugin lifecycle command was invoked. The authoring guide says bare
worker imports resolve as Node does and a worker save restarts the worker,
dropping its memory. Workflow distinguishes real worker lifecycle from the
stand-in host used by plugin check/mountWorker; those mocks cannot qualify this
ownership boundary. CLI transport internals are not claimed side-effect-free,
but no application/plugin mutation command was requested.

## Confirmed installed implementation

### Spawn, identity and module resolution

- I offset **19,815** binds `Nn=require("node:child_process")`. I **6,266,679**
  (`qni`) selects packaged `app.asar.unpacked/.../plugin-host-entry.js`; I
  **6,417,757** supplies it using `app.getAppPath()` and `app.isPackaged`.
- I **6,266,756** onward, `Jni`, calls `Nn.fork(entryPath, [], ...)`, with
  `execArgv:[]`, advanced IPC serialization, ignored stdin and piped stdout/stderr.
  `zni` (immediately before it) supplies an allowlisted environment and
  `ELECTRON_RUN_AS_NODE=1`. No environment values were inspected. This is a
  process-per-worker spawn, not node:vm or a worker_thread invocation.
- I **6,272,012** (`_7`) keys the spec by pluginKey, rootDir, mainEntry,
  manifest/content/dev revision and granted capabilities. `ari` holds workers
  and generations keyed by pluginKey. Matching calls reuse that worker;
  differing specs await deactivation before activation. This is not a dedicated
  worker per workspace/chat/panel. Separate app processes are not excluded by
  that in-memory map; the namespace owner backend must still exclude them.
- W line 2, `T(n)` joins pluginRoot/mainEntry, prepares module hooks, imports
  its file URL, requires a **default** activation function, optionally records
  a **named** deactivate function, awaits activation and announces ready. The
  activation return value is not treated as a resource disposer.
- W line 2, `D(e)` / `k(e)` installs `node:module.registerHooks` and source maps.
  Resolution first calls the next Node resolver; fallback only handles failed
  relative imports within lexical/real plugin roots. Loading only transpiles
  selected plugin source files. A `node:net` or `node:worker_threads` specifier
  follows the default resolver/load chain, not an Orca net facade or VM proxy.
  Static delegation does not establish actual builtin acceptance/runtime version
  in the running loader. No dedicated host process attestation API is created.

### Reload, deactivate, disposal and exits

| Trigger | Installed behavior and evidence |
| --- | --- |
| Changed dev content or worker spec | I `_7` / `v7` includes content hash and devRevision; `ori.reconcile` at about 6,278,400 awaits manager.deactivate for changed/removed specs, then ensures replacements. Watch refresh calls service.refresh; not an in-place JS context swap. Documentation's restart claim agrees with this path. |
| Explicit restart | D **2,073,100**, `plugins.restart`, awaits service.deactivatePlugin; I **6,362,501** delegates to workerController.deactivate. The reply exposes plugin state, not a public ChildProcess handle/exit attestation. Next command/event may start it again. |
| Dev unload | D **2,069,625**, `jpt`, removes the disposable dev path then awaits service.refresh/reconciliation. Dev reload uses kpt/Apt and refresh, D **2,068,293**. No invocation occurred here. |
| Worker shutdown | W `k()`: once only, await optional named deactivate; log its error if rejected; then process.exit(0). There is no automatic traversal of raw plugin net servers or user disposables before that exit. |
| Supervisor dispose | I **6,270,043**: stop accepting worker requests, send shutdown, arm Wni=2000ms SIGKILL timer, and resolve on child `exit` (or already recorded exit). Sending kill is not itself the resolving event. |
| Worker disconnect/fatal/uncaught failure | W final statements call process.exit on IPC disconnect and uncaughtException/unhandledRejection; I Jni rejects pending calls, kills on disconnect/fatal, and observes exit. Startup timeout/abort and event budget/timeouts can kill as well. |
| Idle worker | I `iri`/`ari.reapIdle`: default idle 300,000ms, no in-flight tracked calls, excludes keepWarm hooks/statusbar workers; disposal follows the same shutdown/kill path. A raw listener alone is not included in host inFlightCount and does not prevent this disposal. |
| Whole plugin service disposal | I **6,363,182** awaits workerController.dispose; `ori.dispose` delegates to `ari.disposeAll`, cancelling activations and awaiting worker disposals including tracked idle stops. This is broader than closing a panel. |
| Panel/workspace context | I Tni.close removes/aborts panel channels; workspace.changed is delivered as an event. Neither reviewed path by itself enumerates/closes plugin-created net handles or proves worker death. No generic plugin-context-dispose notification carrying an actual-exit proof was found in the reviewed worker API. |

I Jni's `u.on('exit',...)` is primary **host-internal** death evidence for the
exact ChildProcess object; `onExit` and generation comparisons fence old handles.
The public worker API does not expose that object. IPC disconnect, cancelled
host requests, ready/running/error status, logs and callback silence are weaker
facts. Failed kill could leave dispose pending; no timeout fallback resolving as
success was found in that wait. Repeated concurrent calls to dispose are not
independent exit attestations because its already-disposing branch returns early.

### What owns the raw resources

No loader wrapper/VM was found around the plugin's Node module or net.Server.
The intended listener must be created in W's plugin process main thread and its
reference/close authority retained privately there. A listener in a WS thread or
auxiliary child would establish the wrong owner boundary. Creating new worker
threads is an ordinary builtin operation here, but no host-provided worker exit
registry was found: the proposed plugin WS registry still needs actual Worker
exit events, not callback fencing, before voluntary listener release.

Supervisor process.exit/SIGKILL is an **abnormal whole-plugin-process stop**, even
if requested by an otherwise ordinary restart. OS process termination stops its
JS threads and releases its local handles; this is distinct from voluntary
Owner.close after successful writer/WS drain. A new incarnation must not claim
that the old completion pins or drain succeeded just because restart succeeded.
Independent context-service children and already-dispatched host work are outside
this local process boundary.

Host calls cross IPC: W `w` stores response continuations; I Jni starts a host
AbortController per request and cancels it on child exit. Host-call policy and
services live outside W (I **6,246,500** onward); the reviewed secrets adapter is
in that host service, not in the plugin child. Cancellation is not proof of
rollback or of no late effect. This review neither invokes nor certifies the
secret store backend. Keep namespace-level writing/unreconciled intent across
crash; only exact acknowledgments following fulfilled host completion qualify.
Neither bind, equal secret bytes nor an exit observation settles that effect.

## Unknowns and smallest separate qualification

**Not yet qualified:** actual running loader/build association; actual builtin
resolution and parent-thread TCP exclusion under that loader; no unexpected
raw-handle closure during a still-live plugin incarnation; worker_threads exit
and arbitrary native/library behavior; actual restart/deactivate/service teardown
ordering under failure; independent child termination; remote/host write effects.
Previously recorded Electron RunAsNode probes remain useful OS evidence, not
substitutes. This inspection ran **zero dynamic qualification cases**.

Root can separately review the following finite, synthetic qualification slice.
It requires a disposable isolated Orca profile/runtime whose plugin catalog,
settings, userData and runtime channels are proved disjoint from production;
validate the supported isolation launch mechanism first rather than inventing a
CLI flag or launching a second host against production state. No existing plugin
or real credential namespace is loaded. Use a tiny new synthetic trusted worker
with no host capabilities, temporary roots and an in-memory fake host-work port.
Only subsequent explicitly scoped acceptance may run local sockets/lifecycle
operations; none are authorized or executed as part of this report.

1. **Trusted exact-incarnation exit evidence:** require an independently
   trustworthy exit observation bound to the fixture incarnation, without making
   access to the supervisor's private ChildProcess object mandatory. A reviewed
   host observer on that exact object is one option. A read-only documented macOS
   candidate is kqueue EVFILT_PROC/NOTE_EXIT: the installed SDK manual says a
   normally visible process can be watched, and distinguishes NOTE_EXIT from
   child-only NOTE_EXITSTATUS. Use EV_RECEIPT and require a successful registration
   receipt (EV_ERROR with data=0), then a fresh held-fixture challenge/response
   proving that same incarnation is live **after registration and before the
   lifecycle trigger**. Keep that observation armed through the trigger; only its
   NOTE_EXIT event, bound to that held incarnation, supplies death evidence.
   Registration failure, missing receipt, identity race, observer loss or failure
   of the post-registration handshake is inconclusive. PID lookup, ESRCH,
   callback silence, timeout and a restart reply are not substitutes. No process
   event registration or probe was performed for this revision.
   The manual is
   `/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk/usr/share/man/man2/kqueue.2`,
   lines 326–331, 539–550 and 706–728; SHA-256
   `48302f5a7c664d9323dca51593253a30e7263161a6ea514fcb89cdcedd03d2a4`. This is a candidate procedure, not proof the actual observer
   has permission or correctly handles incarnation races in the installed host.
   Record bounded synthetic identities/IPC and entry/build hashes, not argv/env
   or user data. If instrumentation is chosen instead, label its artifact and
   remaining stock-artifact gap. Merely importing W with fork in a stand-alone
   script tests the entry sublayer, not actual service lifecycle orchestration.
2. **Actual entry and live exclusion:** load only that fixture through the real
   loader, verify node:net and node:worker_threads imports and that listener
   creation is in main thread of the observed plugin child, distinct from host.
   Bind the exact deterministic numeric IPv4 domain/port, no fallback. A second
   server in that process, a thread and a separate synthetic process each must
   report EADDRINUSE. Ordinary module completion, panel/context disposal and
   worker-thread exit must leave an external contender refused while the
   protected plugin JS remains admitted. A bind success while admitted old JS
   can still perform a synthetic write falsifies qualification immediately.
3. **Voluntary close:** gate fixture work, defer a fake already-admitted host
   set, request Owner.close, and prove new work refuses while the same reservation
   remains unavailable to a contender. Fulfill the fake set, durably ack in temp
   storage, await all registered Worker exits, seal/drain and release. Verify
   exact order and then contender success. This validates only fake host work.
4. **Actual lifecycle abnormal stop:** via the isolated host's real restart,
   disable/unload and service disposal paths, separately exercise prompt
   deactivate and never-fulfilling deactivate. Observe old process exit using
   step 1, including the hard-stop path after the installed 2s grace; verify
   contender admission only after voluntary safe release or actual death. Kill
   the synthetic plugin process in a separate case and observe exit. Old callback
   counters must stop; silence alone never supplies the proof. Preserve durable
   unresolved records after unknown fake host completion, even if a successor
   binds; that successor may not start credential work or clear residue.
5. **Bounds and interpretation:** all IPC, output, test and teardown waits are
   bounded, with real exit/close evidence for children/threads. Deadline expiry
   means failed/inconclusive qualification and retained resources, never success.
   Assert no delayed old callback mutates the temporary writer after a voluntary
   new owner starts. Use deterministic barriers rather than sleeps as stop proof.
   No model, host secrets method, remote API, production reload or persistent
   production migration belongs in this fixture.

Passing this slice would qualify only the recorded loader/build/platform and
controlled resource paths. It would not establish the immutable namespace map,
legacy quiescent migration, journal filesystem durability, bootstrap settlement,
all-writer audit or independent-context shutdown gates. Those remain the
separately reviewed implementation/activation acceptance requirements. No source,
configuration, owner backend, production lock or implementation plan was changed.
