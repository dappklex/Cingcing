import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createContextMcp } from "../src/context-tools.mjs";
async function fixture(t) {
  const calls = [];
  const server = createContextMcp({
    read: async (args) => {
      calls.push(args);
      return { items: [{ id: "message", body: "data" }] };
    },
    message: async (id) => {
      if (id === "denied") throw new Error("secret-token private-path");
      return { id, body: "original" };
    },
  });
  const client = new Client({ name: "integration-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return { client, calls };
}
test("official MCP client discovers and calls scoped read tools", async (t) => {
  const { client, calls } = await fixture(t);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(
    tools.map((x) => x.name),
    ["conversation_read", "message_get"],
  );
  assert.ok(tools.every((x) => x.annotations.readOnlyHint));
  const r = await client.callTool({
    name: "conversation_read",
    arguments: { limit: 2 },
  });
  assert.equal(r.structuredContent.items[0].body, "data");
  assert.deepEqual(calls, [{ limit: 2 }]);
  assert.equal(
    (
      await client.callTool({
        name: "message_get",
        arguments: { messageId: "message" },
      })
    ).structuredContent.body,
    "original",
  );
});
test("MCP tools reject forged scopes and sanitize backend failures", async (t) => {
  const { client, calls } = await fixture(t);
  for (const args of [
    { projectId: "other" },
    { scope: {} },
    { agentId: "owner" },
    { limit: 101 },
    { includePeers: "yes" },
  ]) {
    const r = await client.callTool({
      name: "conversation_read",
      arguments: args,
    });
    assert.equal(r.isError, true);
  }
  assert.equal(calls.length, 0);
  const r = await client.callTool({
    name: "message_get",
    arguments: { messageId: "denied" },
  });
  assert.equal(r.isError, true);
  assert.ok(!JSON.stringify(r).includes("secret-token"));
});
