// The Feishu status-tag vocabulary and the pure tagging functions. Everything
// here is zero-I/O; the facts pinned first are the constants' exact bytes, so
// any wording drift fails loudly.
import test from "node:test";
import assert from "node:assert/strict";
import {
  STATUS_TAGS,
  STATUS_TAG_RULE,
  MANAGED_STATUS_TAG_NOTE,
  trailingStatusTag,
  withStatusTag,
} from "../src/status-tag.mjs";
import { ownerPrompt } from "../src/core.mjs";
import { forcedStatusTag } from "../src/runtime.mjs";

test("STATUS_TAGS is the frozen four-tag vocabulary in product order", () => {
  assert.deepEqual(STATUS_TAGS, ["【执行中】", "【IDLE】", "【等待决策】", "【阻塞】"]);
  assert.equal(Object.isFrozen(STATUS_TAGS), true);
});

test("STATUS_TAG_RULE is the ownerPrompt rule sentence verbatim", () => {
  assert.equal(
    STATUS_TAG_RULE,
    "End Feishu replies with a concise truthful status tag: 【执行中】 only while continuing work, 【IDLE】 when this turn stops without a scheduled work continuation, 【等待决策】 for a required user decision, or 【阻塞】 for a blocking condition. Unfinished project work is not evidence that the Agent is executing.",
  );
});

test("MANAGED_STATUS_TAG_NOTE is the one-sentence managed-route note", () => {
  assert.equal(
    MANAGED_STATUS_TAG_NOTE,
    "Your reply ends this turn; nothing continues after it, so never end a reply with 【执行中】.",
  );
});

test("ownerPrompt carries the rule line byte for byte through the constant", () => {
  const prompt = ownerPrompt(
    {
      id: "p",
      workspacePath: "/w",
      worktreeId: "wt",
      terminalHandle: "t",
      profile: "standard",
      policy: {},
    },
    [],
    "/tmp/connection.json",
  );
  const lines = prompt.split("\n");
  assert.ok(lines.includes(STATUS_TAG_RULE), "the rule must be one verbatim prompt line");
});

test("trailingStatusTag answers the tag only when trimmed text ends with one", () => {
  for (const tag of STATUS_TAGS)
    assert.equal(trailingStatusTag("已完成的说明" + tag), tag);
  assert.equal(trailingStatusTag("正文 【阻塞】\n"), "【阻塞】");
  assert.equal(trailingStatusTag("【核心负责人】开头不是状态标签"), null);
  assert.equal(trailingStatusTag("【媒体已收件】也不是"), null);
  assert.equal(trailingStatusTag("【阻塞】出现在中间，后面还有正文"), null);
  assert.equal(trailingStatusTag("没有任何标签"), null);
  assert.equal(trailingStatusTag(""), null);
  assert.equal(trailingStatusTag("   "), null);
  assert.equal(trailingStatusTag(null), null);
  assert.equal(trailingStatusTag(42), null);
  assert.equal(trailingStatusTag(undefined), null);
});

test("withStatusTag never invents a sentence: empty or non-string text passes through", () => {
  assert.equal(withStatusTag(""), "");
  assert.equal(withStatusTag("   \n"), "   \n");
  assert.equal(withStatusTag(undefined), undefined);
  assert.equal(withStatusTag(null), null);
  assert.equal(withStatusTag(7, { force: "blocked" }), 7);
});

test("withStatusTag with force keeps an already forced trailing tag", () => {
  assert.equal(
    withStatusTag("发不出去了【阻塞】", { force: "blocked" }),
    "发不出去了【阻塞】",
  );
});

test("withStatusTag with force replaces only the trailing tag and never the body", () => {
  assert.equal(
    withStatusTag("【阻塞】先修好登录。【IDLE】", { force: "blocked" }),
    "【阻塞】先修好登录。【阻塞】",
  );
  assert.equal(
    withStatusTag("先修好登录。【执行中】", { force: "blocked" }),
    "先修好登录。【阻塞】",
  );
});

test("withStatusTag with force appends when no trailing tag exists", () => {
  assert.equal(
    withStatusTag("原任务所在会话出现提供方错误。", { force: "blocked" }),
    "原任务所在会话出现提供方错误。\n\n【阻塞】",
  );
  // A tag in the middle is not a trailing tag.
  assert.equal(
    withStatusTag("【阻塞】中间的标签不算结尾。", { force: "blocked" }),
    "【阻塞】中间的标签不算结尾。\n\n【阻塞】",
  );
});

test("withStatusTag without force keeps truthful trailing tags", () => {
  assert.equal(withStatusTag("需要你选择 A 或 B【等待决策】"), "需要你选择 A 或 B【等待决策】");
  assert.equal(withStatusTag("卡在凭据上【阻塞】"), "卡在凭据上【阻塞】");
  assert.equal(withStatusTag("继续推进中【执行中】"), "继续推进中【执行中】");
});

test("withStatusTag rewrites a trailing 【执行中】 to 【IDLE】 only when the managed turn is complete", () => {
  assert.equal(
    withStatusTag("正在整理，稍后继续【执行中】", { managedTurnComplete: true }),
    "正在整理，稍后继续【IDLE】",
  );
  assert.equal(
    withStatusTag("正在整理，稍后继续【执行中】", {}),
    "正在整理，稍后继续【执行中】",
  );
  assert.equal(
    withStatusTag("正在整理，稍后继续【执行中】", { managedTurnComplete: false }),
    "正在整理，稍后继续【执行中】",
  );
  assert.equal(
    withStatusTag("需要你选择 A 或 B【等待决策】", { managedTurnComplete: true }),
    "需要你选择 A 或 B【等待决策】",
  );
  assert.equal(
    withStatusTag("卡在凭据上【阻塞】", { managedTurnComplete: true }),
    "卡在凭据上【阻塞】",
  );
});

test("withStatusTag appends the default 【IDLE】 when nothing is tagged", () => {
  assert.equal(withStatusTag("已经完成"), "已经完成\n\n【IDLE】");
  assert.equal(withStatusTag("已经完成", { managedTurnComplete: true }), "已经完成\n\n【IDLE】");
  assert.equal(
    withStatusTag("已经完成", { fallback: "【阻塞】" }),
    "已经完成\n\n【阻塞】",
  );
});

test("withStatusTag treats an unknown force like no force", () => {
  assert.equal(withStatusTag("已经完成", { force: "mystery" }), "已经完成\n\n【IDLE】");
});

test("withStatusTag treats prototype-key forces like no force", () => {
  assert.equal(withStatusTag("已经完成", { force: "constructor" }), "已经完成\n\n【IDLE】");
  assert.equal(withStatusTag("已经完成", { force: "__proto__" }), "已经完成\n\n【IDLE】");
  assert.equal(withStatusTag("已经完成", { force: "toString" }), "已经完成\n\n【IDLE】");
});

test("forcedStatusTag forces 【阻塞】 for exactly the three fault kinds and nothing else", () => {
  assert.equal(forcedStatusTag("native-alert"), "blocked");
  assert.equal(forcedStatusTag("report-fault-notice"), "blocked");
  assert.equal(forcedStatusTag("worker-fault-notice"), "blocked");
  assert.equal(forcedStatusTag("text"), null);
  assert.equal(forcedStatusTag("decision"), null);
  assert.equal(forcedStatusTag("image"), null);
  assert.equal(forcedStatusTag(undefined), null);
});
