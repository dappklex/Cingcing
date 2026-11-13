import nodeTest from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const supported = Number(process.versions.node.split(".")[0]) >= 24;
const test = (name, fn) =>
  nodeTest(
    name,
    { skip: supported ? false : "Context service requires Node >=24" },
    fn,
  );
const { startContextProcess } = supported
  ? await import("../src/context-process.mjs")
  : {};
const { ContextJournal } = supported
  ? await import("../src/context-journal.mjs")
  : {};
test("live journal records stable scoped messages and mints only pinned audience capabilities", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-journal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = await startContextProcess({
    databasePath: join(dir, "journal.sqlite"),
  });
  t.after(() => service.close());
  const journal = new ContextJournal(service, ["p"]);
  const p = {
    id: "p",
    ownerId: "human",
    status: "active",
    allowedChatIds: ["group"],
  };
  const d = {
    id: "delivery",
    kind: "message",
    target: { id: "child" },
    source: {
      source: "feishu",
      actorId: "human",
      messageId: "external",
      chatType: "group",
      chatId: "group",
      text: "original",
    },
  };
  assert.equal(journal.supports(p, d), true);
  const first = await journal.record(p, d);
  const again = await journal.record(p, d);
  assert.equal(first.messageId, again.messageId);
  const token = await journal.grant(p, d);
  const r = await fetch(service.endpoint + "/v1/context", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ tool: "read" }),
  });
  assert.equal((await r.json()).result.items[0].body, "original");
  p.allowedChatIds = [];
  assert.equal(journal.supports(p, d), false);
  await assert.rejects(journal.grant(p, d), /scope/);
  assert.equal(journal.supports({ ...p, id: "other" }, d), false);
});

test("journal preserves full admitted multilingual messages without a permanent retry loop", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-journal-long-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = await startContextProcess({
    databasePath: join(dir, "journal.sqlite"),
  });
  t.after(() => service.close());
  const journal = new ContextJournal(service, ["p"]);
  const p = { id: "p", ownerId: "human", status: "active", allowedChatIds: [] };
  const d = {
    kind: "message",
    source: {
      source: "feishu",
      actorId: "human",
      messageId: "long",
      chatId: "dm",
      text: "中".repeat(30000),
    },
  };
  const r = await journal.record(p, d);
  assert.ok(r.messageId);
  await assert.rejects(
    journal.record(p, {
      ...d,
      source: { ...d.source, messageId: "bad", text: "a\0b" },
    }),
    (e) => e.code === "context_input_invalid",
  );
});

test("message lookup uses the pinned capability and refuses private audience substitution", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-journal-message-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = await startContextProcess({
    databasePath: join(dir, "journal.sqlite"),
  });
  t.after(() => service.close());
  const journal = new ContextJournal(service, ["p"]);
  const p = { id: "p", ownerId: "human", status: "active", allowedChatIds: [] };
  const d = {
    kind: "message",
    source: {
      source: "feishu",
      actorId: "human",
      messageId: "external",
      chatId: "dm",
      text: "original",
    },
  };
  const r = await journal.record(p, d);
  assert.equal((await journal.message(p, d, r.messageId)).body, "original");
  await assert.rejects(
    journal.message(
      p,
      { ...d, source: { ...d.source, chatId: "other-dm" } },
      r.messageId,
    ),
  );
});
