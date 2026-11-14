// Manual only: node --test --test-concurrency=1 scripts/fixtures/native-image-arena.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
const moduleUnderTest = () =>
  import("../qualify-native-image-arena.mjs").catch(() => ({}));
test("exit latch refuses kill ACK and missing input/output pipe closure", async () => {
  const m = await moduleUnderTest();
  assert.equal(typeof m.createArenaExitLatch, "function");
  const l = m.createArenaExitLatch();
  for (const e of ["kill", "process", "stdout", "stderr", "input3", "output4"])
    l.observe(e);
  assert.equal(l.ready(), false);
  l.observe("exit");
  assert.equal(l.ready(), true);
  const p = m.createArenaExitLatch();
  for (const e of ["exit", "process", "stdout", "stderr", "input3"])
    p.observe(e);
  assert.equal(p.ready(), false);
  p.observe("output4");
  assert.equal(p.ready(), true);
  p.observe("exit");
  assert.equal(p.ready(), true);
  const unknown = m.createArenaExitLatch();
  for (const e of [
    "spawn_error",
    "process",
    "stdout",
    "stderr",
    "input3",
    "output4",
  ])
    unknown.observe(e);
  assert.equal(unknown.ready(), false);
});
test("numeric protocol rejects spoofed cases, unknown keys and lossy size values before use", async () => {
  const m = await moduleUnderTest();
  assert.equal(typeof m.parseArenaFrame, "function");
  assert.deepEqual(
    m.parseArenaFrame('{"v":1,"caseId":1,"event":6,"values":[1]}', 1),
    { v: 1, caseId: 1, event: 6, values: [1] },
  );
  for (const line of [
    '{"v":1,"caseId":2,"event":6,"values":[1]}',
    '{"v":1,"caseId":1,"event":99,"values":[]}',
    '{"v":1,"caseId":1,"event":6,"values":["PRIVATE"]}',
    '{"v":1,"caseId":1,"event":6,"values":[1],"unknown":1}',
    '{"v":1,"caseId":1,"event":6,"values":[9007199254740992]}',
    '{"v":1,"caseId":1,"event":2,"values":[268435456,1,0,0,268435328,0,1,0]}',
    "x".repeat(513),
  ])
    assert.throws(() => m.parseArenaFrame(line, 1), { code: "INVALID_FRAME" });
});
test("complete serial native arena matrix preserves expected failures and actual cleanup", async (t) => {
  const m = await moduleUnderTest();
  assert.equal(typeof m.createArenaExperiment, "function");
  const h = await m.createArenaExperiment();
  t.after(() => h.cleanup());
  await assert.rejects(h.runCase("../../other"), { code: "INVALID_CASE" });
  const rows = [];
  for (const name of m.ARENA_CASES.map((c) => c.name)) {
    const pending = h.runCase(name);
    if (name === "late-child") {
      await assert.rejects(h.runCase("exact-fit"), { code: "CHILD_BUSY" });
      await assert.rejects(h.cleanup(), { code: "CLEANUP_UNCONFIRMED" });
    }
    const r = await pending;
    rows.push(r);
    assert.equal(
      r.code,
      m.ARENA_CASES.find((c) => c.name === name).expected,
      name,
    );
    assert.equal(r.exitObserved, true, name);
    assert.equal(r.processClosed, true, name);
    assert.equal(r.allCapturedFdsClosed, true, name);
    assert.ok(r.frameCount <= 64);
    assert.ok(r.outputBytes <= 65536);
    assert.equal(r.prototypeOnly, true);

    if (r.stats?.mapped_bytes) {
      assert.equal(r.stats.mapped_bytes, 268435456);
      assert.equal(
        128 + r.stats.live_span_bytes + r.stats.free_span_bytes,
        268435456,
      );
      assert.ok(r.stats.peak_live_span_bytes <= 268435328);
    }
  }
  assert.equal(rows.length, 59);
  const get = (name) => rows.find((r) => r.case === name);
  assert.equal(get("exact-fit").payloadBytes, 268435264);
  assert.equal(get("exact-fit").stats.peak_live_span_bytes, 268435328);
  assert.equal(get("exact-plus-one").stats.live_blocks, 0);
  assert.equal(get("realloc-peak").resizeCode, "ARENA_EXHAUSTED");
  assert.equal(get("realloc-peak").oldDataPreserved, true);
  assert.equal(get("realloc-success").stats.peak_live_span_bytes, 25165952);
  assert.equal(get("io-transcript").outputBytes, 32768);
  assert.equal(get("io-transcript").outputChecksum, 4177920);
  assert.equal(get("leak-close").logicalCloseCode, "ARENA_LEAK");
  assert.equal(get("leak-close").closeCode, "ARENA_LEAK");
  assert.equal(get("leak-close").stats.live_blocks, 1);
  for (const name of [
    "invalid-free-interior",
    "invalid-free-foreign",
    "invalid-free-double",
  ])
    assert.equal(get(name).logicalCloseCode, "ARENA_CORRUPT");
  assert.equal(get("unmap-refused").closeCode, "ARENA_CLEANUP_UNCONFIRMED");
  assert.equal(get("late-child").deadlineExpired, true);
  assert.equal(get("late-child").signal, "SIGKILL");
  for (const r of rows.filter((r) => r.case.startsWith("fault:"))) {
    const n = Number(r.case.split(":")[2]);
    assert.equal(r.stats.allocation_attempts, n, r.case);
    assert.equal(r.stats.live_blocks, 0, r.case);
    assert.equal(r.code, "ARENA_INJECTED_FAILURE");
  }
  await h.saveReport();
});

test("discarded busy/cleanup rejections cannot cause an unhandled exit with an owned child", async (t) => {
  const m = await moduleUnderTest(),
    h = await m.createArenaExperiment();
  t.after(() => h.cleanup());
  const errors = [],
    listener = (e) => errors.push(e);
  process.on("unhandledRejection", listener);
  try {
    const running = h.runCase("io-transcript");
    void h.runCase("exact-fit");
    void h.cleanup();
    const r = await running;
    await new Promise((r) => setImmediate(r));
    assert.equal(r.allCapturedFdsClosed, true);
    assert.deepEqual(errors, []);
  } finally {
    process.removeListener("unhandledRejection", listener);
  }
});
