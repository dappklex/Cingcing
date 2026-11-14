# Same-plugin atomic owner boundary

Date: 2026-11-14. Status: design only, awaiting independent review before planning
or implementation. Source baseline: root `6a7006f`; no live state was inspected.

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
operations only after the predecessor has sealed and drained them, or its
execution context has actually terminated. No guard living solely in an auxiliary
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
| Parent-owned deterministic loopback TCP listener | OS arbitrates live binds; core `node:net` works without SQLite. Address collisions/unrelated listeners cause refusal, not a second writer. Needs strict release ordering and actual platform exclusivity tests. | Recommend, with platform and mixed-version gates below. |
| Parent-owned SQLite transaction lock | A dedicated persistent local database, `busy_timeout=0; BEGIN EXCLUSIVE`, held in the same execution context as writers. Crash releases its OS locks; never unlink/replace its file. Requires a usable, verified in-process `node:sqlite` on the deployed plugin host. | Viable alternate design after host capability review; not a runtime fallback. Host supports Node >=22 generally, while current context service explicitly launches external Node >=24. That child cannot hold the parent's authority. |
| Refuse every existing PID file, including apparently stale files | Removes automatic stale takeover but sacrifices crash recovery; manual recovery needs verified old-instance shutdown and a version barrier, not PID/TTL inference. Unlink-based normal release still cannot safely coexist with legacy stale-takeover code. | Temporary conservative operating policy, not the permanent automatic-owner protocol. |

Do not try TCP then SQLite/PID on bind failure. Every participating version must
use the same backend and ownership mapping; fallback would split the domain.
SQLite's separate lock database is not the conversation database and must never
hold a conversation transaction for the plugin lifetime. Changing backend later
requires the same quiescent migration barrier as changing the port mapping.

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

Use `net.createServer` in the parent execution context that runs Runtime. Await
`listening` on all required listeners before Store.load, secrets access, Runtime
construction or registration. Use `exclusive:true` to avoid Node cluster handle
sharing; do not enable `reusePort`, inherit/adopt/share handles, or pass an abort
signal that can close the listener independently. Keep a strong private reference
until final release. `exclusive:true` alone is not a cross-platform OS proof:
two-process acceptance tests must establish live-bind exclusivity on each
supported Node/macOS/Linux/Windows host configuration. Unsupported semantics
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
4. Stop or fence each resource capable of initiating protected work. Seal every
   direct Store writer and secret/control wrapper and await its drain. Current
   `Runtime.close` seals Runtime writes, but main also writes directly for health,
   diagnostics and final lifecycle: its writer needs the same final barrier.
   Persist unresolved resource fences before sealing; if that fails, keep the
   listeners and report shutdown blocked. A cleanup timeout never releases them.
5. Only the sealed-owner finalizer can call listener close. Observe actual close
   completion and keep all gates permanently sealed afterward. Kernel bind may
   become available before the JS close event, which is safe because writers
   were sealed/drained *before* calling close. No old-instance diagnostic write,
   stale unlink, callback, error handler or finalizer runs after release.

Post-acquisition accept/listener errors synchronously enter draining and report
sanitized failure; they must not call raw close before the barrier. The supported
backend must establish that an owned listening handle is released only through
this controlled path or termination of its owning execution context. Do not
expose the raw server or register an independent auto-disposer. An unexpected
`close` callback is too late to prove there was no interval of dual writers:
fence immediately and report an invariant failure, never claim that notification
alone repaired exclusion. If a host/platform can automatically drop this handle
while its protected writer context keeps running, this backend is unsupported
there; an asynchronous loss callback is not a substitute for that prerequisite.

Local Node 25.2.1 bundled `net` source was read as design evidence: `close()`
closes its handle before scheduling the close event; accept errors emit error
without that close path, and `exclusive` bypasses cluster handle sharing. This
was not a socket experiment and does not verify the deployed Node22 host or OS
binding flags. Pin and test those actual contracts before implementation enables
this backend. No production dependency on private `_handle` fields is proposed.

On abrupt parent termination the OS can release its listeners. This excludes
further JS from that terminated owner, but does not prove remote receipts,
previous host secrets.set completion, child cleanup or task outcomes. Auxiliary
processes must never write parent state/secrets autonomously. Existing context
service has its own SQLite owner boundary; surviving service/control/model work
requires separate termination/fencing/reconciliation evidence. Parent-port
acquisition does not authorize a second context-service writer or clearing an
old transport cleanup fence. Preserve accepted/uncertain outcomes; never replay.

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
opaque leases and durable nonsecret write intents/acknowledged epochs; it does
not need the previously proposed host-*global* all-plugin credential lease.
All-writer coverage must be audited, including registration, reconnect, lifecycle,
operator tools and restart paths; no direct secrets.set bypass. A restart drops
opaque proofs, treats unresolved host writes as unreconciled and blocks affected
automatic starts until a reviewed settlement protocol resolves them. A new owner
listener does not establish whether an old host request committed; reading the
same secret value does not settle ABA. That credential protocol remains a
separate review and must not fabricate provider revision metadata.

## Falsifiable implementation acceptance tests (not run here)

Use temporary directories, fake host secrets and bounded IPC subprocesses; serial
focused tests, real loopback *only in the future test task*, no external network.
Use handshakes/barriers and actual process/close events, not sleeps as stop proof.

- Reproduce the legacy two-reader stale PID ABA with barriers; the new protocol
  with the same stale marker either refuses migration entirely or, after a fake
  verified version barrier, allows exactly one of two parents to reach owned.
  Losing process records zero Store/secret/business operations. Repeat with
  synchronized acquisition and after A has reached listening.
- Hold A owned while B binds the exact port: B gets owner_busy and cannot select
  another address/port/backend. Force two distinct roots to hash to the same port
  and occupy it with an unrelated listener; both are refusal, not adoption.
- Two different actual state dirs sharing one fake plugin-secret namespace use
  the same namespace owner root and cannot both write. Separate fake namespaces
  can run independently unless their deterministic ports collide.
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
  every protected writer is sealed/drained. Inject late old callbacks after B
  acquires and prove zero state writes, secret calls, registrations and task
  submissions; the old finalizer cannot close B's listener or unlink B's files.
- Acquisition errors/timeouts, post-listen accept errors, connection attempts and
  repeated disposal cannot release the listener early. Real close invocation
  through the only exported finalizer asserts sealed first. A negative raw-close
  fixture must demonstrate that close-event notification alone is not exclusion.
- Test abrupt death with an outstanding fake host write and a surviving fake
  child: new bind succeeds, but neither uncertain credential intent nor child
  cleanup fence is silently cleared; no automatic task/transport restart occurs.
- Reject all unauthorized/direct writer entry paths before acquisition and after
  draining, including activatePlugin custom-directory injection with a real
  shared namespace. No routes accept owner handles, raw server or release input.
- Run two-process exclusive-bind/crash/close-order tests on supported host Node22
  and target OSes; if a required case cannot be demonstrated, report capability
  unavailable. Do not substitute tests on this developer Node25 for that gate.

Only this design document is changed. No tests, bindings, implementation, parent
checkout edits, real credentials/messages/API/model calls or deployment occurred.
