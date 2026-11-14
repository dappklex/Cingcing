import test from "node:test";
import assert from "node:assert/strict";
import {
  readdir,
  readFile,
  writeFile,
  symlink,
  unlink,
  link,
} from "node:fs/promises";
import { join } from "node:path";
import { imageFixture, PNG_BYTES } from "./helpers/inbound-image-fixtures.mjs";
test("cache holds only normalized and tool renditions; same-FD read detects corruption", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  assert.equal(f.cache.stats().stagingFiles, 0);
  const out = await f.cache.openValidated(r.mediaRefs[0], () => {});
  assert.deepEqual(out.bytes, PNG_BYTES);
  out.dispose();
  const blobs = await readdir(join(f.catalogDirectory, "cache", "blobs"));
  assert.equal(blobs.length, 2);
  for (const name of blobs)
    await writeFile(
      join(f.catalogDirectory, "cache", "blobs", name),
      "tampered",
    );
  await assert.rejects(f.cache.openValidated(r.mediaRefs[0], () => {}));
});
test("GC fences TTL before unlink and retries failed physical cleanup without releasing quota", async (t) => {
  let fail = false;
  const f = await imageFixture(t, {
      pipeline: true,
      cacheFaults(point) {
        if (fail && point === "unlink") throw Error("disk denied");
      },
    }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  fail = true;
  f.clock.advance(86400000);
  await assert.rejects(f.cache.gc());
  assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
  assert.ok(f.catalog.stats().reservedBytes > 0);
  fail = false;
  await f.cache.gc();
  assert.equal(f.catalog.stats().reservedBytes, 0);
});
for (const point of ["write", "fsync", "rename", "dirsync"])
  test(`cache ${point} failure never publishes ready`, async (t) => {
    const f = await imageFixture(t, {
        pipeline: true,
        cacheFaults(at) {
          if (at === point)
            throw Object.assign(Error("private IO"), { code: "ENOSPC" });
        },
      }),
      r = await f.receive();
    await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }));
    assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
  });
test("catalog finish rollback leaves accounted orphan and no ready reference", async (t) => {
  let fail = false;
  const f = await imageFixture(t, {
      pipeline: true,
      faults(point) {
        if (fail && point === "cache-finish") throw Error("private DB failure");
      },
    }),
    r = await f.receive();
  fail = true;
  await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }));
  assert.ok(f.catalog.stats().reservedBytes > 0);
});
test("ready cache quarantines across clean restart; no historical transport replay", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  const count = f.transport.requests.length;
  await f.restart();
  await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }));
  assert.equal(f.transport.requests.length, count);
  await f.cache.gc();
  assert.equal(f.catalog.stats().reservedBytes, 0);
});

test("raw plus normalized files must be physically removed before tool staging can start", async (t) => {
  const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
  const gate = deferred(),
    entered = deferred();
  const f = await imageFixture(t, {
      pipeline: true,
      cacheFaults: async (point, file) => {
        if (point === "unlink" && file.role === "raw") {
          entered.resolve();
          await gate.promise;
        }
      },
    }),
    r = await f.receive();
  const pending = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  await entered.promise;
  assert.equal(f.cache.stats().stagingFiles, 2);
  assert.equal(f.decoder.calls, 1);
  gate.resolve();
  assert.equal((await pending).state, "ready");
  assert.equal(f.decoder.calls, 2);
});
test("two active jobs reach exactly four staging files, never a third file per job", async (t) => {
  const f = await imageFixture(t, { pipeline: true });
  const a = await f.receive(),
    route = await f.addProject("p2"),
    b = await f.receiveInProject("p2", route, {
      ...a.row.source,
      messageType: "image",
      mentions: [],
      parts: [{ type: "image", index: 0 }],
      messageId: "b",
      eventId: "b",
    });
  f.decoder.pause("decode");
  const one = f.service.ensure({ mediaRef: a.mediaRefs[0] }),
    two = f.service.ensure({ mediaRef: b.mediaRefs[0] });
  await f.decoder.waitForCalls(2);
  assert.equal(f.cache.stats().stagingFiles, 4);
  f.decoder.resume("decode");
  await Promise.all([one, two]);
  assert.equal(f.cache.stats().stagingFiles, 0);
});
for (const cap of ["maxGlobalBytes", "maxProjectBytes"])
  test(`${cap} exact reservation fits and one less denies admission`, async (t) => {
    const size = PNG_BYTES.length,
      reservation = size * 3;
    const good = await imageFixture(t, {
        pipeline: true,
        limits: { maxImageBytes: size, maxToolBytes: size, [cap]: reservation },
      }),
      r = await good.receive();
    assert.equal(
      (await good.service.ensure({ mediaRef: r.mediaRefs[0] })).state,
      "ready",
    );
    const bad = await imageFixture(t, {
        pipeline: true,
        limits: {
          maxImageBytes: size,
          maxToolBytes: size,
          [cap]: reservation - 1,
        },
      }),
      s = await bad.receive();
    await assert.rejects(bad.service.ensure({ mediaRef: s.mediaRefs[0] }), {
      code: "CAPACITY_EXCEEDED",
    });
    assert.equal(bad.transport.requests.length, 0);
  });
test("ready result cannot survive fixed asset TTL in the same download object", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  f.clock.advance(86400000);
  await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }), {
    code: "IMAGE_UNAVAILABLE",
  });
  assert.equal(f.transport.requests.length, 2);
});
for (const kind of ["symlink", "hardlink"])
  test(`private ready cache refuses ${kind} without reading external data`, async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      r = await f.receive();
    await f.service.ensure({ mediaRef: r.mediaRefs[0] });
    const job = f.catalog.cacheJob(r.mediaRefs[0]),
      meta = job.files.find((x) => x.role === "tool"),
      file = join(f.catalogDirectory, "cache", "blobs", meta.id),
      other = join(f.directory, "external");
    if (kind === "symlink") {
      await unlink(file);
      await writeFile(other, "outside secret");
      await symlink(other, file);
    } else await link(file, other);
    try {
      await assert.rejects(f.cache.openValidated(r.mediaRefs[0], () => {}));
    } finally {
      if (kind === "symlink") {
        await unlink(file);
        await writeFile(file, PNG_BYTES);
      } else await unlink(other);
    }
  });
test("durable ready commit followed by lost response queries same receipt without replay", async (t) => {
  const f = await imageFixture(t, {
      pipeline: true,
      faults(point) {
        if (point === "cache-finish-response")
          throw Error("lost private receipt");
      },
    }),
    r = await f.receive();
  assert.equal(
    (await f.service.ensure({ mediaRef: r.mediaRefs[0] })).state,
    "ready",
  );
  assert.equal(
    (await f.service.ensure({ mediaRef: r.mediaRefs[0] })).state,
    "ready",
  );
  assert.equal(f.transport.requests.length, 2);
});

test("message aggregate raw quota admits exactly two small images and rejects one-byte smaller cap", async (t) => {
  const { canonicalImage, privateManifest } = await import(
      "./helpers/inbound-image-fixtures.mjs"
    ),
    n = PNG_BYTES.length;
  const c = canonicalImage({
    messageType: "post",
    parts: [
      { type: "image", index: 0 },
      { type: "image", index: 1 },
    ],
  });
  for (const cap of [n * 2, n * 2 - 1]) {
    const f = await imageFixture(t, {
        pipeline: true,
        limits: { maxImageBytes: n, maxToolBytes: n, maxMessageBytes: cap },
      }),
      r = await f.receive(c, privateManifest(["key-a", "key-b"]));
    await f.service.ensure({ mediaRef: r.mediaRefs[0] });
    if (cap === n * 2)
      assert.equal(
        (await f.service.ensure({ mediaRef: r.mediaRefs[1] })).state,
        "ready",
      );
    else
      await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[1] }), {
        code: "CAPACITY_EXCEEDED",
      });
  }
});
test("same open descriptor read is rehashed so post-validation writes cannot reach publication", async (t) => {
  let corrupt = false,
    file;
  const f = await imageFixture(t, {
      pipeline: true,
      cacheFaults: async (point) => {
        if (point === "read" && corrupt)
          await writeFile(file, Buffer.alloc(PNG_BYTES.length));
      },
    }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  file = join(
    f.catalogDirectory,
    "cache",
    "blobs",
    f.catalog.cacheJob(r.mediaRefs[0]).files.find((x) => x.role === "tool").id,
  );
  corrupt = true;
  await assert.rejects(
    f.cache.openValidated(r.mediaRefs[0], () => {}),
    { code: "STORAGE_UNAVAILABLE" },
  );
});

test("symlink staging parent is refused before any outside file is created", async (t) => {
  const { mkdir, rename } = await import("node:fs/promises");
  let f,
    changed = false,
    outsideWasUsed = false;
  f = await imageFixture(t, {
    pipeline: true,
    cacheFaults: async (point) => {
      if (
        point === "write" &&
        changed &&
        (await readdir(join(f.directory, "outside"))).length
      )
        outsideWasUsed = true;
      if (point === "create" && !changed) {
        changed = true;
        await mkdir(join(f.directory, "outside"));
        await rename(
          join(f.catalogDirectory, "cache", "staging"),
          join(f.catalogDirectory, "cache", "original-staging"),
        );
        await symlink(
          join(f.directory, "outside"),
          join(f.catalogDirectory, "cache", "staging"),
        );
      }
    },
  });
  const r = await f.receive();
  try {
    await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }));
    assert.equal(outsideWasUsed, false);
    assert.deepEqual(await readdir(join(f.directory, "outside")), []);
  } finally {
    if (changed) {
      await unlink(join(f.catalogDirectory, "cache", "staging"));
      await rename(
        join(f.catalogDirectory, "cache", "original-staging"),
        join(f.catalogDirectory, "cache", "staging"),
      );
    }
  }
});
test("staging two-file exact capacity works and one-slot cap rejects extra file", async (t) => {
  for (const maxStagingFiles of [2, 1]) {
    const f = await imageFixture(t, {
        pipeline: true,
        limits: { maxStagingFiles },
      }),
      r = await f.receive();
    if (maxStagingFiles === 2)
      assert.equal(
        (await f.service.ensure({ mediaRef: r.mediaRefs[0] })).state,
        "ready",
      );
    else
      await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }), {
        code: "CAPACITY_EXCEEDED",
      });
  }
});

test("reopen reclaims known old-boot staged files before accepting new cache work", async (t) => {
  const { rename } = await import("node:fs/promises");
  const { DatabaseSync } = await import("node:sqlite");
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  const job = f.catalog.cacheJob(r.mediaRefs[0]),
    file = job.files[0];
  await f.service.close();
  await f.cache.close();
  f.catalog.close();
  await rename(
    join(f.catalogDirectory, "cache", "blobs", file.id),
    join(f.catalogDirectory, "cache", "staging", file.id),
  );
  const db = new DatabaseSync(join(f.catalogDirectory, "catalog.sqlite"));
  const record = JSON.parse(
    db
      .prepare("select cache_record from jobs where asset_ref=?")
      .get(r.mediaRefs[0]).cache_record,
  );
  record.phase = "active";
  record.files[0].location = "staging";
  db.prepare("update jobs set cache_record=? where asset_ref=?").run(
    JSON.stringify(record),
    r.mediaRefs[0],
  );
  db.close();
  const before = f.transport.requests.length;
  await f.restart();
  assert.deepEqual(
    await readdir(join(f.catalogDirectory, "cache", "staging")),
    [],
  );
  assert.equal(f.catalog.stats().reservedBytes, 0);
  assert.equal(f.transport.requests.length, before);
});
test("stop returns cleanup uncertainty promptly while a physical unlink is still pending", async (t) => {
  const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
  const gate = deferred(),
    entered = deferred();
  const f = await imageFixture(t, {
      pipeline: true,
      cacheFaults: async (point) => {
        if (point === "unlink") {
          entered.resolve();
          await gate.promise;
        }
      },
    }),
    r = await f.receive();
  f.decoder.options.patch = { frames: 2 };
  const pending = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  pending.catch(() => {});
  await entered.promise;
  const close = f.service.close().then(
    () => "closed",
    (e) => e.code,
  );
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(
      await Promise.race([
        close,
        tick()
          .then(tick)
          .then(tick)
          .then(() => "blocked"),
      ]),
      "CLEANUP_UNCONFIRMED",
    );
    assert.ok(f.catalog.stats().cleanupHolds > 0);
  } finally {
    gate.resolve();
    await f.drain();
    await assert.rejects(pending);
  }
});

test("bounded GC timer starts expiry collection and is fenced by cache close", async (t) => {
  const f = await imageFixture(t, {
      pipeline: true,
      limits: { assetTtlMs: 1000, gcIntervalMs: 1000 },
    }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  f.clock.advance(1000);
  assert.equal(f.cache.stats().gcRunning, true);
  await f.cache.drainGc();
  assert.equal(f.catalog.stats().reservedBytes, 0);
  assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
  await f.service.close();
  await f.cache.close();
  f.catalog.close();
  f.clock.advance(60000);
  await f.cache.drainGc();
  assert.equal(f.cache.stats().gcRunning, false);
});
