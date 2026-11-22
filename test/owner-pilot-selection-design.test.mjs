// Executable design for a future private Main composition. No plugin mounts
// this dispatcher. Synthetic provider outcomes and receipts model the ports.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Runtime } from "../src/runtime.mjs";
import { createProject, Store } from "../src/core.mjs";
import { parseFeishuInbound } from "../src/feishu-inbound.mjs";
import { managedRuntimeSourceDigest } from "../src/managed-runtime-route.mjs";

const projectId = "project",
  actorId = "fixture-owner",
  chatId = "owner-dm";
function inbound(messageId, text, patch = {}) {
  return parseFeishuInbound(
    {
      event_id: "ev-" + messageId,
      sender: { sender_type: "user", sender_id: { open_id: actorId } },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text }),
        ...patch,
      },
    },
    "fixture-bot",
  );
}

function select(store, originalProject, event) {
  return store.transact((s) => {
    const session = s.fixtureOwnerPilot;
    if (originalProject !== session.projectId) return { action: "legacy" };
    const prior = session.sources.find(
      (row) => row.messageId === event.messageId,
    );
    if (prior) return { action: "ignore" }; // A changed envelope cannot regain legacy.
    if (!/^\/cingcing-pilot(?:\s|$)/u.test(event.text))
      return { action: "legacy" };
    const header = /^\/cingcing-pilot ([0-9a-f-]+)\n/u.exec(event.text);
    if (
      !header ||
      session.closed ||
      event.actorId !== session.actorId ||
      event.chatType !== "p2p" ||
      event.chatId !== session.chatId ||
      event.messageType !== "text"
    )
      return { action: "ignore" };
    const body = event.text.slice(header[0].length);
    const slot = session.markers.indexOf(header[1]) + 1;
    if (
      !body.trim() ||
      slot !== session.sources.length + 1 ||
      (slot === 2 && session.sources[0].state !== "sent")
    )
      return { action: "ignore" };
    session.sources.push({
      sessionId: session.id,
      messageId: event.messageId,
      eventId: event.eventId,
      digest: managedRuntimeSourceDigest(event),
      slot,
      state: "selected",
    });
    return { action: "selected", slot, body };
  });
}

test("design: two explicit p2p inputs, ordinary owner traffic and durable replay denial", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "owner-pilot-design-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "state.json");
  const id = randomUUID();
  const firstMarker = randomUUID();
  const store = new Store(file);
  await store.load();
  await store.transact((s) => {
    s.projects.push(
      createProject({
        id: projectId,
        name: "fixture",
        workspacePath: root,
        worktreeId: "wt",
        terminalHandle: "original-owner-terminal",
        appId: "fixture-app",
        ownerId: actorId,
      }),
    );
    s.fixtureOwnerPilot = {
      id,
      projectId,
      actorId,
      chatId,
      closed: false,
      markers: [firstMarker],
      sources: [],
    };
  });
  const first = inbound(
    "input-one",
    "/cingcing-pilot " + firstMarker + "\n exact first ",
  );
  const unissued = inbound(
    "unissued",
    "/cingcing-pilot " + randomUUID() + "\nsecond",
  );
  const ordinary = inbound("ordinary", "first");
  const use = (event) => select(store, projectId, event);
  assert.equal((await use(ordinary)).action, "legacy");
  assert.equal(
    (await use(inbound("wrong-chat", first.text, { chat_id: "other" }))).action,
    "ignore",
  );
  assert.equal((await use(unissued)).action, "ignore");
  assert.deepEqual(await Promise.all([use(first), use(first)]), [
    { action: "selected", slot: 1, body: " exact first " },
    { action: "ignore" },
  ]);
  assert.equal((await use(unissued)).action, "ignore");
  const secondMarker = randomUUID();
  const second = inbound(
    "input-two",
    "/cingcing-pilot " + secondMarker + "\nsecond",
  );
  await store.transact((s) => {
    s.fixtureOwnerPilot.markers.push(secondMarker);
    Object.assign(s.fixtureOwnerPilot.sources[0], {
      state: "sent",
      receipt: "fake-feishu-1",
    });
  });
  assert.deepEqual(await use(second), {
    action: "selected",
    slot: 2,
    body: "second",
  });
  assert.equal((await use(inbound("third", second.text))).action, "ignore");
  await store.transact((s) => {
    s.fixtureOwnerPilot.sources[1].state = "unknown";
    s.fixtureOwnerPilot.closed = true;
  });
  const reopened = new Store(file);
  await reopened.load();
  for (const event of [
    first,
    second,
    inbound("input-two", "changed"),
    inbound("late", first.text),
    unissued,
  ])
    assert.equal((await select(reopened, projectId, event)).action, "ignore");
  const recoveredOwner = [];
  const runtime = new Runtime({
    store: reopened,
    cliPath: "/fixture/cli.mjs",
    orca: {
      async send(target) {
        recoveredOwner.push(target.terminalHandle);
        return { status: "input_accepted" };
      },
    },
  });
  const afterClose = inbound("after-close", "ordinary");
  for (const event of [second, afterClose, afterClose]) {
    if ((await select(reopened, projectId, event)).action === "legacy")
      await runtime.incoming(projectId, event);
  }
  assert.deepEqual(recoveredOwner, ["original-owner-terminal"]);
  assert.deepEqual(
    reopened.snapshot().deliveries.map((d) => d.source.messageId),
    ["after-close"],
  );
  const sources = reopened.snapshot().fixtureOwnerPilot.sources;
  assert.deepEqual(
    sources.map((row) => row.state),
    ["sent", "unknown"],
  );
  assert.equal(sources[0].digest, managedRuntimeSourceDigest(first));
  assert.equal(sources[1].eventId, second.eventId);
});
