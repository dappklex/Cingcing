# Feishu boundary implementation

Implemented against the installed `@larksuiteoapi/node-sdk` 1.76.0, inspecting its actual generated `types/index.d.ts` and `es/index.js`. No live account, authorization changes or messages were used.

## Interfaces and delivery behavior

`FeishuConnection` accepts `{appId, appSecret, onMessage, onCard, onComment, onError, sdk?}`. The optional SDK injection is solely for boundary tests. It uses `Client`, `EventDispatcher`, and `WSClient` directly. `connect()` first resolves the bot's actual open ID with `GET /open-apis/bot/v3/info`, then waits for SDK `onReady`; connect and API waits are bounded to 20 seconds. SDK reconnection remains enabled. SDK logging is suppressed because raw transport errors may contain credential material. `close()` force-closes the socket and SDK timers.

Only human `text` IM events are accepted. Group `mentionedBot` compares the mention's open ID to the resolved bot identity; mentioning any other member does not qualify. Normalized message source is `feishu`. Canonical dispatcher events flatten the event header, so `event_id` is read directly. Inbound cards and comments normalize the plan's specified fields. Malformed events and callback failures emit a generic sanitized `onError`. All callbacks run asynchronously; card acknowledgment is an immediate `{}` and cannot await agent execution. Runtime must enforce owner/group checks, deduplication and decision version/expiry.

`sendText`/`sendCard` use `im.message.create`, JSON-encoded `content`, explicit receive ID type, and optional stable `uuid`. Return `{messageId}`. `updateCard` uses `im.message.patch`. `readComment` uses `drive.fileComment.batchQuery` with `comment_ids:[commentId]`; it supports whole-document AND inline/selected-text comments, preserves `quote`/`is_whole` and returns the matching comment with structured reply text elements. When `has_more`, it calls `drive.fileCommentReply.list` with the comment continuation token, `page_size:100` and `user_id_type:open_id`. The result includes `truncated` and `truncationReason`; calls stop at 10 reply pages, 1,000 replies, missing tokens or repeated tokens. `replyComment` uses `drive.fileCommentReply.create` with `content.elements` containing a `text_run`; it returns response `data`.

Nonzero API responses and transport errors throw generic errors, without response messages, request configs or causes. Missing send receipts throw `MISSING_RECEIPT`. Timeouts do not cancel already submitted HTTP requests: delivery is uncertain, so callers must persist uncertainty and must not blindly resubmit. Stable UUID is supported for downstream platform deduplication; no automatic retries are introduced here.

`registerProjectBot({name,onUrl,signal,sdk?})` calls official SDK `registerApp` with `createOnly:true`, app name preset, source `cingcing`, proposed scopes/events/callbacks, and abort signal. `onUrl` receives the confirmation URL. It maps `{client_id,client_secret,user_info}` to `{appId,appSecret,ownerId,brand}`. Secrets must immediately go into Orca secrets, never application history. An SDK without registration support throws `CAPABILITY_UNAVAILABLE`. Registration has the SDK's device-code expiry and abort handling; it is not subject to the ordinary 20-second HTTP wrapper.

## Console configuration and scope names

Enable bot capability, publish the application and configure BOTH event and card callback modes as persistent connection. Subscribe to `im.message.receive_v1`, `drive.notice.comment_add_v1`, and callback `card.action.trigger`.

The registration proposal requests these exact tenant scope identifiers:

- `im:message:send_as_bot` — send/update bot messages and cards.
- `im:message.p2p_msg:readonly` — receive private messages.
- `im:message.group_at_msg:readonly` — receive group messages mentioning the bot.
- `docs:document.comment:read` — read document comments.
- `docs:document.comment:create` — create comment replies.

Console approval, tenant policy and document collaborator access remain required. No user OAuth credentials are requested. The installed SDK warns `addons` may require platform rollout; unknown scope names may be silently ignored by the registration page. Therefore the generated proposal is not proof of granted scopes: inspect the resulting application's actual permission and event settings before use. The generated get-comment API supports only full-document comments, so this implementation deliberately uses batch-query, whose installed SDK documentation explicitly supports local/inline comments. Thread fetching has explicit bounded truncation metadata. Document events do not themselves confer access to the document.

Registration can report `brand:'lark'`, but this adapter currently uses default Feishu domain. International Lark registration must be treated as unsupported by runtime until explicit domain configuration is implemented. Identity is project-app-specific; do not compare owner IDs across different apps.

## Verification and external limitations

`node --test test/feishu.test.mjs`: eight passing boundary tests cover canonical outbound payloads, missing receipt/API/transport errors, normalization, genuine bot mention checks, immediate card acknowledgment, comment routing, registration result mapping and asynchronous WS readiness failure. SDK boundary fakes never make network calls. Initial test run failed because the adapter did not exist; the readiness test separately failed before readiness handling was implemented.

Not externally verified: tenant administrator approval, personal-agent registration availability, actual scope grants, application quotas, SDK reconnection against a real tenant, document access, live comment event coverage and card rendering. The adapter does not support rich/post/image message extraction.

Official API references: [send messages](https://open.feishu.cn/document/server-docs/im-v1/message/create), [update message card](https://open.feishu.cn/document/server-docs/im-v1/message/patch), [batch query comments](https://open.feishu.cn/document/server-docs/docs/drive-v1/file-comment/batch_query), [reply comment](https://open.feishu.cn/document/server-docs/docs/drive-v1/file-comment-reply/create). Local SDK types and source are the contract evidence; API scope approval still needs console validation.

All event normalizers reject absent actor open IDs before invoking callbacks (regression-tested for IM, cards and comments). Inline-comment batch-query and paginated-thread contract tests failed against the old whole-comment-only implementation before the change.
