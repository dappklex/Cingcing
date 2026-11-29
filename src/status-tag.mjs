// The Feishu status-tag vocabulary shared by every outbound path, with the
// pure functions that keep a text's status tag truthful. Zero I/O: these are
// string-in, string-out facts, imported by the owner prompt, the ordinary
// Runtime flush and the managed Claude route alike.
export const STATUS_TAGS = Object.freeze([
  "【执行中】",
  "【IDLE】",
  "【等待决策】",
  "【阻塞】",
]);

// The owner-prompt rule sentence, verbatim. core.mjs's ownerPrompt embeds
// this constant so the built prompt stays byte-identical to the literal it
// replaced, and the managed route appends the same rule to its contract.
export const STATUS_TAG_RULE =
  "End Feishu replies with a concise truthful status tag: 【执行中】 only while continuing work, 【IDLE】 when this turn stops without a scheduled work continuation, 【等待决策】 for a required user decision, or 【阻塞】 for a blocking condition. Unfinished project work is not evidence that the Agent is executing.";

// The managed Claude route alone appends this note: its reply is the turn's
// last word, so the executing tag would be a false promise of continued work.
export const MANAGED_STATUS_TAG_NOTE =
  "Your reply ends this turn; nothing continues after it, so never end a reply with 【执行中】.";

// The force keywords the Runtime's message kinds map to. Only "blocked" has a
// caller today; the rest keep the mapping total over the vocabulary.
const FORCE_TAGS = Object.freeze({
  executing: "【执行中】",
  idle: "【IDLE】",
  awaiting_decision: "【等待决策】",
  blocked: "【阻塞】",
});
const DEFAULT_TAG = "【IDLE】";

// The text's status tag, and only when it is the trailing one: a tag in the
// middle of the body, or a look-alike such as 【核心负责人】 or 【媒体已收件】,
// is content, never a status tag.
export function trailingStatusTag(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  return STATUS_TAGS.find((tag) => trimmed.endsWith(tag)) ?? null;
}

// Swap the trailing tag for `tag`, leaving the body untouched. With nothing
// trailing, the tag is appended after the blank line.
function replaceTrailingTag(text, current, tag) {
  if (current === null) return text + "\n\n" + tag;
  const trimmed = text.trim();
  return trimmed.slice(0, trimmed.length - current.length) + tag;
}

// Normalize a text for the wire. Empty or non-string input passes through —
// the tag helper never invents a sentence. A `force` keyword ("blocked") is
// the kind's required tag: an equal trailing tag survives unchanged, any
// other trailing tag is swapped, and an untagged text gains one appended.
// Without force the text is trusted: a truthful trailing tag stays (except a
// trailing 【执行中】 on a finished managed turn, which would be false
// busyness and becomes 【IDLE】), and an untagged text gains the default.
export function withStatusTag(text, { force, managedTurnComplete, fallback } = {}) {
  if (typeof text !== "string" || !text.trim()) return text;
  // Own keys only: a prototype key ("constructor", "__proto__") is not a
  // force keyword — inherited look-alikes must fall through to no force.
  const forced = Object.hasOwn(FORCE_TAGS, force) ? FORCE_TAGS[force] : null;
  const trailing = trailingStatusTag(text);
  if (forced !== null) {
    if (trailing === forced) return text;
    return replaceTrailingTag(text, trailing, forced);
  }
  if (trailing !== null) {
    if (managedTurnComplete && trailing === "【执行中】")
      return replaceTrailingTag(text, trailing, "【IDLE】");
    return text;
  }
  return text + "\n\n" + (fallback ?? DEFAULT_TAG);
}
