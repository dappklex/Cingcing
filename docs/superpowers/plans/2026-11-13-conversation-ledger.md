# Conversation ledger implementation plan

**Goal:** Build the durable, audience-scoped SQLite kernel of the approved conversation architecture.

**Architecture:** Service-owned ConversationStore holds channels, logical agents, conversations and canonical messages. Audience restrictions are enforced before database reads. The existing runtime remains on its original store until the service migration is integrated and verified.

**Tech stack:** Node 24+ node:sqlite, ESM, node:test. No new package or live state migration.

## Constraints

Private chats and separate groups have independent channels. Agent labels never act as IDs. Duplicate transport observations cannot enqueue duplicate logical messages. Child default view is its assigned messages; explicit peer access stays in the same channel. A scope is server-created trusted context, never model-controlled parameters.

## Tasks

- [x] Write failing integration tests using a temporary SQLite file: duplicate ingestion, scoped visibility, restart, independent private/group conversations, atomic failure and pagination.
- [x] Implement src/conversation-store.mjs: registerChannel, registerAgent, conversation, append, read, close. SQL parameters must be bound; uniqueness must be enforced in the database.
- [x] Run focused integration tests, review boundary cases, then full suite and syntax checks.
- [x] Commit the kernel and document the next integration boundary. Do not import node:sqlite into the Orca worker or switch live storage before the separate service exists.

## Verification and integration boundary

Eight real SQLite integration cases cover restart/deduplication, scope isolation, atomic rollback on task insertion failure, pagination/body references, unknown schema versions, and invalid Unicode/NUL. Review found an embedded-NUL issue in the installed SQLite binding and a registration race; validation and transactional channel registration address them. The test file requires Node 24+ and explicitly skips only this future-service suite on older plugin runtimes. Live plugin state has not been copied, migrated or switched.

Next integration unit: run this store in the separately managed local service, bind trusted scopes at the transport boundary, then connect canonical inbound messages and task/outbox state. Context generation/reset and provider turn/event correlation remain required before replacing the live context path.
