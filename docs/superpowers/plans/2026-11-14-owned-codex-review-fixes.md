# Owned Codex MCP review corrections

This isolated branch preserves the health fixes through `a148b01`. Source commits
were imported without changes to the live runtime, native adapter or lifecycle:

| Original source SHA | Local cherry-pick |
| --- | --- |
| `ce89dcf31f320b3a80a5b6bb8fff95be6bff4591` | `710317e` |
| `739a0619c8dca896e213556d6b2c57645a85fade` | `7a7cfa9` |
| `765f7bc758cfafeab36c6056c73d4e916f0adc95` | `b2a51fc` |
| `50706c3ccf0c48f3a96b03cb560092e9edbd76e1` | `e8dd729` |

The separate correction commit addresses three review findings:

- Bind MCP server/tool/argument hashes on ACK, turn-started and terminal snapshots
  as well as item events. Terminal snapshots retain completed/failed outcomes;
  identity or outcome conflicts fail closed without resubmission. Raw arguments
  and results are not retained in the per-call tracking maps.
- Recheck failure and shutdown after inventory completes before enabling tools or
  publishing ready. A same-write inventory reply followed by a foreign-thread
  notification rejects opening as not_submitted after confirmed process/private
  directory cleanup.
- Reject unsupported original RPC root fields before dispatch/discard, including
  ACK replies. A root field cannot bypass the classified 128 KiB envelope limit.
  Existing 8 MiB frame, 14 MiB turn wire and 16 MiB process limits are unchanged.

Three independent review reproductions failed before the correction. Expanded
snapshot tests cover ACK and turn-started, in-progress/completed/failed state,
argument and outcome conflict, and no replay. Root-field rejection is tested on
ACK and terminal notifications at 0, 131071, 131072, 131073 and 200000 payload bytes.
The large-prompt contract and live-service routing remain unchanged.

Validation:

- `node --test --test-concurrency=2 test/codex-managed.test.mjs test/codex-context-mcp.test.mjs test/codex-context-joint.test.mjs`: 170 passed, 0 failed, including all 10 actual local HTTP joint tests.
- `npm run check`, `npm run build`, and `git diff --check`: passed.
- `git diff a148b01 -- src/runtime.mjs src/native.mjs src/lifecycle.mjs`: empty.
- No live model, external API, real credential, deployment or external message was used.

## Follow-up: method-specific notification envelope accounting

The independent review of `68b090a` found that same-named but unrelated params
fields were being removed before envelope accounting. Payload exclusions now
match the consuming notification method: turn items only for turn started/completed,
item only for item started/completed, delta only for agent-message delta, and
message only for MCP progress. Unrelated nested data stays in the envelope; the
128 KiB envelope and existing 8/14/16 MiB limits remain unchanged.

Before the fix, 16 of 42 added cases failed, including the original turn-completed
item/delta and active thread-status turn-items bypasses. The added cases cover
turn completion, thread status, provider error, active MCP startup, MCP progress
and item notifications with small and oversized unrelated item/delta/turn/message
fields. Oversized data yields turn_envelope_capacity_exceeded and blocks replay;
small unrelated metadata remains supported.

Follow-up validation: the same three-file Codex command with `--test-concurrency=2`
passed all 212 cases (original 170 plus 42), including the 10 actual local HTTP
joint tests. `npm run check`, `npm run build`, and `git diff --check` passed.
Runtime/native/lifecycle/stdio and the capacity constants are unchanged from
`68b090a`; no real model/provider/API or deployment was used.
