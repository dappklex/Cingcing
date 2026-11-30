import test from "node:test";
import assert from "node:assert/strict";
import { createBridge } from "../src/server.mjs";

test("bridge rejects wrong project tokens and browser origins before invoking any action", async (t) => {
  let calls = 0;
  const runtime = {
    tokens: new Map([
      ["a", "secret-a"],
      ["b", "secret-b"],
    ]),
    agentAction: async (id, input) => {
      calls++;
      return { id, action: input.action };
    },
  };
  const bridge = await createBridge(runtime);
  t.after(() => bridge.close());
  const post = (token, body, headers = {}) =>
    fetch(bridge.endpoint + "/v1/action", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  assert.equal(
    (await post("secret-a", { projectId: "b", action: "send" })).status,
    401,
  );
  assert.equal(
    (
      await post(
        "secret-a",
        { projectId: "a", action: "send" },
        { origin: "https://evil.test" },
      )
    ).status,
    403,
  );
  const result = await post("secret-a", { projectId: "a", action: "history" });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    ok: true,
    result: { id: "a", action: "history" },
  });
  assert.equal(calls, 1);
});

test("malformed JSON and oversized requests cannot execute actions", async (t) => {
  let calls = 0;
  const bridge = await createBridge({
    tokens: new Map(),
    agentAction: () => {
      calls++;
    },
  });
  t.after(() => bridge.close());
  const request = (body) =>
    fetch(bridge.endpoint + "/v1/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  assert.equal((await request("{")).status, 400);
  assert.equal((await request("x".repeat(70000))).status, 413);
  assert.equal(calls, 0);
});
