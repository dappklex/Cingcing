import nodeTest from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// The future service owns this runtime requirement; plugin tests still run on Node 22.
const serviceSupported = Number(process.versions.node.split(".")[0]) >= 24;
const test = (name, fn, options = {}) =>
  nodeTest(
    name,
    {
      skip: serviceSupported
        ? false
        : "Conversation service requires Node >=24",
      ...options,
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

// Independent processes own the locks: the parent event loop remains available
// for controlled release. Exit/close events, never delays, prove peer teardown.
async function sqlitePeer(t, mode, file) {
  const { fork } = await import("node:child_process");
  const child = fork(
    new URL("./fixtures/sqlite-constructor-peer.mjs", import.meta.url),
    [mode, file],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  const phases = new Set(),
    waiters = new Map();
  let stderr = "",
    outcome;
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const error = new Error(
        `SQLite peer ${mode} closed ${code}/${signal}: ${stderr}`,
      );
      for (const { reject } of waiters.values()) reject(error);
      waiters.clear();
      if (code === 0) resolve(outcome);
      else reject(error);
    });
  });
  done.catch(() => {});
  child.on("message", (m) => {
    if (m.outcome) outcome = m;
    if (m.phase) {
      phases.add(m.phase);
      waiters.get(m.phase)?.resolve();
      waiters.delete(m.phase);
    }
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 12000);
  t.after(async () => {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await Promise.allSettled([done, closed]);
  });
  return {
    child,
    done,
    phase(name) {
      if (phases.has(name)) return Promise.resolve();
      if (child.exitCode !== null || child.signalCode !== null)
        return Promise.reject(
          new Error(`Peer exited before ${name}: ${stderr}`),
        );
      const p = new Promise((resolve, reject) =>
        waiters.set(name, { resolve, reject }),
      );
      p.catch(() => {});
      return p;
    },
  };
}

for (const mode of ["hold-update", "hold-ddl", "pending-commit"])
  test(
    `constructor waits for initial version read under ${mode}`,
    async (t) => {
      const f = await fixture(t);
      f.db.close();
      const seed = new DatabaseSync(f.file);
      seed.exec(
        "CREATE TABLE lock_probe(value INTEGER); INSERT INTO lock_probe VALUES(0)",
      );
      if (mode === "pending-commit")
        seed.exec(
          "DROP TABLE IF EXISTS managed_restricted_logins; DROP TABLE managed_delivery_capacity; DROP TABLE managed_deliveries; DROP TABLE managed_send_targets; DROP TABLE managed_enrollment_lifecycle; PRAGMA user_version=3",
        );
      seed.close();
      let reader, holder;
      if (mode === "pending-commit") {
        reader = new DatabaseSync(f.file);
        reader.exec("BEGIN; SELECT * FROM lock_probe");
        t.after(() => {
          try {
            reader.close();
          } catch {}
        });
        holder = await sqlitePeer(t, "open", f.file);
        await holder.phase("commit");
        // Confirm a real PENDING/EXCLUSIVE lock, rather than assuming COMMIT IPC
        // delivery alone proves SQLite has advanced from RESERVED to PENDING.
        const until = performance.now() + 2000;
        let locked = false;
        while (performance.now() < until) {
          const probe = await sqlitePeer(t, "probe", f.file);
          if ((await probe.done).outcome === "locked") {
            locked = true;
            break;
          }
        }
        assert.equal(locked, true, "writer must actually block new readers");
      } else {
        holder = await sqlitePeer(t, mode, f.file);
        await holder.phase("locked");
      }
      const contender = await sqlitePeer(t, "open", f.file);
      await contender.phase("reading");
      const release = setTimeout(() => {
        if (reader) reader.exec("COMMIT");
        else holder.child.send({ release: true });
      }, 150);
      t.after(() => clearTimeout(release));
      const settled = await Promise.allSettled([contender.done, holder.done]);
      for (const result of settled)
        assert.equal(result.status, "fulfilled", result.reason?.message);
      assert.equal(settled[0].value.outcome, "opened");
      assert.ok(
        settled[0].value.elapsed >= 100,
        "initial read should wait for the held lock",
      );
    },
    { timeout: 20000 },
  );

test("constructor closes the handle when initial version setup throws", async (t) => {
  const prepare = DatabaseSync.prototype.prepare,
    close = DatabaseSync.prototype.close;
  let closed = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (sql === "PRAGMA user_version")
      throw new Error("fake initial version failure");
    return prepare.call(this, sql);
  });
  t.mock.method(DatabaseSync.prototype, "close", function () {
    closed++;
    return close.call(this);
  });
  assert.throws(
    () => new ConversationStore(":memory:"),
    /fake initial version failure/,
  );
  assert.equal(closed, 1);
});

test("future version rejection preserves version schema and exact database bytes", async (t) => {
  const { readFile } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "cingcing-future-sqlite-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "future.sqlite"),
    raw = new DatabaseSync(file);
  raw.exec(
    "CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('fake'); PRAGMA user_version=99",
  );
  raw.close();
  const before = await readFile(file);
  assert.throws(
    () => new ConversationStore(file),
    /Unsupported conversation schema version/,
  );
  assert.deepEqual(await readFile(file), before);
  const after = new DatabaseSync(file);
  t.after(() => after.close());
  assert.equal(after.prepare("PRAGMA user_version").get().user_version, 99);
  assert.deepEqual(
    after
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map((r) => r.name),
    ["sentinel"],
  );
});
