// MANUAL synthetic qualification only; never part of the package test glob.
import test, { after } from "node:test";
import {
  mkdtemp,
  mkdir,
  chmod,
  copyFile,
  readFile,
  writeFile,
  rm,
  stat,
} from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
let factory;
async function qualification(m) {
  return (factory ??= m.createArenaV1Qualification());
}
after(async () => {
  if (factory) {
    const q = await factory;
    const report = await q.saveReport();
    await writeFile(
      "/tmp/cingcing-arena-v1-manual-receipt.json",
      JSON.stringify(report, null, 2),
      { mode: 0o600 },
    );
    await q.cleanup();
    await q.cleanup();
    await assert.rejects(q.runCase("attempt-65"), {
      code: "EXPERIMENT_CLOSED",
    });
  }
});
const load = () => import("../qualify-arena-v1.mjs").catch(() => ({}));
test("attempt boundary 65 succeeds beyond historical ceiling", async (t) => {
  const m = await load();
  assert.equal(typeof m.createArenaV1Qualification, "function");
  const q = await qualification(m);
  const r = await q.runCase("attempt-65");
  t.diagnostic(JSON.stringify({ code: r.code, stats: r.stats }));
  assert.equal(r.code, "ARENA_OK");
  assert.equal(r.checksMatched, true);
  assert.equal(r.stats.allocation_attempts, 65);
  assert.equal(r.stats.denied_attempts, 0);
});
test("attempt boundary 4096 succeeds and 4097 changes no counters", async (t) => {
  const m = await load();
  assert.equal(typeof m.createArenaV1Qualification, "function");
  const q = await qualification(m);
  const r = await q.runCase("attempt-4096-4097");
  t.diagnostic(JSON.stringify({ code: r.code, stats: r.stats }));
  assert.equal(r.code, "ARENA_EXHAUSTED");
  assert.equal(r.checksMatched, true);
  assert.equal(r.stats.allocation_attempts, 4096);
  assert.equal(r.stats.denied_attempts, 0);
  assert.equal(r.stats.live_blocks, 0);
  assert.equal(r.stats.peak_live_span_bytes, 128);
  assert.equal(
    r.exitObserved && r.processClosed && r.allCapturedFdsClosed,
    true,
  );
});
test("live boundary 1024 includes table and 1025 is refused without corruption", async (t) => {
  const m = await load();
  assert.equal(typeof m.createArenaV1Qualification, "function");
  const q = await qualification(m);
  const r = await q.runCase("live-1024-1025");
  t.diagnostic(JSON.stringify({ code: r.code, stats: r.stats }));
  assert.equal(r.code, "ARENA_EXHAUSTED");
  assert.equal(r.checksMatched, true);
  assert.equal(r.stats.allocation_attempts, 1025);
  assert.equal(r.stats.denied_attempts, 1);
  assert.equal(r.stats.live_blocks, 0);
});
test("remaining fixed native catalog preserves literal states and physical disposal", async (t) => {
  const m = await load(),
    q = await qualification(m),
    unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  assert.deepEqual(Object.keys(m).sort(), [
    "ARENA_V1_CASES",
    "createArenaV1Qualification",
  ]);
  assert.equal(
    Object.isFrozen(m.ARENA_V1_CASES) &&
      m.ARENA_V1_CASES.every(Object.isFrozen),
    true,
  );
  await assert.rejects(q.runCase("../../unknown"), { code: "INVALID_CASE" });
  for (const entry of m.ARENA_V1_CASES.slice(3)) {
    const pending = q.runCase(entry.name);
    if (entry.id === 4) {
      void q.runCase("attempt-65");
      void q.cleanup();
    }
    const r = await pending;
    t.diagnostic(
      JSON.stringify({
        case: entry.name,
        code: r.code,
        checks: r.checksMatched,
        stats: r.stats,
      }),
    );
    assert.equal(r.code, entry.expected, entry.name);
    assert.equal(r.checksMatched, true, entry.name);
    assert.equal(
      r.exitObserved && r.processClosed && r.allCapturedFdsClosed,
      true,
    );
    assert.equal(r.codecQualified || r.baselineQualified, false);
    assert.equal(r.outputBytes, 0);
  }
  const report = await q.saveReport();
  assert.equal(report.checksMatched, true);
  assert.equal(report.receipts.length, 26);
  const by = (id) => report.receipts[id - 1],
    milestones = (id) =>
      report.evidence[id - 1].frames
        .filter((f) => f.event === 1)
        .map((f) => f.values);
  assert.equal(by(8).stats.peak_live_span_bytes, 268435328);
  assert.equal(by(9).stats.denied_attempts, 1);
  assert.equal(by(15).stats.peak_live_span_bytes, 320);
  assert.equal(by(16).stats.peak_live_span_bytes, 134217664);
  assert.equal(by(21).logicalCloseCode, "ARENA_LEAK");
  assert.equal(by(21).closeCode, "ARENA_LEAK");
  assert.equal(by(21).stats.live_blocks, 1);
  assert.equal(by(22).stats, null);
  assert.equal(by(22).closeCode, null);
  assert.equal(by(23).closeCode, "ARENA_CLEANUP_UNCONFIRMED");
  assert.equal(by(25).stats.allocation_attempts, 4096);
  assert.equal(by(25).stats.denied_attempts, 1);
  for (const id of [18, 19, 20])
    assert.equal(by(id).logicalCloseCode, "ARENA_CORRUPT");
  const live = milestones(3);
  assert.deepEqual(
    live[0].slice(2),
    [268435456, 1024, 9215, 139200, 268296128, 139200, 1024, 0],
  );
  assert.deepEqual(
    live[1].slice(2),
    [268435456, 1024, 9215, 139200, 268296128, 139200, 1025, 1],
  );
  const grow = milestones(5).at(-1);
  assert.equal(grow[3], 1023);
  assert.equal(grow[5], 139136);
  assert.equal(grow[7], 139264);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

// Export-only private copies. Only these test extensions expose private records.
async function copyController(t, mode = "native") {
  const root = await mkdtemp("/private/tmp/cingcing-arena-v1-test-");
  await chmod(root, 0o700);
  await mkdir(root + "/scripts/fixtures", { recursive: true });
  await mkdir(root + "/native/image", { recursive: true });
  for (const name of ["native-image-arena.h", "native-image-arena.c"])
    await copyFile(
      new URL("./" + name, import.meta.url),
      root + "/scripts/fixtures/" + name,
    );
  if (mode !== "missing")
    for (const name of ["arena-v1.h", "arena-v1.c"])
      await copyFile(
        new URL("../../native/image/" + name, import.meta.url),
        root + "/native/image/" + name,
      );
  await copyFile(
    new URL("./arena-v1.test.mjs", import.meta.url),
    root + "/scripts/fixtures/arena-v1.test.mjs",
  );
  const probe =
    mode === "bad"
      ? "#error FIXED_PRIVATE_BUILD_FAILURE\n"
      : await readFile(new URL("./arena-v1-probe.c", import.meta.url), "utf8");
  await writeFile(root + "/scripts/fixtures/arena-v1-probe.c", probe);
  const text = await readFile(
    new URL("../qualify-arena-v1.mjs", import.meta.url),
    "utf8",
  );
  const path = root + "/scripts/controller.mjs";
  await writeFile(
    path,
    text +
      "\nexport {capture as testCapture,receipt as testReceipt,parseFrame as testParse,latch as testLatch,cleanupArtifacts as testCleanup,trustedHashes as testHashes};\nexport const testState=()=>({active,retained:[...retained],owned:[...owned]});\n",
    { mode: 0o600 },
  );
  const m = await import(pathToFileURL(path));
  if (mode === "bad")
    m.testHashes.set(
      "arena-v1-probe.c",
      createHash("sha256").update(probe).digest("hex"),
    );
  const known = new Set();
  const snapshot = () => {
    const state = m.testState();
    for (const r of state.retained)
      if (r.directory && !r.directory.includes("\0")) known.add(r.directory);
    return state;
  };
  t.after(async () => {
    const state = snapshot();
    assert.equal(
      state.owned.length,
      0,
      "unknown child retains fixture and artifacts",
    );
    for (const p of known) await rm(p, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });
  return { m, root, snapshot };
}
test("model latch requires exit and every fd, schema rejects invalid counts and unknown fields", async (t) => {
  const { m } = await copyController(t);
  const l = m.testLatch(["stdout", "stderr", "input3", "output4"]);
  for (const x of ["kill", "process", "stdout", "stderr", "input3"])
    l.observe(x);
  assert.equal(l.ready(), false);
  l.observe("exit");
  assert.equal(l.ready(), false);
  l.observe("output4");
  assert.equal(l.ready(), true);
  for (const wire of [
    '{"v":1,"caseId":2,"event":5,"values":[0,1,0,0]}',
    '{"v":1,"caseId":1,"event":9,"values":[]}',
    '{"v":1,"caseId":1,"event":5,"values":[0,1,0,0],"extra":0}',
    '{"v":1,"caseId":1,"event":3,"values":[268435456,0,0,0,268435328,0,4097,0]}',
    '{"v":1,"caseId":1,"event":1,"values":[1,0,268435456,1025,1025,131200,268304128,131200,1025,0]}',
    "x".repeat(513),
  ])
    assert.throws(() => m.testParse(wire, 1), { code: "INVALID_FRAME" });
});
test("nine actual bounded Node protocol children use unchanged capture and receipt bodies", async (t) => {
  const { m, root } = await copyController(t),
    entry = m.ARENA_V1_CASES[0];
  const f = (event, values) => ({ v: 1, caseId: 1, event, values });
  const stats = [268435456, 0, 0, 0, 268435328, 128, 65, 0];
  const base = [
    f(1, [1, 0, ...stats]),
    f(2, [1, 1]),
    f(2, [2, 1]),
    f(3, stats),
    f(4, [0, 0]),
    f(5, [0, 1, 0, 0]),
  ];
  for (const [i, kind] of [
    "sealed",
    "leak",
    "byte",
    "checksum",
    "foreign",
    "repeat",
    "oversize",
    "late",
    "overflow",
  ].entries()) {
    const frames = structuredClone(base);
    let bytes = 0,
      delay = 0,
      text;
    if (kind === "sealed") frames[4].values = [6, 6];
    if (kind === "leak") {
      frames[3].values = [268435456, 1, 1, 128, 268435200, 128, 65, 0];
      frames[4].values = [8, 8];
    }
    if (kind === "byte") bytes = 1;
    if (kind === "checksum") frames[5].values[3] = 1;
    if (kind === "foreign") frames[0].caseId = 2;
    if (kind === "repeat") frames.push(frames.at(-1));
    if (kind === "late") delay = 5200;
    if (kind === "overflow") bytes = 65537;
    text =
      kind === "oversize"
        ? "x".repeat(513) + "\n"
        : frames.map((x) => JSON.stringify(x)).join("\n") + "\n";
    const path = root + "/protocol-" + i + ".mjs";
    await writeFile(
      path,
      'import fs from "node:fs";\n' +
        "const emit=()=>{fs.writeSync(1," +
        JSON.stringify(text) +
        ");" +
        (bytes ? "fs.writeSync(4,Buffer.alloc(" + bytes + ",1));" : "") +
        "fs.closeSync(3);fs.closeSync(4);};" +
        (delay ? "setTimeout(emit,5200);" : "emit();"),
      { mode: 0o600 },
    );
    const raw = await m.testCapture(process.execPath, [path], {
      native: true,
      entry,
      directory: root,
      label: "protocol-" + i,
      inputBytes: 0,
    });
    const r = m.testReceipt(entry, raw, {}, "controlled-node");
    // Extra model mutation derives real exit/fd facts from this same Node child;
    // its allocation frames are synthetic, never native allocator evidence.
    if (kind === "leak") {
      const denialStats = [268435456, 0, 0, 0, 268435328, 128, 4096, 0];
      const denialFrames = [
        f(1, [1, 0, ...denialStats]),
        f(1, [2, 5, ...denialStats]),
        f(2, [1, 1]),
        f(2, [2, 1]),
        f(2, [3, 1]),
        f(3, denialStats),
        f(4, [7, 7]),
        f(5, [5, 1, 0, 0]),
      ];
      for (const frame of denialFrames) {
        frame.caseId = 2;
        assert.doesNotThrow(() => m.testParse(JSON.stringify(frame), 2));
      }
      const denial = m.testReceipt(
        m.ARENA_V1_CASES[1],
        { ...raw, frames: denialFrames },
        {},
        "model",
      );
      assert.equal(
        denial.code,
        "INVALID_FRAME",
        "an expected denial cannot cover a corrupt close",
      );
      assert.equal(denial.checksMatched, false);
    }
    assert.equal(
      r.code,
      kind === "late"
        ? "WALL_TIMEOUT"
        : kind === "overflow"
          ? "OUTPUT_LIMIT"
          : "INVALID_FRAME",
      kind,
    );
    assert.equal(r.checksMatched, false);
    assert.equal(
      r.exitObserved && r.processClosed && r.allCapturedFdsClosed,
      true,
    );
    assert.ok(r.outputBytes <= 65536);
  }
});
test("known physical build failure cleans artifacts before a second factory admission", async (t) => {
  const { m, snapshot } = await copyController(t, "bad");
  for (let i = 0; i < 2; i++) {
    const pending = m.createArenaV1Qualification();
    let record;
    const stop = performance.now() + 5000;
    while (!record?.directory && performance.now() < stop) {
      record = snapshot().retained[0];
      if (!record?.directory)
        await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(record?.directory);
    const path = record.directory;
    await assert.rejects(pending, { code: "COMPILE_FAILED" });
    assert.equal(snapshot().owned.length, 0);
    assert.equal(snapshot().retained.length, 0);
    assert.equal(snapshot().active, false);
    await assert.rejects(stat(path), { code: "ENOENT" });
  }
});
test("pre-directory source failure leaves no fake retained record or lease", async (t) => {
  const { m, snapshot } = await copyController(t, "missing");
  for (let i = 0; i < 2; i++) {
    await assert.rejects(m.createArenaV1Qualification(), {
      code: "CAPABILITY_UNAVAILABLE",
    });
    assert.equal(snapshot().retained.length, 0);
    assert.equal(snapshot().owned.length, 0);
    assert.equal(snapshot().active, false);
  }
});
test("failed artifact deletion keeps lease and cannot acknowledge repeated cleanup", async (t) => {
  const { m, snapshot } = await copyController(t, "bad"),
    unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const pending = m.createArenaV1Qualification();
  let record;
  const stop = performance.now() + 5000;
  while (!record?.directory && performance.now() < stop) {
    record = snapshot().retained[0];
    if (!record?.directory)
      await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(record?.directory);
  const original = record.directory;
  record.directory = "\0"; // Private copy only: a real fs.rm rejection.
  await assert.rejects(pending, { code: "CLEANUP_UNCONFIRMED" });
  assert.equal(snapshot().owned.length, 0);
  assert.equal(snapshot().retained.length, 1);
  assert.equal(snapshot().active, true);
  assert.equal(record.closed, true);
  assert.equal(record.cleanupDone, false);
  assert.equal((await stat(original)).isDirectory(), true);
  await assert.rejects(m.testCleanup(record), { code: "CLEANUP_UNCONFIRMED" });
  void m.createArenaV1Qualification();
  await assert.rejects(m.createArenaV1Qualification(), { code: "CHILD_BUSY" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});
test("model admission cap is synchronous before spawn and source hashes refuse changed canonical files", async (t) => {
  const { m, snapshot, root } = await copyController(t);
  // A foreign same-name header must never shadow the canonical include path.
  await writeFile(
    root + "/scripts/fixtures/arena-v1.h",
    "#error FOREIGN_HEADER_MUST_NOT_BE_CONSUMED\n",
  );
  const q = await m.createArenaV1Qualification();
  const record = snapshot().retained[0];
  assert.equal(
    Array.isArray(record.tools),
    true,
    "owned tool receipts are recorded",
  );
  assert.equal(record.tools.length, 30);
  assert.equal(
    record.tools.every(
      (x) => x.exitObserved && x.processClosed && x.allCapturedFdsClosed,
    ),
    true,
  );
  assert.match(record.metadata.testSha256, /^[a-f0-9]{64}$/);
  record.admissions = 64; // Private issued-record model; no claim of64 actual children.
  await assert.rejects(q.runCase("attempt-65"), { code: "CASE_LIMIT" });
  assert.equal(snapshot().owned.length, 0);
  assert.equal(record.rows.length, 0);
  assert.equal(record.admissions, 64);
  await q.cleanup();
  await writeFile(
    root + "/native/image/arena-v1.c",
    "/* fixed changed source */\n",
  );
  await assert.rejects(m.createArenaV1Qualification(), {
    code: "SOURCE_MISMATCH",
  });
  assert.equal(snapshot().retained.length, 0);
  assert.equal(snapshot().active, false);
});
