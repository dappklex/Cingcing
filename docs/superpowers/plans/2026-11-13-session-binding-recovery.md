# Stable session binding recovery implementation plan

> Execute inline with a failing regression test before each production change. This is the first independently deployable reliability slice of the approved conversation design; it does not complete the managed service or group chat.

**Goal:** Recover a changed terminal handle only when the original provider session can be proved, without resubmitting accepted work.

**Architecture:** Native adapter returns a durable provider-session anchor independent of runtime/PTTY incarnation. Runtime persists it per target and may relocate only a missing handle to a unique verified continuation. The existing terminal transport remains a compatibility adapter.

**Tech Stack:** Existing Node ESM, node:test, Orca runtime read adapter; no new dependency or permission.

## Global constraints

- Work in the explicitly bound existing project checkout; preserve current local changes.
- No name/focus/single-agent guesses. Project, workspace, harness, provider ID/key and transcript path must match.
- Old records lacking an anchor require an explicit verified rebind; do not manufacture historical identity.
- Never retry uncertain, accepted, command or native-answer submissions. Native questions must be revalidated after a transport change.
- User's continued development instruction supersedes the design decision card; it has been cancelled.

## Tasks

- [x] Add native adapter regression tests: stable anchor across incarnation; unique continuation; reject different provider, multiple matches, still-existing old terminal and identity changes during lookup. Run `node --test test/native.test.mjs` to observe failures.
- [x] Implement `NativeSessionAdapter.locate(project, sessionAnchor)` and include `sessionAnchor` in verified `read()` snapshots. Return null on absent/ambiguous/untrusted continuation; do not send input.
- [x] Add runtime regression tests: persist anchors; recovery updates only original target; missing-anchor and ambiguous cases preserve blockage; only definitively unsubmitted normal messages may requeue; accepted/uncertain/control work never replays. Run `node --test test/runtime.test.mjs` before implementation.
- [x] Implement per-target anchor persistence and recovery on failed native reads. Save relocation audit with old/new handle, update connection metadata for owner, and let ordinary flush process eligible queued work. Add structured missing-binding error in Orca adapter.
- [x] Verify runtime/native/orca focused tests, full suite, check and build. Review code against counterexamples; update backlog with actual results and remaining limitations.
- [x] Deploy only the verified existing-permission plugin. Explicitly restore this session using caller environment and Orca identity evidence, not a focused terminal; do not replay the old progress inquiry. Verify live binding and a project-scoped reply receipt.

## Acceptance boundary

Today's confirmed incident is a received Feishu message blocked by an obsolete terminal handle. Other projects' missing messages and provider stream errors remain distinct investigations. Pending ordinary outbound messages may also be held by notification policy; don't classify that queue as an inbound transport failure.

## Verification record

2026-11-13: 246 tests passed, syntax/manifest checks and staged plugin validation passed. Independent review findings about reset fences, stale evidence and post-recovery group revocation were reproduced and fixed with regression tests. Existing-permission plugin reloaded successfully. Current owner binding and Feishu reply receipt were verified; no running provider was forcibly restarted for an end-to-end restoration experiment. Other eight project owner handles were inspected read-only and remained present with the expected harness; this alone does not prove their end-to-end message delivery.
