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

// Test-only export copy: capture/receipt bodies are copied byte-for-byte, never
// replaced or stubbed. No arbitrary spawn port is added to the manual controller.
async function protocolFixture(t) {
  const fs = await import("node:fs/promises");
  const { pathToFileURL } = await import("node:url");
  const dir = await fs.mkdtemp("/private/tmp/cingcing-arena-receipt-tests-");
  await fs.chmod(dir, 0o700);
  const source = await fs.readFile(
    new URL("../qualify-native-image-arena.mjs", import.meta.url),
    "utf8",
  );
  const copy = dir + "/captured-controller.mjs";
  await fs.writeFile(
    copy,
    source + "\nexport { capture as testCapture, receipt as testReceipt };\n",
    { mode: 0o600 },
  );
  const module = await import(pathToFileURL(copy));
  let unconfirmed = false,
    index = 0;
  t.after(async () => {
    assert.equal(unconfirmed, false, "unknown cleanup retains private fixture");
    await fs.rm(dir, { recursive: true, force: true });
  });
  return async function run({
    name = "exact-fit",
    logical = 0,
    returned = 0,
    final = 0,
    live = 0,
    bytes = 0,
    declared = bytes,
    checksum = bytes === 1 ? 7 : 0,
  }) {
    const entry = module.ARENA_CASES.find((c) => c.name === name);
    assert.ok(entry);
    const frames = [
      { v: 1, caseId: entry.id, event: 3, values: [1, 1] },
      {
        v: 1,
        caseId: entry.id,
        event: 2,
        values: [
          268435456,
          live,
          live ? 64 : 0,
          live ? 128 : 0,
          268435328 - (live ? 128 : 0),
          128,
          1,
          0,
        ],
      },
      {
        v: 1,
        caseId: entry.id,
        event: 4,
        values: [logical, live, live ? 64 : 0, returned],
      },
      { v: 1, caseId: entry.id, event: 5, values: [final, declared, checksum] },
    ];
    // Fixed-size synthetic payload only. No caller paths/commands/images/secrets.
    assert.ok([0, 1, 32768].includes(bytes));
    const program = `import {writeSync,closeSync} from 'node:fs';const frames=${JSON.stringify(frames)};const b=Buffer.alloc(${bytes});for(let i=0;i<b.length;i++)b[i]=b.length===1?7:i&255;if(b.length)writeSync(4,b);for(const f of frames)writeSync(1,JSON.stringify(f)+'\\n');closeSync(3);closeSync(4);`;
    let captured;
    try {
      captured = await module.testCapture(
        process.execPath,
        ["--input-type=module", "-e", program],
        {
          native: true,
          entry,
          directory: dir,
          label: "fixed-" + index++,
          inputBytes: 0,
        },
      );
    } catch (e) {
      unconfirmed = true;
      throw e;
    }
    unconfirmed =
      !captured.exitObserved ||
      !captured.processClosed ||
      !Object.values(captured.closed).every(Boolean);
    assert.equal(captured.exitObserved, true);
    assert.equal(captured.processClosed, true);
    assert.ok(Object.values(captured.closed).every(Boolean));
    return module.testReceipt(
      entry,
      captured,
      "synthetic-control",
      "synthetic-control",
    );
  };
}
test("captured close receipts reject impossible and contradictory close/final pairs", async (t) => {
  const run = await protocolFixture(t);
  for (const returned of [1, 2, 3, 4, 5, 6, 10]) {
    const r = await run({ returned });
    assert.equal(r.code, "INVALID_FRAME", `invalid close${returned}`);
    assert.equal(
      r.closeCode,
      [
        "ARENA_OK",
        "ARENA_UNAVAILABLE",
        "ARENA_INVALID_SIZE",
        "ARENA_BAD_ALIGNMENT",
        "ARENA_SIZE_OVERFLOW",
        "ARENA_EXHAUSTED",
        "ARENA_SEALED",
        "ARENA_CORRUPT",
        "ARENA_LEAK",
        "ARENA_CLEANUP_UNCONFIRMED",
        "ARENA_INJECTED_FAILURE",
      ][returned],
    );
  }
  for (const scenario of [
    { logical: 6, returned: 0 },
    { logical: 8, returned: 0, live: 1 },
    { logical: 7, returned: 0 },
    { logical: 0, returned: 8 },
    { logical: 7, returned: 7, final: 0 },
    { logical: 8, returned: 8, final: 0, live: 1 },
    { logical: 0, returned: 9, final: 0 },
    { logical: 8, returned: 9, final: 8, live: 1 },
    { logical: 0, returned: 0, final: 9 },
  ])
    assert.equal((await run(scenario)).code, "INVALID_FRAME");
  for (const scenario of [
    {},
    { logical: 7, returned: 7, final: 7 },
    { logical: 8, returned: 8, final: 8, live: 1 },
    { logical: 8, returned: 9, final: 9, live: 1 },
  ]) {
    const r = await run(scenario);
    assert.equal(
      r.code,
      [
        "ARENA_OK",
        "ARENA_UNAVAILABLE",
        "ARENA_INVALID_SIZE",
        "ARENA_BAD_ALIGNMENT",
        "ARENA_SIZE_OVERFLOW",
        "ARENA_EXHAUSTED",
        "ARENA_SEALED",
        "ARENA_CORRUPT",
        "ARENA_LEAK",
        "ARENA_CLEANUP_UNCONFIRMED",
      ][scenario.final ?? 0],
    );
  }
});
test("captured outputs obey every fixed case and match final byte/checksum facts", async (t) => {
  const run = await protocolFixture(t);
  for (const scenario of [
    { bytes: 1, declared: 0, checksum: 0 },
    { bytes: 1, declared: 1, checksum: 7 },
    { bytes: 0, declared: 1, checksum: 7 },
    { bytes: 0, declared: 0, checksum: 7 },
    { name: "exact-plus-one", final: 5, bytes: 1, declared: 1, checksum: 7 },
    {
      name: "leak-close",
      logical: 8,
      returned: 8,
      final: 8,
      live: 1,
      bytes: 1,
      declared: 1,
      checksum: 7,
    },
    {
      name: "fault:io-transcript:1",
      final: 10,
      bytes: 1,
      declared: 1,
      checksum: 7,
    },
    {
      name: "fault:io-transcript:8",
      final: 10,
      bytes: 32768,
      declared: 32768,
      checksum: 4177920,
    },
    { name: "io-transcript", bytes: 32768, declared: 0, checksum: 0 },
    { name: "io-transcript", bytes: 32768, declared: 32768, checksum: 1 },
    { name: "io-transcript", bytes: 1, declared: 1, checksum: 7 },
  ])
    assert.equal(
      (await run(scenario)).code,
      "INVALID_FRAME",
      JSON.stringify(scenario),
    );
  assert.equal((await run({})).code, "ARENA_OK");
  assert.equal(
    (await run({ name: "fault:io-transcript:1", final: 10 })).code,
    "ARENA_INJECTED_FAILURE",
  );
  assert.equal(
    (
      await run({
        name: "io-transcript",
        bytes: 32768,
        declared: 32768,
        checksum: 4177920,
      })
    ).code,
    "ARENA_OK",
  );
});
