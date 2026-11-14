# Task 6: offline private service wiring

Dependency merge: `547363f` includes reviewed root `6a7006f`; the sole conflict
used the root ConversationStore file unchanged, retaining its constructor-lock
fix. Implementation changes no controller/store/schema/main/runtime/sender code.

The existing private fork IPC now whitelists managedEnroll, managedDispatch,
managedStatus, managedReconcile and managedStop alongside existing actions.
Request IDs, root fields, argument fields, plain data/depth and a 16 MiB envelope
are checked; outstanding controls remain capped at 100. Parent replies must match
a pending request ID with exactly one result/error branch. Errors carry only fixed
public code/outcome and fixed text; no upstream prose is returned. There is no
automatic retry of a lost receipt: repeating the same admitted source returns its
original duplicate record without another provider submit.

`createContextControl` is a service-only constructor. Trusted fixture dependencies
are injected there, never through init IPC, environment, import paths or model
arguments. Production construction installs a rejecting policy and no profiles;
managed enrollment returns policy_unavailable, so provider opening cannot occur.
No historical journal is scanned or adopted. HTTP/MCP retain exactly the two
existing read tools, with no control/admin route.

Controls run independently after the initialization barrier, rather than behind a
model-duration chain. Token/channel revoke also stops associated owned sessions;
a short enrollment receipt racing revocation is included before stop completes.
Shutdown closes/fences the controller before the token service, store and owner
lock. Unknown provider stop yields orphaned and retains the durable reservation;
closing the service itself does not attest provider exit. Late callbacks use the
existing controller fences. There is no production credential/policy integration.

The worker bundle already follows static/dynamic imports. Build now additionally
checks its esbuild input graph for controller, registry, trusted config and
provider/MCP dependencies; the test builds only into a fresh external temporary
CINGCING_BUILD_DIR and imports that worker without initialization.

## Evidence and limits

Initial constructor test failed because the control module did not exist:
`/tmp/task6-control-red.log`. Fixture and real-fork tests then passed. The build
import check passed directly after wiring: no artificial failure was introduced
where existing bundling already handled the new imports.

Targeted serial command:

```
node --test --test-concurrency=1 test/context-process.test.mjs test/context-control.test.mjs test/context-protocol.test.mjs test/managed-executor-build.test.mjs test/context-mcp-http.test.mjs
```

Final result: 22/22 passing; evidence: `/tmp/task6-final.log`. Syntax checks on the four context modules
and git diff --check also run. No full suite, dist build, live reload or deployment.
Fixtures use real temporary SQLite with synthetic ChildProcess close events and a
pending in-memory provider, not a real model or OS provider process. Lost-receipt
retry is modeled by discarding the first admission response and repeating the
exact source, not a kernel IPC packet-loss test. Existing real-fork service and
MCP tests use only temporary files and local loopback HTTP; there are no external
network calls, credentials, production state or outgoing messages.

## Independent-review correction after `f6d010b`

Individual managed-token revoke now stops only the enrollment with the token's
exact project/channel/agent scope. Explicit revokeChannel remains channel-wide.
The two-agent fixture uses separate workspaces, independent handles/listeners and
unique tokens: revoking A preserves B's enabled state, token and running child;
channel revoke stops both.

The parent classifies malformed response envelopes and invalid error receipts as
outcome_unknown after send. Explicit code/outcome error receipts alone preserve
not_submitted. Pending-request timeout, unknown-ID timeout, send callback error,
synchronous send throw, disconnect, exit and error events now return fixed public
errors with outcome_unknown. No automatic retry occurs, and send throw also
cleans up its pending timer/entry. Pre-send validation/unavailable/capacity failure
is not_submitted for that invocation only, never permission to replay an older
uncertain mutation.

Red evidence: `/tmp/task6-fix-red.log` (14 failures among 21 selected tests).
The two unchanged independent probes, copied with import-path adjustment only,
pass in `/tmp/task6-fix-independent.log` (2/2). Final serial command:

```
node --test --test-concurrency=1 test/context-process.test.mjs test/context-process-receipts.test.mjs test/context-control.test.mjs test/context-protocol.test.mjs test/managed-executor-build.test.mjs test/context-mcp-http.test.mjs
```

Result: 38/38; `/tmp/task6-fix-final.log`. The receipt fault matrix uses a mocked
fork with synthetic commit counters and fake timeout clock, not a real IPC packet
loss or SQLite crash. Two-agent scope checks retain real temporary SQLite.
Production fixture rejection and the private-only admin surface remain unchanged;
no full suite, live dist build, production state/auth/model/external sends or
release/deployment was used. Syntax checks and git diff --check also passed.
