# Same-plugin atomic owner boundary

Date: 2026-11-14. Status: final amended design for root review before a separate
implementation plan. Source baseline: root `6a7006f`; only synthetic offline
probes were run, with no actual plugin or production state access.

Read alongside [transport supervision](2026-11-14-transport-supervision-design.md)
and its [implementation plan](../plans/2026-11-14-transport-supervision.md).
This proposal corrects their worker-lock premise and narrows Task0's former
host-global credential-lease requirement using the reviewed plugin-private
secrets namespace. It does not enable supervision or implement credentials.

## Problem and required guarantee

`src/main.mjs:activatePlugin` currently reads a PID after `open(worker.lock, wx)`
fails, uses `kill(pid, 0)`, then unlinks and reopens. Two contenders can both read
a dead PID: A removes the old file and opens its new file; B's delayed unlink
removes A's new file, allowing B to open another one. Both can instantiate Store,
Runtime and secrets writers. Fresh PID reads, birth metadata, TTLs, rename of the
same pathname, and write epochs inside separately loaded JSON stores do not make
this sequence atomic. The coordinator's independent ABA reproduction establishes
the defect; this design did not rerun or operate that production path.

Required invariant: at most one participating plugin instance can initiate
protected mutations in a single ownership domain. A successor starts those
operations only after the predecessor has sealed/drained its writers and all
parent-owned WS worker threads have actually exited, or the entire predecessor
parent OS process has terminated. No guard living solely in an auxiliary
child suffices: killing that child releases its OS lock while its parent can
continue writing before receiving an asynchronous loss notification.

Protected mutations include state/connection-file writes, credential get/set
protocol operations, registration, worker/controller control calls and background
callbacks that can initiate effects. Read-only diagnostics must not instantiate
an alternate writer. The public plugin entry, internal `activatePlugin`, panel
handlers, HTTP bridge/CLI actions, event handlers, timers and teardown all use
one acquired owner capability. No new model-facing acquisition/recovery API.

## Alternatives

| Approach | Safety and availability | Decision |
| --- | --- | --- |
| Parent-owned deterministic IPv4 loopback TCP listener | OS arbitrates live binds. Hash collisions/unrelated listeners intentionally cause availability refusal, not another writer. Needs strict release ordering and actual host validation. | Selected sole backend for all participating new versions. |
| Parent-owned SQLite transaction lock | Bundled Electron supports the builtin, but same-process raw-FD close demonstrably releases external exclusion while DatabaseSync still believes its transaction is held. A private wrapper cannot control unknown loader/library/worker readers in the plugin process. | Considered and rejected for this parent-owner role; no all-FD audit capability substituted for a host lease. |
| Refuse every existing PID file, including apparently stale files | Removes automatic stale takeover but sacrifices crash recovery; manual recovery needs verified old-instance shutdown and a version barrier, not PID/TTL inference. Unlink-based normal release still cannot safely coexist with legacy stale-takeover code. | Temporary conservative operating policy, not the permanent automatic-owner protocol. |

TCP is the only backend, with no alternate port, address, SQLite/PID path or
auxiliary-process fallback. All participating versions share its immutable mapping.
This choice is **not** based on a supposed Node22 host limitation. A backend change
would require a new quiescent version migration, not a runtime fallback.

### Actual bundled Electron evidence

Root's capability evidence was independently reproduced using
`ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca`: Node 24.22.1,
Electron 43.8.6, darwin/arm64. Dynamic `node:sqlite` import and DatabaseSync succeed
with SQLite 3.53.4 in this mode. RunAsNode is not definitive actual plugin-loader
acceptance, and package engines >=22 does not establish the running host version.
No package minimum or external Node requirement is changed by this design.

**TCP probe:** `/tmp/cingcing-owner-tcp-evidence/probe.mjs`, results
`/tmp/cingcing-owner-tcp-evidence/results.json`. Run the above executable with that
script, on one command line. Script SHA-256:
`4ac590f16d83b0a60da7bc1c0b6f0162b83633a7a476553456204e7034b4ffcd`.
The probe hashes a canonical temporary root to the specified single port, never
uses an alternate port, and binds numeric 127.0.0.1 with exclusive:true. Subprocess
IPC and worker waits have 8-second termination deadlines, bounded stderr, and
actual close/exit observations. Ten observations passed:

| Temporary offline observation | Result |
| --- | --- |
| Same-process second server | EADDRINUSE |
| Different process while parent owns listener | EADDRINUSE |
| Same-process worker_thread second server; actual worker exit 0 | EADDRINUSE |
| External contender after that worker exits | EADDRINUSE |
| External contender after same-process ordinary file open/close | EADDRINUSE |
| External contender after local client connect/close | EADDRINUSE |
| External contender after parent normal listener close | Acquired |
| Parent contender while another OS process holds listener | EADDRINUSE |
| External contender after that holder's normal close and process exit | Acquired |
| External contender after holder SIGKILL and confirmed process close | Acquired |

These test OS reservation behavior under the installed Electron runtime, not
production owner integration, shutdown barriers, plugin loader behavior or other
OSes. The temporary child is a synthetic competing owner process, not a proposed
child-held lock on behalf of an application parent. No host API, plugin loader,
GUI, real state, credential, model or external network was exercised.

**SQLite scope control:** the prior eight probes remain considered evidence;
`/tmp/cingcing-owner-tcp-evidence/sqlite-process-scope.mjs` and its
`sqlite-process-scope-results.json` rerun them and add a ninth observation.
Script SHA-256: `c8f31ad4d300b1e8b1e1c50646df44bb61a40809d9add5c2ccf5cab2e849abc4`.
Both use the same bundled runtime and synthetic files. Direct SQL contenders in
other processes, the same process and a worker_thread were refused with
ERR_SQLITE_ERROR/errcode 5; normal close and confirmed process death release locks.
Crucially, a raw open/close by a **different OS process** left the holder's exclusion
intact (the subsequent external contender still received BUSY 5).
A raw open/close of that same inode by the **owning OS process** instead allowed
an external contender to acquire while the original BEGIN EXCLUSIVE persisted.
This is the process-scoped POSIX record-lock hazard observed here, not a claim
that arbitrary external file readers release SQLite locks. SQLite's tested own
second connections and worker-thread connection closes did not drop the lock.
Those positive cases cannot establish control of unknown same-process readers.
No asynchronous loss handler or transaction-state reread restores lost exclusion.

Master therefore rejects SQLite for plugin-parent ownership rather than treating
an unprovable all-FD audit as a new prerequisite. This is not a general rejection
of SQLite storage or the independent context service's existing ownership lock;
that service has a separate OS process and its own resource/access contract.
Ownership-file aliases, rollback-journal preservation and never manually unlinking
SQLite files remain necessary for that separate contract, not a parent fallback.

## Recommended identity and acquisition

Canonicalize an existing private state directory using `fs.realpath` after
bounded directory creation; use the resolved absolute path for all protected
state access, not the original symlink spelling. Reject canonicalization errors,
non-directories and unsupported storage/alias configurations before activation.
Freeze the root for the owner's lifetime. Legitimate directory relocation or
retargeting requires complete stop first; hostile administrator replacement,
file descriptor tampering and arbitrary code injection are outside this model.

For a directory domain, define the immutable mapping:
`port = 49152 + SHA256(UTF8("cingcing-owner-v1\0" + canonicalRoot)).readUInt32BE(0) % 16384`.
Bind the numeric IPv4 address `127.0.0.1`, never DNS, wildcard, IPv6 alternate
address, ephemeral port or another hash on failure. All builds keep this v1
mapping. A hash collision is an availability conflict, not permission to select
another port; with N independent directories the birthday collision probability
is approximately `1-exp(-N*(N-1)/(2*16384))`. Unrelated ephemeral listeners can
also occupy this range. Do not identify/terminate the occupant or disclose the
state path in an error. Different OS/network namespaces cannot coordinate this
way and are unsupported for a shared state/secrets domain.

**Namespace coverage is mandatory:** plugin-private secrets are not necessarily
private to a caller-selected `stateDirectory`. Two real state directories sharing
one plugin secrets namespace must not obtain separate secret-writer authority.
Use one trusted installation-configured canonical namespace owner root (normally
the existing default state directory) for *every* instance of that namespace.
Acquire its deterministic listener first; if the actual canonical state directory
is different, acquire its directory-domain listener too, before Store/secrets
access. Failure of either releases any partially acquired listeners without
starting writers. If the two keys hash to the same port, one exclusively owned
listener covers both; this is never a collision fallback. Tests with isolated
fake secret namespaces can inject isolated owner roots through trusted fixture
construction. Production project/CLI/panel inputs, environment overrides and
arbitrary custom state-directory options cannot select a different namespace
owner root. If a supported deployment cannot establish this common root, refuse
activation until its namespace mapping is specified; do not assume the keys are
disjoint. This is a same-plugin lock, not a lease over other plugins or the host.


### Namespace credential journal is shared durable state

The credential intent/epoch/acknowledgment/unreconciled journal MUST reside at a
fixed private location under the immutable **namespace owner root**, for example
`namespaceOwnerRoot/credential-intents.json`. It is never stored only in an actual
state root, project Store, caller-selected path or environment-selected alternate.
Changing actual state root does not change this journal or initialize fresh
credential epochs. A project ID can be reused across roots, so `app:<projectId>`
keys cannot be assumed disjoint. Journal records are nonsecret; neither secret
values nor their hashes belong here or in diagnostics.

After acquiring namespace ownership, every namespace credential operation reads
and validates the authoritative shared journal immediately before admission:
get, set, registration, reconnect, rotation and credential-lease capture all use
this wrapper. Startup-only loading or a per-actual-root cached view is not enough.
Serialize these operations within the namespace and revalidate owner/intent across
host awaits. Missing/corrupt/unknown journal state fails closed; empty journal
creation requires the reviewed fresh-namespace or quiescent migration procedure,
not an automatic response to a missing file. Its format and atomic durable commit
protocol remain Task0 deliverables.

Before host set, durably record the key's new nonsecret epoch/write ID and pending
intent; acknowledge only after verified host completion and durable acknowledgment.
Crash, ambiguous completion or failed acknowledgment leaves that key unreconciled.
A successor must discover this regardless of its actual state root. Reconnect,
ordinary get/set, registration and an explicit replacement secret cannot bypass
or clear the residue: return `credential_write_unreconciled` before host credential
I/O or WS construction for that key. Only a separately reviewed settlement path
may resolve the exact outstanding intent; a successful bind, equal secret value,
healthy per-root Store or a new epoch written elsewhere is not settlement.

Use `net.createServer` in the parent execution context that runs Runtime. Await
`listening` on all required listeners before Store.load, secrets access, Runtime
construction or registration. Use `exclusive:true` to avoid Node cluster handle
sharing; do not enable `reusePort`, inherit/adopt/share handles, or pass an abort
signal that can close the listener independently. Keep a strong private reference
until final release. `exclusive:true` alone is not a cross-platform OS proof:
two-process acceptance tests must establish live-bind exclusivity on each
supported deployed Electron/macOS/Linux/Windows host configuration. Unsupported semantics
mean `owner_capability_unavailable`, not weaker locking.

This is a reservation listener only: destroy accepted sockets immediately, retain
no clients, parse no application data, send no identity/secret/path, expose no
remote unlock endpoint. A local connection cannot grant or release ownership.
Use fixed error codes such as `owner_busy`, `owner_bind_failed`,
`owner_canonicalization_failed`, `owner_cleanup_unconfirmed`; no occupant probing.
Bound acquisition (proposed 10s) but retain an unresolved bind handle and fence
all work until its actual close is confirmed; timeout is not a successful release.
No automatic alternate port or business retry. Acquisition failure creates zero
Store mutations, credential operations, adapters or model submissions.

## Ownership, errors and shutdown ordering

Proposed internal lifecycle: `acquiring → owned → draining → sealed → released`;
failed acquisition never reaches owned. The opaque instance capability and its
synchronous admission check are not serialized, inferred from a PID, or supplied
by route callers. Repeated close joins one shutdown Promise. A module-owned
retired-instance reference survives reload/deactivation until cleanup finishes.

1. Acquire listeners and install error handlers before publishing this instance.
2. On shutdown, synchronously stop admission, revoke ordinary capabilities,
   authority/credential proofs and callback generations; clear owned timers and
   route registrations. Do this before any await or global runtime-queue wait.
3. While still holding listeners, drain owned Store/health/recovery/control jobs,
   pending protected filesystem operations and credential operations. Permit only
   a private bounded finalization path to record stopped/unconfirmed evidence;
   it cannot authorize new registration, secrets changes, sends or tasks.
4. Stop every parent-owned WS worker thread and observe its actual exit; when
   termination is requested, also require the owned terminate Promise to fulfill.
   Track all active, pending and retired WS workers from construction until this
   evidence is established. Callback fencing, advisory disposed messages, SDK
   close returns and timeout/kill acknowledgments do not satisfy this barrier.
   Unknown exit retains the listener and owned worker references; it is not a
   cleanup grade that permits release. Persisting a WS cleanup fence cannot waive
   this exit barrier. Seal every direct Store writer and secret/control wrapper
   and await its drain. Current `Runtime.close` seals Runtime writes, but main also writes directly for health,
   diagnostics and final lifecycle: its writer needs the same final barrier.
   Persist unresolved resource fences before sealing; if that fails, keep the
   listeners and report shutdown blocked. A cleanup timeout never releases them.
5. Only the sealed-owner finalizer, after all parent-owned WS worker exits, can
   call listener close. Observe actual close completion and keep all gates sealed
   permanently afterward. Kernel bind may
   become available before the JS close event, which is safe because writers
   were sealed/drained and those WS workers exited *before* calling close. No
   old-instance diagnostic, callback, error handler or finalizer may initiate a
   protected mutation after release; a late parent callback must be refused.
   There is no stale unlink path.

Post-acquisition accept/listener errors synchronously enter draining and report
sanitized failure; they must not call raw close before the barrier. The supported
backend must establish that an owned listening handle is released only through
this controlled path or termination of the **whole parent OS process**. Host
plugin-context disposal alone is not an allowed abnormal listener release. Do not
expose the raw server or register an independent auto-disposer. An unexpected
`close` callback is too late to prove there was no interval of dual writers:
fence immediately and report an invariant failure, never claim that notification
alone repaired exclusion. If a host/platform can automatically drop this handle
while its protected writer context keeps running, this backend is unsupported
there; an asynchronous loss callback is not a substitute for that prerequisite.

Earlier Node25 bundled net source inspection established a useful distinction:
close invokes handle closure before its later close event; accept errors do not
necessarily close the listener, and exclusive bypasses cluster handle sharing.
The actual Electron24 socket probes above now verify live exclusion and explicit
release on this macOS runtime, but do not prove all host error/disposal paths.
Validate the actual plugin-loader resource ownership and normal-release barrier
before wiring. No private `_handle` access is proposed in production; unavailable
supported semantics is refusal, with no SQLite or PID fallback.

### What a successor bind proves

Under the verified exclusive-bind backend, immutable domain mapping, all-writer
participation and no-mixed-legacy migration contract, successful new acquisition
of the same ownership domain has a precise two-case implication:

- Normal release: the prior parent sealed/drained its writers and observed actual
  exits of **all** its WS worker threads before listener close.
- Abnormal release: the entire prior parent OS process terminated, which also
  ends its worker threads. A helper child death, plugin callback cancellation or
  lost notification cannot be an abnormal release path in this supported backend.

Thus the new owned-listener capability can attest **no future JavaScript from
those prior parent-owned WS workers**, without a nonexistent host-process
attestation API. This is evidence of local cessation, not successful remote
operation or clean shutdown. It is stronger than merely fencing callbacks and
must not be weakened to “stop or fence” on a slow close path.

Trusted cleanup reconciliation can use that actual acquisition evidence to CAS
an exact persisted `parent_ws_thread` fence whose protocol/domain, prior owner
run, worker/generation and resource kind match the protected predecessor. Do not
accept a caller-provided bind Boolean, PID or generic JSON receipt; missing or
legacy domain attribution is not covered. Clearing this local cessation fence
never resets source authorization, credential intents, spent transport budgets,
accepted/uncertain tasks or submission/receipt correlation. Subsequent transport
starts still require Task0 and all ordinary supervision checks, with no replay.
For this covered resource class, this replaces the transport spec/plan requirement
for `hostProcesses.verifyTermination`: local ownership acquisition is the evidence
under the stronger release contract. It does not replace independent-process
termination evidence or waive the platform and legacy migration gates.

A bind does **not** settle independent context/service children, outstanding host
secrets.set, remote model tasks, transport/provider delivery or receipts. The
context service has its own SQLite owner boundary; an orphan context child needs
its own verified termination or service ownership/reconciliation evidence. Its
fences cannot be cleared using the parent listener. Remote host writes are
handled by the shared namespace journal above. Preserve every unrelated cleanup
fence and accepted/uncertain outcome. Auxiliary processes must not autonomously
write parent state/secrets or hold authority on the parent's behalf.

## Legacy migration and credential follow-up

Old builds ignore this listener. No new listener protocol can exclude an
unmodified legacy writer that still has permission to start. Require a deliberate
quiescent upgrade: host/operator verifies all legacy plugin instances stopped,
prevents their relaunch/downgrade, then starts only participating builds. An
existing legacy PID marker is a migration blocker until that verification, even
if its PID appears dead. Any manual marker removal is a separate verified offline
migration action, not an automatic stale-lock algorithm. Never mix rolling old
and new writers or claim PID rechecking bridges them. A future rollback to legacy
likewise requires quiescence and exclusion of new writers, not deletion of an
active owner's diagnostic file. No migration action is performed by this design.

After this prerequisite, all legitimate writers in the plugin-private secrets
namespace must go through the owned parent wrapper. Task0 can use process-local
opaque leases and the shared namespace-root credential journal above; it does
not need the previously proposed host-*global* all-plugin credential lease.
All-writer coverage must be audited, including registration, reconnect, lifecycle,
operator tools and restart paths; no direct secrets.set bypass. A restart drops
opaque proofs, treats unresolved host writes as unreconciled and blocks affected
automatic starts until a reviewed settlement protocol resolves them. A new owner
listener does not establish whether an old host request committed; reading the
same secret value does not settle ABA. That credential protocol remains a
separate review and must not fabricate provider revision metadata.

## Falsifiable implementation acceptance tests (not run here)

Only the offline capability probes above have run. The following production-
integration acceptance cases remain future work: temporary directories, fake host
secrets and bounded IPC subprocesses, serial focused tests and local loopback only.
Use handshakes/barriers and actual exits, not sleeps as stop proof. No external
network, model, credentials or production state.

- Reproduce the legacy two-reader stale PID ABA with barriers; the new protocol
  with the same stale marker either refuses migration entirely or, after a fake
  verified version barrier, allows exactly one of two parents to reach owned.
  Losing process records zero Store/secret/business operations. Repeat with
  synchronized acquisition and after A has reached listening, including two
  activatePlugin instances inside the same parent process.
- Hold A owned while B binds the exact port: B gets owner_busy and cannot select
  another address/port/backend. Force two distinct roots to hash to the same port
  and occupy it with an unrelated listener; both are refusal, not adoption.
- Two different actual state dirs sharing one fake plugin-secret namespace use
  the same namespace owner root and cannot both write. Separate fake namespaces
  can run independently unless their deterministic ports collide.
- Crash handoff across actual roots: A at rootA and B at distinct rootB share a
  fake namespace owner root and the same fake `app:<id>` key (reuse the project
  ID). A durably writes an intent there; block fake host set completion, terminate
  A and observe its exit. B acquires ownership with an otherwise empty rootB Store
  but reads A's pending intent. Assert get/set/reconnect/registration/WS capture
  perform zero host credential or WS operations and cannot clear it, including
  when rootB supplies a replacement secret. Release the old fake host write late:
  no local acknowledgment or healthy label may be invented. Only reviewed exact
  intent settlement can unblock. Test host-success/ack-write-failure as well as
  death before host completion; unknown/missing shared journal must not create a
  rootB-local replacement. Separate tests prove each operation rereads this same
  journal, rather than relying on startup's cached state.
- Relative paths, symlink/junction aliases, case aliases on insensitive volumes
  and Windows path spellings must yield identical canonical domains where they
  address the same root. Distinct directories on case-sensitive volumes must not
  be collapsed by naive lowercasing. Unsupported canonical aliases refuse.
- Kill the actual owning parent, observe its exit, then a new process can bind;
  keep stale PID metadata intact. Conversely kill a lock-only child while its
  parent is blocked before processing exit: a negative control demonstrates why
  that architecture cannot grant another writer. Do not infer stop from kill ACK.
- Block Store rename/drain, host secret completion, health persistence and cleanup
  individually. Start close and a contender: the contender remains refused until
  every protected writer is sealed/drained **and all parent-owned WS workers
  have exited**. Include active, pending and retired workers, delayed exit and
  never-confirmed termination: B remains refused and owner references retained
  until actual exits, not a timer. Inject late old callbacks after B
  acquires and prove zero state writes, secret calls, registrations and task
  submissions; the old finalizer cannot close B's listener or unlink B's files.
- Acquisition errors/timeouts, post-listen accept errors, connection attempts and
  repeated disposal cannot release the listener early. Real close invocation
  through the only exported finalizer asserts sealed first. A negative raw-close
  fixture must demonstrate that close-event notification alone is not exclusion.
- Test abrupt death with an outstanding fake host write and a surviving fake
  child: new bind succeeds, but neither uncertain credential intent nor the
  independent child fence is silently cleared. Separately, under the verified
  participating backend, new ownership permits clearing only the correctly bound
  prior parent-WS cessation fence without host process attestation. Wrong domain,
  run, generation, resource kind or caller-forged evidence fails; budgets and all
  accepted/uncertain business records stay unchanged and no replay occurs.
- Reject all unauthorized/direct writer entry paths before acquisition and after
  draining, including activatePlugin custom-directory injection with a real
  shared namespace. No routes accept owner handles, raw server or release input.
- Validate exclusive-bind/crash/close-order through the deployed plugin-loader
  and target OS/runtime contract. RunAsNode Electron24 probes are evidence for
  the listed cases only, not blanket integration or cross-platform acceptance.
  Unknown semantics refuse with capability-unavailable, without another backend.

Only this design document is changed. Temporary offline local TCP and SQLite
probes are disclosed above; no production implementation/lock switch, actual
plugin/GUI/parent checkout/state/host API/credential/model/external network or
deployment change occurred. Master reviews this final design before a separate
implementation plan; no further architecture backend is being introduced.
