// The handover boundary inside the Runtime, through the real ingress
// descriptor: while the trusted decision for a project is persisted and its
// route composed, that project's private-chat sources wait; they resume through
// whichever route the decision attached and never fall to the ordinary path
// meanwhile — so concurrent inbound of the target is served at most once, by
// one side. Other projects never wait. A refused decision changes nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-boundary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "state.json"));
  await store.load();
  const prompts = [];
  const callbacks = {};
  const secrets = new Map();
  const runtime = new Runtime({
    store,
    secrets: {
      get: async (k) => secrets.get(k),
      set: async (k, v) => secrets.set(k, v),
    },
    orca: {
      send: async (project, text) => {
        prompts.push({ terminal: project.terminalHandle, text });
        return { status: "input_accepted" };
      },
    },
    connectionFactory: (descriptor) => {
      callbacks[descriptor.appId] = descriptor.onMessage;
      return {
        connect: async () => {},
        close: async () => {},
        sendText: async () => ({ messageId: "om-out" }),
        sendCard: async () => ({ messageId: "om-out" }),
        updateCard: async () => {},
      };
    },
    clock: () => Date.now(),
    cliPath: "/app/cli.mjs",
  });
  runtime.endpoint = "http://127.0.0.1:12345";
  for (const id of ["p1", "p2"])
    await runtime.bind({
      id,
      name: id,
      workspacePath: dir,
      worktreeId: "r::" + dir + id,
      terminalHandle: "term_" + id,
      harness: "codex",
      appId: "app_" + id,
      appSecret: "secret",
      ownerId: "ou_owner",
      profile: "standard",
    });
  // bind connects each project itself; the connectionFactory kept each
  // project's ingress descriptor, as the SDK reaches it.
  prompts.length = 0;
  // The owner's private-chat source, as the SDK delivers it.
  const dm = (id, messageId) =>
    parseFeishuInbound(
      {
        event_id: "evt_" + messageId,
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
        message: {
          message_id: messageId,
          chat_id: "dm_" + id,
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: `Input ${messageId}` }),
          create_time: String(Date.now()),
        },
      },
      "bot",
    );
  const deliver = (id, messageId) => callbacks["app_" + id](dm(id, messageId));
  // The owner inputs the ordinary path submitted to the terminals, in order
  // (the submission's own JSON follows the conversation context it carries).
  const ordinary = () =>
    prompts.flatMap((p) => {
      const m = [...p.text.matchAll(/"text":"Input ([^"]+)"/g)];
      return m.length ? [[p.terminal, m.at(-1)[1]]] : [];
    });
  const settled = async (predicate) => {
    for (let i = 0; i < 400 && !predicate(); i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(predicate(), "the ordinary path settled");
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 60));
  // The previous route: nothing claimed, the anchor's private chat is ordinary.
  const quiet = {
    claims: () => false,
    receive: () => Promise.resolve({ status: "ignored" }),
    status: () => ({ status: "unavailable" }),
  };
  // The composed route of the anchor, deduplicating like the real one.
  const anchorRoute = () => {
    const executed = new Set();
    return {
      executed,
      claims: (projectId) => projectId === "p1",
      receive: (projectId, event) => {
        if (executed.has(event.messageId)) return Promise.resolve({ status: "duplicate" });
        executed.add(event.messageId);
        return Promise.resolve({ status: "received" });
      },
      status: () => ({ status: "active" }),
    };
  };
  const inbound = (id) =>
    store.snapshot().messages.filter((m) => m.projectId === id && m.direction === "inbound").map((m) => m.source.messageId);
  return { runtime, deliver, ordinary, settled, pause, quiet, anchorRoute, inbound };
}

test("while the decision is in progress the target's private-chat sources wait, other projects do not, and every held source resumes through the attached route alone", async (t) => {
  const f = await fixture(t);
  f.runtime.attachClaudeRouting(f.quiet);
  // Before the boundary: the anchor's private chat is ordinary.
  assert.deepEqual(await f.deliver("p1", "before"), { status: "received" });
  await f.settled(() => f.ordinary().length === 1);
  assert.deepEqual(f.ordinary(), [["term_p1", "before"]]);
  f.runtime.holdClaudeTarget("p1");
  assert.equal(f.runtime.claudeTargetHeld("p1"), true);
  assert.equal(f.runtime.claudeTargetHeld("p2"), false);
  // A second holder is refused: the first decision keeps its boundary.
  assert.throws(() => f.runtime.holdClaudeTarget("p1"), { code: "claude_handover_busy" });
  // Concurrent inbound of the target during the decision, with a redelivery.
  const held = [f.deliver("p1", "m1"), f.deliver("p1", "m2"), f.deliver("p1", "m1")];
  let resolved = 0;
  for (const p of held) void p.then(() => resolved++);
  await f.pause();
  assert.equal(resolved, 0, "nothing settles while held");
  assert.deepEqual(f.ordinary(), [["term_p1", "before"]], "nothing new reached the ordinary path");
  assert.deepEqual(f.inbound("p1"), ["before"], "nothing of the target was recorded on the ordinary path");
  // An unrelated project keeps sending and receiving.
  assert.deepEqual(await f.deliver("p2", "q1"), { status: "received" });
  await f.settled(() => f.ordinary().length === 2);
  assert.deepEqual(f.ordinary(), [["term_p1", "before"], ["term_p2", "q1"]]);
  assert.equal(resolved, 0);
  assert.deepEqual(f.inbound("p1"), ["before"]);
  // The decision attached its route: the held sources resume through it.
  const route = f.anchorRoute();
  f.runtime.releaseClaudeTarget("p1", route);
  assert.equal(f.runtime.claudeTargetHeld("p1"), false);
  assert.deepEqual(await Promise.all(held), [
    { status: "received" },
    { status: "received" },
    { status: "duplicate" },
  ]);
  assert.deepEqual([...route.executed].sort(), ["m1", "m2"]);
  await f.pause();
  assert.deepEqual(f.ordinary(), [["term_p1", "before"], ["term_p2", "q1"]], "the target was never served by the ordinary path");
  assert.deepEqual(f.inbound("p1"), ["before"]);
  // A new source of the target goes to the route directly.
  assert.deepEqual(await f.deliver("p1", "m3"), { status: "received" });
  assert.deepEqual([...route.executed].sort(), ["m1", "m2", "m3"]);
  assert.deepEqual(f.inbound("p1"), ["before"]);
});

test("a refused decision releases the boundary with the previous route: the held sources take exactly the path they had before", async (t) => {
  const f = await fixture(t);
  f.runtime.attachClaudeRouting(f.quiet);
  assert.deepEqual(await f.deliver("p1", "before"), { status: "received" });
  await f.settled(() => f.ordinary().length === 1);
  f.runtime.holdClaudeTarget("p1");
  const held = [f.deliver("p1", "r1"), f.deliver("p1", "r2")];
  await f.pause();
  assert.deepEqual(f.ordinary(), [["term_p1", "before"]]);
  assert.deepEqual(f.inbound("p1"), ["before"]);
  // Released with no route: the previous one keeps serving, unchanged.
  assert.equal(f.runtime.releaseClaudeTarget("p1", null), true);
  assert.deepEqual(await Promise.all(held), [{ status: "received" }, { status: "received" }]);
  await f.settled(() => f.ordinary().length === 3);
  assert.deepEqual(f.ordinary(), [["term_p1", "before"], ["term_p1", "r1"], ["term_p1", "r2"]]);
  assert.deepEqual(f.inbound("p1"), ["before", "r1", "r2"]);
  assert.equal(f.runtime.claudeTargetHeld("p1"), false);
  // Releasing a project that is not held is a no-op: the route is unchanged.
  assert.equal(f.runtime.releaseClaudeTarget("p1", f.anchorRoute()), false);
  assert.deepEqual(await f.deliver("p1", "after"), { status: "received" });
  await f.settled(() => f.ordinary().length === 4);
  assert.deepEqual(f.inbound("p1"), ["before", "r1", "r2", "after"]);
});
