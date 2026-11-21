# Main outbound source lineage

The managed Runtime route passes its original ingress proof to Main alongside the parent dispatch arguments. Main captures the original inspect check and registers the dispatch proof, route association, event key, and a fresh dispatch check before invoking callbacks. The proof stays in the parent. The fork receives the existing wire frame.

ContextProcess retains the validated, correlated enrollment reply before resolving its original completion. Its passive enrollment read matches the exact raw service, Context source token, route association, binding, dispatch packet, event key, and registered check. The original enrollment and dispatch decisions must both have accepted. A completion that arrives after its decision deadline and an equal or replayed dispatch carry no lineage for this join.

## Sender interface

Within Main, acquire the exact Context source using the raw service, original route association, and ingress message key. Call the exact route's `claimOutboundSource({ proof, source })` with that source after the original dispatch decision. The issuer runs the original route, Owner, Runtime, and credential checks, then repeats the passive join before publishing its Main handle. Repeated valid claims return the same handle.

The sender calls `assertMainManagedOutboundSource({ mainSource, service, source })` with the original raw ContextProcess service and source token. This callback-free assertion checks the same local transport and lineage and returns the full frozen C1 target for independent comparison with the child. Its conversation ID comes from the original accepted enrollment reply, and its source key comes from the original Runtime event joined to the retained dispatch. The original eight-field `mainSource.target` remains the exact identity used by the existing transport methods.

The existing proof-only transport characterization remains unbranded, and the Main assertion rejects it. Sender construction, outbox begin, dispatch, receipt handling, and rollout are separate consumer work.

## Offline evidence

The fixture uses the original Main connection group, actual isolated WS ingress, original ContextProcess, and a fork child running real ContextControl and temporary SQLite with a synthetic provider. Tests compare the full projection with the independently observed original enrollment result. Copied handles, unrelated original Context tokens, foreign services and associations, an equal raw replay, the wrong transport projection, late enrollment or dispatch ACKs, and reentrant issuance yield zero SDK sends. The passive read also survives mutation of the original route input object without consulting its getter.

The final serial run passed all 110 tests, including 17 focused Main producer cases and the existing prompt integration suite.

```sh
node --test --test-concurrency=1 \
  test/plugin-main-outbound-source.test.mjs test/context-managed-route-protocol.test.mjs \
  test/context-worker-outbound.test.mjs test/managed-runtime-route.test.mjs \
  test/prompt-integration.test.mjs
```
