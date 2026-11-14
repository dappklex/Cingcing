// MANUAL ONLY; no package test glob or production imports.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  chmod,
  readFile,
  writeFile,
  rm,
  mkdir,
  copyFile,
  stat,
} from "node:fs/promises";
import { pathToFileURL } from "node:url";
const load = () => import("../qualify-arena-owned-stack.mjs").catch(() => ({}));
test("geometry model refuses overflow and keeps both guards inside charged payload", async () => {
  const m = await load();
  assert.equal(typeof m.stackGeometry, "function");
  for (const [p, r, span] of [
    [4096n, 8400895n, 8400960n],
    [16384n, 8437759n, 8437824n],
  ]) {
    for (let residue = 0n; residue < p; residue += 64n) {
      const raw = p * 4n + residue,
        g = m.stackGeometry(p, raw);
      assert.equal(g.payloadBytes, r);
      assert.equal(g.blockSpanBytes, span);
      assert.ok(raw <= g.guardLow && g.guardEnd <= raw + r);
      assert.equal(g.high - g.low, 8388608n);
      assert.equal(g.low % p, 0n);
    }
  }
  for (const args of [
    [0n, 0n],
    [-1n, 0n],
    [3n, 0n],
    [16777216n, 0n],
    [4096n, (1n << 64n) - 64n],
  ])
    assert.throws(() => m.stackGeometry(...args), { code: "INVALID_GEOMETRY" });
});
test("model exit latch rejects kill ACK, process close and missing fd4; schema rejects foreign frames", async () => {
  const m = await load();
  assert.equal(typeof m.createStackExitLatch, "function");
  const l = m.createStackExitLatch();
  for (const e of ["kill", "process", "stdout", "stderr", "input3", "output4"])
    l.observe(e);
  assert.equal(l.ready(), false);
  l.observe("exit");
  assert.equal(l.ready(), true);
  const p = m.createStackExitLatch();
  for (const e of ["exit", "process", "stdout", "stderr", "input3"])
    p.observe(e);
  assert.equal(p.ready(), false);
  for (const s of [
    '{"v":1,"caseId":2,"event":7,"values":[1]}',
    '{"v":1,"caseId":1,"event":99,"values":[]}',
    '{"v":1,"caseId":1,"event":7,"values":[1],"extra":0}',
    "x".repeat(513),
  ])
    assert.throws(() => m.parseStackFrame(s, 1), { code: "INVALID_FRAME" });
});
test("actual serial 24-case stack matrix preserves join/restore failures and physical cleanup", async (t) => {
  const m = await load();
  assert.equal(typeof m.createArenaStackQualification, "function");
  const q = await m.createArenaStackQualification();
  t.after(() => q.cleanup());
  const unhandled = [],
    listener = (e) => unhandled.push(e);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  await assert.rejects(q.runCase("../../bad"), { code: "INVALID_CASE" });
  const rows = [];
  for (const entry of m.STACK_CASES) {
    const pending = q.runCase(entry.name);
    if (entry.id === 5) {
      void q.runCase("stack-thread-io");
      void q.cleanup();
    }
    const r = await pending;
    rows.push(r);
    assert.equal(r.code, entry.expected, entry.name);
    assert.equal(
      r.exitObserved && r.processClosed && r.allCapturedFdsClosed,
      true,
      entry.name,
    );
    assert.equal(r.codecQualified || r.baselineQualified, false);
    assert.ok(r.outputBytes <= 65536);
    if (entry.id > 2)
      assert.equal(r.mechanicsAvailable || r.regionReusable, false, entry.name);
  }
  assert.equal(rows.length, 24);
  for (const r of rows.slice(0, 2)) {
    assert.equal(r.joinCalled && r.joinReturned && r.joinVerified, true);
    assert.equal(
      r.attrRoundTrip &&
        r.npRangeMatch &&
        r.localBufferWithin &&
        r.jmpBufferWithin &&
        r.nestedArraysDistinctWithin &&
        r.sameThreadJump,
      true,
    );
    assert.equal(
      r.guardsRestored.lower && r.guardsRestored.upper && r.stackFreed,
      true,
    );
    assert.equal(r.stats.mapped_bytes, 268435456);
    assert.equal(r.stats.live_blocks, 0);
    assert.equal(r.mechanicsAvailable && r.regionReusable, true);
    assert.ok(r.pageBytes > 0 && (r.pageBytes & (r.pageBytes - 1)) === 0);
    assert.equal(r.payloadBytes - 8388608 - 2 * r.pageBytes, r.pageBytes - 1);
    if (r.pageBytes === 4096) {
      assert.equal(r.payloadBytes, 8400895);
      assert.equal(r.stackBlockSpanBytes, 8400960);
    }
    if (r.pageBytes === 16384) {
      assert.equal(r.payloadBytes, 8437759);
      assert.equal(r.stackBlockSpanBytes, 8437824);
    }
  }
  for (const r of rows.slice(2, 4)) {
    assert.ok(["SIGBUS", "SIGSEGV"].includes(r.signal));
    assert.equal(r.joinVerified, false);
    assert.equal(r.closeCode, null);
  }
  for (const r of [rows[13], rows[14]]) {
    assert.equal(r.joinVerified, true);
    assert.equal(r.stackFreed, false);
    assert.equal(r.logicalCloseCode, "ARENA_LEAK");
    assert.equal(r.closeCode, "ARENA_LEAK");
    assert.ok(r.stats.live_blocks > 0);
  }
  for (const r of [rows[15], rows[16]]) {
    assert.equal(r.logicalFailure, "join_unconfirmed");
    assert.equal(
      r.joinVerified ||
        r.stackFreed ||
        r.guardsRestored.lower ||
        r.guardsRestored.upper,
      false,
    );
    assert.equal(r.stats, null);
    assert.equal(r.closeCode, null);
  }
  assert.equal(rows[1].outputBytes, 256);
  assert.equal(rows[1].outputChecksum, 32640);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
  const report = await q.saveReport();
  assert.equal(report.mechanicsAvailable, true);
  assert.equal(report.codecQualified || report.baselineQualified, false);
  assert.equal(report.receipts.length, 24);
});
// Tests append exports only; capture/receipt bodies remain exactly the module's.
async function fixture(t) {
  const dir = await mkdtemp("/private/tmp/cingcing-stack-protocol-");
  await chmod(dir, 0o700);
  const src = await readFile(
    new URL("../qualify-arena-owned-stack.mjs", import.meta.url),
    "utf8",
  );
  const copy = dir + "/private-test.mjs";
  await writeFile(
    copy,
    src + "\nexport {capture as testCapture,receipt as testReceipt};\n",
    { mode: 0o600 },
  );
  const m = await import(pathToFileURL(copy));
  let unknown = false,
    n = 0;
  t.after(async () => {
    assert.equal(unknown, false, "unknown cleanup retains fixture");
    await rm(dir, { recursive: true, force: true });
  });
  return async function run(kind) {
    const entry = m.STACK_CASES[0];
    const f = (event, values) => ({ v: 1, caseId: 1, event, values });
    let frames = [
      f(1, [16384, 8388608, 8437759, 8437824, 1]),
      ...Array.from({ length: 9 }, (_, i) => f(2, [i + 1, 1])),
      f(3, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]),
      f(4, [268435456, 0, 0, 0, 268435328, 8437824, 2, 0]),
      f(5, [0, 0, 0, 0]),
      f(8, [0, 0, 0]),
    ];
    let bytes = 0,
      delay = 0;
    if (kind === "restore") {
      frames[10] = f(3, [1, 1, 1, 1, 1, 1, 1, 0, 1, 0]);
      frames[11] = f(
        4,
        [268435456, 1, 8437759, 8437824, 259997504, 8437824, 2, 0],
      );
      frames[12] = f(5, [8, 1, 8437759, 8]);
    }
    if (kind === "close") frames[12] = f(5, [0, 0, 0, 6]);
    if (kind === "byte") bytes = 1;
    if (kind === "checksum") frames[13] = f(8, [0, 0, 7]);
    if (kind === "foreign") frames[0].caseId = 2;
    if (kind === "repeat") frames.push(frames.at(-1));
    if (kind === "late") delay = 5200;
    const body =
      kind === "oversize"
        ? "writeSync(1,'x'.repeat(513)+'\\n');"
        : `const frames=${JSON.stringify(frames)};for(const f of frames)writeSync(1,JSON.stringify(f)+'\\n');`;
    const program = `import{writeSync,closeSync}from'node:fs';${delay ? `await new Promise(r=>setTimeout(r,${delay}));` : ""}${bytes ? "writeSync(4,Buffer.from([7]));" : ""}${body}closeSync(3);closeSync(4);`;
    let c;
    try {
      c = await m.testCapture(
        process.execPath,
        ["--input-type=module", "-e", program],
        {
          native: true,
          entry,
          directory: dir,
          label: "fixed-" + n++,
          inputBytes: 0,
        },
      );
    } catch (e) {
      unknown = true;
      throw e;
    }
    unknown = !(
      c.exitObserved &&
      c.processClosed &&
      Object.values(c.closed).every(Boolean)
    );
    assert.equal(unknown, false);
    return m.testReceipt(entry, c, "synthetic", "synthetic");
  };
}
test("exact capture path refuses close/restore/output contradictions, foreign/repeated/oversized/late facts", async (t) => {
  const m = await load();
  assert.equal(typeof m.createArenaStackQualification, "function");
  const run = await fixture(t);
  for (const name of [
    "restore",
    "close",
    "byte",
    "checksum",
    "foreign",
    "repeat",
    "oversize",
  ]) {
    const r = await run(name);
    assert.equal(r.code, "INVALID_FRAME", name);
    assert.equal(r.mechanicsAvailable || r.regionReusable, false);
    assert.equal(r.exitObserved && r.allCapturedFdsClosed, true);
  }
  const late = await run("late");
  assert.equal(late.code, "WALL_TIMEOUT");
  assert.equal(late.mechanicsAvailable, false);
  assert.equal(
    late.exitObserved && late.processClosed && late.allCapturedFdsClosed,
    true,
  );
});

// Artifact/error units only, not native or physical-cleanup proof.
async function artifactUnit(t) {
  const directory = await mkdtemp("/private/tmp/cingcing-stack-artifact-unit-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = await readFile(
    new URL("../qualify-arena-owned-stack.mjs", import.meta.url),
    "utf8",
  );
  const path = directory + "/private-test.mjs";
  await writeFile(path, source + "\nexport {observed as testObserved};\n", {
    mode: 0o600,
  });
  return { module: await import(pathToFileURL(path)), directory, source };
}
test("artifact errors expose fixed diagnostics and observe discarded rejections", async (t) => {
  const { module: m } = await artifactUnit(t);
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  await assert.rejects(
    m.testObserved(async () => {
      throw new Error("PRIVATE_SENTINEL");
    }),
    (e) => {
      assert.equal(e.code, "CAPABILITY_UNAVAILABLE");
      assert.equal(e.message.includes("PRIVATE_SENTINEL"), false);
      return true;
    },
  );
  void m.testObserved(async () => {
    throw new Error("PRIVATE_SENTINEL");
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});
test("artifact deletion failure cannot resolve on a repeated cleanup", async (t) => {
  const { directory, source } = await artifactUnit(t);
  const path = directory + "/cleanup-test.mjs";
  await writeFile(
    path,
    source + "\nexport {cleanupArtifacts as testCleanupArtifacts};\n",
  );
  const m = await import(pathToFileURL(path));
  const failed = {
    busy: false,
    closed: false,
    cleanupDone: false,
    directory: "\0",
  };
  await assert.rejects(m.testCleanupArtifacts(failed), {
    code: "CLEANUP_UNCONFIRMED",
  });
  assert.equal(failed.closed, true);
  assert.equal(failed.cleanupDone, false);
  await assert.rejects(m.testCleanupArtifacts(failed), {
    code: "CLEANUP_UNCONFIRMED",
  });
  const childDirectory = directory + "/owned";
  await import("node:fs/promises").then((fs) => fs.mkdir(childDirectory));
  const normal = {
    busy: false,
    closed: false,
    cleanupDone: false,
    directory: childDirectory,
  };
  await m.testCleanupArtifacts(normal);
  assert.equal(normal.cleanupDone, true);
  await m.testCleanupArtifacts(normal);
  await assert.rejects(readFile(childDirectory), { code: "ENOENT" });
});

// Export-only private copies: no production injection, spawn or reset port.
async function reviewModule(t, mode = "native") {
  const directory = await mkdtemp("/private/tmp/cingcing-stack-review-");
  await chmod(directory, 0o700);
  await mkdir(directory + "/fixtures");
  if (mode !== "missing") {
    for (const name of ["native-image-arena.h", "native-image-arena.c"])
      await copyFile(
        new URL("./" + name, import.meta.url),
        directory + "/fixtures/" + name,
      );
    if (mode === "native")
      await copyFile(
        new URL("./native-image-stack-probe.c", import.meta.url),
        directory + "/fixtures/native-image-stack-probe.c",
      );
    else
      await writeFile(
        directory + "/fixtures/native-image-stack-probe.c",
        "#error FIXED_BOUNDED_COMPILE_FAILURE\n",
      );
  }
  const source = await readFile(
    new URL("../qualify-arena-owned-stack.mjs", import.meta.url),
    "utf8",
  );
  const file = directory + "/controller.mjs";
  await writeFile(
    file,
    source +
      "\nexport {capture as testCapture,receipt as testReceipt};\nexport const testState=()=>({active,retained:[...retained],owned:[...owned]});\n",
  );
  const m = await import(pathToFileURL(file));
  const artifacts = new Set();
  const snapshot = () => {
    const state = m.testState();
    for (const r of state.retained)
      if (r.directory && !r.directory.includes("\0"))
        artifacts.add(r.directory);
    return state;
  };
  t.after(async () => {
    const state = snapshot();
    assert.equal(
      state.owned.length,
      0,
      "unknown physical child retains artifacts",
    );
    // Fixture-only deletion of known private artifacts, never a module lease reset.
    for (const path of artifacts)
      await rm(path, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  return { m, snapshot };
}
test("guard transcript rejects extra failure, early ready, duplicate and reordered checks using actual native exit evidence", async (t) => {
  const { m, snapshot } = await reviewModule(t);
  const q = await m.createArenaStackQualification();
  t.after(() => q.cleanup());
  const state = snapshot(),
    record = state.retained[0],
    entry = m.STACK_CASES[2];
  const raw = await m.testCapture(record.binaries[3].path, [], {
    native: true,
    entry,
    directory: record.directory,
    label: "guard-review",
    inputBytes: 0,
  });
  assert.equal(
    raw.exitObserved &&
      raw.processClosed &&
      Object.values(raw.closed).every(Boolean),
    true,
  );
  assert.ok(["SIGBUS", "SIGSEGV"].includes(raw.signal));
  assert.equal(
    m.testReceipt(entry, raw, "native", "native").code,
    "GUARD_FAULT",
  );
  const variants = {
    extraFailure: [
      ...raw.frames.slice(0, -1),
      { v: 1, caseId: 3, event: 2, values: [9, 0] },
      raw.frames.at(-1),
    ],
    earlyReady: [raw.frames.at(-1), ...raw.frames.slice(0, -1)],
    duplicateCheck: [
      ...raw.frames.slice(0, -1),
      raw.frames[1],
      raw.frames.at(-1),
    ],
    reorderedChecks: [
      raw.frames[0],
      raw.frames[2],
      raw.frames[1],
      ...raw.frames.slice(3),
    ],
  };
  for (const [name, frames] of Object.entries(variants))
    await t.test(name, () => {
      // Protocol mutation only; the physical signal/exit/pipe facts above are real.
      const r = m.testReceipt(entry, { ...raw, frames }, "native", "native");
      assert.equal(r.code, "INVALID_FRAME");
      assert.equal(r.mechanicsAvailable || r.regionReusable, false);
    });
});
test("known disposed build failures remove private artifacts before second factory admission", async (t) => {
  const { m, snapshot } = await reviewModule(t, "compile-failure");
  for (let i = 0; i < 2; i++) {
    const pending = m.createArenaStackQualification();
    let path;
    const stop = performance.now() + 5000;
    while (!path && performance.now() < stop) {
      path = snapshot().retained[0]?.directory;
      if (!path) await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(path);
    await assert.rejects(pending, { code: "COMPILE_FAILED" });
    const state = snapshot();
    assert.equal(state.owned.length, 0);
    await assert.rejects(stat(path), { code: "ENOENT" });
    assert.equal(state.retained.length, 0);
    assert.equal(state.active, false);
  }
});
test("build failure before directory creation releases lease without retained orphan", async (t) => {
  const { m, snapshot } = await reviewModule(t, "missing");
  for (let i = 0; i < 2; i++) {
    await assert.rejects(m.createArenaStackQualification(), {
      code: "CAPABILITY_UNAVAILABLE",
    });
    const state = snapshot();
    assert.equal(state.retained.length, 0);
    assert.equal(state.active, false);
    assert.equal(state.owned.length, 0);
  }
});
test("rejected build-artifact deletion retains lease and refuses subsequent factory", async (t) => {
  const { m, snapshot } = await reviewModule(t, "compile-failure");
  const unhandled = [];
  const listener = (e) => unhandled.push(e);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  const pending = m.createArenaStackQualification();
  let record;
  const stop = performance.now() + 5000;
  while (!record?.directory && performance.now() < stop) {
    record = snapshot().retained[0];
    if (!record?.directory)
      await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(record?.directory);
  const original = record.directory;
  // Private export-only fixture control: force a real fs.rm rejection, not OS exhaustion.
  record.directory = "\0";
  await assert.rejects(pending, { code: "CLEANUP_UNCONFIRMED" });
  const state = snapshot();
  assert.equal(state.owned.length, 0);
  assert.equal(state.retained.length, 1);
  assert.equal(state.active, true);
  assert.equal(record.closed, true);
  assert.equal(record.cleanupDone, false);
  assert.equal((await stat(original)).isDirectory(), true);
  void m.createArenaStackQualification();
  await assert.rejects(m.createArenaStackQualification(), {
    code: "CHILD_BUSY",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});
