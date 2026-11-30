# Live context journal integration

**Goal:** Connect admitted live messages to the independent ledger before terminal submission, while keeping the existing delivery executor authoritative during migration.

**Constraints:** Opt-in by project; only authenticated Feishu user messages with a known chat are journaled. No history replay or second executor. A missing ledger acknowledgement holds the original queued delivery; retry uses the original source key. Read capabilities are never persisted in message state or exposed through broad project tokens.

- [x] Test a journal adapter against real child-process storage: stable project/channel/Agent mappings, duplicate observations, and explicit peer-read grants.
- [x] Test runtime dispatch waits for journal acknowledgement and never resubmits already accepted work after journal failure/restart.
- [x] Implement optional project-scoped context service startup/configuration in plugin main, including close/recovery and build assets. Keep secrets out of snapshots.
- [x] Verify full suite and a live root-project journal operation before considering any provider context migration.

Verification: 268 tests passed; syntax and staged manifest validation passed. Root project alone enabled using the verified local Node executable. Admin scoped read returned the exact original Feishu input, without printing capability tokens. Existing accepted work was not re-executed; new service tasks remain journal-only until the executor handover.
