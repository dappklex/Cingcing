# Sender metadata compatibility

Date: 2026-11-14. P0 diagnosis: after network recovery all nine project transports are connected. A real general message reaches the SDK handler but is rejected at sender/unexpected_field. The diagnostic deliberately contains no payload, unknown property name or value. Actual plugin runtime supports isWellFormed; missing runtime capability is excluded. Network recovery alone does not repair this parser rejection.

## Decision

Keep the existing canonical event contract strict and keep runtime owner/project/chat authorization. At the raw SDK sender boundary, validate and project only sender_type, sender_id and tenant_key. Ignore unconsumed sender metadata, never retain or log its names/values and never spread the source object into the canonical event. Bound the property count; retain strict known identity value validation and the user-only sender rule. Unknown fields in sender_id and all other input containers remain rejected in this narrow increment.

Adding guessed field names would not establish the actual upstream contract and would repeat the failure on later harmless metadata. Rejecting every extra sender field demonstrably prevents ordinary messages. A bounded projection uses explicit fields for authority while tolerating metadata extensions. Additional properties cannot replace or default missing known identities, change sender_type or influence targets, permissions, quoted content, model context or durable source fields. Schema validation is not authentication; authenticated application transport and runtime owner/chat checks still establish source authority.

## Observed nullable auxiliary sender IDs

A later fresh event reached generation 7 and was rejected at `sender_id/invalid_type`
with fixed diagnostic `{field:user_id,type:null}`. This wire observation, not an
assumption about the older sender metadata failure, establishes this compatibility
case. SDK 1.76 still declares optional strings; it does not officially declare null.
Only at `sender_id`, treat null `user_id` and `union_id` as absent: both are optional
auxiliary IDs that are validated but never used for authority, canonical actor ID
or routing. Applying the same absence rule to this auxiliary class avoids making
one unused identifier behave differently. Null `union_id` is a consistent contract
choice, not a claim it was observed in this event or documented by the SDK.
Required `open_id` remains a valid nonempty string; never fall back to auxiliary
IDs. Missing/null/empty/object `open_id`, extra identity keys and non-null malformed
auxiliary types still refuse with the existing safe diagnostics. Global `optionalId`,
mentions, tenant metadata and every other optional-ID boundary remain unchanged.

## Verification and rollout

TDD: installed SDK dispatcher plus a valid user event with synthetic extra sender metadata must reproduce the existing rejection. The corrected canonical event must equal the metadata-free baseline; no synthetic key/value may occur in emitted records/diagnostics. Missing/malformed known identities, application senders, cross-owner events, extra sender_id fields and over-budget sender objects remain rejected/excluded. Run focused parser, adapter, component health and runtime tests; independent review before isolated build and approved-plugin reload. Preserve original message IDs on any explicitly selected missed-message recovery; do not replay historical commands or uncertain outputs.

This is not a general relaxation of all receive schemas and does not implement image inputs, automatic recovery, group dispatch or managed provider credentials. True live receive and returned-message receipts remain required after rollout.

Nullable-ID regression uses actual installed SDK dispatcher with fake identity/WS,
then Runtime/temporary Store and fake Agent: correct owner is received once, the
same nullable auxiliary fields cannot authorize a foreign owner or unenabled group,
and null required open_id still rejects. Text/image/group canonical output equals
that of absent auxiliary fields. No live message is replayed by these tests.
