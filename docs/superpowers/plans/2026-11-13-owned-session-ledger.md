# Owned provider session ledger implementation plan

**Goal:** Add the minimum service-controller-only durable state for new owned,
read-only provider sessions and managed turns, without executing any provider.

**Architecture:** ConversationStore migrates its existing service DB from v1 to
v2 atomically and exposes a separate ownedSessions({runtimeOwner}) controller.
The controller uses the same SQLite connection/inbox/tasks. Its implementation
stays internal to conversation-store.mjs because the existing build copies this
file explicitly; adding a dependency would require the prohibited build change.
No MCP/HTTP/agent method or live Runtime/queue/adapter/build change is in this slice.

**Tech stack:** Node 24+ node:sqlite, BEGIN IMMEDIATE transactions, SQL unique
constraints and conditional ownership checks, node:test against temporary files.

## Implementation sequence

- [x] Write real SQLite regressions first: migration and rollback, immutable
      audience/provider identity, two connection contention, old owner/epoch, turn
      snapshot/reference isolation, prepare/submission/acceptance cursor separation,
      restart preservation, atomic result/outbox and conflicting/duplicate receipts.
- [x] Add the internal owned ledger and v2 constructor migration. Keep
      v1 tables/data intact. No implicit legacy import or ownership reassignment.
- [x] Implement the controller contract below with strict bounded input shapes,
      immutable snapshots, single writer reservation and idempotent durable receipts.
- [x] Run focused/full tests and syntax/format checks, document API/limitations,
      commit locally; do not change any online execution path.

## Controller API contract

All scope objects come from the trusted service, never model tool parameters.
`ownedSessions({runtimeOwner})` binds a controller identity. Mutations of existing
sessions require `{sessionId,generation,ownershipEpoch}` matching that identity.

- `createSession(scope,{provider,providerSessionId,capabilityVersion,contractVersion,
creationReceiptId,origin:"new-owned",accessMode:"read-only"})`: register only a
  controller-confirmed new physical session; providerSessionId is globally unique
  even across provider label aliases across conversations, including released generations. New generation
  creation requires the preceding session to have been explicitly released.
- `confirmContract(scope,proof,{contractVersion,receiptId})`: record provider
  initialization acknowledgement, not HTTP/tool reads. Same receipt is idempotent.
- `prepareTurn(scope,proof,{taskId,messageId,references})`: bind the original
  task/message to an immutable current-message body snapshot and authorized
  same-conversation reference IDs/version 1 plus authorization ID/version. No
  capability/token/config/prompt parameters. Preparation advances only prepared
  watermark, not accepted watermark; these watermarks are highest trigger seq,
  not claims that every preceding message has been processed.
- `markSubmitting(scope,proof,{turnId,submissionId})`: persist before invoking the
  provider; only its first successful transition returns `shouldSubmit:true`.
  Repetition/restart never grants permission to repeat the external call.
- `acceptTurn(scope,proof,{turnId,submissionId,providerTurnId,receiptId})`: record
  real correlated provider acknowledgement and advance accepted watermark.
- `completeTurn(scope,proof,{turnId,providerTurnId,receiptId,result:{text}})`:
  atomically persist immutable result + one fixed logical outbox + task completion.
- `endTurn(scope,proof,{turnId,providerTurnId,receiptId,status})`: accepted provider
  terminal evidence permits failed/interrupted. v1 tasks remain conservatively
  uncertain for non-success, since v1 has no failed/interrupted task arm.
- `markUncertain(scope,proof,{turnId,reason})`: uncertainty holds the writer;
  it never requeues. A later correlated terminal receipt can reconcile it.
- `confirmStopped(scope,proof,{providerSessionId,receiptId,kind:
"physical-process-stopped"})`: controller assertion of verified physical stop,
  release the session and fence its epoch. Unresolved submitted work stays
  uncertain; prepared-only work may be interrupted. Release writer reservation,
  permitting a fresh physical session/generation, not resume/adoption of old ID.
- `sessions(scope)`, `turn(scope,proof,turnId)`, `unsettled(scope,proof)` and
  `outbox(scope,proof,turnId)` provide trusted controller recovery/audit views.

## Boundaries

The DB cannot prove physical freshness, provider acknowledgement, process death,
controller authentication or current grant validity: those are explicit trusted
controller obligations. Ownership labels are CAS identity, not bearer credentials.
No expiry/silence permits taking another owner. There is no lease timer, steal,
legacy import, resume, resend, physical process control or outbox transport API.
A service restart retains submitting/accepted/uncertain rows unchanged and requires
explicit reconciliation; a lost DB response does not authorize an external retry.

## Returned values and storage rules

A session contains `id`, `conversationId`, provider/session/capability identity,
`generation`, `contractVersion`, `runtimeOwner`, `ownershipEpoch`, origin/read-only
attestation, contract/stop receipts and prepared/accepted watermarks. Build proof
as `{sessionId: session.id, generation, ownershipEpoch}`; it is a CAS assertion,
not a bearer credential. Scope is exactly projectId/channelId/agentId; no peer
visibility option can expand a managed turn's audience.

`prepareTurn` returns `{turn,duplicate}` with detached immutable input data.
`markSubmitting` returns `{turn,shouldSubmit}`; only the first committed transition
permits the controller's one external call. Same-request re-entry returns false;
a different request or reused session submission ID is rejected. Accepted/final
receipts are session-scoped and unique across turns/kinds; exact repeats return
`duplicate:true`, conflicts throw and roll back. `completeTurn` returns
`{turn,outbox,duplicate}` with fixed logical audience and one logicalDeliveryKey.
The outbox is pending local intent, not a Feishu send receipt.

Current input/result text is limited to the existing 200,000-byte budget, without
truncation. References are at most 32 same-conversation message IDs, immutable
canonical version 1 and nonsecret authorization record ID/positive version. Only
those declared fields are accepted; config, prompt and capability/token fields
are refused. The controller must check current grant validity itself; recording
an authorization ID/version does not authenticate or renew it.

The existing tasks table remains unchanged: prepared maps to queued; submitting
and unknown/failed/interrupted work maps conservatively to uncertain; a real
providerTurnId acknowledgement maps to accepted, and atomic result/outbox success
to completed. Conditional task/source updates reject interference from another
controller path rather than overwriting existing task completion. Watermarks are
highest prepared/accepted triggering sequence, not contiguous read coverage and
not automatic context-read cursors. A reference lookup never advances acceptance.

No resume/handoff/automatic retry API is provided. A physical-stop receipt fences
the old epoch, releases the writer, and leaves unresolved submitted work uncertain;
it does not infer that it failed before producing a result. An inconsistent task
projection blocks that transaction for explicit reconciliation. A fresh owned
session must use a new providerSessionId, generation and initialization receipt.
Forward migration is atomic v1→v2; no automatic downgrade or old-provider adoption.

## Verification

- Initial 17 real-SQLite regressions failed on the v1-only store, then passed.
  Additional red/green probes caught provider-label alias identity reuse and six
  submission-key/task-projection conflicts. No implementation-mirroring fake DB.
- Final owned ledger suite: 34/34 real SQLite cases; original inbox/read compatibility
  suite: 8/8. Coverage includes v1 DDL rollback, restart preservation, transaction
  fault injection at prepare/accept/result/outbox/stop, audience and receipt scope,
  late owner/epoch rejection, two connections and two independent Node processes.
- Full repository suite: 637 passed, zero failures/skips; check/build pass. The
  built copied ConversationStore independently imports and creates a fake owned
  session, proving no missing new module/build dependency. Formatting/diff checks pass.
- Tested runtime: Node 25.2.1 built-in SQLite. Node >=24 remains the existing service
  prerequisite; this run did not validate a separate Node 24 executable or any
  provider binary/version. SQLite emits its existing experimental-feature warning.
- Only temporary SQLite files, synthetic IDs/messages/results and fake controller
  evidence were used. Existing local service compatibility tests use fake localhost
  transports; new ledger tests introduce no network/API/model/provider execution.
  No live DB, token, credential, Agent, message, deployment or journal task was used.

This is a durable controller kernel and API contract, not online queue integration,
provider execution, provider ownership verification or completion of the broader
conversation migration. Physical freshness/stop and real protocol evidence must
be verified by the later trusted service controller before invoking these APIs.
