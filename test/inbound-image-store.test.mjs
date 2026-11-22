import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  readFile,
  writeFile,
  stat,
  symlink,
  link,
  readdir,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  imageFixture,
  canonicalImage,
  privateManifest,
  fakeClock,
} from "./helpers/inbound-image-fixtures.mjs";
import { openInboundImageCatalog } from "../src/inbound-image-store.mjs";

async function temp(t) {
  const d = await mkdtemp(join(tmpdir(), "cingcing-image-store-"));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}
for (const mode of ["missing", "unusable"])
  test(`unavailable builtin SQLite (${mode}) yields fixed capability error without files`, async (t) => {
    const d = await temp(t),
      url = new URL("../src/inbound-image-store.mjs", import.meta.url).href;
    const code = `import {registerHooks} from 'node:module';registerHooks({resolve(s,c,n){if(s==='node:sqlite'){${mode === "missing" ? "throw Error('private builtin missing')" : "return {url:'data:text/javascript,export class DatabaseSync { constructor(){throw Error(123)} }',shortCircuit:true}"}}return n(s,c)}});const {openInboundImageCatalog}=await import(${JSON.stringify(url)});try{await openInboundImageCatalog({directory:${JSON.stringify(d)},clock:{now:()=>1,wallNow:()=>1}});process.exitCode=2}catch(e){console.log(e.code);}`;
    assert.equal(
      execFileSync(process.execPath, ["--input-type=module", "-e", code], {
        encoding: "utf8",
      }).trim(),
      "CAPABILITY_UNAVAILABLE",
    );
    assert.deepEqual(await readdir(d), []);
  });
test("private catalog uses DELETE, bounded pages and private regular files; second owner cannot open", async (t) => {
  const f = await imageFixture(t);
  await f.receive();
  const db = new DatabaseSync(join(f.catalogDirectory, "catalog.sqlite"), {
    readOnly: true,
  });
  t.after(() => db.close());
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
  assert.ok(db.prepare("PRAGMA page_count").get().page_count <= 8192);
  assert.equal((await stat(f.catalogDirectory)).mode & 0o777, 0o700);
  for (const name of await readdir(f.catalogDirectory))
    assert.equal(
      (await stat(join(f.catalogDirectory, name))).mode & 0o777,
      0o600,
    );
  await assert.rejects(
    openInboundImageCatalog({ directory: f.catalogDirectory, clock: f.clock }),
    { code: "STORAGE_UNAVAILABLE" },
  );
});
test("stale owner marker is never adopted or removed", async (t) => {
  const d = await temp(t);
  await writeFile(join(d, "owner"), "dead process private marker", {
    mode: 0o600,
  });
  await assert.rejects(
    openInboundImageCatalog({ directory: d, clock: fakeClock() }),
    { code: "STORAGE_UNAVAILABLE" },
  );
  assert.equal(
    await readFile(join(d, "owner"), "utf8"),
    "dead process private marker",
  );
});
for (const name of ["catalog.sqlite", "hmac.key", "owner"])
  test(`symlink ${name} refused without modifying outside file`, async (t) => {
    const base = await temp(t),
      outside = join(base, "outside"),
      directory = join(base, "media");
    await writeFile(outside, "private sentinel");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(directory);
    await symlink(outside, join(directory, name));
    await assert.rejects(
      openInboundImageCatalog({ directory, clock: fakeClock() }),
    );
    assert.equal(await readFile(outside, "utf8"), "private sentinel");
  });
test("hardlinked key is refused and unavailable old key is not regenerated", async (t) => {
  const f = await imageFixture(t);
  await f.receive();
  await f.service.close();
  f.catalog.close();
  const key = join(f.catalogDirectory, "hmac.key"),
    backup = join(f.directory, "key-copy");
  await link(key, backup);
  await assert.rejects(
    openInboundImageCatalog({ directory: f.catalogDirectory, clock: f.clock }),
    { code: "STORAGE_UNAVAILABLE" },
  );
  await unlink(key);
  await assert.rejects(
    openInboundImageCatalog({ directory: f.catalogDirectory, clock: f.clock }),
    { code: "SOURCE_UNAVAILABLE" },
  );
  assert.ok(!(await readdir(f.catalogDirectory)).includes("hmac.key"));
});
for (const name of ["catalog.sqlite-wal", "catalog.sqlite-shm"])
  test(`unexpected ${name} refuses catalog open`, async (t) => {
    const d = await temp(t);
    await writeFile(join(d, name), "");
    await assert.rejects(
      openInboundImageCatalog({ directory: d, clock: fakeClock() }),
      { code: "STORAGE_UNAVAILABLE" },
    );
  });
test("unsupported schema fails closed preserving every old row and owner cleanup", async (t) => {
  const d = await temp(t),
    db = new DatabaseSync(join(d, "catalog.sqlite"));
  db.exec(
    "PRAGMA user_version=4;CREATE TABLE sentinel(v);INSERT INTO sentinel VALUES(17)",
  );
  db.close();
  await assert.rejects(
    openInboundImageCatalog({ directory: d, clock: fakeClock() }),
    { code: "STORAGE_UNAVAILABLE" },
  );
  const check = new DatabaseSync(join(d, "catalog.sqlite"));
  assert.equal(check.prepare("select v from sentinel").get().v, 17);
  check.close();
  assert.ok(!(await readdir(d)).includes("owner"));
});
for (const [limit, value] of [
  ["maxAnchors", 2],
  ["maxProjectAnchors", 2],
  ["maxAssets", 2],
  ["maxJobs", 2],
  ["maxTombstones", 2],
])
  test(`${limit} exact capacity blocks new identities and tombstone slots never evict`, async (t) => {
    const f = await imageFixture(t, { limits: { [limit]: value } });
    const a = await f.receive();
    f.service.retract({
      projectId: "p",
      localInboundId: a.row.id,
      sourceGeneration: 1,
    });
    await f.receive(canonicalImage({ messageId: "om-2", eventId: "ev-2" }));
    assert.throws(
      () => f.capture(canonicalImage({ messageId: "om-3", eventId: "ev-3" })),
      { code: "CAPACITY_EXCEEDED" },
    );
    assert.equal(f.catalog.stats().anchors, 2);
    assert.equal(f.catalog.stats().tombstoneSlots, 2);
    assert.throws(() => f.capture(canonicalImage()), {
      code: "SOURCE_UNAVAILABLE",
    });
  });
for (const limit of ["maxPending", "maxProjectPending"])
  test(`${limit} pending limit releases active slot on expiry but retains source identity`, async (t) => {
    const f = await imageFixture(t, { limits: { [limit]: 1 } });
    f.capture();
    assert.throws(
      () => f.capture(canonicalImage({ messageId: "om-2", eventId: "ev-2" })),
      { code: "CAPACITY_EXCEEDED" },
    );
    f.clock.advance(30000);
    f.capture(canonicalImage({ messageId: "om-2", eventId: "ev-2" }));
    assert.equal(f.catalog.stats().anchors, 2);
    assert.equal(f.catalog.stats().pending, 1);
    assert.throws(() => f.capture(canonicalImage()), {
      code: "SOURCE_UNAVAILABLE",
    });
  });
test("body bytes and four-image maximum reject before any identity allocation", async (t) => {
  const f = await imageFixture(t, { limits: { maxBodyBytes: 1024 } });
  const c = canonicalImage({
    messageType: "post",
    parts: [
      { type: "text", text: "界".repeat(400) },
      { type: "image", index: 0 },
    ],
  });
  assert.throws(() => f.capture(c), { code: "CAPACITY_EXCEEDED" });
  assert.equal(f.catalog.stats().anchors, 0);
  const imgs = Array.from({ length: 5 }, (_, index) => ({
    type: "image",
    index,
  }));
  assert.throws(
    () =>
      f.capture(
        canonicalImage({ parts: imgs }),
        privateManifest(["a", "b", "c", "d", "e"]),
      ),
    { code: "CAPACITY_EXCEEDED" },
  );
  assert.equal(f.catalog.stats().anchors, 0);
});
test("bad limit overrides cannot enlarge production budgets", async (t) => {
  const d = await temp(t);
  for (const limits of [
    { maxAnchors: 4001 },
    { unknown: 1 },
    { maxBodyBytes: 0 },
    { maxPending: 1.5 },
  ])
    await assert.rejects(
      openInboundImageCatalog({ directory: d, clock: fakeClock(), limits }),
      { code: "INVALID_INPUT" },
    );
});
test("catalog transaction failure rolls back pending row and closes admission", async (t) => {
  let fail = false;
  const f = await imageFixture(t, {
    faults(point) {
      if (fail && point === "reserve") throw Error("private disk failed");
    },
  });
  fail = true;
  assert.throws(() => f.capture(), { code: "STORAGE_UNAVAILABLE" });
  assert.equal(f.catalog.stats().anchors, 0);
  assert.equal(f.catalog.stats().assets, 0);
});
test("observation transaction rollback never publishes refs", async (t) => {
  let fail = false;
  const f = await imageFixture(t, {
    faults(point) {
      if (fail && point === "observe") throw Error("private commit failed");
    },
  });
  const w = f.capture(),
    row = await f.commit();
  fail = true;
  await assert.rejects(f.observe(w, row), { code: "STORAGE_UNAVAILABLE" });
  assert.equal(f.catalog.stats().assets, 0);
});
test("failed tombstone write fences local publication even after source restored", async (t) => {
  let fail = false;
  const f = await imageFixture(t, {
    faults(point) {
      if (fail && point === "invalidate")
        throw Error("private tombstone failed");
    },
  });
  const r = await f.receive();
  fail = true;
  await f.mutate((s) => {
    s.messages[0].source.chatId = "other";
  });
  await f.mutate((s) => {
    s.messages[0].source.chatId = "chat-private";
  });
  await assert.rejects(f.observe(r.witness, r.row), {
    code: "CONTEXT_CHANGED",
  });
});
test("committed invalidation is visible through a second SQLite connection", async (t) => {
  const f = await imageFixture(t),
    r = await f.receive(),
    db = new DatabaseSync(join(f.catalogDirectory, "catalog.sqlite"), {
      readOnly: true,
    });
  t.after(() => db.close());
  f.service.retract({
    projectId: "p",
    localInboundId: r.row.id,
    sourceGeneration: 1,
  });
  assert.equal(
    db.prepare("select count(*) n from tombstones where invalidated=1").get().n,
    1,
  );
});
test("version-one malformed catalog fails at open with a fixed error", async (t) => {
  const d = await temp(t),
    db = new DatabaseSync(join(d, "catalog.sqlite"));
  db.exec("PRAGMA user_version=1;CREATE TABLE unrelated(v)");
  db.close();
  await writeFile(join(d, "hmac.key"), Buffer.alloc(32), { mode: 0o600 });
  await assert.rejects(
    openInboundImageCatalog({ directory: d, clock: fakeClock() }),
    { code: "STORAGE_UNAVAILABLE" },
  );
});
test("catalog direct invalid arguments return safe codes rather than SQL bindings/prose", async (t) => {
  const f = await imageFixture(t);
  for (const invoke of [
    () => f.catalog.source({ privateMarker: "secret" }),
    () => f.catalog.lookup({ privateMarker: "secret" }),
  ])
    assert.throws(
      invoke,
      (e) => e.code === "INVALID_INPUT" && !e.message.includes("secret"),
    );
});
test("canonical UTF8 body exact limit passes and one extra byte rejects without reservation", async (t) => {
  const c = canonicalImage(),
    n = Buffer.byteLength(JSON.stringify(c));
  const a = await imageFixture(t, { limits: { maxBodyBytes: n } });
  assert.equal((await a.receive(c)).state, "observed");
  const b = await imageFixture(t, { limits: { maxBodyBytes: n - 1 } });
  assert.throws(() => b.capture(c), { code: "CAPACITY_EXCEEDED" });
  assert.equal(b.catalog.stats().anchors, 0);
});
test("transaction byte budget prevents admission and private reason/body errors do not leak", async (t) => {
  const f = await imageFixture(t, { limits: { maxTransactionBytes: 128 } });
  assert.throws(
    () => f.capture(),
    (e) =>
      e.code === "CAPACITY_EXCEEDED" &&
      !e.message.includes("secret-resource-key"),
  );
  assert.equal(f.catalog.stats().anchors, 0);
});
test("bootstrap failure rolls back all catalog tables and releases only owned marker", async (t) => {
  const d = await temp(t);
  await assert.rejects(
    openInboundImageCatalog({
      directory: d,
      clock: fakeClock(),
      faults(point) {
        if (point === "bootstrap") throw Error("private bootstrap");
      },
    }),
    { code: "STORAGE_UNAVAILABLE" },
  );
  const db = new DatabaseSync(join(d, "catalog.sqlite"));
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 0);
  assert.equal(
    db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get()
      .n,
    0,
  );
  db.close();
  assert.ok(!(await readdir(d)).includes("owner"));
});
test("unconfirmed catalog close retains owner marker and rejects new owner until retry confirms", async (t) => {
  let failing = true;
  const f = await imageFixture(t, {
    faults(point) {
      if (point === "close" && failing) throw Error("private close error");
    },
  });
  await f.service.close();
  assert.throws(() => f.catalog.close(), { code: "STORAGE_UNAVAILABLE" });
  await assert.rejects(
    openInboundImageCatalog({ directory: f.catalogDirectory, clock: f.clock }),
    { code: "STORAGE_UNAVAILABLE" },
  );
  failing = false;
  f.catalog.close();
});

test("smaller trusted identifier budget rejects oversized private key before reserving source", async (t) => {
  const f = await imageFixture(t, { limits: { maxIdBytes: 64 } });
  assert.throws(
    () => f.capture(canonicalImage(), privateManifest(["x".repeat(65)])),
    { code: "SOURCE_UNAVAILABLE" },
  );
  assert.equal(f.catalog.stats().anchors, 0);
  const result = await f.receive(
    canonicalImage(),
    privateManifest(["x".repeat(64)]),
  );
  assert.equal(result.state, "observed");
});
test("catalog database headroom denies admission before physical page budget is reached", async (t) => {
  const f = await imageFixture(t, {
    limits: { maxDatabaseBytes: 131072, emergencyBytes: 65536 },
  });
  assert.throws(() => f.capture(), { code: "CAPACITY_EXCEEDED" });
  assert.equal(f.catalog.stats().anchors, 0);
  assert.ok(
    (await stat(join(f.catalogDirectory, "catalog.sqlite"))).size <= 131072,
  );
});
test("control and journal budgets cannot be too small for their bounded formats", async (t) => {
  const d = await temp(t);
  for (const limits of [{ maxJournalBytes: 4096 }, { maxControlBytes: 32 }])
    await assert.rejects(
      openInboundImageCatalog({ directory: d, clock: fakeClock(), limits }),
      { code: "INVALID_INPUT" },
    );
});

test("actual permission failure releasing owner can be retried after SQL is closed", async (t) => {
  const { chmod } = await import("node:fs/promises");
  const f = await imageFixture(t),
    owner = join(f.catalogDirectory, "owner");
  const marker = await readFile(owner, "utf8");
  await f.service.close();
  await chmod(f.catalogDirectory, 0o500);
  try {
    // Confirm this user's real filesystem rejects unlink, not only an injected error.
    await assert.rejects(
      unlink(owner),
      (e) => e.code === "EACCES" || e.code === "EPERM",
    );
    assert.throws(() => f.catalog.close(), { code: "STORAGE_UNAVAILABLE" });
    assert.equal(await readFile(owner, "utf8"), marker);
    assert.throws(() => f.catalog.stats(), { code: "CONTEXT_CHANGED" });
  } finally {
    await chmod(f.catalogDirectory, 0o700);
  }
  f.catalog.close();
  await assert.rejects(readFile(owner), { code: "ENOENT" });
  const next = await openInboundImageCatalog({
    directory: f.catalogDirectory,
    clock: f.clock,
  });
  try {
    const nextMarker = await readFile(owner, "utf8");
    f.catalog.close();
    assert.equal(await readFile(owner, "utf8"), nextMarker);
  } finally {
    next.close();
  }
});
