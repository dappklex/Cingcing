# A2 attach caller snapshot correction

2026-11-15. Narrow follow-up to independent review of `87ee505`. The previous [grant/version correction report](2026-11-15-managed-authority-grant-correction.md) and its 73/73 result are preserved unchanged.

The pending record captured authorizationVersion=3, but attach later reread input.authorizationVersion after the actual Owner verifier callback. A caller alias could therefore change the wire binding to version7 while duplicate version3 requests joined that incarnation. Replacing the caller property with an accessor also executed a late getter.

[managed-authority-relay.mjs](../../../src/managed-authority-relay.mjs) now validates the descriptor shape, captures approvalProof and authorizationVersion once before callbacks, and uses those captured fields for validation, duplicate lookup and pending registration. A1 currentness uses the pending record's captured proof, and the immutable wire binding uses `e.authorizationVersion`. No caller input fields are reread after entering an A1/Owner callback. Approval, original Tracker, Owner/currentness, retirement and ACK checks remain required; no new proof or permission is added.

Two permanent causal regressions in [the existing relay test file](../../../test/managed-authority-relay.test.mjs) use the real Owner verifier seam and actual controlled child/temporary SQLite. One mutates both caller fields; one replaces both properties with getters. Both verify zero late getter calls, identical pending-duplicate attachment, rejection of version7, and successful actual child enrollment only for the originally captured version3 with approval revision7. They do not infer the posted version from a parent-only record or fixture readiness flag.

Red evidence: `/tmp/cingcing-a2-attach-snapshot-red.log`, **0/2 passed**. The value-mutation case reached the actual child and failed enrollment3 with authorization_revoked; the accessor case observed one late version getter call.

Focused green command:

```sh
node --test --test-concurrency=1 \
  --test-name-pattern='attach captures caller fields before Owner reentry|trusted attachment keeps approval revision7|trusted attachment requires an explicit positive|retirement reentry while capturing|callback reentry closes relay|held attach ACK followed by close' \
  test/managed-authority-relay.test.mjs
```

Result: **7/7 passed**, zero failures/cancellations/skips, in `/tmp/cingcing-a2-attach-snapshot-green.log`. No owner_busy, fallback port, occupant kill or acquisition retry occurred. Syntax checks, report local links and diff check pass. No broader suite was rerun because the only executable change is this local caller-field capture path.

Only the relay source, its existing test file and this new report change. Grant producers, Core, Tracker, C1, A1, Main, Runtime, schema, worker wire and live gates are unchanged. No real API/auth/account/model/customer data, network requests, build or deployment were used. This remains unmounted and awaits independent rereview.
