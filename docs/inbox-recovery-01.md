# Manual inbox recovery authority boundary

This slice hardens only the existing host `inspect-inbox({id,since?,pageToken?})`
and `recover-inbox({id,messageId})` handlers. It does not reconcile automatically,
replay tasks, send messages, change chat selections, fix pre-durable ACK ordering,
or change component health. All verification uses temporary state and fake SDK/
Orca responses. No production message ID or credential is a test fixture.

## Source proof

Inspection needs an existing, fully canonical Feishu owner p2p source in this
project. Its original actor/chat/type/message identity is retained. The currently
owned connection must expose its configured app ID, match the project's current
app, and fetch that exact anchor message with matching chat and original owner
sender. Each SDK closure rechecks authority/connection/anchor immediately before
the SDK call, including when the call wrapper defers invocation; each awaited
read retains its post-response recheck. A list row must independently have the
original owner sender and the
exact verified chat; missing chat IDs are not defaulted to the requested chat.

Group history is refused: this interface cannot establish historical canonical
bot-mention authorization. An outbound message without a chat ID is no longer
treated as evidence of a private conversation. Legacy records without canonical
source evidence fail closed with `SOURCE_UNVERIFIED`; the operator must obtain
trusted source evidence rather than assert a chat/owner or broaden permissions.
This restriction can make inspection unavailable for an installation with no
canonical owner inbound yet. It does not authorize a synthetic incoming event.

Observations retain original sender/owner/app/chat type/chat ID and source
binding in process memory. Recovery uses the retained sender, never reconstructs
an author from the current owner, and still delegates original-message-ID dedupe
to Runtime. Returned inspection objects are copies, not mutable authorization
proofs. Conflicting observations invalidate the old cached observation, including
one already waiting for the runtime queue. Close or restart discards proofs.
An explicit `deleted: true` or non-text row invalidates cached text only when its
original sender, exact message ID, current app/connection and private chat source
match. The whole bounded page is checked before insertion so a same-page text
duplicate cannot reinsert that ID in either order. Pending recovery checks the
cached observation identity again before admission. Empty pages, absence, other
message IDs, foreign/unknown sender or chat, and missing type do not prove a
deletion. This is observation invalidation, not a persistent history reconciler.

Each inspection also captures an opaque read epoch for its owned connection.
A verified explicit retraction rotates that epoch: older SDK closures and
responses fail with `SOURCE_UNVERIFIED` instead of reinserting stale text. The
same response adopts its new epoch synchronously for its own bounded page.
An already-stale response with valid current source authority may still
invalidate its own explicitly retracted IDs, but cannot adopt that newer epoch
or publish positive text; concurrent retractions cannot hide one another.
There is one current Symbol per connection in a WeakMap, not an accumulating
message-ID tombstone list; retired connections are not retained by that map.
Cache eviction or ten-minute expiry cannot restore an older request's epoch.
Close clears both observations and the read-fence map. Other cached IDs stay
recoverable; empty or foreign pages do not rotate the epoch. An overlapping
read for another ID on the same connection may need a fresh inspection after
a retraction; there is no automatic read or business-task retry.

Strict argument allowlists reject caller-supplied chat, actor, scope or proof.
IDs are bounded to 512 well-formed characters without whitespace/control bytes;
timestamps are safe integer milliseconds, not future times; page tokens are at
most 2048 UTF-8 bytes without controls. A page has at most 50 rows and 1 MiB of
candidate body JSON before parsing; text retains the existing 50,000 character
limit plus a 200,000 UTF-8 byte bound. At most 350 observations are retained, with
a ten-minute lifetime; a backward clock jump also invalidates an observation.
These are application normalization/cache bounds, not a new HTTP response-size
guarantee for the SDK. Oversized/malformed responses fail, never truncate text.
All slash-prefixed historical text remains refused. Errors expose only fixed
messages and an enumerated code, never upstream messages, bodies or causes.

## Shared authority API

`src/authority-tracker.mjs` exports `createAuthorityTracker(store)`. Main creates
**one** tracker after `store.load()` and before Runtime construction; additional
host handlers should reuse that `authority` local, not create a parallel tracker.
It observes each successful Store transaction synchronously through the new
`store.subscribeCommitted(listener)` hook. The hook is post-publication and
before the transaction Promise resolves; the listener takes no arguments and
can synchronously read `store.snapshot()`. Its return value is ignored; thrown
or rejected observer errors cannot alter an already committed result. Failed
mutation/validation/filesystem writes do not notify. The hook returns an
unsubscribe function (`Set.delete` boolean result; repeated calls are safe).

- `capture(projectId)` returns a frozen, opaque object with **no public fields**.
  It refuses missing/inactive projects or a closed/broken tracker. Do not
  serialize it or treat a lookalike object as proof.
- `assertCurrent(proof)` synchronously returns a fresh Store project snapshot,
  requiring active status, the same tracker identity and epoch, and the current
  authority projection. Invalid/stale/foreign/closed proofs throw a fixed error
  with `code === "AUTHORITY_CHANGED"`, without the underlying private values.
- `close()` unsubscribes synchronously, clears current authority, returns
  `undefined`, and can be called repeatedly. All previously minted proofs then
  fail. A replacement tracker cannot accept an older tracker's proof.

The authority projection is the explicit field list at the top of that module:
project ID/status, owner/app/brand/tenant/bot/endpoint/channel, group allowlist,
private owner chat binding, workspace/worktree/terminal/harness, `bindingRevision`
and target/chat selections. Health strings, connection status, last-contact times and unrelated
message writes do not revoke proofs. Each committed change replaces an opaque
epoch, including owner A→B→A, group revoke→regrant, pause→active, or project
remove→reinsert. Equal final fields cannot restore the previous epoch.
Same-terminal public rebind also increments `bindingRevision` and invalidates
earlier proofs even though the visible target fields match. Failed
transactions never create an intermediate committed authority. Observer failure
inside the tracker permanently fails that tracker closed. Consumers must still
verify their own exact original source/destination, connection ownership and
operation-specific policy; this tracker alone is not source authentication.

## Incoming queue guard

Runtime's optional internal third argument `incoming(id,event,{check})` is used
only by the helper. It is not taken from event/HTTP/CLI parameters. The synchronous
check runs at incoming entry, after acquiring the ordinary text serial queue,
and inside the Store mutation before event/message/delivery writes. Exceptions
reject the operation and preserve transaction rollback. Existing calls omit the
argument and retain their behavior. The helper permits only non-command text,
so this is not a claim that the new guard protects other media/command paths.
It does not nest `serial` around `incoming`, which would deadlock.

Focused tests exercise actual plugin handlers, Runtime queues and Store files:
authority changes across both SDK reads; owner/group ABA while inspecting and while
waiting for Runtime; ABA ahead of the queued Store mutation; original-author
retention, returned-object tampering, private/source refusal, app/target/pause
changes, expiry, conflicting content, retired connections, close, payload bounds,
error sanitization, historical commands and duplicate accepted-message IDs.
Shared tracker tests cover restart identity, inactive capture, failed disk writes,
unrelated health commits, removal/readdition and idempotent close. Store tests
verify synchronous observation and failure isolation. Test concurrency is two.
