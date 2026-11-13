# Historical Native Final Replies Implementation Plan

**Goal:** Mirror a proven final reply for delivery A exactly once even if turn B
starts before the next native poll, without forwarding desktop or foreign input.

**Architecture:** Keep current pending-question and current-turn readers intact.
Use the verified terminal/provider binding around a bounded, consistent provider
log snapshot for historical completion evidence, then retain exact target, input,
unique delivery, timestamp, reset and duplicate-send checks in the runtime.

**Scope:** `src/native.mjs`, the completion-correlation predicate in
`src/runtime.mjs`, and native/runtime regression tests. Work only in this child
worktree; no provider calls, session restarts, live messages or plugin reloads.

## Research and supported evidence

- Local branch merged with `feat/orca-feishu-mvp` at `c380288`, preserving the
  earlier mobile-card commit.
- Installed Orca 1.4.255 `nativeChat.readSession` exposes only the newest lifecycle
  for terminal sessions; `agentSession.history` needs a separate structured
  session ID, not a terminal provider ID. Do not infer that mapping.
- Installed Pi 0.82.1 writes session schema v3, `id`/`parentId` ancestry, and
  finalized assistant messages on `message_end`. Accept historical replies only
  on the current leaf's ancestor chain, with a final `stop`, no tool call/error,
  and no compaction, branch-summary or custom-message boundary in the segment.
  Verified against the installed `@earendil-works/pi-coding-agent` session manager,
  agent session and `pi-agent-core` loop sources; the final message must have no
  `toolCall` even if its stop reason says `stop`.
- Codex CLI reports 0.167.0. Its [tagged protocol source](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/protocol/src/protocol.rs)
  defines session metadata, turn context, user-message events, and successful
  `task_complete`/`turn_complete` events with `turn_id` and `last_agent_message`.
  Support that exact declared CLI version for root CLI logs only; require a
  matching turn context/cwd, one user input, one final-answer response and a
  successful matching completion. Reject forked/inherited/rolled-back histories
  rather than reconstructing unverified ancestry.
- Claude historical completion is unsupported: preserve current `done` plus
  matching final evidence behavior, without treating a subsequent user as proof.
- Adapter snapshots expose `completionSupport` as `pi-session-v3`,
  `codex-rollout-0.167.0`, or `current-turn-only`. Historical Codex input occurrence
  IDs derive from the verified session and unique turn ID; input timestamps come
  from the provider's user-message record. All existing runtime matching stays in
  force, with additional mandatory timestamps for historical candidates.

## Implementation and red/green validation

- [x] Add native regressions for A-completed/B-working (Pi and Codex), stable IDs
      across repeated polls, working B withheld, and multiple finished turns.
- [x] Add negative fixtures for missing completion evidence, errors/interruption,
      tool calls, mismatched turn/cwd/session/version, ambiguous inputs, abandoned
      branches, inherited history, malformed/partial/oversized files and changed
      provider binding. Confirm positive regressions fail before implementation.
- [x] Read at most 64 MiB and 100,000 JSONL records per snapshot, with a 2 MiB
      line cap, finalized LF, fixed-length descriptor reads, nonblocking/no-follow
      open and descriptor/path inode, size, mtime and ctime consistency checks.
- [x] Preserve Pi's existing current-turn gate; let proven historical ancestors
      survive a stable working status. For Codex, use the optional version-gated
      evidence reader without breaking questions/current-only fallback if unavailable.
- [x] Require historical candidates to carry a source user ID and finite input
      and completion timestamps; keep every existing correlation/privacy predicate.
- [x] Add runtime integration regressions using the real adapter and temporary
      logs: A maps to its original chat despite B, desktop/foreign/ambiguous inputs
      are withheld, and repeated polling/restart does not send A twice.
- [x] Run native/runtime tests, full `npm test`, `npm run check`, `npm run build`,
      scoped formatting and `git diff --check`; commit locally and report evidence.

## Verified result

- The initial five regressions failed before implementation: Pi/Codex A-done /
  B-working adapter cases, both real-adapter runtime cases, and mandatory
  historical input/completion occurrence metadata.
- Additional red/green regressions caught out-of-order completion records and
  preservation of independently verified current replies during implementation.
- Native tests: 40 passed, including deterministic append/rewrite/truncate/replace
  races against real temporary files. Runtime integration covers original-chat
  correlation, repeat polling and a fresh Runtime/Store restart.
- Full `npm test`: 296 passed, 0 failed, 0 skipped; `npm run check`, `npm run build`,
  scoped Prettier checks and `git diff --check` passed. The preexisting unformatted
  context-journal test is preserved; formatting checks on the runtime test file
  cover the new appended test range.
- Runtime changes only strengthen the final-completion predicate; connection
  writes and card/nativeCard authorization are untouched. All transport/provider
  calls in regressions are fakes and all credential/state/log files are temporary.

## Remaining live validation

Synthetic, version-specific fixtures establish parsing and correlation behavior;
they do not prove live provider emission, phone delivery, or every historical
provider version. Logs outside the schema, ancestry or read budget remain
unsupported; no network model call or live session is needed for these tests.
At most the latest 1,000 completion candidates are returned per snapshot. Codex
forks, inherited prefixes, compaction and rollback histories keep current-only
support; Pi inherited fork history and segments crossing custom/compaction/branch
summary records are not mirrored. A partial line or a changing file defers Pi
completion reading until a consistent snapshot; the optional Codex history reader
falls back to its independent current-turn path. No foreign transcript directory
scan, guessed provider-session mapping or provider-version auto-upgrade is used.
