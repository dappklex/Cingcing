// The deterministic classifier that decides whether the owner's current
// private-chat text is an explicit creation request. Pure function: no I/O.
import test from "node:test";
import assert from "node:assert/strict";
import { classifyProjectCreateIntent } from "../src/claude-project-create-intent.mjs";

// The 11:14 request, same shape with synthetic identifiers (name and goal
// carry no real project or person).
const REQUEST_1114 =
  "请创建一个测试项目，名称「合成验收项目1130」，目标：合成验收专用测试——验证私聊创建入口至新项目初始化与负责人绑定；一次性测试，不承载业务工作。";
const GOAL_1114 =
  "合成验收专用测试——验证私聊创建入口至新项目初始化与负责人绑定；一次性测试，不承载业务工作。";
const conversation = { kind: "conversation" };
const clarify = { kind: "clarify" };
const create = (name, brief) => ({ kind: "create", name, brief });

test("the 11:14 same-shape request is an explicit creation with its name and goal taken from the text", () => {
  assert.deepEqual(classifyProjectCreateIntent({ text: REQUEST_1114 }), create("合成验收项目1130", GOAL_1114));
});

test("common natural phrasings carry a name without any field to remember", () => {
  const cases = [
    ["请创建一个叫「合成项目」的项目", "合成项目"],
    ["请创建一个叫 合成项目 的项目", "合成项目"],
    ["帮我创建一个叫 合成项目 的项目", "合成项目"],
    ["我想创建一个叫做「合成项目」的项目", "合成项目"],
    ["我要新建一个项目，名字叫 合成项目", "合成项目"],
    ["麻烦帮我建个新项目，名称是 合成项目", "合成项目"],
    ["创建项目「合成项目」", "合成项目"],
    ["创建项目 合成项目", "合成项目"],
    ["新建一个项目，项目名称：合成项目", "合成项目"],
    ["开一个项目，名称「合成项目」", "合成项目"],
    ["请帮我创建，名称「合成项目」", "合成项目"],
    ["我想要一个新项目，请帮我创建，名称「合成项目」", "合成项目"],
    ["谢谢。请创建一个项目，名称「合成项目」", "合成项目"],
    ["给我建一个新项目，名字：合成项目", "合成项目"],
    ["创建一个测试项目「合成项目」", "合成项目"],
    ["请你创建一个叫「X Y」的项目", "X Y"],
  ];
  for (const [text, name] of cases) {
    const result = classifyProjectCreateIntent({ text });
    assert.equal(result.kind, "create", text);
    assert.equal(result.name, name, text);
    // Without a goal the request itself is the brief, verbatim.
    assert.equal(result.brief, text, text);
  }
});

test("a goal marker binds the brief to the rest of the request", () => {
  assert.equal(
    classifyProjectCreateIntent({ text: "请创建一个项目「合成项目」，目标是：尽快上线" }).brief,
    "尽快上线",
  );
  assert.equal(
    classifyProjectCreateIntent({ text: "请创建一个项目「合成项目」\n用途\n验证多行目标\n第二行" }).brief,
    "验证多行目标\n第二行",
  );
});

test("the name is always the first one named in this very message", () => {
  const result = classifyProjectCreateIntent({ text: "请创建一个项目，名称「第一个」，另外名称「第二个」" });
  assert.equal(result.name, "第一个");
});

test("operation permission, approval and readiness statements are conversation, never a request", () => {
  const cases = [
    "可以创建项目了",
    "现在可以创建测试项目了",
    "我授权你创建项目",
    "我同意你创建验收测试项目",
    "允许你创建项目「合成项目」",
    "批准创建项目「合成项目」",
    "已授权，创建项目「合成项目」",
    "项目创建权限已开通，创建项目「合成项目」",
    "你可以创建项目了，我授权你创建",
    "授权创建项目「合成项目」",
  ];
  for (const text of cases) assert.deepEqual(classifyProjectCreateIntent({ text }), conversation, text);
});

test("a quote or a reply is never a new request, whatever it says", () => {
  const text = "请创建一个项目，名称「合成项目」";
  assert.deepEqual(classifyProjectCreateIntent({ text, parentId: "om_parent" }), conversation);
  assert.deepEqual(classifyProjectCreateIntent({ text, rootId: "om_root" }), conversation);
  assert.deepEqual(classifyProjectCreateIntent({ text, parentId: "om_parent", rootId: "om_root" }), conversation);
  for (const quoted of [
    "> 请创建一个项目，名称「合成项目」",
    "「引用」请创建一个项目，名称「合成项目」",
    "[引用] 请创建一个项目，名称「合成项目」",
    "引用: 请创建一个项目，名称「合成项目」",
    "转发：请创建一个项目，名称「合成项目」",
    "聊天记录：请创建一个项目，名称「合成项目」",
  ])
    assert.deepEqual(classifyProjectCreateIntent({ text: quoted }), conversation, quoted);
});

test("negation, hypothetical, question, discussion and narration stay with the normal session", () => {
  const cases = [
    "不要创建项目",
    "请不要创建一个叫「合成项目」的项目",
    "不用创建项目了",
    "我不需要你创建项目「合成项目」",
    "暂时不要创建项目",
    "如果你要创建一个叫「合成项目」的项目，会怎么做？",
    "假如我让你创建项目「合成项目」呢",
    "要是能创建项目就好了",
    "能不能帮我创建一个叫「合成项目」的项目？",
    "可以创建项目吗",
    "能否创建项目「合成项目」",
    "是不是应该创建项目「合成项目」",
    "怎么创建一个项目",
    "创建一个项目要多久",
    "创建一个项目前需要准备什么",
    "创建项目的流程是什么",
    "我们讨论一下创建项目「合成项目」的事",
    "我想了解新建项目的流程",
    "创建项目「合成项目」后怎么初始化",
    "我已经创建了项目「合成项目」",
    "刚创建了一个叫「合成项目」的项目",
    "上次让你创建的项目「合成项目」怎么样了",
    "创建项目了",
    "创建项目「合成项目」成功了",
    "张三创建了一个叫「合成项目」的项目",
    "张三创建一个叫「合成项目」的项目",
    "你创建一个项目「合成项目」", // a statement about "you", not a request marker
    "我想创建一个项目，但还不知道叫什么",
    "/cingcing-pilot 创建项目「合成项目」",
    "/create 合成项目",
    "",
    "   ",
  ];
  for (const text of cases) assert.deepEqual(classifyProjectCreateIntent({ text }), conversation, text);
  assert.deepEqual(classifyProjectCreateIntent({ text: undefined }), conversation);
  assert.deepEqual(classifyProjectCreateIntent({}), conversation);
  assert.deepEqual(classifyProjectCreateIntent(undefined), conversation);
  assert.deepEqual(
    classifyProjectCreateIntent({ text: "请创建一个项目，名称「合成项目」。" + "填充".repeat(2000) }),
    conversation,
  );
});

test("a direct request about this creation without a usable name asks for the name instead of acting", () => {
  const cases = [
    "帮我创建一个项目",
    "请创建一个测试项目",
    "创建项目",
    "我想新建一个项目",
    "创建一个项目吧",
    "请创建一个项目，名称「」",
    "请创建一个项目，名称是 ",
    "请创建一个项目，名称「a/b」",
    "请创建一个项目，名称「..」",
    "请创建一个项目，名称「" + "长".repeat(81) + "」",
    "请创建一个项目，名称「，」",
  ];
  for (const text of cases) assert.deepEqual(classifyProjectCreateIntent({ text }), clarify, text);
});

test("the name is trimmed and validated like Lifecycle would, before anything is created", () => {
  assert.equal(classifyProjectCreateIntent({ text: "请创建一个项目，名称「  合成项目  」" }).name, "合成项目");
  assert.deepEqual(classifyProjectCreateIntent({ text: "请创建一个项目，名称「合成\u0000项目」" }), clarify);
});

test("what follows the name is still read: a trailing refusal or condition keeps the whole message in the session", () => {
  for (const text of [
    "请创建一个叫「合成项目」的项目，但先别急",
    "我想创建一个项目，名称「合成项目」，不过还需要再确认",
    "请创建一个项目，名称「合成项目」，如果没问题的话",
    "创建一个叫「合成项目」的项目？",
    "创建一个叫「合成项目」的项目怎么样",
    "创建一个叫「合成项目」的项目吧？",
    "请帮我开发一个叫「合成项目」的项目",
    "请打开项目「合成项目」",
    "你需要创建项目「合成项目」",
    "我创建项目「合成项目」",
    "重开一个叫「合成项目」的项目",
    "创建一个项目，叫它「合成项目」",
    "创建一个项目，名称叫什么好",
  ]) assert.deepEqual(classifyProjectCreateIntent({ text }), conversation, text);
});

test("more everyday request forms bind name and goal the same way", () => {
  assert.deepEqual(
    classifyProjectCreateIntent({ text: "麻烦你创建一个项目，名称「验收测试1130」，目标是：组合验收专用测试。" }),
    create("验收测试1130", "组合验收专用测试。"),
  );
  assert.deepEqual(classifyProjectCreateIntent({ text: "创建一个叫「问卷系统」的项目" }), create("问卷系统", "创建一个叫「问卷系统」的项目"));
  assert.equal(classifyProjectCreateIntent({ text: "给我建一个新项目，名字叫「合成项目」，用途：验证" }).brief, "验证");
  assert.equal(classifyProjectCreateIntent({ text: "那请帮我开一个新项目，名称「合成项目」" }).name, "合成项目");
  assert.deepEqual(classifyProjectCreateIntent({ text: "请创建一个项目，目标是：尽快上线" }), clarify);
  assert.deepEqual(classifyProjectCreateIntent({ text: "请创建一个项目，谢谢" }), clarify);
  // A question inside the goal is part of the goal, not of the request.
  assert.equal(
    classifyProjectCreateIntent({ text: "帮我创建一个叫「问卷系统」的项目，目标：收集问卷；能否降低成本" }).brief,
    "收集问卷；能否降低成本",
  );
});
