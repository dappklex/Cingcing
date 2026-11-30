import test from "node:test";
import assert from "node:assert/strict";
import { formatChatText, isReportMarkdown } from "../src/message-format.mjs";

test("keeps ordinary prose, identifiers, arithmetic and whitespace unchanged", () => {
  const text =
    "  今日上涨 819 / 下跌 1,264，平均 +0.02%。\r\nprice_change = 2*3*4\n\nhttps://example.com/a_b?q=2";
  assert.equal(formatChatText(text), text);
  assert.equal(isReportMarkdown(text), false);
});
test("turns report tables into labelled mobile rows without losing numbers or sources", () => {
  const text =
    "# 今日行情\n\n| **指标** | 数值 | 来源 |\n| :--- | ---: | --- |\n| 涨幅 | +0.02% | [官网](https://example.com?a=1&b=2) |\n| 成交 | 1,264 | `daily.close` |\n\n样本仅供分析。";
  assert.equal(
    formatChatText(text),
    "今日行情\n\n指标：涨幅\n数值：+0.02%\n来源：官网 (https://example.com?a=1&b=2)\n\n指标：成交\n数值：1,264\n来源：daily.close\n\n样本仅供分析。",
  );
  assert.equal(isReportMarkdown(text), true);
});
test("handles nested emphasis and links while preserving code and literal backticks", () => {
  const text =
    '## **结果 *待核对***\n***说明***：保留 __编号__ 和 _备注_。\n[函数](https://example.com/f(x)?a=1) 与 ![图表](https://example.com/chart.png)\n`a_b * c` / ``value `inside` code``\n```js\nconst label = "**raw**";\nconst table = "a|b";\n```';
  const out = formatChatText(text);
  assert.equal(
    out,
    '结果 待核对\n说明：保留 编号 和 备注。\n函数 (https://example.com/f(x)?a=1) 与 图表 (https://example.com/chart.png)\na_b * c / value `inside` code\nconst label = "**raw**";\nconst table = "a|b";',
  );
});
test("preserves escaped and code pipes, and leaves malformed table data visible", () => {
  const text =
    "| 字段 | 值 |\n| --- | --- |\n| A\\|B | `x|y` |\n| malformed | extra | cell |";
  assert.equal(
    formatChatText(text),
    "字段：A|B\n值：x|y\n| malformed | extra | cell |",
  );
  const bad = "| 字段 | 值 |\n| --- | invalid |\n| A | 1 |";
  assert.equal(formatChatText(bad), bad);
});
test("is bounded for oversized input and does not classify long ordinary prose as a report", () => {
  const text = "*".repeat(200001);
  assert.equal(formatChatText(text), text);
  assert.equal(isReportMarkdown("普通消息".repeat(600)), false);
  assert.equal(isReportMarkdown("# 报告\n\n" + "内容".repeat(1100)), true);
  assert.equal(formatChatText("prefix `unclosed"), "prefix `unclosed");
});

test("malformed link scans and table expansion stay bounded without dropping content", () => {
  const malformed = "[".repeat(30000) + "oops]((";
  assert.equal(formatChatText(malformed), malformed);
  const largeHeader = "| " + "长".repeat(9000) + " | 值 |\n| --- | --- |\n";
  const table = largeHeader + "| a | b |\n".repeat(1000);
  assert.equal(formatChatText(table), table);
  const code = "```md\n| header | value |\n| --- | --- |\n| 1 | 2 |\n```";
  assert.equal(
    formatChatText(code),
    "| header | value |\n| --- | --- |\n| 1 | 2 |",
  );
});

test("keeps malformed nested link brackets rather than deleting literal text", () => {
  const text = "[outside [inside](https://example.com)";
  assert.equal(formatChatText(text), text);
});

test("bare URLs preserve underscore and asterisk bytes while surrounding emphasis is rendered", () => {
  const text =
    "**下载** https://example.com/report__2026__final.pdf\n查询 https://example.com/search?q=*abc*&other=__keep__\n| 资源 | 地址 |\n| --- | --- |\n| 文件 | https://example.com/report__2026__final.pdf |";
  assert.equal(
    formatChatText(text),
    "下载 https://example.com/report__2026__final.pdf\n查询 https://example.com/search?q=*abc*&other=__keep__\n资源：文件\n地址：https://example.com/report__2026__final.pdf",
  );
});

test("indented code keeps literal Markdown and JavaScript templates verbatim", () => {
  const code =
    '    const label = "**raw**";\n    const value = `hello ${name}`;\n\tconst url = "https://example.com/a__b__";';
  assert.equal(
    formatChatText("# 示例\n\n" + code + "\n\n**完毕**"),
    "示例\n\n" + code + "\n\n完毕",
  );
});

test("report detection and readable fallback cover the full 200000 character document input limit", () => {
  const text = "# 报告\n\n" + "普通正文。".repeat(22000);
  assert.equal(isReportMarkdown(text), true);
  assert.equal(formatChatText(text), "报告\n\n" + "普通正文。".repeat(22000));
  const oversized = "# 报告\n" + "x".repeat(200001);
  assert.equal(isReportMarkdown(oversized), false);
  assert.equal(formatChatText(oversized), oversized);
});
