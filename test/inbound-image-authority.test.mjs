import test from "node:test";
import assert from "node:assert/strict";
import {
  imageFixture,
  canonicalImage,
  privateManifest,
} from "./helpers/inbound-image-fixtures.mjs";

const unavailable = { code: "SOURCE_UNAVAILABLE" };
test("same pending source has one opaque witness and idempotent observed receipt", async (t) => {
  const f = await imageFixture(t),
    c = canonicalImage(),
    a = f.capture(c),
    b = f.capture(structuredClone(c));
  assert.equal(a, b);
  assert.deepEqual(Object.keys(a), []);
  assert.ok(Object.isFrozen(a));
  const row = await f.commit(c),
    result = await f.observe(a, row);
  assert.equal(result.state, "observed");
  assert.equal(result.mediaRefs.length, 1);
  assert.match(result.mediaRefs[0], /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(await f.observe(b, row), result);
  assert.equal(f.catalog.stats().anchors, 1);
  assert.equal(
    JSON.stringify(f.store.snapshot()).includes("secret-resource-key"),
    false,
  );
  assert.equal(await f.containsPrivateMarker("secret-resource-key"), false);
  assert.equal(f.service.issueReadGrant, undefined);
  await assert.rejects(f.service.ensure({ mediaRef: result.mediaRefs[0] }), {
    code: "CAPABILITY_UNAVAILABLE",
  });
  await assert.rejects(
    f.service.read({}, {}, { mediaRef: result.mediaRefs[0] }),
    { code: "CAPABILITY_UNAVAILABLE" },
  );
});
for (const variant of ["manifest", "event", "canonical", "routing"])
  for (const reverse of [false, true])
    test(`double capture ${variant} conflicts before commit (reverse=${reverse})`, async (t) => {
      const f = await imageFixture(t),
        c = canonicalImage(),
        a = f.capture(c);
      let c2 = structuredClone(c),
        m = privateManifest(),
        proof = f.route;
      if (variant === "manifest")
        m = privateManifest(["different-private-key"]);
      if (variant === "event") c2.eventId = "ev-conflict";
      if (variant === "canonical") c2.mentions = [{ openId: "other-user" }];
      if (variant === "routing") proof = f.routing.capture();
      assert.throws(() => f.capture(c2, m, proof), unavailable);
      const row = await f.commit(reverse ? c2 : c);
      await assert.rejects(f.observe(a, row), unavailable);
      assert.throws(() => f.capture(c), unavailable);
      assert.equal(f.catalog.stats().assets, 0);
      assert.equal(f.catalog.stats().tombstones, 1);
    });
test("source conflict remains absorbing after expiry, restart and identical recapture", async (t) => {
  const f = await imageFixture(t),
    c = canonicalImage();
  f.capture(c);
  assert.throws(() => f.capture(c, privateManifest(["conflict"])), unavailable);
  f.clock.advance(60000);
  assert.throws(() => f.capture(c), unavailable);
  await f.restart();
  assert.throws(() => f.capture(c), unavailable);
});
test("pending expiry is fixed from first capture and never erased by retry", async (t) => {
  const f = await imageFixture(t),
    c = canonicalImage(),
    a = f.capture(c);
  f.clock.advance(29999);
  assert.equal(f.capture(c), a);
  f.clock.advance(1);
  assert.throws(() => f.capture(c), unavailable);
  const row = await f.commit(c);
  await assert.rejects(f.observe(a, row), unavailable);
  assert.equal(f.catalog.stats().pending, 0);
  assert.equal(f.catalog.stats().anchors, 1);
});
test("wall-clock rollback does not change witness deadline; monotonic rollback fences all work", async (t) => {
  const f = await imageFixture(t),
    c = canonicalImage(),
    w = f.capture(c);
  f.clock.wallRollback(1000000);
  const row = await f.commit(c);
  assert.equal((await f.observe(w, row)).state, "observed");
  f.clock.rollback(1);
  assert.throws(
    () => f.capture(canonicalImage({ messageId: "new", eventId: "new" })),
    { code: "CONTEXT_CHANGED" },
  );
  await assert.rejects(f.observe(w, row), { code: "CONTEXT_CHANGED" });
});
for (const field of [
  "ownerId",
  "appId",
  "allowedChatIds",
  "bindingRevision",
  "defaultTarget",
])
  test(`committed project ${field} ABA invalidates pending image`, async (t) => {
    const f = await imageFixture(t),
      c = canonicalImage(),
      w = f.capture(c),
      before = f.store.snapshot().projects[0][field];
    const values = {
      ownerId: "other",
      appId: "other",
      allowedChatIds: [],
      bindingRevision: 2,
      defaultTarget: "other",
    };
    await f.mutate((s) => {
      s.projects[0][field] = values[field];
    });
    await f.mutate((s) => {
      s.projects[0][field] = before;
    });
    const row = await f.commit(c);
    await assert.rejects(f.observe(w, row), unavailable);
    assert.throws(() => f.capture(c), unavailable);
  });
for (const field of [
  "source",
  "direction",
  "projectId",
  "kind",
  "mediaSummary",
  "text",
])
  test(`committed anchor ${field} ABA is absorbing`, async (t) => {
    const f = await imageFixture(t),
      r = await f.receive(),
      saved = structuredClone(r.row[field]);
    await f.mutate((s) => {
      const row = s.messages[0];
      if (field === "source") row.source.chatId = "foreign";
      else if (field === "mediaSummary") row.mediaSummary.imageCount = 4;
      else row[field] = "changed";
    });
    await f.mutate((s) => {
      s.messages[0][field] = saved;
    });
    await assert.rejects(f.observe(r.witness, r.row), unavailable);
    assert.throws(() => f.capture(canonicalImage()), unavailable);
  });
test("session generation revoke/regrant invalidates old route and never adopts new proof", async (t) => {
  const f = await imageFixture(t),
    c = canonicalImage(),
    w = f.capture(c);
  f.reRoute({ sessionGeneration: 2 });
  f.reRoute({ sessionGeneration: 1 });
  const row = await f.commit(c);
  await assert.rejects(f.observe(w, row), unavailable);
  assert.throws(() => f.capture(c), unavailable);
});
test("connection replacement across observe await invalidates even identical app client", async (t) => {
  const f = await imageFixture(t),
    c = canonicalImage(),
    w = f.capture(c),
    row = await f.commit(c);
  const pending = f.observe(w, row);
  f.replaceConnection();
  await assert.rejects(pending, unavailable);
});
test("source row mutation during observe await never publishes old version", async (t) => {
  const f = await imageFixture(t),
    c = canonicalImage(),
    w = f.capture(c),
    row = await f.commit(c);
  const change = f.mutate((s) => {
    s.messages[0].source.messageId = "changed";
  });
  const pending = f.observe(w, row);
  await change;
  await assert.rejects(pending, unavailable);
  assert.equal(f.catalog.stats().assets, 0);
});
for (const change of [
  { actorId: "wrong" },
  { senderType: "app" },
  { source: "recovered" },
  { chatType: "unknown" },
  { chatId: "group", chatType: "group", mentionedBot: false },
  { chatId: "foreign", chatType: "group", mentionedBot: true },
])
  test(`capture rejects untrusted source ${JSON.stringify(change)}`, async (t) => {
    const f = await imageFixture(t);
    assert.throws(() => f.capture(canonicalImage(change)), {
      code: "SOURCE_UNAVAILABLE",
    });
    assert.equal(f.catalog.stats().anchors, 0);
  });
test("allowlisted group with native mention and exact group route can be observed", async (t) => {
  const f = await imageFixture(t);
  f.reRoute({ audienceId: "group:group" });
  const r = await f.receive(
    canonicalImage({ chatId: "group", chatType: "group", mentionedBot: true }),
  );
  assert.equal(r.state, "observed");
});
test("wrong agent/audience/target/session fields and foreign proofs cannot obtain witness", async (t) => {
  const f = await imageFixture(t);
  for (const patch of [
    { audienceId: "private:foreign" },
    { targetId: "foreign" },
    { projectId: "foreign" },
    { bindingRevision: 2 },
    { agentId: "" },
    { sessionId: "" },
    { sessionGeneration: 0 },
  ]) {
    const route = {
      projectId: "p",
      audienceId: "private:chat-private",
      targetId: "target",
      bindingRevision: 1,
      agentId: "agent",
      sessionId: "session",
      sessionGeneration: 1,
      ...patch,
    };
    assert.throws(() =>
      f.capture(canonicalImage(), privateManifest(), f.routing.capture(route)),
    );
  }
  assert.throws(() =>
    f.capture(canonicalImage(), privateManifest(), Object.freeze({})),
  );
});
test("startup rows and missing manifest/catalog crash gap cannot be adopted", async (t) => {
  const f = await imageFixture(t),
    c = canonicalImage(),
    row = await f.commit(c);
  await f.restart();
  assert.throws(() => f.capture(c), unavailable);
  await assert.rejects(f.observe({}, row), unavailable);
  assert.equal(f.catalog.stats().assets, 0);
});
test("restart quarantines observed references and no new witness can revive them", async (t) => {
  const f = await imageFixture(t),
    r = await f.receive();
  await f.restart();
  assert.equal(f.catalog.lookup(r.mediaRefs[0]).state, "unavailable");
  assert.throws(() => f.capture(canonicalImage()), unavailable);
  await assert.rejects(f.observe(r.witness, r.row), unavailable);
});
test("explicit retract is absorbing and close fences callbacks and future capture", async (t) => {
  const f = await imageFixture(t),
    r = await f.receive();
  f.service.retract({
    projectId: "p",
    localInboundId: r.row.id,
    sourceGeneration: 1,
  });
  await assert.rejects(f.observe(r.witness, r.row), unavailable);
  assert.equal(f.catalog.lookup(r.mediaRefs[0]).state, "unavailable");
  await f.service.close();
  await f.service.close();
  await f.mutate((s) => {
    s.messages[0].source.chatId = "after-close";
  });
  assert.throws(
    () => f.capture(canonicalImage({ messageId: "fresh", eventId: "fresh" })),
    { code: "CONTEXT_CHANGED" },
  );
});
test("failed Store commit is never observed and cannot produce a receipt", async (t) => {
  const f = await imageFixture(t),
    w = f.capture();
  await assert.rejects(
    f.mutate((s) => {
      s.messages.push({});
      throw Error("rollback");
    }),
  );
  await assert.rejects(f.observe(w, { id: "absent" }), unavailable);
  assert.equal(f.catalog.stats().assets, 0);
});
test("identical semantic canonical/manifest key order reuses one pending witness", async (t) => {
  const f = await imageFixture(t),
    c = canonicalImage(),
    a = f.capture(c);
  const reordered = Object.fromEntries(Object.entries(c).reverse());
  assert.equal(
    f.capture(reordered, [{ key: "secret-resource-key", index: 0 }]),
    a,
  );
});
test("pending source is durably reserved before canonical Store commit", async (t) => {
  const f = await imageFixture(t);
  f.capture();
  assert.equal(f.store.snapshot().messages.length, 0);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(`${f.catalogDirectory}/catalog.sqlite`, {
    readOnly: true,
  });
  try {
    assert.equal(db.prepare("select count(*) n from sources").get().n, 1);
    assert.equal(db.prepare("select count(*) n from tombstones").get().n, 1);
  } finally {
    db.close();
  }
});
test("explicit close during observe await prevents publication without changing shared authority", async (t) => {
  const f = await imageFixture(t),
    c = canonicalImage(),
    w = f.capture(c),
    row = await f.commit(c),
    pending = f.observe(w, row);
  await f.service.close();
  await assert.rejects(pending, { code: "CONTEXT_CHANGED" });
  assert.equal(f.authority.assertCurrent(f.authority.capture("p")).id, "p");
});
test("nonfinite monotonic clock poisons the service even if clock is subsequently restored", async (t) => {
  const f = await imageFixture(t);
  f.clock.advance(NaN);
  assert.throws(() => f.capture(), { code: "CONTEXT_CHANGED" });
});
