# Managed Codex stdio first slice implementation plan

**Goal:** A private, testable entry for newly owned Codex app-server threads, without changing any existing Orca session or executor.

**Architecture:** A bounded JSONL stdio RPC module owns one child process; a separate managed-session adapter owns exactly one newly created thread and at most one submitted turn. Only a matching acknowledged turn plus supported terminal events can settle work; transport uncertainty poisons the session and never replays input.

**Verified local source:** `codex-cli 0.167.0`, `codex app-server --help`, and stable (without `--experimental`) `generate-json-schema` / `generate-ts` output generated locally in `/tmp/cingcing-appserver-schema.VPLTGD`. No model process was started for protocol discovery. The generated protocol omits a required `jsonrpc` field; initialization is `initialize` response followed by `initialized`. Stable `ThreadStartParams` has no dynamicTools field; scoped MCP registration is explicitly unavailable in this slice.

**Constraints:** New threads only; no attach/resume/fork. No runtime/native/lifecycle changes in the final feature commit. Private temporary CODEX_HOME, allowlisted child environment, no inherited secrets or scope tokens. Read-only sandbox / never approve. No real provider turns in validation; no global MCP changes. Images are structurally serializable but not submitted until model and path/lease capabilities can be verified. Existing sessions stay legacy.

## Files and interface

- Create `src/codex-stdio.mjs`: `CodexStdio` owns process, bounded UTF-8 JSONL framing, IDs, request timeouts, sanitized failures and confirmed close.
- Create `src/codex-managed.mjs`: `openCodexSession({executable,cwd,model,contract,requestTimeoutMs,turnTimeoutMs})`, returning capabilities, `submit(input)`, `readTurn()`, `subscribe(fn)` and `close()`; `buildCodexInput(items)` handles strict text/localImage descriptors. Busy input is refused before submission.
- Create `test/fixtures/codex-0.167.0-contract.json`: merged unmodified generated schema definitions for the exact used requests/responses/events, with generator provenance and source hashes.
- Create `test/fixtures/fake-codex-app-server.mjs`: an actual executable subprocess; validates requests against official generated schemas, records only fake test traffic, emits supported/hostile scenarios.
- Create `test/codex-managed.test.mjs`: contract and real-process lifecycle tests, with temporary cwd/state and fake credentials only.

## TDD steps

- [x] Freeze official schema fixture and implement fake process, then write a happy-path test: `initialize`, `initialized`, one `thread/start` with short developer contract, two sequential `turn/start` requests containing only their current text. Run and confirm missing adapter fails.
- [x] Implement bounded transport and fresh-thread adapter until happy path passes. Reject wrong version, existing-thread options, tools and image submission explicitly.
- [x] Add failing tests for out-of-order/foreign/duplicate request IDs, events before response, unrelated thread/turn, unknown events/status, malformed/partial/oversized/invalid UTF-8 output, EOF, stderr flooding, request/turn timeout, busy submission and close while running. Verify no completed result, no repeated turn/start and confirmed child exit; implement each missing guard.
- [x] Add terminal failed/interrupted outcomes, completed/error contradiction, strict text serialization, localImage capability denial, safe generic errors and environment isolation tests; keep supported terminal output intact.
- [x] Run focused tests, repository checks and full suite as appropriate. Review diff to ensure only new files for this task; commit independently of the master sync merge.

## Deferred boundaries

No live model execution, persistent executor/outbox integration, provider reconciliation/restart, existing-session migration, interrupt/compact/reset support, MCP registration or scope issuance, visual model proof, image lease ownership, platform service installation or deployment. Unknown protocol notifications may conservatively end this limited session. A killed/expired session must be explicitly opened as a new owned session by a future controller, never automatically resumed or retried here.

## Implemented API and verification boundary

```js
import { openCodexSession } from "./src/codex-managed.mjs"; // run from the repository root
// Trusted controller configuration only; not a model-facing tool.
const session = await openCodexSession({
  executable: "/absolute/path/to/pinned/codex",
  cwd: "/absolute/verified/workspace",
  model: "explicit-controller-selected-model",
  contract: "Short trusted role and audience contract, without credentials.",
});
try {
  const result = await session.submit([{ type: "text", text: "Current input only" }]);
  // completed means a matching provider turn settled, not business-project completion.
} finally {
  await session.close();
}
```

This repository does not call this API from runtime/native/lifecycle or the plugin entry, and its files are not yet added to the installed plugin package. It is an independent source-level adapter for the next service integration. The example is not exercised against a real model in tests. A fresh private ephemeral CODEX_HOME is created without copying account credentials, global MCP configuration, or private scope tokens; authentication proxy and live startup requirements remain unimplemented. Thread creation must echo the requested model/cwd, read-only sandbox, disabled network access and never-approve policy. These checks are not a claim that arbitrary provider builtin tools or workspace configurations have received a live security validation.

Protocol bounds: 1 MiB incoming line, 16 MiB lifetime stdout and separately stderr, 16 pending RPCs, 256 KiB outgoing frame, 1,024 unique turns per session, 32 pre-ack turn events, 8 pre-ack thread status events, 16 input descriptors, 128 KiB per text and 192 KiB aggregate encoded input. The contract is limited to 8 KiB. Final text is limited to 128 KiB. Version probe output is bounded to 4 KiB. Stderr is discarded. Errors expose only fixed local codes; provider error prose, arguments and tokens are not returned or logged.

A matched in-progress acknowledgement and turn/started precede a supported terminal turn/completed. A completed full items view or previously completed final-answer items supplies final text; deltas alone never do. Explicit failed/interrupted events retain their distinct status. Unsupported methods/items, broken UTF-8/JSON/partial frames, foreign IDs, conflicting output, timeouts, close and process/stream failure poison the session and produce outcome_unknown, without retry. A second concurrent submit is rejected with session_busy/not_submitted. The controller must explicitly open a new session after uncertainty; this slice cannot reconcile or resume the old turn. Close waits for actual child process termination and escalates SIGTERM to SIGKILL; it does not claim rollback of side effects or a provider-level graceful interrupt.

`buildCodexInput` can serialize a syntactically valid absolute localImage descriptor, but does not prove attachment lease ownership or model vision. Session submission rejects images. Tools/scope options and all server-initiated approvals/tool/auth requests are capability-unavailable; no fake tool registration or approval is performed. macOS/this Node environment is tested; Windows process launch and service lifecycle are not claimed.

The checked-in fixture contains selected definitions from the locally generated stable 0.167.0 bundles, with original bundle SHA-256 values and only namespace pointer rebasing for assembly. The fake app-server is a real executable child that validates client requests and supported responses/events with these generated constraints. It never calls a provider or model. All test state, contracts, tokens, files and stdout/stderr secrets are fake and temporary.


## Recorded validation

The happy-path test initially failed because the adapter did not exist. Additional red/green cases exposed pre-ack thread notifications, unsupported items/protocol versions, mismatched model echoes, item-based final output, a contradictory full item view, and reused provider turn IDs; each passed after its corresponding guard was implemented. The real fake subprocess validates the request/response/event shapes against the pinned generated fixture, rather than replacing the transport with an in-memory mock.

Initial slice validation: `node --test test/codex-managed.test.mjs` (42 tests), `npm test` (569 tests), `npm run check`, `npm run build`, and `git diff --check`. No live provider, real model, private log, credential, message delivery or plugin reload was used. Build success verifies the existing package still builds; this independent source adapter is deliberately not included in that package yet. The master sync is a separate merge commit; the feature commit adds only the five implementation/test files listed above and this plan.


## P2 review follow-up: probe ownership and terminal item consistency

The version probe now uses the same bounded TERM→KILL exit confirmation as the owned app-server: a request-timeout deadline, separate 4 KiB stdout/stderr budgets, 500 ms TERM grace and 1,500 ms KILL confirmation. Probe output and process errors are never forwarded. A confirmed failure rejects as `version_probe_failed/not_submitted` and removes the private CODEX_HOME only after exit. Unconfirmed close rejects as `close_unconfirmed/outcome_unknown` and retains that directory; this is an unresolved resource state, not successful cleanup or a claim that descendants stopped. No automatic probe or task replay is added.

Terminal item IDs must be unique for completed/failed/interrupted events, including partial views. In a full terminal view every retained final item must still exist with exactly the same ID, type, phase and text as its confirmed item/completed event. Conflict poisons the session as outcome_unknown. Matching final output and valid failed/interrupted status remain supported.

Real fake-child red/green evidence: all three TERM-resistant version modes (timeout/stdout budget/stderr budget) originally remained pending past a test watchdog; an inherited-pipe descendant additionally exposed an incorrect cleaned-up open_failed result until unconfirmed exit was preserved. Final phase/type changes and duplicate final/plan IDs originally settled as completed; duplicate failed/interrupted snapshots also bypassed consistency checks. Permanent subprocess tests now reject these cases without a second turn/start and retain a matching full final answer.

Follow-up validation: focused adapter suite 57/57, full repository suite 584/584, repository syntax/manifest check, build, formatting and diff checks pass. Existing live wiring, MCP, image and real-provider restrictions above remain unchanged.
