# Existing Claude Code owner binding

> **For agentic workers:** Use subagent-driven-development to implement this scoped task and review it before deployment.

**Goal:** Connect ri's existing Claude Code owner without replacing the session, while preserving existing Codex bindings.

**Architecture:** Keep the current Orca terminal adapter; it already validates the terminal's actual harness against the bound project. Add explicit support for `claude` throughout project validation, existing-workspace registration, manual binding, and the panel. New project provisioning remains Codex. Register/rebind must validate actual workspace, terminal, and supported identity before accepting; never relabel a Claude terminal as Codex.

**Tech Stack:** Existing Node ES modules, node:test, Orca CLI, Feishu SDK.

## Global constraints

- User explicitly requested all current Orca projects be connected; ri's recovered owner is Claude Code.
- Preserve existing goals and owner sessions. No new ri owner, no cross-project fallback.
- No live build/reload while registrations are in flight. Do not access credentials or browser sessions in the implementation task.
- No direct-reply notification behavior changes in this task.

## Task 1: Carry and validate harness across existing-owner binding

Files: src/core.mjs, src/main.mjs, src/lifecycle.mjs, ui/panel.mjs; tests in test/core.test.mjs, test/lifecycle.test.mjs, test/plugin.test.mjs, test/orca.test.mjs; README.md.

Interfaces: project `harness: 'codex' | 'claude'` (default `codex`); existing registration carries this field into runtime.bind. New directory creation still provisions Codex and must reject a request to silently provision Claude. Existing binding handlers infer the actual supported terminal identity when not supplied, and reject an explicit mismatch. Rebinding preserves the existing project's harness and filters selectable terminals accordingly.

- [x] Add failing regressions: Claude project persists and reloads; registration with explicit Claude survives into the created project; unsupported/new-project Claude requests rejected before registration side effects; handler rejects mismatched identity and accepts the actual Claude terminal; rebind cannot cross harness. Use real Store/Runtime behavior with only external host/Feishu boundaries substituted.
- [x] Run scoped tests and record expected failures caused by Codex-only validation or dropped harness.
- [x] Allow exactly codex and claude in core. Preserve harness in lifecycle. Validate terminal identity/workspace in register/manual bind/rebind handlers. Existing UI includes supported identities and sends the selected harness; rebind only shows matching identity. Leave new-project default Codex unchanged.
- [x] Run scoped tests, full npm test and npm run check. UI verification may run locally without operating the user's app; do not replace dist/cingcing.
- [x] Update README supported harness statement to distinguish implemented terminal support from live acceptance. Commit scoped changes and report test results and risks.

## Task 2: Review and live acceptance (controller)

- [x] Independently review full scoped changes and tests, repair material issues.
- [x] Wait until current registrations complete, build approved existing plugin and confirm recovery.
- [x] Register ri against recovered Claude terminal and its original worktree, complete Feishu registration after required action-time confirmation.
- [x] Verify connected project has harness claude and bootstrap delivered to original session; distinguish accepted input from actual processing.
- [x] Record real acceptance without claiming a user reply was observed unless it was.

## Completion evidence

78/78 tests, manifest/syntax checks, existing UI smoke and harness UI smoke passed. Independent harness and folder-runtime reviews found no blockers. UI harness smoke is included in `npm run test:ui`.

Live acceptance: all five requested existing projects connected with original owner terminals. ri retains Claude Code and initialization reported `turn_started`; general retains its non-Git directory with protected connection file. Seven total project connections recovered, no active registration remains. Browser creation confirmations were approved as one batch by the user.

General required a second scoped compatibility fix in src/runtime.mjs/test/runtime.test.mjs: plain-folder detection fails closed for damaged Git metadata or exclusion I/O errors; local wildcard ignore precedes credential write and also protects future Git initialization. Real temp-directory/repository regressions cover plain-folder restart, nested/linked worktrees and credential symlinks.
