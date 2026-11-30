# CARD-MOBILE-01: full option text in decision cards

The previous card JSON placed full option labels only in compact buttons or
selects. Pending cards now include each full label in a numbered plain-text body
block, with matching short action labels (`选项 1`, `选项 2`, and so on). Ordinary
decisions and target/session pickers list options before their buttons. Native
multi-question forms list options under each question, before its select;
numbering restarts within each question.

Choice IDs, decision versions, native select values and submit callbacks remain
unchanged. Free-text inputs, required flags, limits and answer precedence remain
unchanged. This change does not modify runtime routing or token writes.

Validation in the isolated child worktree:

- Three new regression tests failed against the original card builder and passed
  after the change, using long Chinese/English labels and similar session names.
- `npm test`: 274 passed, 0 failed, 0 skipped.
- `npm run check`, `npm run build`, scoped Prettier check, and `git diff --check`
  passed.

Actual Feishu mobile rendering was not tested. After an authorized deployment,
validate fresh ordinary, target/session and native multi-question cards on a real
phone: confirm the full body text wraps and remains readable, each numbered
control matches its text, distinct sessions remain distinguishable, and native
selects plus free-text overrides submit the intended answers. Also confirm
resolved cards remove active controls. No live reload or external send was
performed for this task.
