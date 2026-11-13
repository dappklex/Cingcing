# ERROR-RECOVERY-01: evidence-backed alerts, first slice

Base: historical-final fix `42ba464`, which remains separately reviewable.
Use the existing bound provider snapshot and bounded log readers; no connection,
card, session-command or group-routing changes.

Research: installed Orca 1.4.255 normalizes `mainAgent.state=done` and known
`outcome` values. `failure` is a fault; `cancellation`/`superseded` are intentional;
`interruption` is an unsolicited end; `unconfirmed` is not proven failure.
Its prompt field is only a 200-character preview, so it cannot identify a delivery.
This was checked against the installed status normalizer, main-agent verdict
selector and Codex failed-turn hook replay. Provider schemas were checked against
the installed Pi sources and the [Codex 0.167.0 protocol](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/protocol/src/protocol.rs).

Supported failure evidence:

- Codex 0.167.0 root CLI rollout: a matching started turn, cwd/context, unique
  user-message occurrence and explicit `task_complete`/`turn_complete` containing
  a structured ErrorEvent. A standalone `error` event can be transient and is
  insufficient. Reuse the previous commit's version/ancestry/read consistency gates.
  Recognize only known terminal-fault error-info arms (or absent error info);
  nonfatal rollback/steering refusals and unknown future arms do not trigger alerts.
- Pi 0.82.1 session v3: final assistant message on the active ancestor chain has
  `stopReason: error`, and the same bound session has a stable stopped state.
  Live retries, intentional cancellation, contradictory success and historic or
  abandoned branch errors are insufficient.
- Other providers/status-only faults have no verified exact input/turn mapping in
  this slice. Missing output and error-looking prose are never failure evidence.

Runtime boundaries:

- Require an accepted Feishu delivery, exact project/target/input, unique input
  occurrence and acceptance-window timestamps, plus an original provider anchor
  matching the failure snapshot. Unanchored first deliveries are not eligible.
- Suppress alerts when a substantive reply is queued/sent/uncertain, the task was
  reset, or the original target/session is no longer current. Recheck queued alerts.
  This is an unanswered-delivery slice, not a complete business-task lifecycle:
  prior substantive progress replies also suppress these alerts.
- Persist an occurrence claim and alert atomically before transport. Repeated
  polling, updated status timestamps and restart cannot resend the same alert;
  coalesce repeated provider faults for one delivery. Uncertain sends are not retried.
- Read failures may produce a separately deduplicated “monitoring unavailable”
  notice for an anchored unanswered delivery. This does not claim Agent failure.
- Fixed safe categories only; no provider error message, response body, stack,
  credential, URL or transcript text enters the alert or persisted failure detail.
- Notices end in `【阻塞】`. They leave the original accepted delivery intact, do
  not count as a substantive answer, and cannot suppress its later final reply.
- Recovery is manual inspection/continuation in the original Orca session. No
  verified terminal recovery API proves safe same-turn continuation here; do not
  resend the original prompt, invoke a model, restart an Agent or imply recovery.

Validation:

- Two provider evidence regressions and three runtime alert/loss/uncertainty
  regressions were red before implementation, then green. A further red/green
  regression excludes nonfatal Codex errors from terminal-failure alerts.
- Real adapter plus Runtime tests use only temporary logs, fake status calls and
  fake transport; they exercise Codex structured stream-disconnection errors and
  Pi explicit stopped errors without submitting another Agent prompt.
- Regressions cover original chat/target/provider, desktop/foreign/ambiguous input,
  pending/answered/reset/owner-change boundaries, stale reads, cancelled queued
  alerts, changed provider incarnation, repeat polling, fresh Runtime/Store restart,
  coalescing and uncertain sends, and later successful final replies.
- `npm test`: 316 passed, 0 failed, 0 skipped. `npm run check`, `npm run build`,
  scoped Prettier checks and `git diff --check` passed.

Live provider emission and Feishu delivery remain unverified. In particular,
decoding-error prose without the supported structured terminal evidence cannot
trigger a failure claim. Monitoring notices prove only that this read failed;
they do not prove provider death, permanent disconnection or successful recovery.
Claude/other provider failure correlation and safe automatic continuation need
separate work. No deployment, live notification, Agent restart, plugin reload or
network model invocation was performed.

## Integration review corrections

A structured terminal failure excludes a fallback final for the same input
occurrence even if the host latest lifecycle reports another turn ID. These
fallback rows have no separately verified turn identity; the latest lifecycle ID
alone cannot prove they belong to a new turn. A later occurrence remains eligible.
Temporary adapter-plus-Runtime regressions reproduced the false final before the
correction and verified the safe alert and later successful reply afterward.
Missing chat type requires explicit private-chat evidence or same-project,
same-chat decision evidence with the conservative legacy group interpretation;
unknown scope cannot send a new alert. Queued alerts still recheck authorization.

A later same-input compatibility fallback is withheld whenever a proven failed
input conflicts with it. Latest lifecycle IDs and physical-record timestamps do
not positively bind fallback rows to another successful turn: late records can
arrive after the terminal failure without starting a new turn. Strict historical
successes remain additive, including a later successful turn with identical input.
The tradeoff is withholding legitimate same-input results that have only weak
host evidence. The managed adapter's verified turn IDs are the intended primary
completion protocol; this compatibility path must not invent that provenance.

Matched provider failure is retained on its original accepted delivery with the
provider anchor before processing completion candidates. This evidence survives
transport uncertainty, notice cancellation, unavailable raw history and process
restart. A later weak Codex fallback cannot erase it; strict provider-proven
historical success can still be delivered. Failure and completion observed in one
snapshot use the same ordering, so success-shaped weak evidence never prevents
recording an already correlated terminal failure.
