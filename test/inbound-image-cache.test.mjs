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

test("pending real read FD prevents GC quota release and owner release until confirmed close", async (t) => {
  const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
  const gate = deferred(),
    entered = deferred();
  let fd;
  const f = await imageFixture(t, {
      pipeline: true,
      cacheFaults: async (point, detail) => {
        if (point === "read") {
          fd = detail?.fh;
          entered.resolve();
          await gate.promise;
        }
      },
    }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  const pending = f.cache.openValidated(r.mediaRefs[0], () => {});
  pending.catch(() => {});
  await entered.promise;
  try {
    assert.ok(f.catalog.stats().cleanupHolds > 0);
    assert.equal((await fd.stat()).size, PNG_BYTES.length);
    const reserved = f.catalog.stats().reservedBytes;
    f.clock.advance(86400000);
    await assert.rejects(f.cache.gc(), { code: "CLEANUP_UNCONFIRMED" });
    assert.equal(f.catalog.stats().reservedBytes, reserved);
    assert.equal(
      (await readdir(join(f.catalogDirectory, "cache", "blobs"))).length,
      2,
    );
    assert.equal((await fd.stat()).size, PNG_BYTES.length);
    await f.service.close();
    await assert.rejects(f.cache.close(), { code: "CLEANUP_UNCONFIRMED" });
    assert.throws(() => f.catalog.close(), { code: "CLEANUP_UNCONFIRMED" });
    assert.ok((await readFile(join(f.catalogDirectory, "owner"))).length > 0);
  } finally {
    gate.resolve();
    try {
      const out = await pending;
      out.dispose();
    } catch {}
  }
  if (fd) await assert.rejects(fd.stat(), { code: "EBADF" });
  assert.equal(f.cache.stats().pendingReads, 0);
  await f.cache.close();
  f.catalog.close();
});
for (const phase of ["read-open", "read-opened", "read-close"])
  test(`cache close fences ${phase} callbacks and retains pending ownership`, async (t) => {
    const { deferred } = await import("./helpers/inbound-image-fixtures.mjs");
    const gate = deferred(),
      entered = deferred();
    let published,
      opened = 0,
      fd;
    const f = await imageFixture(t, {
        pipeline: true,
        cacheFaults: async (point, detail) => {
          if (point === "read-opened") {
            opened++;
            fd = detail?.fh;
          }
          if (point === phase) {
            entered.resolve();
            await gate.promise;
          }
        },
      }),
      r = await f.receive();
    await f.service.ensure({ mediaRef: r.mediaRefs[0] });
    const pending = f.cache.openValidated(r.mediaRefs[0], () => {});
    pending.catch(() => {});
    try {
      assert.equal(
        await Promise.race([
          entered.promise.then(() => "paused"),
          pending.then((out) => {
            published = out;
            return "untracked publication";
          }),
        ]),
        "paused",
      );
      assert.equal(f.cache.stats().pendingReads, 1);
      assert.ok(f.catalog.stats().cleanupHolds > 0);
      const tick = () => new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        await Promise.race([
          f.cache.close().then(
            () => "closed",
            (e) => e.code,
          ),
          tick()
            .then(tick)
            .then(() => "blocked"),
        ]),
        "CLEANUP_UNCONFIRMED",
      );
      assert.throws(() => f.catalog.close(), { code: "CLEANUP_UNCONFIRMED" });
    } finally {
      gate.resolve();
      try {
        const out = await pending;
        out.dispose();
      } catch {}
      published?.dispose();
    }
    assert.equal(opened, phase === "read-open" ? 0 : 1);
    if (fd) await assert.rejects(fd.stat(), { code: "EBADF" });
    assert.equal(f.cache.stats().pendingReads, 0);
    await f.cache.close();
    f.catalog.close();
  });
for (const mode of ["reject", "false-ack"])
  test(`failed real FD close (${mode}) retains read until retry confirms physical close`, async (t) => {
    let handle,
      realClose,
      intercept = true;
    const f = await imageFixture(t, {
        pipeline: true,
        cacheFaults: async (point, detail) => {
          if (point === "read-opened" && intercept) {
            handle = detail.fh;
            realClose = handle.close.bind(handle);
            handle.close = async () => {
              if (mode === "reject") throw Error("private close failure");
            };
          }
        },
      }),
      r = await f.receive();
    await f.service.ensure({ mediaRef: r.mediaRefs[0] });
    try {
      await assert.rejects(
        f.cache.openValidated(r.mediaRefs[0], () => {}),
        { code: "CLEANUP_UNCONFIRMED" },
      );
      assert.equal((await handle.stat()).size, PNG_BYTES.length);
      assert.equal(f.cache.stats().pendingReads, 1);
      assert.ok(f.catalog.stats().cleanupHolds > 0);
    } finally {
      intercept = false;
      if (handle) handle.close = realClose;
      await f.cache.close().catch(() => {});
      await f.cache.drainReadCleanup?.();
      await f.cache.close();
      if (handle) await realClose();
    }
    assert.equal(f.cache.stats().pendingReads, 0);
    assert.equal(f.catalog.stats().cleanupHolds, 0);
    await assert.rejects(handle.stat(), { code: "EBADF" });
  });
test("published private buffers retain bounded ownership until disposal or synchronous close fence", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  const out = await f.cache.openValidated(r.mediaRefs[0], () => {});
  try {
    assert.equal(f.cache.stats().bufferLeases, 1);
    assert.ok(f.catalog.stats().cleanupHolds > 0);
    await assert.rejects(
      f.cache.openValidated(r.mediaRefs[0], () => {}),
      { code: "CAPACITY_EXCEEDED" },
    );
  } finally {
    out.dispose();
  }
  assert.equal(f.catalog.stats().cleanupHolds, 0);
  const next = await f.cache.openValidated(r.mediaRefs[0], () => {});
  await f.cache.close();
  assert.equal(f.cache.stats().bufferLeases, 0);
  assert.equal(f.catalog.stats().cleanupHolds, 0);
  assert.ok(next.bytes.every((b) => b === 0));
  assert.throws(() => next.checkCurrent(), { code: "CONTEXT_CHANGED" });
  next.dispose();
});
test("restart GC refuses substituted persisted blob inode and retains its accounting", async (t) => {
  const { rename, stat } = await import("node:fs/promises");
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  const metadata = f.catalog.cacheJob(r.mediaRefs[0]).files[0],
    file = join(f.catalogDirectory, "cache", "blobs", metadata.id),
    replacement = join(f.directory, "replacement");
  await f.service.close();
  await f.cache.close();
  f.catalog.close();
  await writeFile(replacement, "unknown regular replacement", { mode: 0o600 });
  const before = await stat(replacement);
  assert.equal(before.nlink, 1);
  assert.notEqual(before.ino, metadata.ino);
  await rename(replacement, file);
  await assert.rejects(f.restart(), { code: "CLEANUP_UNCONFIRMED" });
  assert.equal(await readFile(file, "utf8"), "unknown regular replacement");
  assert.equal((await stat(file)).ino, before.ino);
  assert.ok(f.catalog.stats().reservedBytes > 0);
  assert.equal(f.catalog.cacheJob(r.mediaRefs[0]).files[0].ino, metadata.ino);
});

test("two global read leases admit independent projects and reject a third until disposal", async (t) => {
  const { canonicalImage } = await import(
    "./helpers/inbound-image-fixtures.mjs"
  );
  const f = await imageFixture(t, { pipeline: true });
  const refs = [(await f.receive()).mediaRefs[0]];
  for (const id of ["p2", "p3"]) {
    const proof = await f.addProject(id);
    refs.push(
      (
        await f.receiveInProject(
          id,
          proof,
          canonicalImage({ messageId: id, eventId: id }),
        )
      ).mediaRefs[0],
    );
  }
  for (const ref of refs) await f.service.ensure({ mediaRef: ref });
  const first = await f.cache.openValidated(refs[0], () => {});
  let second, third;
  try {
    second = await f.cache.openValidated(refs[1], () => {});
    assert.equal(f.cache.stats().bufferLeases, 2);
    await assert.rejects(
      f.cache.openValidated(refs[2], () => {}),
      { code: "CAPACITY_EXCEEDED" },
    );
    first.dispose();
    third = await f.cache.openValidated(refs[2], () => {});
    assert.deepEqual(third.bytes, PNG_BYTES);
    assert.equal(f.catalog.stats().cleanupHolds, 2);
  } finally {
    first.dispose();
    second?.dispose();
    third?.dispose();
  }
  assert.equal(f.catalog.stats().cleanupHolds, 0);
});

test("failed real open surrenders only its own empty reservation", async (t) => {
  const f = await imageFixture(t, { pipeline: true });
  const r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  const tool = f.catalog
    .cacheJob(r.mediaRefs[0])
    .files.find((x) => x.role === "tool");
  await unlink(join(f.catalogDirectory, "cache", "blobs", tool.id));
  await assert.rejects(
    f.cache.openValidated(r.mediaRefs[0], () => {}),
    { code: "STORAGE_UNAVAILABLE" },
  );
  assert.equal(f.cache.stats().pendingReads, 0);
  assert.equal(f.catalog.stats().cleanupHolds, 0);
  assert.ok(f.catalog.stats().reservedBytes > 0);
});

test("reentrant close in final read check prevents publication after confirmed FD close", async (t) => {
  let armed = false,
    closeResult,
    publication,
    fh,
    heldAtClose;
  const f = await imageFixture(t, {
      pipeline: true,
      cacheFaults(point, detail) {
        if (point === "read-close") {
          armed = true;
          fh = detail.fh;
        }
      },
    }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  const pending = f.cache
    .openValidated(r.mediaRefs[0], () => {
      if (armed) {
        armed = false;
        heldAtClose = f.catalog.stats().cleanupHolds;
        closeResult = f.cache.close().then(
          () => "closed",
          (e) => e.code,
        );
      }
    })
    .then((out) => {
      publication = out;
      return out;
    });
  try {
    await assert.rejects(pending, { code: "CONTEXT_CHANGED" });
    assert.equal(await closeResult, "CLEANUP_UNCONFIRMED");
    assert.ok(heldAtClose > 0);
    await assert.rejects(fh.stat(), { code: "EBADF" });
    assert.equal(f.cache.stats().pendingReads, 0);
    assert.equal(f.cache.stats().bufferLeases, 0);
    assert.equal(f.catalog.stats().cleanupHolds, 0);
    assert.ok(f.catalog.stats().reservedBytes > 0);
    await f.cache.close();
  } finally {
    publication?.dispose();
  }
});

test("published current check rejects reentrant disposal and zeros its owned buffer", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  let armed = false;
  const out = await f.cache.openValidated(r.mediaRefs[0], () => {
    if (armed) out.dispose();
  });
  try {
    assert.deepEqual(out.bytes, PNG_BYTES);
    assert.ok(f.catalog.stats().cleanupHolds > 0);
    armed = true;
    assert.throws(() => out.checkCurrent(), { code: "CONTEXT_CHANGED" });
    assert.ok(out.bytes.every((b) => b === 0));
    assert.equal(f.cache.stats().bufferLeases, 0);
    assert.equal(f.catalog.stats().cleanupHolds, 0);
  } finally {
    out.dispose();
  }
});
