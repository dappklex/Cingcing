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

const sourceGuardFixture = () => ({
  p: {
    id: "guard-project",
    ownerId: "human",
    status: "active",
    allowedChatIds: [],
  },
  d: {
    kind: "message",
    source: {
      source: "feishu",
      actorId: "human",
      messageId: "original-source",
      chatId: "chat",
      chatType: "p2p",
      text: " exact body ",
    },
  },
});
for (const boundary of [1, 2, 3])
  test(`internal journal check fences append after registration await ${boundary}`, async () => {
    const { p, d } = sourceGuardFixture(),
      calls = [];
    let release,
      entered,
      valid = true;
    const atBoundary = new Promise((r) => (entered = r)),
      gate = new Promise((r) => (release = r));
    const journal = new ContextJournal(
      {
        async control(action, args) {
          calls.push({ action, args });
          if (calls.length === boundary) {
            entered();
            await gate;
          }
          return {};
        },
      },
      [p.id],
    );
    const pending = journal.record(p, d, {
      check() {
        if (!valid)
          throw Object.assign(new Error("source retired"), {
            code: "AUTHORITY_CHANGED",
          });
      },
    });
    await atBoundary;
    valid = false;
    release();
    await assert.rejects(pending, { code: "AUTHORITY_CHANGED" });
    assert.equal(
      calls.some((c) => c.action === "append"),
      false,
    );
    assert.equal(calls.length, boundary);
  });
test("internal journal check runs after append arguments are captured and immediately before control", async () => {
  const { p, d } = sourceGuardFixture(),
    calls = [];
  let valid = true,
    reads = 0;
  Object.defineProperty(d.source, "text", {
    get() {
      if (++reads === 2) valid = false;
      return " exact body ";
    },
  });
  const journal = new ContextJournal(
    {
      async control(action, args) {
        calls.push({ action, args });
        return {};
      },
    },
    [p.id],
  );
  await assert.rejects(
    journal.record(p, d, {
      check() {
        if (!valid)
          throw Object.assign(Error("source retired"), {
            code: "AUTHORITY_CHANGED",
          });
      },
    }),
    { code: "AUTHORITY_CHANGED" },
  );
  assert.deepEqual(
    calls.map((c) => c.action),
    ["registerAgent", "registerAgent", "registerChannel"],
  );
});
test("internal journal absent-check compatibility preserves original key and body", async () => {
  const { p, d } = sourceGuardFixture(),
    calls = [];
  const journal = new ContextJournal(
    {
      async control(action, args) {
        calls.push({ action, args });
        return { messageId: "m", taskId: "t" };
      },
    },
    [p.id],
  );
  assert.equal((await journal.record(p, d)).messageId, "m");
  assert.equal(calls.at(-1).action, "append");
  assert.equal(calls.at(-1).args.input.sourceKey, "original-source");
  assert.equal(calls.at(-1).args.input.body, " exact body ");
});

test("internal journal unsupported async or thenable guard never reaches registration", async () => {
  const { p, d } = sourceGuardFixture();
  let calls = 0,
    thenReads = 0;
  const journal = new ContextJournal(
    {
      async control() {
        calls++;
        return {};
      },
    },
    [p.id],
  );
  const original = Promise.reject(Error("synthetic preowned rejection"));
  original.catch(() => {});
  const thenable = Object.defineProperty({}, "then", {
    get() {
      thenReads++;
      throw Error("must not read");
    },
  });
  for (const value of [true, original, thenable])
    await assert.rejects(journal.record(p, d, { check: () => value }), {
      code: "context_source_check_invalid",
    });
  assert.equal(calls, 0);
  assert.equal(thenReads, 0);
});
test("internal journal posted append retains its known legacy receipt after source fence", async () => {
  const { p, d } = sourceGuardFixture();
  let valid = true,
    appends = 0;
  const journal = new ContextJournal(
    {
      async control(action) {
        if (action === "append") {
          appends++;
          valid = false;
          return { messageId: "known-original", taskId: "known-task" };
        }
        return {};
      },
    },
    [p.id],
  );
  const receipt = await journal.record(p, d, {
    check() {
      if (!valid) throw Error("retired");
    },
  });
  assert.equal(receipt.messageId, "known-original");
  assert.equal(appends, 1);
});
