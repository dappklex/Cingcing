# Same-plugin atomic owner boundary

Date: 2026-11-14. Status: amended design only, awaiting root review before a
separate implementation plan. Source baseline: root `6a7006f`; actual bundled
Electron capability was probed offline on synthetic temporary files only.

Read alongside [transport supervision](2026-11-14-transport-supervision-design.md)
and its [plan](../plans/2026-11-14-transport-supervision.md). This proposal corrects
their PID-lock premise and host-global credential-lease requirement. It does not
change the production owner lock or enable transport supervision.

## Problem and guarantee

`main.mjs:activatePlugin` reads a dead PID after open-wx fails, unlinks worker.lock,
and reopens. Two contenders can read the same dead PID: B's delayed unlink removes
A's newly acquired file, so both instantiate writers. PID rereads, TTLs, birth
metadata and independently loaded JSON write epochs do not make this atomic.

Exactly one participating owner may initiate protected state/connection-file,
credential, registration and controller mutations in a domain. All plugin entry
paths, activatePlugin instances, panel/HTTP/CLI routes, background jobs and direct
Store writers must honor one owner capability. A successor proceeds only after
its predecessor seals/drains writers and **all parent-owned WS worker_threads
actually exit**, or the whole parent OS process terminates. A lock-only child is
insufficient: it can die while its parent keeps writing before notification.

## Updated evidence and alternatives

Root's new evidence is reproduced with the actual application executable:
`ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca` reports Node
24.22.1 / Electron 43.8.6 / darwin / arm64. Dynamic builtin `node:sqlite` import,
DatabaseSync and SQLite 3.53.4 work in this mode. The earlier suggestion that this
installed runtime was limited to Node22 was inaccurate; package engines >=22 and
an external Node24 context service did not establish the actual plugin runtime.
**RunAsNode does not prove acceptance inside the actual plugin module loader.**

| Backend | Trade-off | Decision |
| --- | --- | --- |
| Same-parent dedicated SQLite ownership transaction | Bundled runtime has working builtin support; no TCP hash collisions or shared listener handle contract. Needs real-loader acceptance, stable file identity and audited same-process SQLite/VFS behavior. | Recommend as the single backend for all participating new builds, subject to gates below. |
| Parent TCP reservation | Avoids SQLite loader dependence but adds finite port collisions, namespace/port mapping, exclusivity and unexpected-handle-close contracts. | Retired proposal, not a fallback. |
| Refuse any existing PID marker | Conservative temporary crash-recovery policy only; manual recovery still needs verified quiescence and a version barrier. | No automatic stale unlink, TTL or PID-based takeover. |

Unavailable builtin/loader/VFS capability means `owner_capability_unavailable`.
The requirement is verified builtin/loader/VFS capability, not a guessed Node
major-version cutoff; do not silently change package engines or substitute an
external Node process for parent ownership. BUSY/LOCKED means `owner_busy`; other errors are sanitized refusal. Never retry
through TCP, PID files, another database pathname, in-memory DB or an auxiliary
lock process. Changing backend again requires a quiescent version migration.

### Offline probe evidence and its limits

Temporary script `/tmp/cingcing-owner-sqlite-evidence/probe.mjs` ran under that
Electron executable; JSON results are at `/tmp/cingcing-owner-sqlite-evidence/results.json`.
These are capability probes, not production implementation or acceptance tests.
Reproduce with `ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca
/tmp/cingcing-owner-sqlite-evidence/probe.mjs` (one command, joining the line).
Script SHA-256: `18c4e8538c8d5cbf7fd3ce664eac60c3c4755c2067a3e31bacc0be83b16141f5`.
All peers used bounded IPC, private temporary SQLite files, actual close/exit
observations and an 8-second kill deadline; no network/model/auth/state calls.

- External process contender: refused with ERR_SQLITE_ERROR / errcode 5.
- Symlink-directory alias of the same file: external contender also refused / 5;
  realpath canonical roots were equal.
- Same-process second SQLite connection: refused / 5.
- A worker_thread's second connection: refused / 5, with actual worker exit 0.
- After those failed SQLite contenders close, an external contender remains
  refused / 5: these tested SQLite connection/worker closes did not drop ownership.
- After clean owner close, a fresh external contender acquired.
- After SIGKILL and confirmed owner-process close, a fresh external contender
  acquired. Kill acknowledgment alone was not used as termination evidence.
- **Negative control:** main still held BEGIN EXCLUSIVE, but an unrelated raw
  `fs.openSync(ownerFile, 'r'); fs.closeSync(fd)` in that same process allowed an
  external contender to acquire. The owning DatabaseSync object had not closed.

Thus BEGIN EXCLUSIVE alone must not be advertised as universal same-process or
whole-host exclusion. On this POSIX configuration, raw descriptor close can
silently release record locks; an error callback or PRAGMA reread cannot repair
that interval. The supported backend MUST prevent all legitimate same-process
raw opens/closes or independent SQLite-library accesses to the ownership inode,
including diagnostics, backup/indexing helpers and alias paths. Use only the
single reviewed owner module and its tested builtin SQLite library. Test actual
loader duplicate modules/isolate/worker behavior, not just module-local singleton
state. If the host cannot establish that access boundary, fail capability review;
do not hide this observed negative control or switch backend at runtime. Admin
file replacement/descriptor tampering remains outside scope, but ordinary host
access is not silently classified as hostile admin activity.

## Canonical identity and parent acquisition

Create/canonicalize private roots with fs.realpath; freeze their identity while
owned. All state access uses resolved roots. Symlink-directory aliases must
converge; do not naively lowercase case-sensitive paths. Reject ownership-file
symlinks, nonregular files and multiple hard links; canonicalize existing files
consistently and verify file identity through the supported non-opening metadata
operations. Rename/retarget/move of a live root is unsupported. Network filesystems
and unverified VFS locking semantics are capability-unavailable.

A fixed lock file, e.g. `namespaceOwnerRoot/plugin-owner.sqlite`, belongs to the
immutable namespace root. Two actual roots sharing one plugin-private secrets
namespace must first acquire this same namespace lock. If actual state root is
different, acquire its fixed directory ownership file too before any Store/secret
work; acquire namespace first, and release partial startup acquisitions if another
is refused. If canonical file identities coincide, own one handle, not a second
connection to the same inode. Different namespace owner roots cannot legitimately
share one secrets namespace. Caller/project/CLI/environment input cannot choose a
new namespace owner root. Trusted tests can supply isolated fake namespaces.

The lock database is dedicated to ownership, not conversations or the credential
journal. Hold it **directly in the parent that runs Runtime**, never via context
child, WS worker, inherited handle or request server. Proposed acquisition:

1. Dynamically import `node:sqlite` through the supported loader; refuse if absent.
2. Open the one fixed file through DatabaseSync and set busy_timeout=0 before any
   database read. Check fixed rollback-journal mode DELETE, then BEGIN EXCLUSIVE.
   Fresh-file setup and mode handling need focused bootstrap-race tests. Existing
   WAL/unknown mode is refusal pending reviewed migration, not a silent rewrite or
   fallback: EXCLUSIVE under WAL is not the selected rollback-journal contract.
3. Publish owner capability only after every required transaction is held. Any
   failed partial acquisition closes its own handles before starting writers.
   Busy is immediate refusal, not broad retry or permission to initialize state.
4. Keep the connection private, strongly referenced and transaction open for the
   owner lifetime. Do not COMMIT/ROLLBACK, run DDL or borrow it for unrelated work.

Never unlink, truncate, atomically replace, rename or raw-open the ownership file
while owned, even for status/backup. Never manually remove SQLite rollback
journals/WAL/SHM artifacts as stale cleanup; engine recovery owns its artifacts.
DELETE mode may remove its own rollback journal as part of SQLite's protocol;
that is not an application stale-file deletion algorithm. Diagnostics expose
fixed codes/phase only, not raw SQLite errors, paths, credentials or file contents.
No PID/TTL file is authority. Synchronous disk/VFS I/O is not made cancellable by
a JS timer: only verified local filesystems are eligible, and a startup watchdog
must not claim a blocked native operation has stopped or transfer its ownership.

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
may resolve the exact outstanding intent; successful lock acquisition, equal secret value,
healthy per-root Store or a new epoch written elsewhere is not settlement.

## Release ordering and evidence

Lifecycle: acquiring → owned → draining → sealed → released. Repeated shutdown
joins one Promise; retained owners/workers survive module deactivation until
cleanup finishes. No raw connection or release capability is exposed to callers.

1. Before any await, stop admission, revoke authority/credential generations,
   unregister routes and clear owned timers. Fence late parent callbacks.
2. Keep all ownership transactions held while Store, health, recovery, filesystem,
   host credential and control jobs drain. Only private finalization may record
   stopped/unconfirmed facts; it grants no new business or credential operation.
3. Observe actual exits of **every active, pending and retired parent-owned WS
   worker_thread**. When terminate is used, require its Promise fulfillment too.
   Callback fencing, SDK close, advisory disposed, timeout or kill ACK is not exit.
   Unknown exit retains SQLite ownership and worker references; persisting a WS
   cleanup fence cannot waive this condition.
4. Persist needed independent/unresolved fences, seal all Runtime and direct main
   writers/wrappers, and await drain. Persist failure keeps ownership and reports
   shutdown blocked. No cleanup timeout is an automatic release permission.
5. Only this sealed finalizer may ROLLBACK/close the dedicated ownership handles.
   Unlock may precede the caller's Promise resolution, which is safe because
   writers and WS threads are already stopped. No old callback/finalizer may
   mutate protected state, clear a successor's owner or unlink files afterward.

All legitimate release paths must follow this order. Unexpected transaction end,
handle closure, raw-FD lock loss or file replacement while the parent keeps
writers alive violates the backend prerequisite; asynchronous detection cannot
retroactively prove exclusion. Do not claim checking a local transaction flag
attests the OS lock. Abnormal release in the supported protocol is only whole
parent OS-process termination, not a helper or plugin-context death.

After successful **new acquisition of the same canonical domain**, the supported
backend/no-mixed-legacy/all-writer contract gives two cases: normal release already
observed all prior parent WS exits, or whole parent death ended those threads.
The opaque acquired-owner capability therefore attests no future JS from those
prior parent-owned WS workers without a nonexistent host-process attestation API.
This inference is conditional on the loader/VFS/access gates, including preventing
the raw-FD negative control; mere SQL success under an unsupported host is not it.

Use actual acquisition evidence only to CAS the exact persisted parent_ws_thread
cessation fence bound to domain/protocol, prior run, worker and generation. No
caller-provided Boolean/PID/JSON receipt; unknown/legacy attribution stays blocked.
For this covered class this supersedes the transport spec/plan's hypothetical
hostProcesses.verifyTermination requirement. It does not reset source authority,
credential intents, spent budgets or accepted/uncertain tasks and never replays.

Acquisition does not settle independent context/service children, remote host
writes, model tasks or provider receipts. Context child has its own SQLite owner
boundary and needs its own termination/ownership evidence; the parent's lock does
not clear it. Unknown host writes remain in the shared namespace journal. No
auxiliary process may autonomously write parent state/secrets. A timeout is not a
receipt and no remote successful/unsent outcome is inferred.

## Legacy migration and credential follow-up

Old builds ignore this SQLite transaction. No new ownership protocol can exclude
an unmodified legacy writer that still has permission to start. Require a deliberate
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
automatic starts until a reviewed settlement protocol resolves them. New SQLite
ownership does not establish whether an old host request committed; reading the
same secret value does not settle ABA. That credential protocol remains a
separate review and must not fabricate provider revision metadata.

## Required acceptance tests before implementation enables ownership

The RunAsNode probes above have run; these integration tests have **not**. Use
bounded IPC/barriers, temporary files/fake secrets and actual exits, serially;
never sleeps as stop proof, external network or production state.

- Run an actual-plugin-loader dynamic builtin import/open/transaction smoke test
  through the deployed host's supported module entry and verify its process/
  library/isolate access model. RunAsNode success alone cannot satisfy this gate.
- Two processes synchronize stale PID-file observation; after the one-time fake
  version barrier they race the fixed SQLite owner. Exactly one reaches owned;
  loser performs zero Store/credential/business calls. Stale marker remains
  non-authoritative; no unlink, secondary pathname, TCP or PID fallback.
- Repeat with two instances/module copies in one parent and with worker_threads;
  use real separate connections and after contender close/worker exit prove an
  external process remains excluded. Audit raw file access and alternate SQLite
  copies; preserve the raw-FD negative control as a backend qualification test.
- Canonical relative/symlink/junction/case aliases map to one identity; hard links,
  symlink ownership files, WAL/network FS and unsupported VFS behavior refuse.
  Never replace the fixed inode/journal during release, crash recovery or backup.
- Race first-file creation and empty-file recovery with all acquisition stages;
  initial-mode/version/read/DDL error must close only its own incomplete handle,
  not grant write permission or unlink another owner's SQLite artifacts.
- Clean release and killed-owner recovery allow a new transaction only after
  actual closure/exit. Killing a lock-only child while parent keeps writing is a
  negative control, not an accepted backend. Test host/plugin-context disposal
  cannot silently drop parent ownership while protected writers continue.
- Block Store rename/drain, host writes and each active/pending/retired WS worker
  exit independently. Contender remains refused until every release condition;
  unknown worker exit holds the lock indefinitely with explicit diagnostic.
  Old callbacks after successor acquisition cause zero writes, secret calls,
  registrations or submissions, and cannot release the successor's connection.
- rootA/rootB share a namespace root and reused fake app:<id> key. A journals an
  intent, fake host set remains pending, then A actually exits. B's rootB Store is
  empty but shared journal still blocks get/set/reconnect/registration/WS capture;
  replacement set and late old host completion cannot acknowledge or clear it.
  Include host-success/ack-write-failure, missing/corrupt journal, and per-operation
  reread tests. Only separately reviewed exact-intent settlement can unblock.
- New parent acquisition clears only a correctly attributed parent-WS cessation
  fence under this verified backend, not independent child/credential/remote
  uncertainty. Reject forged/mismatched domain/run/generation/resource evidence;
  preserve all business correlation, budgets and no-replay behavior.
- Validate actual supported macOS host loader first, then every additional OS/VFS
  claimed supported. Unknown capability is refusal, not a successful ownership
  claim. Mixed old PID/TCP/SQLite versions are not a rolling-upgrade protocol.

Only this design document changes. No production lock, implementation, plugin
loader, GUI, state, credential, API, model or network operation was exercised.
Temporary SQLite/worker/process probes and their limits are disclosed above.
