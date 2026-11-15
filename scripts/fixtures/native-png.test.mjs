// MANUAL Task1A Node-only capsule tests. Never execute a native candidate.
import test from "node:test";
import assert from "node:assert/strict";

test("capsule exposes static qualification with native execution permanently unavailable", async () => {
  const m = await import("../qualify-native-png.mjs").catch(() => ({}));
  assert.equal(
    typeof m.createPngQualification,
    "function",
    "missing static capsule factory",
  );
  const q = await m.createPngQualification();
  try {
    const facts = q.inspectCapsule();
    assert.equal(facts.scope, "png_task1a_static_only");
    assert.equal(facts.nativeExecutions, 0);
    assert.equal(facts.codecQualified, false);
    await assert.rejects(q.runCase("callback-create-destroy"), {
      code: "CAPABILITY_UNAVAILABLE",
    });
  } finally {
    await q.cleanup();
  }
});

import { withPrivateCapsule } from "./native-png-controls.mjs";

test("capsule refuses a tampered vendor in a private copy before any build", async () => {
  await withPrivateCapsule(async (c) => {
    await c.change(
      "native/png/vendor/libpng/pngmem.c",
      (await c.read("native/png/vendor/libpng/pngmem.c")) +
        "\n/* tampered */\n",
    );
    await assert.rejects(c.module.createPngQualification(), {
      code: "SOURCE_MISMATCH",
    });
  });
});
test("capsule refuses missing source instead of installing or substituting libraries", async () => {
  await withPrivateCapsule(async (c) => {
    await c.remove("native/png/vendor/zlib/inflate.c");
    await assert.rejects(c.module.createPngQualification(), {
      code: "CAPABILITY_UNAVAILABLE",
    });
  });
});
test("capsule rejects changed config or canonical allocator without compiler admission", async () => {
  for (const p of [
    "native/png/config/pnglibconf.h",
    "native/image/arena-v1.c",
    "native/png/config/build-profile.json",
  ]) {
    await withPrivateCapsule(async (c) => {
      await c.change(p, (await c.read(p)) + "\n");
      await assert.rejects(c.module.createPngQualification(), {
        code: "SOURCE_MISMATCH",
      });
    });
  }
});
test("capsule rejects extra units and symlink source, never follows an alternate backend", async () => {
  await withPrivateCapsule(async (c) => {
    await c.change("native/png/vendor/zlib/foreign.c", "int unwanted;\n");
    await assert.rejects(c.module.createPngQualification(), {
      code: "SOURCE_MISMATCH",
    });
  });
  await withPrivateCapsule(async (c) => {
    await c.remove("native/png/vendor/zlib/zlib.h");
    await c.link("native/png/vendor/zlib/zlib.h", "zconf.h");
    await assert.rejects(c.module.createPngQualification(), {
      code: "SOURCE_MISMATCH",
    });
  });
});
test("capsule cannot be enabled by public options, case names, or unknown cases", async () => {
  const m = await import("../qualify-native-png.mjs");
  await assert.rejects(m.createPngQualification({ execute: true }), {
    code: "CAPABILITY_UNAVAILABLE",
  });
  const q = await m.createPngQualification();
  try {
    for (const name of [...m.PNG_CASES, "unknown", { native: true }])
      await assert.rejects(q.runCase(name), { code: "CAPABILITY_UNAVAILABLE" });
    assert.equal(q.inspectCapsule().toolChildren, 0);
    assert.equal(q.inspectCapsule().nativeExecutions, 0);
    assert.ok(Object.isFrozen(q));
    assert.ok(Object.isFrozen(q.inspectCapsule().sourceHashes));
  } finally {
    await q.cleanup();
  }
});
test("capsule single lease refuses parallel factories and cleanup is idempotent", async () => {
  const m = await import("../qualify-native-png.mjs");
  const q = await m.createPngQualification();
  await assert.rejects(m.createPngQualification(), { code: "TOOL_BUSY" });
  await q.cleanup();
  await q.cleanup();
  const next = await m.createPngQualification();
  await next.cleanup();
});
test("static build public arguments and save-before-build refuse without tools", async () => {
  const m = await import("../qualify-native-png.mjs");
  const q = await m.createPngQualification();
  try {
    await assert.rejects(q.buildStatic({ compiler: "/bin/echo" }), {
      code: "CAPABILITY_UNAVAILABLE",
    });
    await assert.rejects(q.saveReport(), { code: "CAPABILITY_UNAVAILABLE" });
    assert.equal(q.inspectCapsule().toolChildren, 0);
  } finally {
    await q.cleanup();
  }
});
test("discarded async execution refusal does not leak unhandled rejections", async () => {
  const m = await import("../qualify-native-png.mjs"),
    q = await m.createPngQualification(),
    seen = [];
  const onReject = (e) => seen.push(e);
  process.on("unhandledRejection", onReject);
  try {
    q.runCase("callback-create-destroy");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(seen, []);
  } finally {
    process.removeListener("unhandledRejection", onReject);
    await q.cleanup();
  }
});
test("static precompile recheck refuses source drift and releases known-empty lease only after cleanup", async () => {
  await withPrivateCapsule(async (c) => {
    const path = "native/png/vendor/zlib/deflate.c",
      original = await c.read(path);
    const q = await c.module.createPngQualification();
    await c.change(path, original + "\n/* private drift after admission */\n");
    let error;
    try {
      await q.buildStatic();
    } catch (e) {
      error = e;
    }
    assert.equal(error.code, "SOURCE_MISMATCH");
    assert.equal(error.staticEvidence.tools.length, 0);
    assert.equal(error.staticEvidence.nativeExecutions, 0);
    await c.change(path, original);
    // Previous known-empty build failure cleaned its private record/lease.
    const next = await c.module.createPngQualification();
    await assert.rejects(c.module.createPngQualification(), {
      code: "TOOL_BUSY",
    });
    await q.cleanup(); // old idempotent cleanup must not release the new lease
    await assert.rejects(c.module.createPngQualification(), {
      code: "TOOL_BUSY",
    });
    await next.cleanup();
  });
});

import { fixedNodeToolControl } from "./native-png-controls.mjs";
test("static tool supervisor observes actual Node exit, process close and both pipe closes", async () => {
  const r = await fixedNodeToolControl("closed");
  assert.equal(r.status, null);
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdoutBytes, 2);
  assert.equal(r.exitObserved, true);
  assert.equal(r.processClosed, true);
  assert.deepEqual(r.closedFds, { stdout: true, stderr: true });
});
test("static tool output overflow stays failed after actual Node exit and all pipe closes", async () => {
  const r = await fixedNodeToolControl("overflow");
  assert.equal(r.status, "OUTPUT_LIMIT");
  assert.equal(r.stdoutBytes, 65536);
  assert.equal(r.exitObserved, true);
  assert.equal(r.processClosed, true);
  assert.deepEqual(r.closedFds, { stdout: true, stderr: true });
});
