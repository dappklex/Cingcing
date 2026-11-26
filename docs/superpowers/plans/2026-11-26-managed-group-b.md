# Managed group B implementation plan

**Goal.** Verify multi-application group identity and routing through the standalone plugin with simulated Feishu and Codex boundaries.

**Architecture.** Keep the A conversation and message keys. Bind each B endpoint to the group tenant and its own owner and bot identity. Record authorized observations beside the existing canonical journal. Route confirmed replies through the original delivery association, and send through the endpoint assigned to the selected Agent.

- [x] Extend the A integration fixture to reopen the same ledger with two B applications. Exercise wrong app, owner and tenant, native mention, concurrent duplicate observations, cross-endpoint replies and the old A receipt.
- [x] Connect the separately configured Feishu applications and verify wire app and tenant against their binding. Capture each connection's authority through dispatch and delivery.
- [x] Add the group-only tenant/chat and observation storage. Preserve A receipt lookup and the dispatch transaction that journals one canonical message and queues its work.
- [x] Run the source and built plugin integration scenarios, relevant regressions and syntax checks. Record which application permissions and real group checks the coordinator still needs to arrange.
