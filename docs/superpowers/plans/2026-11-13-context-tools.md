# Context tool protocol adapter

**Goal:** Supply tested MCP read tools backed by prebound server-side context; reuse the tool contract for provider-specific adapters.

**Constraints:** Pin the official MCP SDK to 1.32.2 for the existing clients' 2025 protocol family. No provider history/session takeover or global MCP configuration mutation in this unit. Model arguments contain no project/channel/Agent/token. Unknown arguments and mutations fail closed; data returned as tool output, never system instructions.

- [ ] Write SDK client/server integration tests for tool discovery, read/message calls, input rejection, error sanitization and transport cleanup.
- [ ] Implement createContextMcp({read,message}) with two read-only tools and strict argument validation.
- [ ] Extend trusted journal to forward message lookup using a server-minted capability, preserving current audience checks.
- [ ] Verify tool protocol through the official client, full regression, dependency audit and code review. Provider registration is a separate controlled session-lifecycle operation.
