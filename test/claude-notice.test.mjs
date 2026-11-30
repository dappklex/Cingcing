// The managed Claude route's own notices as pure facts: the fixed failure
// notice table over a settled turn's code/state, the deterministic notice
// dedupe key, and the start-notice timing default the production composition
// gets when it passes no option.
import test from "node:test";
import assert from "node:assert/strict";
import {
  CLAUDE_START_NOTICE_MAX_MS,
  claudeFailureNoticeText,
  claudeNoticeUuid,
  claudeStartNoticeMs,
  claudeStartNoticeText,
  startManagedClaudeRouting,
} from "../src/managed-claude-routing.mjs";

test("waiting_credentials has its fixed notice sentence", () => {
  assert.equal(
    claudeFailureNoticeText({ state: "blocked", code: "waiting_credentials" }),
    "【阻塞】这条消息没有执行：负责人凭据未就位。请联系协调线重新录入凭据后重发。",
  );
});

test("session_conflict has its fixed notice sentence, fenced or merely refused", () => {
  const expected =
    "【阻塞】这条消息没有执行：上一轮对话尚未结束。请稍后重新发送。";
  assert.equal(claudeFailureNoticeText({ state: "blocked", code: "session_conflict" }), expected);
  assert.equal(claudeFailureNoticeText({ code: "session_conflict" }), expected);
});

test("an interrupted turn reports the unknown outcome", () => {
  assert.equal(
    claudeFailureNoticeText({ state: "interrupted", code: "provider_unavailable" }),
    "【阻塞】处理被中断，结果未知。请核对后决定是否重发。",
  );
});

test("a result-unknown turn reports the possible partial execution", () => {
  const expected =
    "【阻塞】处理结果未知（可能已执行一部分）。请先核对再决定是否重发。";
  for (const code of [
    "provider_unavailable",
    "controller_callback_failed",
    "store_unavailable",
    "accepted_deadline",
  ])
    assert.equal(claudeFailureNoticeText({ state: "uncertain", code }), expected);
  assert.equal(claudeFailureNoticeText({ state: "submitting", code: "accepted_deadline" }), expected);
  assert.equal(claudeFailureNoticeText({ state: "accepted" }), expected);
});

test("a failed turn reports the failure", () => {
  assert.equal(
    claudeFailureNoticeText({ state: "failed", code: "provider_result_error" }),
    "【阻塞】处理失败。请稍后重发；持续失败请联系协调线。",
  );
});

test("any other settled fact gets the generic sentence naming state and code only", () => {
  assert.equal(
    claudeFailureNoticeText({ state: "prepared", code: "provider_unavailable" }),
    "【阻塞】这条消息没有执行（状态：prepared，代码：provider_unavailable）。",
  );
  assert.equal(
    claudeFailureNoticeText({ state: "admitted" }),
    "【阻塞】这条消息没有执行（状态：admitted，代码：unknown）。",
  );
  assert.equal(
    claudeFailureNoticeText({ state: "blocked", code: "policy_unavailable" }),
    "【阻塞】这条消息没有执行（状态：blocked，代码：policy_unavailable）。",
  );
  assert.equal(
    claudeFailureNoticeText({ state: "blocked", code: "provider_unavailable" }),
    "【阻塞】这条消息没有执行（状态：blocked，代码：provider_unavailable）。",
  );
  assert.equal(
    claudeFailureNoticeText({ state: "blocked", code: "target_denied" }),
    "【阻塞】这条消息没有执行（状态：blocked，代码：target_denied）。",
  );
  assert.equal(
    claudeFailureNoticeText({ state: "outcome_unknown", code: "accepted_deadline" }),
    "【阻塞】这条消息没有执行（状态：outcome_unknown，代码：accepted_deadline）。",
  );
  assert.equal(
    claudeFailureNoticeText(undefined),
    "【阻塞】这条消息没有执行（状态：unknown，代码：unknown）。",
  );
});

test("no notice sentence ever carries a path, an id or a stack frame", () => {
  const settled = {
    state: "uncertain",
    code: "accepted_deadline",
    turnId: "turn_123",
    dispatchId: "dsp_456",
    providerTurnId: "pt_789",
  };
  const text = claudeFailureNoticeText(settled);
  for (const secret of ["turn_123", "dsp_456", "pt_789", "/", "\n", "at "])
    assert.equal(text.includes(secret), false, JSON.stringify(secret));
});

test("notice uuids are stable per source and 32 hex characters", () => {
  const first = claudeNoticeUuid("claude-failure-notice", "p", "om_dm1");
  const second = claudeNoticeUuid("claude-failure-notice", "p", "om_dm1");
  assert.equal(first, second);
  assert.equal(/^[0-9a-f]{32}$/.test(first), true);
  assert.equal(
    claudeNoticeUuid("claude-failure-notice", "p", "om_dm2"),
    claudeNoticeUuid("claude-failure-notice", "p", "om_dm2"),
  );
  assert.notEqual(first, claudeNoticeUuid("claude-failure-notice", "q", "om_dm1"));
  assert.notEqual(
    first,
    claudeNoticeUuid("claude-start-notice", "p", "om_dm1"),
  );
});

test("the start notice carries its fixed sentence and the production default is 15000 ms", () => {
  assert.equal(claudeStartNoticeMs, 15000);
  assert.equal(claudeStartNoticeText, "【执行中】已收到，正在处理。");
  assert.equal(CLAUDE_START_NOTICE_MAX_MS, 900000);
});

test("the start-notice threshold is validated before anything else is touched", async () => {
  for (const bad of [99, 900001, 1.5, "15000", NaN])
    await assert.rejects(
      startManagedClaudeRouting({ startNoticeMs: bad }),
      (error) => error.message === "Invalid Claude routing options",
    );
  for (const good of [100, claudeStartNoticeMs, CLAUDE_START_NOTICE_MAX_MS])
    await assert.rejects(
      startManagedClaudeRouting({ startNoticeMs: good }),
      (error) => error.message !== "Invalid Claude routing options",
    );
});
