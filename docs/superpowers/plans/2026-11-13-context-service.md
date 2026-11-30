# Scoped context service implementation plan

**Goal:** Expose the conversation ledger through an authenticated local context tool boundary.

**Architecture:** A service-owned ledger is accessed through server-minted opaque capabilities. Parent/admin control registers data and issues/revokes grants. HTTP clients receive only read tools; scope never comes from model arguments. A child-process runner establishes independent runtime ownership using private parent IPC.

**Constraints:** Node >=24 for the service; no new plugin grants or live migration; loopback-only random port; reject browser origins and wrong Host; bounded requests; read-only tool allowlist; grant expiry and explicit channel revocation; no secrets in errors/logs. Existing project token cannot grant new capabilities.

- [x] Add failing HTTP tests against real SQLite for own/peer views, cross-channel forgery, missing/expired/revoked grants, rejected browser traffic, and unknown/mutation tools.
- [x] Implement createContextService({store,clock}) with trusted grant(scope,{ttlMs}), revoke(token), revokeChannel(scope), endpoint and close. Authenticate before argument validation/database access.
- [x] Add child-process persistence and shutdown tests; implement a private IPC runner whose control methods cannot be reached over HTTP.
- [x] Run focused and full verification, review and commit. Record STATUS-01; describe actual stop/continue conditions in the project reply.

## Verification boundary

Nine focused integration tests use real HTTP, real SQLite and child Node processes. Tests cover scoped capabilities, forged/expired/revoked tokens, peer views, browser/Host rejection, bounded requests, process restart, single database owner, and actual stopped-worker termination. Independent review identified shutdown confirmation and expired-grant retention; both received failing regressions and fixes. No live plugin storage migration, Agent tool registration or provider submission routing has been enabled.

STATUS-01 is recorded separately. Project incompleteness must not be presented as an executing Agent. End-of-turn reports state idle/next trigger explicitly until evidence-backed status delivery is implemented.
