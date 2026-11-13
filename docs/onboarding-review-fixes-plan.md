# ONBOARD-01 review fixes

Base: merge of `d30ef35`, preserving this child branch's earlier native fixes.
Implement the five reviewed findings without replacing files from another checkout.

1. Reuse the independent temporary probes as regressions. Cover a closed old
   Runtime versus a replacement Store, cancellation before queued bind starts and
   during connection, one-shot metadata failure, legacy orphan names and rebinds.
2. Give Runtime JSON writes an explicit admission fence. Shutdown first lets
   already-submitted serial work persist its receipts while the worker still owns
   the lock, then closes write admission and drains admitted transactions. A late
   callback cannot enqueue or commit through the fenced Runtime.
3. Lifecycle close fences new checkpoints immediately and aborts its jobs without
   waiting for an uncooperative registration/provision promise. After actual close,
   late external identities/credentials are not recovered through shared JSON;
   persisted unconfirmed intentions require manual reconciliation. Cancellation
   alone, while the same Lifecycle remains open, may still retain late resources.
4. Pass cancellation separately from bind's JSON input. Check it inside the queued
   bind callback and before each subsequent greeting/bootstrap submission. Preserve
   already-created resources; pause a cancelled newly bound project and cancel
   only its unsubmitted initialization records so restart cannot resume them.
5. Attempt identity and secure-secret checkpoints independently. A one-shot JSON
   failure must not skip SecretStore, and a SecretStore failure must not erase
   identity. Retry metadata once with a truthful safe status; any checkpoint
   failure still blocks provision. New registrations use the immutable secure
   slot `onboarding-app:<id>`; bind copies its value to the existing active
   `app:<id>` slot while holding Runtime's serial ownership. An already-admitted
   late checkpoint save cannot overwrite a replacement's active credential.
   Never put secret bytes in JSON or error text.
6. Reserve names of ambiguous legacy partial creations until explicitly reviewed
   or archived. Compare legacy complete rows using their retained binding fields
   when the newer bindingObservation does not exist.
7. Run focused red/green tests, the complete suite, check/build and scoped formatting;
   commit locally. Use only fake services, credentials and temporary data.

No live resource creation, Agent/model submission, message, plugin reload or deploy.
No changes to group authorization, sessionInput, card/nativeCard or writeConnection.
Already-admitted external calls cannot be rolled back. A provider/secret operation
that settles after shutdown may remain unconfirmed; this patch does not invent a
safe cross-instance result ingestion or automatic continuation API.

## Implementation evidence

- The six core regressions first failed against the merged base, then passed:
  old-writer overwrite, queued bind, connect cancellation, transient identity
  checkpoint failure, legacy orphan name reuse and stale legacy bootstrap proof.
- Further red/green cases cover prompt cancellation of queued work, late secure
  writes replacing active credentials, and unobserved connection readiness
  rejection when cancellation occurs during setup.
- Regression coverage also includes greeting/bootstrap claims cancelled before
  submission, receipts retained after submission, project pause across restart,
  late provision after close, metadata retry without re-provision, writer admission
  and drain, and actual plugin lock transfer to a replacement instance.
- `npm test`: 548 passed, 0 failed, 0 skipped. `npm run check` and `npm run build`
  passed. Modified regions pass scoped formatting and `git diff --check`.
- Exact-source comparisons confirm `writeConnection`, `sessionInput`, `card` and
  `nativeCard` remain unchanged; group routing, Feishu credential handling and
  native provider files also have no implementation diff from the merged base.
  The preexisting formatting in `sessionInput` is deliberately preserved.

## Shutdown limits

Cancellation while this Lifecycle remains open can retain a late provider result,
but actual close fences checkpoints immediately. An external registration or
launch that completes only afterward is not ingested by the old writer: its
durable intent remains unconfirmed/interrupted for manual resource reconciliation.
The code neither claims the resource did not exist nor restarts registration or
launch to discover it. It does not create a new cross-instance result broker.

A SecretStore write admitted before close may finish in its isolated registration
slot, but cannot mark JSON metadata saved or replace the current active credential.
This is namespace isolation tested with fake host storage, not live host durability
verification. Submitted network work is still drained to its actual receipt under
the worker lock; already-sent messages or launched Agents are not rolled back.
No additional model/Agent submission occurs to test or repair these limits.

## Follow-up plan after 3cf3bb4

1. Reuse independent REVIEW probes as failing tests for uncooperative saved-secret
   reads and a source pause queued before bind; add cancellation/close notification
   waits and normal active-source controls.
2. Race saved-secret reads and notification aggregation against Lifecycle's abort
   signal; observe late rejections without continuing bind or reopening JSON writes.
3. Pass source identity outside bind input, revalidate inside queued bind and at
   asynchronous initialization boundaries, and stop unsubmitted greeting/bootstrap
   on revocation while retaining confirmed resources. Do not change native,
   writeConnection, card/sessionInput, group authorization or secret persistence.
4. Run targeted red/green, full tests and check/build; commit only this follow-up.
   Abort ends the local wait, not the external operation or its resource existence.

## Follow-up evidence and limits

- The two original independent REVIEW probes failed on `3cf3bb4`: Lifecycle
  close waited for a secret read, and a bind queued behind source pause still
  created a project and submitted both greeting and bootstrap.
- The expanded matrix first produced 11 failures and one passing active-source
  control. The final 16 regressions cover cancel/close while notification or
  secret reads stall, unchanged closed JSON after late secret resolution,
  paused/archived/missing and active sources, source revocation at credential,
  connection and send-claim boundaries, retained submitted receipts, subsequent
  health updates and rejection observation when cancellation is synchronous.
- Final `npm test`: 564 passed, zero failures/skips; check/build and diff checks
  pass. The previous five fixes and native behavior remain in the tested base.
- Abort releases Lifecycle's local wait; it does not prove an external call
  failed or roll it back. Runtime still drains already-submitted network work
  and admitted writes under its lock. This follow-up does not promise bounded
  shutdown for arbitrary stalled Runtime transports/secret saves or add a
  cross-instance late-result broker. Closed Lifecycle cannot write late read
  results to JSON; previously unconfirmed resources still require manual review.
- Source checks follow the existing sourceActive policy (same source ID must
  currently exist and be active). They govern initialization only, without
  attaching the source's later lifecycle to the newly completed project.
