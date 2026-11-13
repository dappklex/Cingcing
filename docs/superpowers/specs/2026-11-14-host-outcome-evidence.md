# Host outcome evidence contract

Status: source investigation and proposed contract; not a live adapter. Installed Orca version inspected: 1.4.255. No real transcripts, credentials, model calls or runtime actions were used for this investigation.

## Confirmed boundaries

- Cingcing preserves terminal `prompt.requestId` from the accepted send result. It currently does not join native failures by that ID.
- A terminal mutation request ID and a journal item key such as `legacy:codex:<provider>:turn-lifecycle%3A<turn>` are different namespaces. The installed terminal receipt includes process incarnation, generation and working-sequence evidence, but no verified mutation-to-provider-turn link. They must not be equated.
- Structured host journals have a potential exact route: admitted `clientMessageId` to `orca:<clientMessageId>` user row to a root turn's `userItemId` and recognized turn scope. `providerItemId` and `answeredInTurn` are optional aliases, not universal acceptance evidence.
- The installed UI `agent.status.changed` schema has workspace/pane/terminal/state/outcome metadata but strips request, provider-session and turn IDs. This event can wake reconciliation; it cannot identify which delivery failed.
- Current native binding requires a terminal/PTY/incarnation/provider anchor and excludes structured chat. Current failure alerts remain the documented strict Codex/Pi subset.

## Required adapter contract

A trusted submission adapter must retain a versioned receipt on the exact delivery: host runtime and surface identity, bound workspace/session/incarnation, submission fence and journal epoch, admission state, and the exact host user key when supplied. Labels, prompt previews and error prose are not identity.

A read-only outcome adapter should return either a verified typed fact linked through those identities, or an explicit unknown/unsupported result. It must validate runtime, session, incarnation, fence and epoch before and after bounded journal reads. Refused, queued and steered submissions are distinct from accepted root turns. An optional alias is accepted only with its explicit recognized provenance.

For terminal submissions without a host-published mutation-to-turn link, keep existing verified legacy parsing or monitoring uncertainty. Do not widen failure claims using latest summaries or approximate timestamps. Structured chat requires its own host adapter and contract tests; finding an internal RPC name does not prove a supported plugin capability or authorize a new writer.

Matched failure facts may enter the existing atomic per-delivery proof/alert path. Keep owner, current group authorization, reset, target/session and substantive-response fences; persist only safe identifiers/categories. Uncertain alert transport is not retried, a late strict success remains reconcilable, and notification never resumes/replays an Agent task.

## Synthetic acceptance

- Identical consecutive/overlapping prompts; foreign runtime/session/dispatch; recycled IDs and changed incarnation/fence/epoch.
- Missing aliases, null `answeredInTurn`, unknown alias provenance, queued/refused/steered states and independently admitted root turns.
- Typed failure versus cancellation/interruption/unconfirmed; status-only hooks and model/tool error prose cannot create failure claims.
- Event before receipt, restart reconciliation, revocation/reset/owner change while a notice waits, duplicate/uncertain notices and later verified success.

Implementation must verify the installed version's capability and RPC contracts. This document adds no host calls, status-hook subscription, takeover, automatic recovery or broader alert coverage.
