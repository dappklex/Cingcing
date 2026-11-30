// Is the owner's CURRENT private-chat text an explicit request to create a
// project? A deterministic classifier, pure function, no I/O: the managed
// Claude route consults it on the stored raw event before a model turn, so the
// decision is the same for a live source, a resumed one and a redelivered
// one. Three outcomes:
//   conversation — anything not plainly a request about this creation:
//     ordinary chat, permission/approval statements ("可以创建项目了"),
//     quotes, replies, negation, hypotheticals, questions, narration of past
//     creations. It goes to the normal session untouched.
//   clarify        — a direct request about this creation whose name is
//     missing or unusable; the route answers with a fixed confirmation that
//     shows the form to send. Nothing is created.
//   create         — name and brief bound to this very message.
// The request is read as a whole message: only a finite set of polite prefixes
// may stand before it; a quote, someone's words, a log, a condition or a prompt
// snippet in front of it is ordinary chat, whatever boundary ends that clause.
// When in doubt the answer is conversation: a missed request costs one model
// turn, a false positive would create real resources.

const MAX_TEXT = 2000;
const conversation = Object.freeze({ kind: "conversation" });
const clarify = Object.freeze({ kind: "clarify" });

const VERB = "(?:创建|新建|建立|设立|成立|新开|(?<![打公召展研离分回单揭拆重])开|建)";
const DET = "(?:一个|1个|个)?";
const ADJ = "(?:全新的|新的|测试用的|测试|正式的|正式)?";
const QUOTED =
  "(?:「(?<q1>[^「」\\n]+)」|“(?<q2>[^”\\n]+)”|\"(?<q3>[^\"\\n]+)\"|'(?<q4>[^'\\n]+)')";
const BARE =
  "(?<bare>(?![是为叫：:=＝])[^\\s，。,；;！!？?、「」“”\"'』】]+)";
const KEY = "(?:项目名称|项目名|名称|名字|取名|叫)";

// Earliest verb phrase wins; at one position a named form beats the bare
// noun. The named form carries its name inside the match, the other two do
// not ("请创建，名称「X」" leaves the name right after the comma).
const PHRASE = new RegExp(
  `${VERB}${DET}${ADJ}(?:(?:叫|叫做|叫作|名为|名字叫|称作)\\s*(?:${QUOTED}|${BARE})\\s*的?\\s*(?:新|测试|正式)?项目|\\s*[，,、](?=\\s*${KEY})|新?项目)`,
  "u",
);
const NAMED_FORM = new RegExp(
  `(?:叫|叫做|叫作|名为|名字叫|称作)\\s*(?:${QUOTED}|${BARE})\\s*的?\\s*(?:新|测试|正式)?项目$`,
  "u",
);
// A name given after the noun, marked ("名称「X」", "名字叫 X") or glued to
// it ("创建项目「X」", "创建项目 X").
const NAME_MARKED = new RegExp(
  `${KEY}(?:\\s*(?:是|为|叫|：|:|＝|=)\\s*|\\s*)(?:${QUOTED}|${BARE})`,
  "u",
);
const NAME_AFTER_NOUN = new RegExp(`^\\s*(?:${QUOTED}|\\s+${BARE})`, "u");
// Whatever follows the name must close the request or open its goal; "后怎么
// 初始化", "成功了", "的事" turn the whole thing into something else.
const AFTER_NAME =
  /^\s*(?:的?\s*(?:新|测试|正式)?项目)?\s*(?:$|[，,、。．.!！；;]|吧|啦|谢谢|多谢|麻烦了|辛苦了|目标|目的|用途|简介)/u;
const EMPTY_NAME_FORM = new RegExp(
  `^\\s*[，,、]?\\s*${KEY}\\s*(?:是|为|叫|：|:|＝|=)?\\s*(?:「」|“”|""|''|『』)?\\s*$`,
  "u",
);
const GOAL =
  /(?:项目目标|项目简介|目标|目的|用途|简介)\s*(?:是|为|：|:|\s)\s*[：:]?\s*/u;

// Markers anywhere before the verb: a clause about permission, the past or a
// hypothetical case is not a request even when a later clause looks like one.
// They are a second line of defense only: the decision is the positive lead-in
// grammar below, which does not grow with these lists.
const HEAD_BLOCKERS = {
  negation: /不|别|勿|禁止|没|无需|无须|不必/u,
  hypothetical: /如果|假如|假设|倘若|要是|万一|比如|例如|譬如|如若|若|否则|不然/u,
  past: /已经|刚|刚刚|已|此前|之前|上次|刚才|方才|早已|早就/u,
  permission: /授权|允许|同意|批准|许可|准许|可以了|行了|好了|准了|答应|开通/u,
  quote: /(^|\n)\s*>|\[引用\]|「引用」|引用[:：]|回复[:：]|转发[:：]|聊天记录/u,
};
// Discussion and question markers are checked over the request up to its goal
// (a goal may legitimately ask "验证能否…").
const DISCUSSION =
  /讨论|聊聊|说说|谈谈|请教|请问|问问|问一下|介绍|解释|如何|怎么|怎样|为什么|为啥|是否|是不是|能否|能不能|可不可以|可否|要不要|什么|啥|了解|看看|想想|考虑|建议|推荐|教程|区别|好处|[？?]|吗|呢/u;

const POLITE = "(?:(?:那|那么|现在|马上|立刻|立即|赶紧)\\s*)?(?:我|你|您)?";
// The clause right before the verb must be a request mood: nothing, a polite
// request, a first-person want. A bare "你", a third party or "可以" is a
// statement about creating, not a request.
const REQUEST_HEAD = new RegExp(
  `^(?:$|${POLITE}(?:请|请你|请您|麻烦|麻烦你|麻烦您)(?:帮我|帮忙|帮助我|替我|给我|为我)?(?:一下|下)?` +
    `|${POLITE}(?:可以|能|能够)(?:帮我|帮忙|帮助我|给我|替我|为我)(?:一下|下)?` +
    `|${POLITE}(?:帮我|帮忙|帮助我|给我|替我|为我)(?:一下|下)?` +
    `|我(?:要|想要|想|需要|打算|准备)(?:要)?` +
    `|(?:要|想要|想)(?:要)?)$`,
  "u",
);

// The lead-in is read as a whole, clause by clause (a clause ends at a
// sentence mark, a newline or a comma): the last clause carries the request
// mood, and every clause before it must be a request mood too or one of a
// finite set of unambiguous prefixes — a courtesy or discourse marker, or the
// owner's own want-statement for this creation. Anything else standing before
// the request — a quote, someone's words, a log, a condition, a prompt or
// instruction snippet, a vocative — makes the whole message conversation,
// whatever boundary ends that clause (a colon-terminated clause never
// qualifies). That set of shapes is deliberately not enumerated here.
const PREFIX_CLAUSE = new RegExp(
  `^(?:谢谢|多谢|感谢|你好|您好|嗨|好的|好|嗯|哦|对了|那|那么` +
    `|我(?:要|想要|想|需要|打算|准备)(?:要)?${DET}${ADJ}新?项目(?:了|啦|吧)?)$`,
  "u",
);
const CLAUSE = /[。！!；;\n，,]+/u;
const requestLeadIn = (head) => {
  const clauses = head.split(CLAUSE).map((clause) => clause.trim());
  return (
    REQUEST_HEAD.test(clauses.at(-1)) &&
    clauses
      .slice(0, -1)
      .every((clause) => REQUEST_HEAD.test(clause) || PREFIX_CLAUSE.test(clause))
  );
};
const named = (match) =>
  match.groups.q1 ??
  match.groups.q2 ??
  match.groups.q3 ??
  match.groups.q4 ??
  match.groups.bare;
// The rules Lifecycle.start applies, so a name never passes here and fails there.
const usableName = (value) => {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed !== "" &&
    value.length <= 80 &&
    !/[\x00-\x1f\x7f]/u.test(value) &&
    trimmed !== "." &&
    trimmed !== ".." &&
    !/[/\\]/u.test(trimmed) &&
    /[\p{L}\p{N}]/u.test(trimmed)
  );
};

// Where the name sits and what follows it. `tail` is the text after the name
// (after the phrase when there is no name).
function resolveName(phrase, after) {
  if (NAMED_FORM.test(phrase[0]))
    return { name: named(phrase), tail: after };
  const marked = NAME_MARKED.exec(after);
  if (marked && /^[\s，,、。．.；;：:]*$/u.test(after.slice(0, marked.index)))
    return {
      name: named(marked),
      tail: after.slice(marked.index + marked[0].length),
    };
  const glued = NAME_AFTER_NOUN.exec(after);
  if (glued) return { name: named(glued), tail: after.slice(glued[0].length) };
  return { tail: after };
}

// Without a name the request is still explicit (then it is clarified) only
// when nothing but politeness, an empty name or a goal follows the noun.
function unnamedAfter(tail) {
  if (tail === "") return true;
  if (GOAL.exec(tail.replace(/^[，,、]\s*/u, ""))?.index === 0) return true;
  return (
    /^(?:[，,、]?\s*(?:吧|啦|哦|呀|谢谢|多谢|麻烦了|辛苦了)\s*)*[。.!！]?\s*$/u.test(tail) ||
    EMPTY_NAME_FORM.test(tail)
  );
}

export function classifyProjectCreateIntent(event) {
  const text = typeof event?.text === "string" ? event.text.trim() : "";
  if (!text || text.length > MAX_TEXT) return conversation;
  // A reply or a quote is never a new request, whatever it says.
  if (event.parentId || event.rootId) return conversation;
  if (text.startsWith("/")) return conversation;
  const phrase = PHRASE.exec(text);
  if (!phrase) return conversation;
  const head = text.slice(0, phrase.index);
  for (const marker of Object.values(HEAD_BLOCKERS))
    if (marker.test(head)) return conversation;
  if (!requestLeadIn(head)) return conversation;
  const after = text.slice(phrase.index + phrase[0].length);
  const { name, tail } = resolveName(phrase, after);
  // A name not closed off belongs to a longer statement.
  if (name !== undefined && !AFTER_NAME.test(tail)) return conversation;
  const goal = GOAL.exec(tail);
  const rest = goal ? tail.slice(0, goal.index) : tail;
  // What follows the name is still part of the request ("…，但先别急").
  if (HEAD_BLOCKERS.negation.test(rest) || HEAD_BLOCKERS.hypothetical.test(rest))
    return conversation;
  const upToGoal = text.slice(0, text.length - tail.length + (goal?.index ?? tail.length));
  if (DISCUSSION.test(upToGoal)) return conversation;
  if (name === undefined) return unnamedAfter(tail) ? clarify : conversation;
  if (!usableName(name)) return clarify;
  const brief = goal ? tail.slice(goal.index + goal[0].length).trim() : "";
  return { kind: "create", name: name.trim(), brief: brief || text };
}

export const projectCreateIntentLimits = Object.freeze({
  maxTextLength: MAX_TEXT,
  maxNameLength: 80,
});
