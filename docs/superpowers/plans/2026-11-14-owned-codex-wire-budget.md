# Actual context HTTP / owned Codex receive budget

This follows the approved conversation design and the coordinator's aggregate-budget contract. No existing session, live executor or provider authentication is changed. Tests pin actual context-service HTTP at `5a1bfbd`, overlay the owned adapter at `739a061`, and use the original ConversationStore APIs. SQLite's subsequent API changes are outside this verification.

## Verified failure and protocol choice

The first independent test commit is intentionally red before the production correction. Actual service HTTP returned 200 with 1,048,572 bytes; the same SDK result in a provider item frame required 1,048,993 bytes. Four 45k-Chinese results each returned 270,424 bytes and each item completed, but their full terminal frame needed 1,083,298 bytes. Both previously failed at the old 1 MiB frame boundary, as outcome_unknown/frame_budget.

Local stable 0.167.0 schema offers `itemsView` on `thread/turns/list`, but no view-selection field on turn/start or turn/completed notifications. Suppressing completion and substituting polling would change completion/reconciliation semantics. This slice keeps the correlated formal events and does not invent a summary flag.

## Separate finite layers

| Layer | Bound | Accounting |
| --- | --- | --- |
| Stored message body | 200000 UTF-8 bytes | Existing service/store; original is never silently truncated |
| Service MCP HTTP response | 1 MiB | Actual HTTP implementation unchanged; oversize returns a bounded wire error |
| Complete MCP item | 1 MiB + 64 KiB | Serialized actual provider item, including args, escaped ID and metadata |
| MCP items per turn | 4 × above = 4.25 MiB | Sum of maximum observed serialized size per identity |
| Non-MCP items per turn | 2 MiB | Same per-identity accounting; includes input/final and their JSON escaping |
| Turn/notification envelope | 128 KiB | Actual stripped object plus item-array separators |
| Complete receive frame | 8 MiB | Next power of two above 4.25 + 2 + 0.125 = 6.375 MiB |
| Accepted turn wire | 14 MiB | Every incoming frame byte including LF, ACK, repeated views, deltas and notifications |
| Owned process receive lifetime | 16 MiB | Existing cross-turn limit, including initialization/idle notifications and partial chunks |
| Retained identities / final text | 128 / 128 KiB raw text | Existing bounds; no raw tool result or other item body retained |

64 KiB per-item headroom covers the existing 4096-byte item ID even with six-byte JSON escapes, bounded tool arguments/IDs and fixed native metadata. Four actual near-maximum HTTP results with escaped 4096-byte IDs and a 128 KiB final are tested through actual serialization. Their repeated completed items, final delta/completion and full terminal view must all fit the 14 MiB turn wire bound and 16 MiB process lifetime. These are hard resource contracts, not a promise that arbitrary numbers of deltas or all possible provider output will fit. The measured frame partitions are asserted to sum exactly to the serialized full-frame byte count.

The maximum observed size for each item is charged once to its turn category, so started/completed/full views do not triple-charge semantic payload. Growing delta/progress content is charged without retaining its text. Every physical occurrence still counts toward actual turn/process wire usage. All event and terminal item paths share this accounting, including ACK/started snapshots. The decoder buffers at most one 8 MiB frame plus its incoming chunk; temporary decoded JSON/serialization has bounded size, without claiming an exact V8 RSS limit. Existing pre-ACK queues remain additionally bounded by count and the turn/process wire ceilings.

## Typed capacity and prepare boundary

Accepted work that exceeds item/category/envelope/turn-wire/frame/process bounds settles as outcome_unknown with a fixed local `*_capacity_exceeded` code. It is never relabeled completed, automatically resent or silently truncated. Fixed capacity codes survive transport dispatch; ordinary malformed or unsupported protocol remains invalid_protocol. Before any task is submitted, open-time capacity errors are not_submitted.

`readCapacity()` reports actual received usedBytes/remainingBytes, frame/wire limits, the 14 MiB turn reservation, canSubmit and rotationRequired. `submit()` atomically rechecks the same reservation before creating active work or sending turn/start. An idle process with less than 14 MiB remaining rejects session_capacity/not_submitted; the previous completed result stays completed and no second provider request is sent. This is deliberately conservative: a small next task could physically fit, but this adapter does not guess its future model/tool traffic. A bounded HTTP tool error normally consumes little wire and the next turn remains allowed when the reservation is available.

The future executor must check capacity during prepare, before markSubmitting, and respect the adapter's final check. When rotationRequired, it may rotate generation only at an idle boundary after close() confirms physical child exit. This slice tests that confirmation but implements no automatic rotation, resume, old-thread takeover or model retry. Unsolicited future provider output can still consume capacity after a snapshot; no preflight is an attestation of arbitrary provider behavior.

## Validation scope

The joint fixture is a real child with official SDK loopback traffic and generated 0.167.0 schema validation, not a replacement HTTP service. Scope/peer/private/project isolation, server-minted grants, expiry/revoke, both tools, bounded over-HTTP error followed by a new turn, original UTF-8 body preservation, in-flight service close, normal aggregate limits and typed extremes are exercised against actual createContextService. All Node test invocations use test-concurrency=2. Tests are run in an isolated archive because merging the parent branch into the child would create unrelated conflicts; the test file explicitly skips when that reviewed HTTP prerequisite is absent.

No real Codex process, model, private credential/message, external API, permission change, deployment, live executor, original-session migration or image capability is involved. Final passing/failing counts and limitations are recorded after verification, not inferred from the planned assertions.

## Recorded final verification

The original 739-backed joint probes were 0 passed / 2 failed, with the exact HTTP/provider byte discontinuities above; test-only commit `765f7bc758cfafeab36c6056c73d4e916f0adc95` preserves those regressions. The corrected archive uses actual `5a1bfbd` HTTP/store source plus this owned-adapter correction: `node --test --test-concurrency=2 test/codex-context-joint.test.mjs` passes 10/10 with no skips. This includes expiry/revoke both before the tool request and during the awaited real-store read, plus in-flight service close. Separate focused adapter verification (`codex-managed.test.mjs` and `codex-context-mcp.test.mjs`, concurrency 2) passes 131/131. Syntax/manifest check, build, formatting and diff checks pass; no full repository suite is claimed.

The four-max-result case measured 11,051,297 incoming wire bytes, including repeats, and a 5,080,360-byte full completion frame (including LF). Its 4,293,552 MCP item bytes + 786,570 non-MCP item bytes + 237 envelope bytes exactly equal the frame without LF. Remaining process capacity was 5,725,919 bytes, below the 14,680,064-byte reservation: the next submit was not_submitted/session_capacity with no second turn/start. Explicit close then confirmed the actual child PID no longer existed. The fifth extreme result, oversized non-MCP payload, envelope, frame, turn wire and oversized startup response all returned their fixed typed capacity outcomes rather than invalid_protocol or false completion.

Final integration snapshot for this run: `/private/var/folders/0v/0cwdwzg50nqgw0rcrz05ppt80000gn/T/cingcing-owned-http-joint-final-bx506z9u`; test logs `/tmp/cingcing-joint-final.log` and `/tmp/cingcing-joint-compat-final.log`. These are temporary artifacts; the commits and test fixtures are the durable reproduction sources. Reconstruct by archiving 5a1bfbd, overlaying the owned Codex modules plus limits/test/fixture files from these commits, and providing the existing node_modules. No parent-checkout change or conflicting master merge was retained.
