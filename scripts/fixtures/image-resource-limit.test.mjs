// Explicit manual qualification tests; intentionally outside test/*.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
const load = () =>
  import("../qualify-image-resource-limit.mjs").catch(() => ({}));
test("cleanup latch requires actual exit and every captured stdio close, never kill acknowledgment", async () => {
  const m = await load();
  assert.equal(typeof m.createExitLatch, "function");
  const l = m.createExitLatch();
  for (const event of [
    "kill_sent",
    "process_close",
    "stdout_close",
    "stderr_close",
  ])
    l.observe(event);
  assert.equal(l.ready(), false);
  l.observe("exit");
  assert.equal(l.ready(), true);
  const e = m.createExitLatch();
  e.observe("exit");
  e.observe("process_close");
  e.observe("stdout_close");
  assert.equal(e.ready(), false);
  e.observe("stderr_close");
  assert.equal(e.ready(), true);
  const unknown = m.createExitLatch();
  unknown.observe("spawn_failed");
  unknown.observe("process_close");
  assert.equal(unknown.ready(), false);
});
test("numeric fixture frames are fixed schema and refuse raw strings, unknown fields and excessive facts", async () => {
  const m = await load();
  assert.equal(typeof m.parseNumericFrame, "function");
  assert.deepEqual(
    m.parseNumericFrame('{"event":3,"values":[-1,22,0,-1,-1]}'),
    { event: 3, values: [-1, 22, 0, -1, -1] },
  );
  for (const text of [
    '{"event":99,"values":[]}',
    '{"event":3,"values":["PRIVATE",22,0,-1,-1]}',
    '{"event":3,"values":[0,0,0,268435456,268435456],"private":"PRIVATE"}',
    '{"event":3,"values":[0,0,0,9007199254740992,1]}',
    '{"event":7,"values":[0,1]}',
    "x".repeat(513),
  ])
    assert.throws(() => m.parseNumericFrame(text), { code: "invalid_facts" });
});
test("fixed native controls and exact cap produce receipts only after physical child cleanup", async (t) => {
  const m = await load();
  assert.equal(typeof m.createQualificationHarness, "function");
  const h = await m.createQualificationHarness();
  t.after(() => h.cleanup());
  assert.equal(h.compilation.native.status, "ok");
  assert.equal(h.compilation.imageio.status, "ok");
  assert.match(h.metadata.sdkVersion, /^\d+(\.\d+){1,2}$/);
  assert.match(h.metadata.compilerSha256, /^[a-f0-9]{64}$/);
  await assert.rejects(h.runCase("../../private"), { code: "invalid_case" });
  const positive = await h.runCase("control-small");
  assert.equal(positive.status, "ok");
  assert.equal(positive.exitObserved, true);
  assert.equal(positive.streamsClosed, true);
  assert.equal(positive.processClosed, true);
  assert.equal(
    positive.facts.filter((f) => f.event === 4 && f.values[2] === 1).length,
    2,
  );
  const cap = await h.runCase("native-mmap");
  assert.equal(cap.exitObserved, true);
  assert.equal(cap.streamsClosed, true);
  const as = cap.facts.find((f) => f.event === 3);
  assert.ok(as);
  if (as.values[0] !== 0) {
    assert.equal(cap.exitCode, 42);
    assert.equal(
      cap.facts.some((f) => f.event === 4),
      false,
    );
  } else {
    assert.deepEqual(as.values.slice(3), [268435456, 268435456]);
    assert.equal(cap.status, "ok");
  }
  const imageio = await h.runCase("imageio-after-load");
  assert.equal(imageio.facts.find((f) => f.event === 11)?.values[1], 1);
  const pending = h.runCase("control-late");
  await assert.rejects(h.runCase("control-small"), { code: "child_busy" });
  await assert.rejects(h.cleanup(), { code: "cleanup_unconfirmed" });
  const late = await pending;
  assert.equal(late.status, "wall_timeout");
  assert.equal(late.killRequested, true);
  assert.equal(late.exitObserved, true);
  assert.equal(late.streamsClosed, true);
  assert.equal(late.processClosed, true);
  assert.equal(
    late.facts.some((f) => f.event === 7),
    false,
  );
  for (const name of [
    "control-flood-out",
    "control-flood-err",
    "control-malformed",
  ]) {
    const r = await h.runCase(name);
    assert.equal(
      r.status,
      name === "control-malformed" ? "invalid_facts" : "output_limit",
    );
    assert.equal(r.exitObserved, true);
    assert.equal(r.streamsClosed, true);
    assert.equal(r.processClosed, true);
    assert.ok(r.retainedStdoutBytes <= 65536);
    assert.ok(r.retainedStderrBytes <= 65536);
  }
});
