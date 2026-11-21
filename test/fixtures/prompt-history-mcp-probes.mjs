// All reads use the actual MCP client already opened by the fixed fake provider.
// Only this fixture's workspaces carry a plan; no tokens or network URLs are logged.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";

export async function capturePromptHistoryProbes(client, turnId) {
  if (turnId !== "turn-2") return;
  let bytes;
  try {
    bytes = await readFile(".prompt-history-mcp-plan.json");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  assert(bytes.length <= 2048);
  const plan = JSON.parse(bytes);
  const keys = [
    "ownId",
    "ownSeq",
    "foreignAgentId",
    "foreignAgentSeq",
    "otherGroupId",
    "privateId",
  ];
  assert.deepEqual(Object.keys(plan).sort(), keys.sort());
  for (const value of [
    plan.ownId,
    plan.foreignAgentId,
    plan.otherGroupId,
    plan.privateId,
  ])
    assert(typeof value === "string" && /^[0-9a-f-]{36}$/u.test(value));
  assert(Number.isSafeInteger(plan.ownSeq) && plan.ownSeq > 0);
  assert(
    Number.isSafeInteger(plan.foreignAgentSeq) &&
      plan.foreignAgentSeq > plan.ownSeq,
  );

  const calls = [
    ["conversation_read", { limit: 1, maxBytes: 4096 }],
    ["message_get", { messageId: plan.ownId }],
    ["conversation_read", { after: plan.ownSeq, limit: 2, maxBytes: 4096 }],
    [
      "conversation_read",
      { after: plan.foreignAgentSeq - 1, limit: 2, maxBytes: 4096 },
    ],
    ["conversation_read", { includePeers: true }],
    ["message_get", { messageId: plan.ownId, includePeers: true }],
    ["message_get", { messageId: plan.foreignAgentId }],
    ["message_get", { messageId: plan.otherGroupId }],
    ["message_get", { messageId: plan.privateId }],
  ];
  const results = [];
  for (const [name, args] of calls) {
    const result = await client.callTool({ name, arguments: args });
    results.push({ name, args, result });
  }
  const output = JSON.stringify({ turnId, results });
  assert(Buffer.byteLength(output) <= 64 * 1024);
  await writeFile(".prompt-history-mcp-results.json", output, {
    flag: "wx",
    mode: 0o600,
  });
}
