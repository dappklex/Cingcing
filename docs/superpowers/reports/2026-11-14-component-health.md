# Component health facts — first slice

Scope: synchronous read-only health facts and display projection, based on the
2026-11-14 ingress reconciliation spec. No reconnect supervisor, receipt ACK
change, history inspection/admission, resend, route or authority change.

`FeishuConnection.getHealthSnapshot()` reads only the installed SDK's official
`ws.getConnectionStatus()` and local lifecycle facts. It returns `capability`,
`state`, `sdkState`, `generation`, `reconnectAttempts`, `lastConnectTime`,
`nextConnectTime`, `lastCanonicalEventAt`. Missing/invalid capability is unknown;
SDK failed maps to blocked, idle to unknown, explicit local close to closed.
Only nonnegative safe integer counters/times survive. No URL, configuration,
error text, app identity, credential, message content or raw SDK object escapes.
A valid canonical message advances observation time; malformed envelopes and pong
frames do not constitute canonical receipt. Silence is not a failure detector.

Runtime persists a separate `componentHealth` record per project. Its transport
has generation/state/lastTransitionAt/fault; ingress has observed canonical time
and fault; execution/egress retain their own fault. Faults contain only fixed
`stage`, allowlisted `code`, numeric `generation`, and numeric/null `at`.
`lastErrorStage` is a fixed ownership marker for the legacy display string.
SDK logger errors retain the compatibility code WS_TRANSPORT_ERROR but their
stage is ingress: the code does not attest a disconnected socket. Event/handler
failures likewise leave transport state alone. Connected clears only the current
owner/generation's transport fault and legacy string owned by transport; it
cannot clear ingress/execution/egress faults or change an uncertain record.

`Runtime.getHealthSnapshot(id)` and `healthSnapshot(state?)` add fixed display
counts for execution queued/blocked/accepted/uncertain and egress pending/sending/
uncertain, oldest uncertain time, and retained TIMEOUT/SEND_UNCERTAIN facts from
existing outbound records. No receipt coverage is asserted; ingress is only
unknown/observing/blocked. Worker ready and pending/uncertain pipeline facts remain
independent. Main's existing snapshot route applies this projection and recomputes
its existing worker aggregate; the panel allowlist exposes componentHealth.

Runtime generation is the persisted connection-attempt epoch. Adapter generation
is local to that adapter and also invalidates pending identity/close callbacks.
Runtime callbacks require the current adapter identity, active project, current
runtime generation, and open writer at both enqueue and transaction execution.
Pause/close and replacement fence old callbacks. Read-side SDK failed/idle facts
override optimistic callbacks. Saved connected labels without a live handle are
unknown after restart. No health value is used as authorization or routing identity.

For old injected factories without getHealthSnapshot, typed transport capability
is unavailable and state unknown. `legacyReady` explicitly records the limited
connect-Promise compatibility evidence: the old connectionStatus may still say
connected. It is not a verified socket-health claim. Closed records retain an old
legacy error warning while their independent transport fact is closed.

Validation uses fake SDK/clock/store and the installed SDK pong/control and
nonretryable reconnect methods with fake configuration and no real sockets.
Tests cover recoverable log plus pong, terminal failed/idle, quiet chat, canonical
observation, stale owner/generation, pause/close, pending identity cancellation,
handler fault retention, TIMEOUT uncertainty, unknown legacy capability, restart
staleness, and no mutation on read. Existing lifecycle/startup, Feishu, panel and
plugin regression suites are also run with concurrency 1; results are reported
with the commit rather than claimed as evidence of live ingress completeness.

Self-review: source authority/core/inbox and routing are untouched; the only
outbound-region edit tags its existing failure notification as egress without
changing the request, target, outcome, retries or persisted delivery. No production
API, model, secret, user message, live socket, deployment or recovery was used.
Durable pre-ACK receipt, bounded reconciliation and failed-SDK supervision remain
separate slices. The SDK can stop retrying in failed state; this change reports
that fact and does not restart it.
