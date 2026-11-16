# Codex 0.167.0 authentication contract: bounded A0 evidence

Date: 2026-11-15. Scope: **schema characterization only**, not authentication implementation or production qualification. Companion [design](../specs/2026-11-15-managed-pilot-auth-route-design.md) and [plan](../plans/2026-11-15-managed-pilot-auth-route.md). No A1 or later source was implemented.

## Result and next exact dependency

The installed, hash-pinned native executable successfully ran only `app-server generate-json-schema --out <private-schema-dir>`. Its complete schema digests match the earlier selected-contract provenance. The new [fixture](../../../test/fixtures/codex-0.167.0-auth-contract.json) freezes actual request discriminators, response/event shapes, configuration evidence and their reachable local references. The [19 offline tests](../../../test/codex-provider-auth-contract.test.mjs) passed on their first characterization run; no artificial upstream failure was introduced.

**Wire shape is qualified; a public auth route with an eligible credential sink is not.** In particular, `chatgptAuthTokens` explicitly says “FOR OPENAI INTERNAL USE ONLY - DO NOT USE.” Its in-memory description does not make it a supported public exchange. Requirements enumerate `ephemeral`, but do not prove how to select that backend, what it writes, or its refresh/logout lifetime. A3 must retain `auth_contract_unqualified` / `credential_storage_unqualified` until a separately assigned pinned-primary-source investigation proves an eligible route and its actual configuration/storage behavior. No user login is needed to resolve this source gap.

The smallest next source investigation is the official source/build identity corresponding to this exact installed 0.167.0 artifact: trace effective `cli_auth_credentials_store` loading/requirements enforcement, the `ephemeral`/secure-store backend and all login/refresh/logout writes and namespace/lifetime boundaries for a public managed ChatGPT or separately approved API-key route. No source commit for those internals is established by these generated schemas. Do not substitute token strings or a guessed Git tag/setting for that missing proof. No auth method, account, model, spending route or ready capability is selected here.

## Original inputs verified before execution

Installation root: `/opt/homebrew/lib/node_modules/@openai/codex`. Version statements below come from package metadata, not a new `--version` call: wrapper `0.167.0`, platform package `0.167.0-darwin-arm64`. All five originally recorded identities matched before execution; the native hash was checked again immediately before spawn.

| Relative installed input | Bytes | SHA-256 |
| --- | ---: | --- |
| `bin/codex.js` | 9154 | `e14fc83739c13c1074b12bd1acce4010c893c7f6fbfc1593b4a31d74cabb57af` |
| `package.json` | 1082 | `a673c6cd2211c83378ebd3d24f08285a94322fd6b588255396c0f675ef74b1b5` |
| `README.md` | 3334 | `ba4e1f69ff48386e72a9c5e1edaf76aad64a475c2d51af79ccba6d1128261ba7` |
| `node_modules/@openai/codex-darwin-arm64/package.json` | 517 | `ae7c0ae7cd386c4d9e62b5700c91eb37cd0c4023ef20b1483d9f9e313f24c9fd` |
| `node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex` | 270815376 | `030316ecfbb41f4e7946e584b0063ef333b7a36cd312ba349f2f6869e39b62cc` |

The native executable was invoked directly, bypassing the JS wrapper and shell. This assumes the trusted installation/filesystem remained unchanged between verification and execution; it is not a same-user executable replacement defense. No actual user configuration, account, credential, customer state, environment profile or existing CODEX_HOME was read.

## Generator controller and physical completion

- Fresh temporary root and separate HOME, CODEX_HOME, working and schema directories, private mode 0700. Child environment contained **only** fresh `HOME` and `CODEX_HOME`; no inherited PATH, tokens or account settings. Parent Node was v25.2.1.
- Exact arguments: `app-server`, `generate-json-schema`, `--out`, the private schema directory. `shell:false`, stdin ignored, separate piped stdout/stderr. No app-server serving mode, version, account/login/config request, model, SDK or provider call was executed.
- Controller kill deadline 9,000ms; outer 10,000ms deadline would retain unknown resources rather than claim cleanup. Combined output cap 16,384 bytes. A no-follow private-tree monitor bounded observed regular-file bytes to 33,554,432, files 4096, directories 1024 and depth 16. Final schema traversal required regular singly-linked files. This polling monitor is not a filesystem sandbox or proof against a malicious executable's transient writes; actual completed generated output was below every cap.
- The native bootstrap may create only exact auxiliary `applypatch`/`apply_patch` symlinks under `CODEX_HOME/tmp/arg0-macos/codex-arg0…`, targeting the same pinned binary. They are never followed, are forbidden in schema output, and disappeared before the successful final inventory. This startup exception grants no credential-storage permission.
- Successful second attempt: exit code 0, no signal at 58.628417ms; child close at 58.6455ms; **both output pipes closed** and ended before final inventory and cleanup. stdout 0 bytes, stderr 0 bytes; each SHA-256 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.
- Generated **322 JSON regular files, 3,751,081 bytes**, also the peak observed/final private regular-file bytes before adding controller evidence. No residual auxiliary files/links in that inventory. The manifest digest is SHA-256 over UTF-8 `JSON.stringify` of the ordered `{path,bytes,sha256}` array, preserved in the fixture: `64aa291dbdecadce87a7e48cdd1cae93802e930dca4916acc11844afab66851c`.

First-attempt controller failure is disclosed separately: an overstrict monitor rejected the two native bootstrap symlinks before schemas were generated and killed the child. That controller awaited the child's close event (which follows exit and stdio closure), then its final inventory threw before persisting the numeric exit/pipe receipt. Thus no exact first-attempt exit code or timing is claimed. Own-directory, no-follow postmortem found those two links pointing at the exact pinned native binary and a zero-byte lock, with an empty schema directory. The retry allowed only that precise outside-schema exception. This was a controller failure, not an auth failure or schema-test failure.

Both temporary roots were removed only after the controller had observed actual child close; no pending process/pipe was inferred stopped from a timeout. Successful schemas were verified/frozen before removal. No generator is executed by the committed tests. This run did not instrument OS network syscalls; the only authorized CLI command and all agent actions were offline schema extraction, with no account/HTTP/model request.

## Full outputs and lossless selection

| Complete generated schema | Bytes | SHA-256 |
| --- | ---: | --- |
| `codex_app_server_protocol.schemas.json` | 753162 | `021462a9bacd117f4cd40c256a4888619d059cec6a65b795198d521ba660e554` |
| `codex_app_server_protocol.v2.schemas.json` | 648832 | `f2576ca5d46be4cfb159906264fbc173efcfcc917ea8fdc38323770e7b657b5a` |

All 322 file paths/sizes/digests are frozen, not all full generated schemas. Selected union entries retain their original root properties/description/constraints and only the explicitly selected original `oneOf` branches. Other entries retain their original root. Only unreachable local definitions are pruned; references, required fields, descriptions, enums and additional-property behavior are unchanged. Each entry owns its own transitive definitions, avoiding cross-file name collisions. There are 16 entries and 85 entry-local definitions (some repeated across entries). Before cleanup an independent source comparison checked every manifest hash, every selected root/branch and every retained definition against the original generated bytes. The tests also traverse every reference and reject missing or extraneous definitions.

The selections are **not a full Codex protocol whitelist**. Excluding another generated RPC here does not establish upstream rejection of it. Original typed RPC schemas themselves do not require a `jsonrpc` property; later transport validation remains a separate responsibility. Ajv 8.17.1 validates draft 07 with no coercion/default insertion/property stripping. Format checking is disabled: `int64` numeric range, URL origin/validity, freshness, correlation and authority are not proved by this suite. Upstream commonly allows unknown properties, which this freeze deliberately does not tighten.

| Frozen entry | Generated source | Original pointer(s) | Source SHA-256 |
| --- | --- | --- | --- |
| `clientRequests` | `ClientRequest.json` | `#/oneOf/0`, `#/oneOf/68`, `#/oneOf/69`, `#/oneOf/70`, `#/oneOf/82`, `#/oneOf/83`, `#/oneOf/84`, `#/oneOf/96`, `#/oneOf/103`, `#/oneOf/104` | `94074a415950787a25e09ae3b4d9de312cc264eb0f021633dfca921d300cd42a` |
| `serverRequests` | `ServerRequest.json` | `#/oneOf/6` | `58df585160941977d6e7a0ce458750b0c0d37987ce326fc4c880bf1dfbd3802f` |
| `serverNotifications` | `ServerNotification.json` | `#/oneOf/48`, `#/oneOf/49`, `#/oneOf/62`, `#/oneOf/63`, `#/oneOf/85` | `6371619bc83dd2c7a3ff348704d514c5be9f0d8e992275a1fa592cf51bfd2c1f` |
| `response:initialize` | `v1/InitializeResponse.json` | `#` | `62ad689c2cb6379913c1d72749cfd8de5089d35760214123518eb92eef11acc9` |
| `response:account/login/start` | `v2/LoginAccountResponse.json` | `#` | `72e6d77f49bc5809c3af50f183e2a0862dd8f7836816d4796ff69bb13eae0e89` |
| `response:account/login/cancel` | `v2/CancelLoginAccountResponse.json` | `#` | `06bc17624df01600fdc399d3c0f222f875c010d2d952c1d1191cb84de9b59014` |
| `response:account/logout` | `v2/LogoutAccountResponse.json` | `#` | `ac14ddfca2ec6092b0039be8720262d5a9930484d23e62544d2ef0b7e1db7926` |
| `response:account/read` | `v2/GetAccountResponse.json` | `#` | `1d44d4274ea35e1f866c4b0e3db64678fab108914c276353bdc3b1b0de286459` |
| `response:account/gatewayOAuth/read` | `v2/GatewayOAuthReadResponse.json` | `#` | `db30683d7b042570533120f0effb2396ada3ac9cf5cf02d72e911a30e28534ae` |
| `response:account/gatewayOAuth/login` | `v2/GatewayOAuthLoginResponse.json` | `#` | `03a413b9fe9359aeba086dad3a1780fdefaa018b3fc03372f99a37a73b969e1e` |
| `response:account/gatewayOAuth/cancel` | `v2/GatewayOAuthCancelResponse.json` | `#` | `4a9e0055de416774443ec00e3ecfe49a585fedc48da38dc14cb474f2019eb5fd` |
| `response:config/read` | `v2/ConfigReadResponse.json` | `#` | `69a32e3d84e16045802dff8abf01770d759ebc758965c3258a30ea4a93159fce` |
| `response:configRequirements/read` | `v2/ConfigRequirementsReadResponse.json` | `#` | `581d6eca7bb0110e234445279dd1ccc6b12721b43a87cff3db469ccec04f74e9` |
| `response:account/chatgptAuthTokens/refresh` | `ChatgptAuthTokensRefreshResponse.json` | `#` | `06d6b30436fc962d80b5d7920f8f323de12a052214d9148c5f0dfbaedd5eec6c` |
| `rpcError` | `JSONRPCError.json` | `#` | `d7ea353d4875ae204625da5a00a1ecb5afc69101d5778b9acc253a49f8932992` |
| `rpcResponse` | `JSONRPCResponse.json` | `#` | `4796738c04c74288213a08fb8d820c7b4df19e0977cdcd35b65ffcb43cfc93ab` |

Pointers are into the immutable hash-identified generated file. The fixture also retains source bytes, required fields and full descriptions; the following interpretation never substitutes for them.

## Actual supported wire facts and explicit nonclaims

| Surface | Exact observed constraint | What it cannot prove |
| --- | --- | --- |
| Client `account/login/start` | Six parameter discriminators: `apiKey`, `chatgpt`, `chatgptDeviceCode`, `chatgptAuthTokens`, `amazonBedrock`, `amazonBedrockAccessKeys`. API-key requires `apiKey`; public ChatGPT/device variants require only their type. | Valid JSON/empty string is not a usable credential. Bedrock branches are described experimental. Internal-only external ChatGPT tokens are ineligible as a public integration despite a wire schema. |
| Login response | Five variants. ChatGPT requires `loginId`+`authUrl`; device requires `loginId`+`verificationUrl`+`userCode`. | String URL is not a safe host UI action, account association, upstream access or storage proof. Access-key Bedrock parameters share the Bedrock result discriminator. |
| `account/read` | Required params object, optional `refreshToken:boolean`; result requires only `requiresOpenaiAuth:boolean`. `account` can be absent/null. `apiKey` account has only type; ChatGPT requires type/email(nullable)/planType, optional workspaceName. | No required stable account/workspace ID. `unknown` is a legal plan. No implication of current upstream verification, billing or the approved account. An unrelated unreachable WorkspaceRouting definition was not borrowed to invent an ID. |
| `account/login/completed` | Only `success:boolean` required; loginId/error may be absent/null. | `{success:true}` or success with error text is legal wire, not a correlated state-machine transition or readiness. Never publish raw error prose. |
| `account/updated` | No required fields; authMode spelling is `apikey`, unlike login's `apiKey`. | Notification presence/empty body is not an auth receipt. Descriptions say managed ChatGPT persists/refreshes tokens; internal external-token mode is memory-only but expressly unsupported for public use. |
| Cancel/logout | `account/login/cancel` requires loginId; response status exactly `canceled`/`notFound`. Logout params optional/null, response empty object legal. | No physical stop, isolated credential erasure, upstream logout scope or secure-store cleanup evidence. Do not execute shared-account logout based on shape. |
| External-token refresh | **Server request**, `account/chatgptAuthTokens/refresh`, reason exactly `unauthorized`; response requires accessToken/chatgptAccountId. | Not a client renewal command, not a public external-token source, and not authority to export host/TUI tokens or auto-refresh the pilot. |
| Gateway OAuth | Client read/login/cancel; read requires providerId/providerName/required. Status optional/null or notReady/started/succeeded/failed. Changed event requires providerId/status, optional connection-specific authUrl. | `required:true` with missing status is legal and is not ready. Gateway-provider policy does not establish OpenAI account auth. `explicitGatewayOauth` initialize capability is gateway-specific. |
| Provider auth recovery | Started/completed events require provider/threadId/turnId/message strings. | Arbitrary message text and event type do not prove successful target account auth or permit public diagnostics. |
| Requirements | `configRequirements/read` result/requirements can be absent/null. `cliAuthCredentialsStore` enum is file/keyring/auto/ephemeral. allowedLoginMethods may be absent/null/empty or contain api/chatgpt; empty means no permitted method per description. | An enum is not implementation of backend selection, namespace, no-disk writes, persistence/refresh/close or permission to change user config. |
| Config | `config/read` result requires config+origins. Config explicitly allows additional properties; `cli_auth_credentials_store` has no explicit typed property. Forced login/workspace constraints are represented. | A made-up snake-case key/value still validates; this does not prove CLI TOML/config support or effective sink. Do not infer a setting from binary strings. |
| Generic RPC/init | Response result is unconstrained; generic error carries code/message/data. Initialize requires clientInfo; response includes codexHome/platform/userAgent. | No account auth capability, native completion/ownership or safe public error receipt. Unchecked extra result content is not permission. |

## A1 contract correction delivered before A0

Commit `1d6b946` corrects only the two companion documents. A1's unmounted trusted constructor privately copies `approvedRecords`; it proves local association/current **original** AuthorityTracker authority only. No Core Store approval persistence, operator entry or public DTO minting is assigned. `decisionRef` is metadata, even if later persisted; actual operator provenance remains `approval_source_unqualified` until future real assembly.

Mandatory status is approved/disabled/revoked. Permitted transitions: approved→approved with identical immutable record, approved→disabled/revoked, disabled→disabled/revoked, revoked→revoked. Reapproval by the same ID, revision, copied JSON or new capture cannot revive disabled/revoked identity. No A1 implementation was created.

## Verification, limits and decisions

Executed only:

```sh
node --test --test-concurrency=1 test/codex-provider-auth-contract.test.mjs
node --check test/codex-provider-auth-contract.test.mjs
git diff --check
```

Result: **19 tests, 19 pass, 0 fail**, serial, about 200ms. Tests cover manifests/references, actual method/discriminator/required-field boundaries, malformed responses and IDs, unknown selected method, permissive unknown fields, response direction, correlation gaps, internal-only/experimental annotations and config/storage distinctions. There was no failing schema characterization run; the first generator-controller failure is recorded above. No broader suite/build/provider/server/model/login was run. Exact fixture SHA-256: `ddd9415174664c7ea4eba461645a90e7b27fb4f7b0aad1f1ef7e53ff8f3df7ca`.

The successful generator is evidence for this pinned installation and command, not arbitrary versions, all CLI configurations, auth storage semantics, live access, Main credential producer, A2 retirement, A1 actual operator provenance, model selection or outbound sending. Existing fixture-only production gates stay closed. No owner/account/model/cost choice is needed for this completed A0 task. Before a real pilot root must check already-recorded authorization for the exact new audience/actor/target/workspace, account route, model and actual cost; ask only for concrete missing choices. In particular, switching ChatGPT subscription use to API billing is not inferred. Do not request a blind login or secrets in chat to work around a missing storage/source contract.
