# Main outbound source producer

This checkpoint binds a future sender to the original Runtime ingress observation and REST connection. It leaves sender construction, ContextWorker outbox admission, receipt persistence, and production rollout with their existing owners.

## Internal handoff

1. The consumer starts from the exact `claimAtomicManagedComposition({ runtime, store, service }).claimRoute({ relay, attachment })`. After the original Runtime audience fence is installed, `claimOutboundSource({ proof })` accepts the original ingress proof. Runtime associates the proof with that fence's connection and intent and returns the actual connection attempt and Main callback identity. Main uses the callback identity to find its original group and compares the attempt by reference. The exact adapter, use object, and Main request port identify the installed REST client.
2. The returned source contains its frozen `target`, `prepare(target)`, `assertCurrent(target)`, `assertDispatchCurrent(target)`, and `bind({ ownRequest })`. Call the methods on their original returned objects and pass the original `source.target` by identity. The future sender must independently match the child target and digest to this metadata and retain the child's original begin permission before calling `bind(...).sendText({ target, text, uuid })`. Main fixes the SDK receive ID and type before the sender can supply text. The receiver, underlying SDK, Store, credentials, lease, and secret stay in their producer closures.
3. The existing FeishuRestClient reaches its installed ownRequest, which forwards to Main's exact request port with a private association for this invocation. The trusted sender receives `ownRequest(invoke, assertPredispatchRefusal)`. Inside that request it awaits `source.prepare(target)`, performs its other callback-bearing checks, calls `source.assertCurrent(target)`, and calls `source.assertDispatchCurrent(target)` just before invoking `invoke()`. The invocation itself enforces one use and repeats only the passive checks immediately before calling the captured REST thunk. If invocation throws, the second argument attests only an exact predispatch refusal. Any returned SDK promise and its eventual receipt remain the sender's responsibility.

The passive check fences Main close, obsolete Store/service/relay identity, retired groups, changed Runtime intent or adapter, stale authority, and revoked credential generations. Actual `withValue` admission occurs before the callback-bearing checks and final passive validation. This checkpoint handles the existing Feishu REST installation. Lark bindings refuse because this installation has no Lark-specific endpoint selection.

## Offline evidence

The focused tests emit through the isolated WS fixture, use a test consumer at the real Runtime audience fence, hold the real Main group and credential lease, and capture the actual FeishuRestClient request with a controlled SDK. The positive source produces one synthetic receipt for the fixed target. Copied or proxied proofs, source handles, targets and adapter connections, wrong audience, a replacement group, same-value credential rotation, generation ABA, attachment retirement, service close, Main close, and reentrant retirement produce zero fixture SDK sends. An exact adapter capture alone cannot dispatch through Main. The captured invocation rejects missing preparation and double invocation.

The isolated worker and ContextWorker run locally with temporary state. The tests make zero real Feishu requests and start zero provider, login, or native integrations.

The final Node 25.2.1 serial run passed 224 tests with zero failures or skips. The first serial run had one failure when the existing cross-root credential-residue fixture's peer returned before the expected waiting state. The case passed in isolation and in the full rerun. The new focused suite passed 11 tests.

```sh
node --test --test-concurrency=1 \
  test/plugin-main-outbound-source.test.mjs test/plugin-isolated-adapter.test.mjs \
  test/plugin-owner-integration.test.mjs test/runtime-ws-attempt.test.mjs \
  test/transport-credential-lease-local.test.mjs test/managed-runtime-route.test.mjs
```
