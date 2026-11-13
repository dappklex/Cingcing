# Scoped context MCP HTTP implementation plan

**Goal:** Expose the approved read-only context tools through SDK 1.32.2 Streamable HTTP, without live provider registration or prompt ownership changes.

**Architecture:** `POST /mcp` on the existing random loopback listener uses a fresh SDK WebStandardStreamableHTTPServerTransport and context Server per request, in stateless JSON response mode. Existing private parent IPC remains the only trusted administrative boundary: `grant(scope,{ttlMs})` returns an opaque header capability; models cannot supply scope or mint/revoke/register/append. No project CLI token substitutes for a capability.

**Constraints:** Service Node >=24; SDK pinned 1.32.2; reject Origin/wrong Host, unknown routes/methods/mutations/scope fields; 8192-byte request and 1048576-byte MCP wire response budget, 32 active MCP requests and five-second waits; no persistent MCP session or SSE subscription. Existing audience/includePeers checks and capability TTL/revoke/channel-revoke/restart semantics remain authoritative. No runtime/native/lifecycle/media/provider/global configuration edits.

- [x] Baseline: run context service/process/tools tests. Write failing official Client + StreamableHTTPClientTransport loopback tests for initialization/discovery, read/message, own/peer/main/private/project boundaries, strict arguments, expired/revoked/restarted grants and forged session headers.
- [x] Create focused `src/context-mcp-http.mjs`; consume server-only `authorize()` and store, allow only initialize/ping/initialized/tools-list/tools-call, reuse `createContextMcp`, sanitize protocol errors, bound response/lifetime/concurrency, close on client abort/service shutdown. Revalidate capability after body, at tool execution, and before returning data; no bearer bytes passed to SDK metadata.
- [x] Add `/mcp` integration to `src/context-service.mjs`, sharing current grants and HTTP admission/limits while retaining `/v1/context`. The trusted controller constructs `{endpoint: service.endpoint + "/mcp", token}` using the existing private `grant` result; no new controller action or provider configuration. Test slow body revocation, HTTP controls, bounded errors/backend failures, concurrent request-ID isolation, pending close and transport abort.
- [x] Add failing build integration using official Client against a copied dist worker in a temporary directory with no node_modules ancestor. Bundle the worker and its SDK dependencies with esbuild (ESM CommonJS compatibility banner), retain the private IPC boundary, test revoke/restart and confirmed exit.
- [x] Green focused tests, full suite, check/build; review protected-file diff and independent media/native preservation. Commit only this MCP HTTP increment and report protocol/runtime limits honestly.

**Local commands:** `node --test test/context-{tools,service,process,mcp-http}.test.mjs test/bundle.test.mjs`, `npm test`, `npm run check`, `npm run build`.

**Non-goals:** no OAuth server, live provider registration, admin HTTP endpoint, SSE replay/event-store, ledger mutation tool, new permission, session takeover, or claim that the full prompt migration is complete.

## Verification evidence

- Before change: existing context service/process/tools 11/11 passed. New HTTP tests failed against the missing `/mcp` route; original copy-only worker packaging failed the new standalone worker test before bundling.
- After change: focused HTTP/service/process/tools/build 26/26; final protocol/service/tools 18/18; full repository 614/614 (zero skips), check and build pass on Node 25.2.1 / SDK 1.32.2.
- The dist test forks the packaged worker from a fresh temporary directory, with a minimal environment and no packaged node_modules, registers only fake temporary data through private IPC, then uses official SDK Client/StreamableHTTPClientTransport for initialization, discovery and reads; revoke and replacement-worker old-token rejection pass.
- Browser/Host/media type/unknown method and mutation rejection, scope/peer/private/project boundaries, slow-body and delayed-result revocation, response bytes, 32 in-flight requests, five-second deadline, abort and close are tested. No live provider, model, external API, permission, deployment or global configuration was used.
- Current interface is `service.endpoint + "/mcp"` and a separately minted capability in Authorization; no new admin control action or project-token fallback. SDK stateless JSON mode intentionally returns no session ID and rejects GET/DELETE, batches and unsupported RPC methods; no SSE/resumption support is claimed.
- Merge synchronization retains this branch's onboarding parent history; the final feature commit contains only this plan, the focused MCP adapter/service admission, worker bundling and tests. Runtime/native/lifecycle/media are unchanged by the feature.
