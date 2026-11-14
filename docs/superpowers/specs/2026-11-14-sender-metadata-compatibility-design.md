# Sender metadata compatibility

Date: 2026-11-14. P0 diagnosis: after network recovery all nine project transports are connected. A real general message reaches the SDK handler but is rejected at sender/unexpected_field. The diagnostic deliberately contains no payload, unknown property name or value. Actual plugin runtime supports isWellFormed; missing runtime capability is excluded. Network recovery alone does not repair this parser rejection.

## Decision

Keep the existing canonical event contract strict and keep runtime owner/project/chat authorization. At the raw SDK sender boundary, validate and project only sender_type, sender_id and tenant_key. Ignore unconsumed sender metadata, never retain or log its names/values and never spread the source object into the canonical event. Bound the property count; retain strict known identity value validation and the user-only sender rule. Unknown fields in sender_id and all other input containers remain rejected in this narrow increment.

Adding guessed field names would not establish the actual upstream contract and would repeat the failure on later harmless metadata. Rejecting every extra sender field demonstrably prevents ordinary messages. A bounded projection uses explicit fields for authority while tolerating metadata extensions. Additional properties cannot replace or default missing known identities, change sender_type or influence targets, permissions, quoted content, model context or durable source fields. Schema validation is not authentication; authenticated application transport and runtime owner/chat checks still establish source authority.

## Verification and rollout

TDD: installed SDK dispatcher plus a valid user event with synthetic extra sender metadata must reproduce the existing rejection. The corrected canonical event must equal the metadata-free baseline; no synthetic key/value may occur in emitted records/diagnostics. Missing/malformed known identities, application senders, cross-owner events, extra sender_id fields and over-budget sender objects remain rejected/excluded. Run focused parser, adapter, component health and runtime tests; independent review before isolated build and approved-plugin reload. Preserve original message IDs on any explicitly selected missed-message recovery; do not replay historical commands or uncertain outputs.

This is not a general relaxation of all receive schemas and does not implement image inputs, automatic recovery, group dispatch or managed provider credentials. True live receive and returned-message receipts remain required after rollout.
