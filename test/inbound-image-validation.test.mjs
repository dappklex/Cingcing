import test from "node:test";
import assert from "node:assert/strict";
import {
  imageFixture,
  PNG_BYTES,
  JPEG_BYTES,
} from "./helpers/inbound-image-fixtures.mjs";
for (const [type, bytes] of [
  [undefined, PNG_BYTES],
  ["application/octet-stream", JPEG_BYTES],
  ["IMAGE/PNG", PNG_BYTES],
])
  test(`fake decoder accepts magic plus bounded full metadata with MIME ${type}`, async (t) => {
    const f = await imageFixture(t, { pipeline: true });
    f.transport.options.bytes = bytes;
    f.transport.options.headers = type ? { "content-type": type } : {};
    const r = await f.receive();
    assert.equal(
      (await f.service.ensure({ mediaRef: r.mediaRefs[0] })).state,
      "ready",
    );
    assert.equal(f.decoder.calls, 2);
  });
for (const [headers, bytes] of [
  [{ "content-type": "image/jpeg" }, PNG_BYTES],
  [{ "content-type": "text/html" }, PNG_BYTES],
  [{ "content-type": "image/png" }, Buffer.from("<html>denied</html>")],
  [{}, Buffer.from('{"code":999,"msg":"secret"}')],
])
  test(
    "headers and magic cannot substitute for actual injected decode validation " +
      JSON.stringify(headers),
    async (t) => {
      const f = await imageFixture(t, { pipeline: true });
      f.transport.options.headers = headers;
      f.transport.options.bytes = bytes;
      const r = await f.receive();
      await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }));
      assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
    },
  );
for (const patch of [
  { width: 8193 },
  { width: 8192, height: 3000 },
  { frames: 2 },
  { decoded: false },
  { complete: false },
  { metadataStripped: false },
  { encoderDerived: false },
  { mimeType: "image/gif" },
  { noTrailingData: false },
])
  test(
    "fake full decoder boundary rejects " + JSON.stringify(patch),
    async (t) => {
      const f = await imageFixture(t, { pipeline: true });
      f.decoder.options.patch = patch;
      const r = await f.receive();
      await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }), {
        code: "DECODE_FAILED",
      });
      assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
    },
  );

test("raw exact byte limit succeeds and one extra byte cannot be hidden by Content-Length", async (t) => {
  const n = PNG_BYTES.length,
    f = await imageFixture(t, {
      pipeline: true,
      limits: { maxImageBytes: n, maxToolBytes: n },
    }),
    r = await f.receive();
  assert.equal(
    (await f.service.ensure({ mediaRef: r.mediaRefs[0] })).state,
    "ready",
  );
  const g = await imageFixture(t, {
    pipeline: true,
    limits: { maxImageBytes: n, maxToolBytes: n },
  });
  g.transport.options.bytes = Buffer.concat([PNG_BYTES, Buffer.from("x")]);
  g.transport.options.headers = { "content-length": "1" };
  const s = await g.receive();
  await assert.rejects(g.service.ensure({ mediaRef: s.mediaRefs[0] }), {
    code: "CAPACITY_EXCEEDED",
  });
});
for (const headers of [
  { "content-type": "x".repeat(1025) },
  { "content-type": "image/png", "Content-Type": "image/png" },
  { "content-length": "NaN" },
])
  test(
    "bounded header field contract rejects malformed metadata " +
      JSON.stringify(Object.keys(headers)),
    async (t) => {
      const f = await imageFixture(t, { pipeline: true });
      f.transport.options.headers = headers;
      const r = await f.receive();
      await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }));
    },
  );

test("unselected header values are neither read nor copied into the image decision", async (t) => {
  const f = await imageFixture(t, { pipeline: true });
  const headers = { "content-type": "image/png" };
  Object.defineProperty(headers, "unused-metadata", {
    enumerable: true,
    get() {
      throw Error("private unselected metadata");
    },
  });
  f.transport.options.headers = headers;
  const r = await f.receive();
  assert.equal(
    (await f.service.ensure({ mediaRef: r.mediaRefs[0] })).state,
    "ready",
  );
});

test("oversized declared Content-Length rejects before raw write or decoder work", async (t) => {
  const f = await imageFixture(t, {
    pipeline: true,
    cacheFaults(point) {
      if (point === "write") throw Error("must reject before writing");
    },
  });
  f.transport.options.headers = { "content-length": "10000001" };
  const r = await f.receive();
  await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }), {
    code: "CAPACITY_EXCEEDED",
  });
  assert.equal(f.decoder.calls, 0);
});

for (const imagePatch of [
  { width: 8192, height: 1 },
  { width: 5000, height: 4000 },
])
  test(
    "fake full metadata accepts inclusive dimension/pixel boundary " +
      JSON.stringify(imagePatch),
    async (t) => {
      const f = await imageFixture(t, { pipeline: true });
      f.decoder.options.imagePatch = imagePatch;
      f.decoder.options.toolPatch = { width: 1600, height: 1 };
      const r = await f.receive();
      assert.equal(
        (await f.service.ensure({ mediaRef: r.mediaRefs[0] })).state,
        "ready",
      );
    },
  );
test("fake decoder rejection is sanitized and never replaced by a signature-only result", async (t) => {
  const f = await imageFixture(t, { pipeline: true });
  f.decoder.options.reject = true;
  const r = await f.receive();
  await assert.rejects(
    f.service.ensure({ mediaRef: r.mediaRefs[0] }),
    (e) => e.code === "DECODE_FAILED" && !e.message.includes("private native"),
  );
  assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
});
