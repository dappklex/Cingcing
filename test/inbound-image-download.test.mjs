import test from "node:test";
import assert from "node:assert/strict";
import {
  imageFixture,
  canonicalImage,
} from "./helpers/inbound-image-fixtures.mjs";
const ready = async (f) => {
  const r = await f.receive();
  return { ...r, result: await f.service.ensure({ mediaRef: r.mediaRefs[0] }) };
};
test("fake pipeline caches once using exact original message and resource descriptors", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await ready(f);
  assert.equal(r.result.state, "ready");
  assert.deepEqual(
    f.transport.requests.map((x) => x.payload),
    [
      { path: { message_id: "om-1" }, params: { user_id_type: "open_id" } },
      {
        path: { message_id: "om-1", file_key: "secret-resource-key" },
        params: { type: "image" },
      },
    ],
  );
  await f.service.ensure({ mediaRef: r.mediaRefs[0] });
  assert.equal(f.transport.requests.length, 2);
  assert.equal(f.catalog.stats().activeDownloads, 0);
  assert.equal(await f.containsPrivateMarker("secret-resource-key"), false);
});
test("auth deadline retains physical ownership until actual late cleanup; never retries", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  f.transport.options.ignoreAbort = true;
  f.transport.pause("auth");
  const p = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  await f.transport.waitUntil("auth");
  f.clock.advance(30000);
  await assert.rejects(p, { code: "TRANSPORT_UNCONFIRMED" });
  assert.equal(f.catalog.stats().activeDownloads, 1);
  await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }), {
    code: "TRANSPORT_UNCONFIRMED",
  });
  assert.equal(f.transport.requests.length, 0);
  f.transport.confirmClosed();
  await f.drain();
  assert.equal(f.catalog.stats().activeDownloads, 0);
  assert.equal(f.catalog.stats().reservedBytes, 0);
});
for (const patch of [
  { chat_id: "foreign" },
  { message_id: "foreign" },
  { sender: { sender_type: "app", id_type: "open_id", id: "owner" } },
  { deleted: true },
  { body: { content: '{"image_key":"changed"}' } },
])
  test(`remote original anchor conflict rejects resource request ${JSON.stringify(patch)}`, async (t) => {
    const f = await imageFixture(t, { pipeline: true }),
      r = await f.receive();
    f.transport.options.itemPatch = patch;
    await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }));
    assert.equal(
      f.transport.requests.filter((x) => x.kind === "resource").length,
      0,
    );
  });
test("source ABA while actual request closure is paused emits no request", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  f.transport.pause("auth");
  const p = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  p.catch(() => {});
  await f.transport.waitUntil("auth");
  await f.mutate((s) => {
    s.projects[0].ownerId = "other";
  });
  await f.mutate((s) => {
    s.projects[0].ownerId = "owner";
  });
  f.transport.resume("auth");
  await assert.rejects(p);
  assert.equal(f.transport.requests.length, 0);
});
test("idle stream stops after 5s with confirmed close", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  f.transport.options.holdStream = true;
  const p = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  await f.transport.waitUntil("headers");
  await f.drain();
  f.clock.advance(5000);
  await assert.rejects(p, { code: "DEADLINE_EXCEEDED" });
  await f.drain();
  assert.equal(f.catalog.stats().activeDownloads, 0);
});
test("decode timeout without stop receipt retains two staging files and active slot", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  f.decoder.pause("decode");
  f.decoder.options.ignoreAbort = true;
  const p = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  await f.decoder.waitUntil("decode");
  f.clock.advance(5000);
  await assert.rejects(p, { code: "CLEANUP_UNCONFIRMED" });
  assert.equal(f.catalog.stats().activeDownloads, 1);
  assert.equal(f.cache.stats().stagingFiles, 2);
  f.decoder.confirmClosed();
  await f.drain();
  assert.equal(f.catalog.stats().activeDownloads, 0);
  assert.equal(f.cache.stats().stagingFiles, 0);
});
test("queue timeout cannot acquire a fresh deadline or launch after expiry", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    a = await f.receive();
  f.transport.pause("auth");
  f.transport.options.ignoreAbort = true;
  const one = f.service.ensure({ mediaRef: a.mediaRefs[0] });
  await f.transport.waitUntil("auth");
  const b = await f.receive(
    canonicalImage({ messageId: "om-2", eventId: "ev-2" }),
  );
  const two = f.service.ensure({ mediaRef: b.mediaRefs[0] });
  await f.drain();
  assert.equal(f.catalog.stats().queuedDownloads, 1);
  f.clock.advance(30000);
  await assert.rejects(one, { code: "TRANSPORT_UNCONFIRMED" });
  await assert.rejects(two, { code: "DEADLINE_EXCEEDED" });
  f.transport.confirmClosed();
  await f.drain();
  assert.equal(f.transport.requests.length, 0);
});

test("20s auth does not reset the total 30s deadline at resource open", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  f.transport.pause("auth");
  f.transport.pause("headers");
  const p = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  await f.transport.waitUntil("auth");
  f.clock.advance(20000);
  f.transport.resume("auth");
  await f.transport.waitUntil("headers");
  f.clock.advance(10000);
  await assert.rejects(p, { code: "DEADLINE_EXCEEDED" });
  assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
});
test("result rejection alone cannot release transport ownership", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  f.transport.options.rejectKind = "get";
  f.transport.options.ignoreAbort = true;
  await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }), {
    code: "TRANSPORT_UNCONFIRMED",
  });
  assert.equal(f.catalog.stats().activeDownloads, 1);
  f.transport.confirmClosed();
  await f.drain();
  assert.equal(f.catalog.stats().activeDownloads, 0);
});
test("decoder result alone cannot release files or publish ready without stop receipt", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  f.decoder.options.ignoreAbort = true;
  const p = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  await f.decoder.waitUntil("decode");
  await f.drain();
  assert.equal(f.cache.stats().stagingFiles, 2);
  assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
  f.clock.advance(5000);
  await assert.rejects(p, { code: "CLEANUP_UNCONFIRMED" });
  f.decoder.confirmClosed();
  await f.drain();
  assert.equal(f.catalog.stats().activeDownloads, 0);
});
test("transport stream ignoring destroy retains owner until actual stream-close receipt", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  f.transport.options.holdStream = true;
  f.transport.options.ignoreStreamDestroy = true;
  const p = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  await f.transport.waitUntil("headers");
  await f.drain();
  f.clock.advance(5000);
  await assert.rejects(p, { code: "TRANSPORT_UNCONFIRMED" });
  assert.equal(f.catalog.stats().activeDownloads, 1);
  await assert.rejects(f.service.close(), { code: "CLEANUP_UNCONFIRMED" });
  assert.throws(() => f.catalog.close(), { code: "CLEANUP_UNCONFIRMED" });
  f.transport.confirmClosed();
  await f.drain();
  await f.service.close();
});
test("global active two permits independent projects while per-project active stays one", async (t) => {
  const f = await imageFixture(t, {
      pipeline: true,
      limits: { maxImageBytes: 1000, maxToolBytes: 1000 },
    }),
    a = await f.receive(),
    p2 = await f.addProject("p2"),
    b = await f.receiveInProject(
      "p2",
      p2,
      canonicalImage({ messageId: "b", eventId: "b" }),
    );
  f.transport.pause("auth");
  f.transport.options.ignoreAbort = true;
  const one = f.service.ensure({ mediaRef: a.mediaRefs[0] }),
    two = f.service.ensure({ mediaRef: b.mediaRefs[0] });
  one.catch(() => {});
  two.catch(() => {});
  await f.transport.waitUntil("auth");
  assert.equal(f.catalog.stats().activeDownloads, 2);
  const c = await f.receive(canonicalImage({ messageId: "c", eventId: "c" })),
    three = f.service.ensure({ mediaRef: c.mediaRefs[0] });
  three.catch(() => {});
  assert.equal(f.catalog.stats().queuedDownloads, 1);
  f.clock.advance(30000);
  await Promise.allSettled([one, two, three]);
  f.transport.confirmClosed();
  await f.drain();
  assert.equal(f.catalog.stats().reservedBytes, 0);
});
test("production queue limit eight per project rejects ninth waiter before any request", async (t) => {
  const f = await imageFixture(t, {
    pipeline: true,
    limits: { maxImageBytes: 1000, maxToolBytes: 1000 },
  });
  f.transport.pause("auth");
  f.transport.options.ignoreAbort = true;
  const pending = [];
  for (let i = 0; i < 9; i++) {
    const r = await f.receive(
      canonicalImage({ messageId: `q${i}`, eventId: `q${i}` }),
    );
    const p = f.service.ensure({ mediaRef: r.mediaRefs[0] });
    p.catch(() => {});
    pending.push(p);
  }
  assert.equal(f.catalog.stats().activeDownloads, 1);
  assert.equal(f.catalog.stats().queuedDownloads, 8);
  const extra = await f.receive(
    canonicalImage({ messageId: "extra", eventId: "extra" }),
  );
  await assert.rejects(f.service.ensure({ mediaRef: extra.mediaRefs[0] }), {
    code: "CAPACITY_EXCEEDED",
  });
  f.clock.advance(30000);
  await Promise.allSettled(pending);
  f.transport.confirmClosed();
  await f.drain();
  assert.equal(f.transport.requests.length, 0);
});

test("production global queue 32 rejects 33rd waiter independently of project cap", async (t) => {
  const f = await imageFixture(t, {
      pipeline: true,
      limits: { maxImageBytes: 1000, maxToolBytes: 1000 },
    }),
    proofs = new Map([["p", f.route]]);
  for (const id of ["p2", "p3", "p4", "p5"])
    proofs.set(id, await f.addProject(id));
  f.transport.pause("auth");
  f.transport.options.ignoreAbort = true;
  const pending = [];
  for (const [project, count] of [
    ["p", 9],
    ["p2", 9],
    ["p3", 8],
    ["p4", 8],
  ])
    for (let i = 0; i < count; i++) {
      const c = canonicalImage({
          messageId: `${project}-${i}`,
          eventId: `${project}-${i}`,
        }),
        r =
          project === "p"
            ? await f.receive(c)
            : await f.receiveInProject(project, proofs.get(project), c);
      const p = f.service.ensure({ mediaRef: r.mediaRefs[0] });
      p.catch(() => {});
      pending.push(p);
    }
  assert.equal(f.catalog.stats().activeDownloads, 2);
  assert.equal(f.catalog.stats().queuedDownloads, 32);
  const r = await f.receiveInProject(
    "p5",
    proofs.get("p5"),
    canonicalImage({ messageId: "over", eventId: "over" }),
  );
  await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }), {
    code: "CAPACITY_EXCEEDED",
  });
  f.clock.advance(30000);
  await Promise.allSettled(pending);
  f.transport.confirmClosed();
  await f.drain();
  assert.equal(f.transport.requests.length, 0);
});
for (const broken of ["false-receipt", "missing-receipt", "throw-after-start"])
  test(`untrusted ${broken} cannot release ownership or manufacture ready`, async () => {
    const { execFileSync } = await import("node:child_process");
    const { rm } = await import("node:fs/promises");
    const helper = new URL(
      "./helpers/inbound-image-fixtures.mjs",
      import.meta.url,
    ).href;
    const script = `import {imageFixture} from ${JSON.stringify(helper)};const f=await imageFixture({after(){}},{pipeline:true});const original=f.transport.forConnection;f.transport.forConnection=()=>{const port=original();return {...port,resourceGet(p,o){const op=port.resourceGet(p,o);${broken === "false-receipt" ? "return {...op,settled:op.settled.then(()=>({closed:false}))}" : broken === "missing-receipt" ? "const {settled,...rest}=op;return rest" : "op.result.catch(()=>{});throw Error('lost private startup receipt')"}}}};const r=await f.receive();let code;try{await f.service.ensure({mediaRef:r.mediaRefs[0]})}catch(e){code=e.code}console.log(JSON.stringify({directory:f.directory,code,active:f.catalog.stats().activeDownloads,holds:f.catalog.stats().cleanupHolds}));process.exit(0);`;
    const output = JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
      }).trim(),
    );
    try {
      assert.equal(output.code, "TRANSPORT_UNCONFIRMED");
      assert.equal(output.active, 1);
      assert.equal(output.holds, 1);
    } finally {
      await rm(output.directory, { recursive: true, force: true });
    }
  });

test("revoke/regrant during decoder await cannot publish late output", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive();
  f.decoder.pause("decode");
  f.decoder.options.ignoreAbort = true;
  const pending = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  pending.catch(() => {});
  await f.decoder.waitUntil("decode");
  await f.mutate((s) => {
    s.projects[0].allowedChatIds = [];
  });
  await f.mutate((s) => {
    s.projects[0].allowedChatIds = ["group"];
  });
  await assert.rejects(pending, { code: "CLEANUP_UNCONFIRMED" });
  assert.equal(f.catalog.stats().activeDownloads, 1);
  f.decoder.confirmClosed();
  await f.drain();
  assert.equal(f.catalog.stats().reservedBytes, 0);
  assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
});
test("source change after rename but before dirsync completion prevents catalog ready", async (t) => {
  const { deferred } = await import("./helpers/inbound-image-fixtures.mjs"),
    gate = deferred(),
    entered = deferred();
  const f = await imageFixture(t, {
      pipeline: true,
      cacheFaults: async (point) => {
        if (point === "dirsync") {
          entered.resolve();
          await gate.promise;
        }
      },
    }),
    r = await f.receive();
  const pending = f.service.ensure({ mediaRef: r.mediaRefs[0] });
  pending.catch(() => {});
  await entered.promise;
  try {
    await f.mutate((s) => {
      s.messages[0].direction = "outbound";
    });
    await assert.rejects(pending, { code: "CLEANUP_UNCONFIRMED" });
  } finally {
    gate.resolve();
    await f.drain();
  }
  assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
  assert.equal(f.catalog.stats().reservedBytes, 0);
});

test("synchronous admission work cannot extend original total deadline", async (t) => {
  let clock;
  const f = await imageFixture(t, {
    pipeline: true,
    faults(point) {
      if (point === "cache-reserve") clock.advance(10000);
    },
  });
  clock = f.clock;
  const r = await f.receive();
  f.transport.options.ignoreAbort = true;
  f.transport.pause("auth");
  const pending = f.service.ensure({ mediaRef: r.mediaRefs[0] }),
    outcome = pending.then(
      () => "ready",
      (e) => e.code,
    );
  await f.transport.waitUntil("auth");
  clock.advance(20000);
  await f.drain();
  assert.equal(
    await Promise.race([
      outcome,
      new Promise((resolve) => setImmediate(() => resolve("still pending"))),
    ]),
    "TRANSPORT_UNCONFIRMED",
  );
  f.transport.confirmClosed();
  await f.drain();
});
test("synchronous decoder startup counts toward its fixed five-second deadline", async (t) => {
  const f = await imageFixture(t, { pipeline: true }),
    r = await f.receive(),
    original = f.decoder.normalize.bind(f.decoder);
  f.decoder.normalize = (params) => {
    f.clock.advance(6000);
    return original(params);
  };
  await assert.rejects(f.service.ensure({ mediaRef: r.mediaRefs[0] }), {
    code: "DEADLINE_EXCEEDED",
  });
  assert.notEqual(f.catalog.lookup(r.mediaRefs[0]).state, "ready");
});
