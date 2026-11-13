import nodeTest from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// The future service owns this runtime requirement; plugin tests still run on Node 22.
const serviceSupported = Number(process.versions.node.split(".")[0]) >= 24;
const test = (name, fn) =>
  nodeTest(
    name,
    {
      skip: serviceSupported
        ? false
        : "Conversation service requires Node >=24",
    },
    fn,
  );
const { DatabaseSync } = serviceSupported ? await import("node:sqlite") : {};
const { ConversationStore } = serviceSupported
  ? await import("../src/conversation-store.mjs")
  : {};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-ledger-"));
  const file = join(dir, "conversations.sqlite");
  const db = new ConversationStore(file);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  for (const id of ["owner", "child", "peer"])
    db.registerAgent({ projectId: "p", agentId: id });
  for (const channelId of ["group", "private", "other-group"])
    db.registerChannel({
      projectId: "p",
      channelId,
      kind: channelId === "private" ? "private" : "group",
      mainAgentId: "owner",
    });
  const scope = (agentId = "owner", channelId = "group") => ({
    projectId: "p",
    channelId,
    agentId,
  });
  return { db, file, scope };
}
const input = (sourceKey, targetAgentId = "child", body = sourceKey) => ({
  sourceKey,
  targetAgentId,
  actorId: "human",
  body,
});

test("canonical ingestion and task creation survive restart without duplicate work", async (t) => {
  const f = await fixture(t);
  const first = f.db.append(f.scope(), input("external-1"));
  assert.equal(first.duplicate, false);
  assert.equal(
    f.db.append(f.scope(), input("external-1")).messageId,
    first.messageId,
  );
  f.db.close();
  const restarted = new ConversationStore(f.file);
  t.after(() => restarted.close());
  const again = restarted.append(f.scope(), input("external-1"));
  assert.equal(again.duplicate, true);
  assert.equal(again.taskId, first.taskId);
  assert.equal(restarted.read(f.scope()).items.length, 1);
});

test("child default context, explicit peer reads and channel boundaries are independent", async (t) => {
  const { db, scope } = await fixture(t);
  db.append(scope(), input("child-msg"));
  db.append(scope(), input("peer-msg", "peer"));
  db.append(scope("owner", "private"), input("private-msg"));
  db.append(scope("owner", "other-group"), input("other-group-msg"));
  assert.deepEqual(
    db.read(scope("child")).items.map((x) => x.body),
    ["child-msg"],
  );
  assert.equal(db.read(scope()).items.length, 2);
  assert.throws(() => db.read(scope("child"), { includePeers: true }), /scope/);
  assert.equal(
    db.read({ ...scope("child"), canReadPeers: true }, { includePeers: true })
      .items.length,
    2,
  );
  assert.throws(() => db.read({ ...scope(), projectId: "foreign" }), /scope/);
  const a = db.conversation(scope("child"));
  const b = db.conversation(scope("child", "private"));
  assert.notEqual(a.id, b.id);
});

test("invalid routes and conflicting duplicate content cannot partially mutate the ledger", async (t) => {
  const { db, scope } = await fixture(t);
  assert.throws(() => db.append(scope(), input("bad", "missing")), /agent/);
  assert.equal(db.read(scope()).items.length, 0);
  db.append(scope(), input("same"));
  assert.throws(
    () => db.append(scope(), input("same", "child", "changed")),
    /conflict/,
  );
  assert.equal(db.read(scope()).items.length, 1);
});

test("pagination preserves source order and message lookup enforces audience and agent view", async (t) => {
  const { db, scope } = await fixture(t);
  const a = db.append(scope(), input("one"));
  const b = db.append(scope(), input("two", "peer"));
  const page = db.read(scope(), { limit: 1 });
  assert.equal(page.items[0].id, a.messageId);
  assert.equal(
    db.read(scope(), { after: page.nextAfter, limit: 1 }).items[0].id,
    b.messageId,
  );
  assert.equal(db.message(scope("child"), a.messageId).body, "one");
  assert.throws(() => db.message(scope("child"), b.messageId), /scope/);
  assert.throws(
    () => db.message(scope("owner", "private"), a.messageId),
    /scope/,
  );
});

test("bounded context reads return a reference for oversized text without discarding the original", async (t) => {
  const { db, scope } = await fixture(t);
  const body = "完整正文".repeat(3000);
  const big = db.append(scope(), input("big", "child", body));
  db.append(scope(), input("following"));
  const page = db.read(scope(), { maxBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 4096);
  assert.equal(page.items[0].body, null);
  assert.equal(page.items[0].needsRead, true);
  assert.equal(db.message(scope(), big.messageId).body, body);
});

test("task insertion failure rolls back both message and conversation creation", async (t) => {
  const { db, scope, file } = await fixture(t);
  const inspect = new DatabaseSync(file);
  t.after(() => inspect.close());
  inspect.exec(
    "CREATE TRIGGER deny_tasks BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'injected failure'); END;",
  );
  assert.throws(() => db.append(scope(), input("atomic")), /injected failure/);
  assert.equal(
    inspect.prepare("SELECT count(*) AS n FROM messages").get().n,
    0,
  );
  assert.equal(
    inspect.prepare("SELECT count(*) AS n FROM conversations").get().n,
    0,
  );
  inspect.exec("DROP TRIGGER deny_tasks");
  assert.equal(db.append(scope(), input("atomic")).duplicate, false);
});

test("unknown schema versions fail closed without modifying the database", async (t) => {
  const { db, file } = await fixture(t);
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec("PRAGMA user_version=99");
  assert.throws(() => new ConversationStore(file), /schema version/);
  assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 99);
  raw.close();
});

test("invalid text cannot truncate stored content or collapse distinct agent identities", async (t) => {
  const { db, scope } = await fixture(t);
  assert.throws(
    () => db.registerAgent({ projectId: "p", agentId: "owner\0suffix" }),
    /identifier/,
  );
  assert.throws(
    () => db.append(scope(), input("nul-body", "child", "a\0b")),
    /body/,
  );
  assert.throws(
    () => db.append(scope(), input("invalid-unicode", "child", "\uD800")),
    /body/,
  );
  assert.equal(db.read(scope()).items.length, 0);
});
