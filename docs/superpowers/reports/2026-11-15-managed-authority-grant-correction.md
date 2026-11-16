# A2 correction: authorization version and exact grant producer

2026-11-15. Separate correction on `fc45cdc`, following independent review. Core, original Tracker, A1 producer, C1, Main, Runtime, database/schema and live gates are unchanged. This report does not replace the prior 145/146 + separately bounded 1/1 evidence in [the original A2 report](2026-11-15-managed-pilot-authority-relay.md).

## Independent version domains

The original worker compared approvalRevision to authorizationVersion. The trusted private interface is now `relay.attach({approvalProof, authorizationVersion})`, with a required positive safe integer and no coercion/default/inference from public managedEnroll arguments. The fixed attachment binding/digest carries authorizationVersion separately from approvalRevision. Enrollment and policy checks compare the actual enrollment version to that separate immutable binding. Reattaching the same proof with a different version refuses; it cannot revise an existing incarnation.

An actual owned fixture child plus real temporary SQLite accepts approval revision **7** with authorization version **3**, submits one synthetic input using version 3, and refuses version 7. Missing/string/nonpositive/fractional/unsafe versions refuse before Owner callbacks. These are local trusted associations, not proof of actual operator approval, provider authentication or live eligibility; those assembly gates remain open.

Files: [relay](../../../src/managed-authority-relay.mjs), [fixed frame schema](../../../src/context-protocol.mjs), [controller](../../../src/context-control.mjs), [relay tests](../../../test/managed-authority-relay.test.mjs).

## Exact inventory and future issuer fence

Routing `handle('grant')` through a controller wrapper alone was insufficient: preexisting grants and a reachable raw service.grant could still escape retirement. The actual service producer now owns the deny boundary.

[ContextService](../../../src/context-service.mjs) has a same-module WeakMap association for its exact returned service object. INTERNAL `snapshotContextServiceGrants({service,scope})` returns a descriptor-safe frozen snapshot for the exact project/channel/Agent. It includes **all retained** grants, including an apparently expired record; it performs no clock call, Store read, callback, I/O, expiry inference or public API call. A service copy/foreign producer or malformed scope refuses. Raw capability values stay private in memory, never in IPC attachment frames, HTTP/MCP inventory, logs or SQLite.

INTERNAL `bindContextServiceScope({service,scope})` atomically snapshots existing grants and installs a service-local, absorbing scope record with no await or external callback. It returns only a private `{inventory,fence}` lease. The same underlying canonical grant Map already tracks ordinary, managed and raw producer grants. Its fence first closes future issuance, then removes every retained grant matching the exact tuple, including preexisting and peer-read grants. Repeated fencing is idempotent; rebinding the same tuple refuses. There is no unblock/reset/renewal port. The 64 managed binding bound matches the existing A2 attachment bound, while unrelated legacy scopes still grant normally; the existing total live-grant cap stays 512.

The raw `service.grant` method checks this scope record before work and after trusted clock/Store callbacks, with no intervening callback between final check and insertion. It snapshots the scope before option validation, refusing accessors that could redirect a retired-scope call. Consequently even a caller retaining the original raw service object cannot mint another token for a retired attached scope. A source fence is only a grant revocation/issuance decision, not a provider/process stop receipt.

Controller attachment publishes a provisional `admitting` entry before entering the trusted binding port. Unknown/invalid inventory or a reentrant retire refuses attachment and fences any known lease. Duplicate attach and managed enrollment also refuse while admitting. Retirement ACK can be true only after the producer fence and managed token revokes complete synchronously. Failed producer confirmation yields ACK false while local policy remains denied. Close fences known leases before joining controller cleanup. The controller's small token map remains the managed token-to-session mapping; it does not accumulate every ordinary legacy token. The service's canonical Map is the complete grant inventory/fence authority.

The constructor-only `scopeGrantBinding` override exists solely for dedicated controlled fake services, analogous to existing trusted managedOptions fixture construction. The real worker uses the default exact branded producer. No init/control/HTTP/MCP/CLI option can install it; a fake port does not qualify a production service. These are synchronous trusted ports, not a generic promise/thenable repair or proof of arbitrary injected producer ownership.

## Actual producer call-site audit

- [context-worker.mjs](../../../src/context-worker.mjs) is the only source consumer of createContextService: it creates the real service and passes it directly to ContextControl. No worker wire/factory override was added.
- [context-journal.mjs](../../../src/context-journal.mjs) issues legacy read grants through `service.control('grant', ...)` with its trusted exact scope. This reaches the controller's unified issueGrant path, preserving unattached legacy behavior.
- [managed-conversation-executor.mjs](../../../src/managed-conversation-executor.mjs) calls its supplied contextService.grant. The controller wrapper reaches the same issueGrant path and retains its existing managed session-token mapping.
- Source search now finds only one raw service.grant invocation in ContextControl, inside issueGrant. Even another legitimate raw holder is independently constrained by the producer's own Map/fence, so correctness does not depend on assuming exclusive possession of the service object.
- HTTP/MCP still expose only the existing reads; neither new INTERNAL helper is a method on the returned service or registered as an action/tool. Existing read authorization checks still consult the same canonical Map after asynchronous boundaries.

No other source issuance site was found by `rg -n 'createContextService|\.grant\(' src/context*.mjs src/managed-conversation-executor.mjs`. No Core/Tracker/C1 edits or credential producer was introduced.

## Red/green and verification

`/tmp/cingcing-a2-review-correction-red.log` preserves four failures before source fixes: ordinary token surviving retire; preexisting/raw tokens surviving retire; unknown inventory wrongly accepted; and the absent separate version binding. The first three used the original accepted frame shape to reach the actual faulty paths. The unequal-domain test initially failed at the missing new fixed-schema field, not an invented success marker.

Additional causal reds are preserved in `/tmp/cingcing-a2-grant-admission-reentry-red.log` (enrollment admitted inside the inventory callback), `/tmp/cingcing-a2-grant-duplicate-reentry-red.log` (early duplicate ACK), and `/tmp/cingcing-a2-grant-options-red.log` (raw option accessor redirecting a retired-scope call). Each has a permanent regression and is green in the final command. Other controls characterize actual existing producer behavior without artificial failures.

Final serial command:

```sh
node --test --test-concurrency=1 \
  test/context-service-grants.test.mjs \
  test/context-control-authority-correction.test.mjs \
  test/managed-authority-relay.test.mjs \
  test/context-control.test.mjs \
  test/context-process-receipts.test.mjs
```

Result: **73/73 passed**, zero failures/cancellations/skips, in `/tmp/cingcing-a2-correction-final.log`. No initial owner_busy occurred in this correction run; no port fallback, occupant kill or acquisition retry was used. The old initial owner_busy remains recorded in its original report/log, rather than being relabeled. Syntax/diff checks and local report links pass.

Tests include grant-before-attach, ordinary grant-after-attach, raw grant-after-attach, post-retire denial of both interfaces, other-scope preservation, source clock/Store reentry, unknown/copied inventory producer, malformed/getter/sparse/thenable/wrong-scope inventory, failed fence ACK, attach/retire/duplicate reentry, immediate close fencing, inventory retention without clock inference, and 64/+1 binding bounds. The actual ContextService constructor/Map/grant methods execute with only node:http.createServer replaced by a controlled in-memory server stub; **no HTTP socket or request is made by those producer tests**, and they do not qualify actual HTTP transport lifetime. Relay tests retain their real temporary Core/SQLite/Owner and actual controlled Node-child cleanup evidence, with synthetic provider activity only.

New files: [producer tests](../../../test/context-service-grants.test.mjs), [controller regressions](../../../test/context-control-authority-correction.test.mjs), and this report. The dedicated [child fixture](../../../test/fixtures/managed-authority-child.mjs) supplies its fake inventory/fence only at trusted construction. Existing assertions were kept; existing attach call sites now supply the required explicit version.

No full repository suite, build, deployment, actual SDK/API traffic, real model/auth/account/credentials/customer state was used. No live integration is enabled. Independent rereview and the existing operator/source/auth/Main/activation/route/outbound gates remain required.
