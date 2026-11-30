# Reliable project conversations and native questions

User requested fixes for missing native Codex questions, missing reader-project replies/cards, and absent first greetings. Existing independent project identity and owner-routing design remains authoritative. This is implementation of the reported defects, with no extra product approval gate.

## Acceptance

1. Native Codex request_user_input_async appears as a Feishu card from its own project bot, supports choices/free text, and replies to the exact original terminal after source revalidation. Desktop answers/supersession close stale cards; repeated callbacks do not resubmit.
2. User-requested replies and decision cards bypass proactive quiet/budget throttling. Ordinary progress still obeys policy. Completed native final responses to known Feishu-origin deliveries are mirrored, without replaying unrelated desktop turns or duplicating explicit CLI replies.
3. Each new bot immediately sends an idempotent introductory hello; its owner is asked to summarize current state and next steps. No human open-chat action is needed. Restore/reconnect does not repeat greeting.
4. Existing queued reader decision and missed response are repaired without resending cancelled cards. All routing stays project-scoped.

## Work split

- Native adapter: src/native.mjs + test/native.test.mjs. Version-sensitive local Orca runtime reader isolated behind injected call function; no focus-based lookups. Strict bound-terminal/workspace/harness/incarnation/provider identity. Read-only session.tabs.list + nativeChat.readSession. Normalize pending async calls and completed reply candidates. No UI mutations or private question-answer RPC; answers use existing bound terminal send.
- Runtime delivery: src/core.mjs, src/runtime.mjs, src/feishu.mjs and respective tests. Notification classification, once-only introductions, reply correlations, native question lifecycle/card callbacks/forms, completed-response reconciliation. No build/reload/live sends in worker implementation.
- Controller integration: src/main.mjs polling wiring, UI native-status display, docs, review/deployment and live repair/verification.

## Adapter contract

`NativeSessionAdapter.read(project)` returns `{identity, complete, pending, completions}` or throws sanitized unavailable error. `identity` is a stable string combining exact terminal handle, PTY incarnation and provider session scope. `pending` is current Codex async tool calls: `{id, questions:[{title, options:string[]}], callId, sourceRowId}`. IDs include identity/scope/source occurrence, never title alone. `completions` contains completed assistant text candidates `{id,text,userText,timestamp}` correlated to preceding delivered user text. It must not include in-progress/intermediate assistant content. `complete:false` cannot establish absence/supersession. Missing provider identity, wrong workspace/terminal/harness or unsupported history fail closed.

Runtime receives optional `native` adapter. Polling uses `runtime.syncNative()` independently of scheduled progress checks; source reads occur outside the runtime mutation queue, snapshots are revalidated before apply. Answer submission rereads/revalidates identity and pending call before writing the original terminal. Source read errors update separate native status, not bot connection health.

## Delivery classification

Preserve normal/urgent and add explicit purpose/reply correlation rather than labeling replies urgent. A `send` may carry `replyTo` referencing a delivered message/decision/bootstrap delivery belonging to this project; infer same chat from that delivery and reject conflicting targets. Context injects the delivery ID and tells the owner to send substantive replies through its own bot, not merely write a desktop final. Decisions are interactive and immediate. Introductions are immediate and idempotent. These bypass quiet/budget but inactive/paused/archived projects never send; snooze continues to suppress proactive work. Ordinary progress remains throttled.

Only known user-requested delivery types qualify for automatic final mirroring. Match canonical source user text to the stored delivered prompt, not a title or UI focus. Explicit substantive CLI send tied to that delivery suppresses automatic duplicate final mirroring; a decision card alone does not suppress the textual result. Persist native occurrence/completion IDs for restarts. Transport uncertainty never triggers blind resend.

## Verification

- [x] TDD for route identity, replay, source change, incomplete history, multi-question/free-text cards, stale desktop answers and unexpected native data.
- [x] TDD for replies/decisions/introduction during quiet time; proactive budget preserved; no cancelled-card delivery; no greeting on pause/archive or repeated recovery.
- [x] Full tests, syntax/manifest and UI checks; independent review before live build.
- [x] Deploy existing approved plugin; repair reader pending response/card using its own connection; verify remote message IDs.
- [x] Native-question live sample from bound Cingcing session with user choice callback; no unrelated project transcripts forwarded.
- [x] Verify each eligible project greeting sent once, document exact limitations.
