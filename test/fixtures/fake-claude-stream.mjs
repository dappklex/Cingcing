#!/usr/bin/env node
// Scripted Claude Code stream-json stand-in. FAKE_CLAUDE_MODE selects the
// behaviour: ok | mismatch | dup | unconfirmed | error-result | disconnect |
// hang | bad-version. It never opens a network connection.
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
// The adapter gives the child a closed environment, so the scripted mode is
// read from a marker file in the session workspace.
const marker = (() => {
  try {
    return readFileSync(process.cwd() + "/.fake-claude-mode", "utf8").trim();
  } catch {
    return "";
  }
})();
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(marker === "bad-version" ? "2.0.1 (Claude Code)" : "2.1.81 (Claude Code)");
  process.exit(0);
}
const mode = marker || process.env.FAKE_CLAUDE_MODE || "ok";
const sessionId = args[args.indexOf("--session-id") + 1];
const model = args[args.indexOf("--model") + 1];
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const word = (text) => /WORD-[0-9a-f-]+/i.exec(text)?.[0] ?? null;
let first = true;
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  if (first) {
    first = false;
    emit({
      type: "system",
      subtype: "init",
      uuid: "init-" + frame.uuid,
      session_id: frame.session_id,
      model,
    });
  }
  if (mode === "disconnect") {
    process.exit(0);
  }
  if (mode === "hang") return;
  const session = mode === "mismatch" ? "not-" + sessionId : frame.session_id;
  const content = typeof frame.message.content === "string"
    ? frame.message.content
    : frame.message.content.map((b) => b.text).join("\n");
  const remembered = word(content);
  if (mode !== "unconfirmed") {
    emit({
      type: "user",
      uuid: frame.uuid,
      session_id: session,
      isReplay: true,
      parent_tool_use_id: null,
      message: frame.message,
    });
    if (mode === "dup")
      emit({
        type: "user",
        uuid: frame.uuid,
        session_id: session,
        isReplay: true,
        parent_tool_use_id: null,
        message: frame.message,
      });
  }
  emit({
    type: "assistant",
    uuid: "assistant-" + frame.uuid,
    session_id: session,
    parent_tool_use_id: null,
    message: {
      id: "msg_" + frame.uuid,
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: remembered ? "stored" : "none" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 20, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
  emit({
    type: "result",
    subtype: mode === "error-result" ? "error_during_execution" : "success",
    is_error: mode === "error-result",
    uuid: "result-" + frame.uuid,
    session_id: session,
    num_turns: 1,
    result: mode === "error-result" ? "API Error" : remembered ?? "none",
    usage: { input_tokens: 20, output_tokens: 4 },
    modelUsage: { [model]: { inputTokens: 20, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
    total_cost_usd: 0,
  });
});
