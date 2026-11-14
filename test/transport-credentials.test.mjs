import test from "node:test";
import fs from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createTransportCredentials } from "../src/transport-credentials.mjs";
import { fixture, deferred } from "./fixtures/credential-boundary.mjs";
const another = (f) =>
  createTransportCredentials({
    owner: f.owner,
    journal: f.journal,
    authority: f.authority,
    hostSecrets: f.hostSecrets,
    completionScope: f.scope,
  });
test("all namespace keys retain get/set compatibility, prototypes never become credentials", async (t) => {
  const f = await fixture(t);
  for (const key of ["app:p", "token:p", "onboarding-app:p", "__proto__"]) {
    await f.credentials.set(key, "FAKE-" + key);
    assert.equal(await f.credentials.get(key), "FAKE-" + key);
  }
  assert.equal(await f.credentials.get("missing"), null);
  assert.equal(f.calls.set, 4);
});
test("writing and unreconciled disk state refuses host reads/replacements across wrappers", async (t) => {
  const f = await fixture(t),
    other = another(f);
  const intent = await f.journal.begin("app:p");
  await assert.rejects(other.get("app:p"), {
    code: "credential_write_unreconciled",
  });
  await assert.rejects(f.credentials.set("app:p", "FAKE"), {
    code: "credential_write_unreconciled",
  });
  await f.journal.unreconciled(intent);
  await assert.rejects(
    other.capture({ projectId: "p", authorityProof: f.authority.capture("p") }),
  );
  assert.deepEqual(f.calls, { get: 0, set: 0, handoff: 0 });
});
test("leases are opaque, owner/authority bound, only trusted withValue sees the value", async (t) => {
  const f = await fixture(t);
  const lease = await f.credentials.capture({
    projectId: "p",
    authorityProof: f.authority.capture("p"),
  });
  assert.equal(JSON.stringify(lease), "{}");
  await f.credentials.verify(lease);
  f.credentials.assertCurrent(lease);
  assert.equal(
    await f.credentials.withValue(lease, (v) => {
      f.calls.handoff++;
      return v === "FAKE-A";
    }),
    true,
  );
  assert.throws(() => f.credentials.assertCurrent({ ...lease }));
  f.credentials.release(lease);
  f.credentials.release(lease);
  assert.throws(() => f.credentials.assertCurrent(lease));
});
test("same and other wrapper writes invalidate captured lease before host await including ABA", async (t) => {
  const entered = deferred(),
    gate = deferred();
  let value = "FAKE-A";
  const f = await fixture(t, {
    hostSecrets: {
      async get() {
        return value;
      },
      set(k, v) {
        value = v;
        entered.resolve();
        return gate.promise;
      },
    },
  });
  const other = another(f);
  const lease = await f.credentials.capture({
    projectId: "p",
    authorityProof: f.authority.capture("p"),
  });
  const run = other.set("app:p", "FAKE-B");
  await entered.promise;
  assert.throws(() => f.credentials.assertCurrent(lease));
  gate.resolve();
  await run;
  await other.set("app:p", "FAKE-A");
  await assert.rejects(f.credentials.verify(lease));
});
test("authority ABA across get await refuses capture and private handoff", async (t) => {
  const entered = deferred(),
    gate = deferred();
  const f = await fixture(t, {
    hostSecrets: {
      get() {
        entered.resolve();
        return gate.promise;
      },
      async set() {},
    },
  });
  const run = f.credentials.capture({
    projectId: "p",
    authorityProof: f.authority.capture("p"),
  });
  await entered.promise;
  await f.store.transact((s) => {
    s.projects[0].ownerId = "FAKE-OTHER";
  });
  await f.store.transact((s) => {
    s.projects[0].ownerId = "fake-owner";
  });
  gate.resolve("FAKE-A");
  await assert.rejects(run);
  assert.equal(f.calls.handoff, 0);
});
test("namespace serialization covers other keys and wrappers, no concurrent host work", async (t) => {
  const gate = deferred(),
    entered = deferred();
  const events = [];
  const f = await fixture(t, {
    hostSecrets: {
      get(k) {
        events.push(k);
        return Promise.resolve(null);
      },
      set(k) {
        events.push(k);
        entered.resolve();
        return gate.promise;
      },
    },
  });
  const other = another(f);
  const set = f.credentials.set("app:p", "FAKE");
  await entered.promise;
  const get = other.get("token:p");
  await Promise.resolve();
  assert.deepEqual(events, ["app:p"]);
  gate.resolve();
  await set;
  await get;
  assert.deepEqual(events, ["app:p", "token:p"]);
});
test("verify and withValue reread disk, paused authority and stale metadata never hand off", async (t) => {
  const f = await fixture(t);
  const lease = await f.credentials.capture({
    projectId: "p",
    authorityProof: f.authority.capture("p"),
  });
  await f.journal.begin("app:p");
  await assert.rejects(f.credentials.verify(lease));
  await assert.rejects(
    f.credentials.withValue(lease, () => {
      f.calls.handoff++;
    }),
  );
  assert.equal(f.calls.handoff, 0);
});
test("invalid arguments/getters/async authority errors are fixed, never echo fake secrets", async (t) => {
  const f = await fixture(t);
  let called = 0;
  await assert.rejects(
    f.credentials.capture({
      get projectId() {
        called++;
        throw Error("FAKE-SECRET");
      },
    }),
  );
  assert.equal(called, 0);
  for (const key of ["", null, "x".repeat(513), "\ud800"])
    await assert.rejects(f.credentials.get(key));
  assert.throws(() =>
    createTransportCredentials({
      owner: f.owner,
      journal: f.journal,
      authority: f.authority,
      hostSecrets: { ...f.hostSecrets },
      completionScope: f.scope,
    }),
  );
});
test("captured host method cannot be replaced by a getter while metadata read awaits", async (t) => {
  const f = await fixture(t);
  await f.journal.read();
  let invoked = 0;
  f.setQualificationHook(() => {
    Object.defineProperty(f.hostSecrets, "get", {
      configurable: true,
      get() {
        invoked++;
        throw Error("FAKE-SECRET");
      },
    });
  });
  await assert.rejects(f.credentials.get("app:p"));
  f.setQualificationHook(() => {});
  assert.equal(invoked, 0);
});
test("one unresolved namespace intent blocks other keys and new wrapper host consumers", async (t) => {
  const f = await fixture(t);
  await f.journal.begin("token:p");
  await assert.rejects(f.credentials.get("app:p"), {
    code: "credential_write_unreconciled",
  });
  await assert.rejects(another(f).set("onboarding-app:p", "FAKE"), {
    code: "credential_write_unreconciled",
  });
  assert.equal(f.calls.get, 0);
  assert.equal(f.calls.set, 0);
});
test("native Promise and thenable authority results cannot certify a synchronous lease", async (t) => {
  const f = await fixture(t);
  let observed = 0;
  for (const result of [
    Object.assign(Promise.reject(Error("FAKE-SECRET")), {
      id: "p",
      status: "active",
    }),
    {
      id: "p",
      status: "active",
      then(a, b) {
        observed++;
        b(Error("FAKE-SECRET"));
      },
    },
  ]) {
    const c = createTransportCredentials({
      owner: f.owner,
      journal: f.journal,
      hostSecrets: f.hostSecrets,
      completionScope: f.scope,
      authority: {
        assertCurrent() {
          return result;
        },
      },
    });
    await assert.rejects(
      c.capture({ projectId: "p", authorityProof: {} }),
      (e) =>
        e.code === "credential_unavailable" &&
        !String(e.stack).includes("FAKE-SECRET"),
    );
  }
  assert.equal(observed, 1);
  assert.equal(f.calls.get, 0);
});
test("asynchronous callback reentry is refused rather than deadlocking namespace queue", async (t) => {
  const f = await fixture(t);
  const lease = await f.credentials.capture({
    projectId: "p",
    authorityProof: f.authority.capture("p"),
  });
  let nested;
  await f.credentials.withValue(lease, async () => {
    nested = f.credentials.get("app:p");
    await assert.rejects(nested);
    return true;
  });
});
test("authority synchronous callback reentry invalidates outer lease publication", async (t) => {
  const f = await fixture(t);
  let c,
    armed = false,
    nested = 0;
  const originalAssert = f.authority.assertCurrent;
  f.authority.assertCurrent = function (proof) {
    const project = originalAssert(proof);
    if (armed) {
      nested++;
      assert.throws(() => c.assertCurrent(lease));
    }
    return project;
  };
  c = another(f);
  const lease = await c.capture({
    projectId: "p",
    authorityProof: f.authority.capture("p"),
  });
  armed = true;
  assert.throws(() => c.assertCurrent(lease));
  assert.equal(nested, 1);
});
test("close invalidates all wrappers and values synchronously and is idempotent", async (t) => {
  const f = await fixture(t),
    other = another(f);
  const lease = await f.credentials.capture({
    projectId: "p",
    authorityProof: f.authority.capture("p"),
  });
  const close = other.close();
  assert.equal(other.close(), close);
  assert.throws(() => f.credentials.assertCurrent(lease));
  await assert.rejects(f.credentials.get("app:p"));
  await close;
  f.credentials.release(lease);
});
test("cross-root crash leaves writing; late external fake host completion cannot be adopted", async (t) => {
  const { peer } = await import("./fixtures/credential-peer-client.mjs");
  const a = await peer(t, "crash-wait");
  const first = await a.next();
  assert.equal(first.hostRequest, true);
  const external = deferred();
  let externalWrites = 0;
  const externalValues = new Map();
  void external.promise.then(() => {
    externalWrites++;
    externalValues.set(first.key, first.value);
    a.send({ fulfill: true }); // late response is dropped only after actual A exit.
  });
  assert.equal((await a.next()).waiting, true);
  await a.stop();
  const b = await peer(t, "successor", a.base);
  external.resolve();
  await external.promise;
  const result = await b.next();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.counts, { get: 0, set: 0, handoff: 0 });
  assert.equal(externalWrites, 1);
  assert.equal(externalValues.get("app:p"), "FAKE-SECRET");
});
test("qualification callback queue reentry poisons outer host admission even when caught", async (t) => {
  const f = await fixture(t);
  let nested,
    armed = false;
  f.setQualificationHook(() => {
    if (armed) {
      nested = f.credentials.get("token:p");
      void nested.catch(() => {});
    }
  });
  const run = f.credentials.get("app:p");
  armed = true;
  await assert.rejects(run);
  f.setQualificationHook(() => {});
  await assert.rejects(nested);
  assert.equal(f.calls.get, 0);
});
test("verify await followed by authority change must fail synchronous handoff fence", async (t) => {
  const f = await fixture(t),
    lease = await f.credentials.capture({
      projectId: "p",
      authorityProof: f.authority.capture("p"),
    });
  await f.credentials.verify(lease);
  await f.store.transact((s) => {
    s.projects[0].status = "paused";
  });
  assert.throws(() => f.credentials.assertCurrent(lease));
  await assert.rejects(
    f.credentials.withValue(lease, () => {
      f.calls.handoff++;
    }),
  );
  assert.equal(f.calls.handoff, 0);
});
test("handoff results cannot publish after authority changes during callback await", async (t) => {
  const f = await fixture(t),
    gate = deferred(),
    entered = deferred(),
    lease = await f.credentials.capture({
      projectId: "p",
      authorityProof: f.authority.capture("p"),
    });
  const run = f.credentials.withValue(lease, () => {
    entered.resolve();
    return gate.promise;
  });
  await entered.promise;
  await f.store.transact((s) => {
    s.projects[0].ownerId = "FAKE-OTHER";
  });
  gate.resolve("FAKE-RESULT");
  await assert.rejects(run);
});
test("Scope and Credentials retain exact method identity across new wrappers", async (t) => {
  const f = await fixture(t);
  f.hostSecrets.get = async () => "FAKE-CHANGED";
  assert.throws(() => another(f));
  await assert.rejects(f.credentials.get("app:p"));
  assert.equal(f.calls.get, 0);
});
test("get validates actual bounded string/null promise result and sanitizes rejected getters", async (t) => {
  let selected = null;
  const f = await fixture(t, {
    hostSecrets: {
      get() {
        return typeof selected === "function" ? selected() : selected;
      },
      async set() {},
    },
  });
  for (const result of [
    "admitted",
    {
      then(a) {
        a("FAKE");
      },
    },
    Promise.resolve({ accepted: true }),
    Promise.resolve("\ud800"),
    Promise.resolve("x".repeat(1048577)),
  ]) {
    selected = result;
    await assert.rejects(f.credentials.get("app:p"));
  }
  selected = () => {
    const rejected = Promise.reject(Error("FAKE-SECRET"));
    Object.defineProperty(rejected, "then", {
      get() {
        throw Error("FAKE-SECRET");
      },
    });
    return rejected;
  };
  await assert.rejects(
    f.credentials.get("app:p"),
    (e) => !String(e.stack).includes("FAKE-SECRET"),
  );
});
test("wrong project proof and other wrapper lease never produce a private value", async (t) => {
  const f = await fixture(t),
    other = another(f);
  await assert.rejects(
    f.credentials.capture({
      projectId: "other",
      authorityProof: f.authority.capture("p"),
    }),
  );
  const lease = await f.credentials.capture({
    projectId: "p",
    authorityProof: f.authority.capture("p"),
  });
  await assert.rejects(
    other.withValue(lease, () => {
      f.calls.handoff++;
    }),
  );
  assert.throws(() => other.release(lease));
  assert.equal(f.calls.handoff, 0);
});
test(
  "close from inside an owned credential callback refuses instead of joining its own queue",
  { timeout: 1500 },
  async (t) => {
    const f = await fixture(t),
      lease = await f.credentials.capture({
        projectId: "p",
        authorityProof: f.authority.capture("p"),
      });
    assert.equal(
      await f.credentials.withValue(lease, async () => {
        await assert.rejects(f.credentials.close(), {
          code: "credential_unavailable",
        });
        return true;
      }),
      true,
    );
  },
);
for (const converted of ["FAKE-FORGED", null])
  test(`raw native host get object is rejected before mutable then can produce ${converted === null ? "null" : "text"}`, async (t) => {
    let thenCalls = 0;
    const f = await fixture(t, {
      hostSecrets: {
        get() {
          const receipt = { accepted: true },
            result = Promise.resolve(receipt);
          receipt.then = (resolve) => {
            thenCalls++;
            resolve(converted);
          };
          return result;
        },
        async set() {},
      },
    });
    await assert.rejects(f.credentials.get("app:p"), {
      code: "credential_unavailable",
    });
    assert.equal(thenCalls, 0);
  });
for (const transition of [
  "pause",
  "ownerABA",
  "groupRevoke",
  "trackerClose",
  "ownerClose",
])
  test(`capture revalidates before host read after paused metadata: ${transition}`, async (t) => {
    const f = await fixture(t);
    if (transition === "groupRevoke")
      await f.store.transact((s) => {
        s.projects[0].allowedChatIds = ["FAKE-ENABLED-GROUP"];
      });
    await f.journal.read();
    const proof = f.authority.capture("p"),
      entered = deferred(),
      release = deferred(),
      open = fs.open;
    let paused = false,
      closing;
    fs.open = async (...a) => {
      const h = await open(...a);
      if (
        !paused &&
        a[0] === join(f.domain.namespaceRoot, "credential-intents.json")
      ) {
        paused = true;
        entered.resolve();
        await release.promise;
      }
      return h;
    };
    const run = f.credentials.capture({
      projectId: "p",
      authorityProof: proof,
    });
    void run.catch(() => {});
    try {
      await entered.promise;
      if (transition === "pause")
        await f.store.transact((s) => {
          s.projects[0].status = "paused";
        });
      if (transition === "ownerABA") {
        await f.store.transact((s) => {
          s.projects[0].ownerId = "FAKE-OTHER";
        });
        await f.store.transact((s) => {
          s.projects[0].ownerId = "fake-owner";
        });
      }
      if (transition === "groupRevoke")
        await f.store.transact((s) => {
          s.projects[0].allowedChatIds = [];
        });
      if (transition === "trackerClose") f.authority.close();
      if (transition === "ownerClose") {
        closing = f.owner.close();
        void closing.catch(() => {});
      }
      release.resolve();
      await assert.rejects(run);
      assert.equal(f.calls.get, 0);
    } finally {
      release.resolve();
      await run.catch(() => {});
      fs.open = open;
      await closing;
    }
  });
for (const boundary of [
  "lastOwnerClosesTracker",
  "authorityDrainsOwner",
  "authoritySealsJournal",
])
  test(`capture final coupled checks prevent dispatch: ${boundary}`, async (t) => {
    const f = await fixture(t);
    await f.journal.read();
    let readClosed = false,
      authorityReturned = false;
    const originalAssert = f.authority.assertCurrent;
    f.authority.assertCurrent = function (proof) {
      const p = originalAssert(proof);
      authorityReturned = true;
      if (readClosed && boundary === "authorityDrainsOwner")
        f.owner.beginDrain();
      if (readClosed && boundary === "authoritySealsJournal") f.journal.seal();
      return p;
    };
    const c = another(f),
      proof = f.authority.capture("p"),
      open = fs.open;
    fs.open = async (...a) => {
      const h = await open(...a);
      if (a[0] === join(f.domain.namespaceRoot, "credential-intents.json")) {
        const close = h.close.bind(h);
        h.close = async () => {
          await close();
          readClosed = true;
        };
      }
      return h;
    };
    f.setQualificationHook(() => {
      if (!readClosed) authorityReturned = false;
      else if (boundary === "lastOwnerClosesTracker" && authorityReturned)
        f.authority.close();
    });
    try {
      await assert.rejects(
        c.capture({ projectId: "p", authorityProof: proof }),
      );
      assert.equal(f.calls.get, 0);
    } finally {
      fs.open = open;
      f.setQualificationHook(() => {});
    }
  });

test("generic owner get remains unbound to project proof and fresh actual capture stays supported", async (t) => {
  const f = await fixture(t),
    proof = f.authority.capture("p");
  await f.store.transact((s) => {
    s.projects[0].status = "paused";
  });
  assert.equal(await f.credentials.get("token:p"), "FAKE-TOKEN");
  const before = f.calls.get;
  await assert.rejects(
    f.credentials.capture({ projectId: "p", authorityProof: proof }),
  );
  assert.equal(f.calls.get, before);
  await f.store.transact((s) => {
    s.projects[0].status = "active";
  });
  const lease = await f.credentials.capture({
    projectId: "p",
    authorityProof: f.authority.capture("p"),
  });
  assert.equal(
    await f.credentials.withValue(lease, (v) => v === "FAKE-A"),
    true,
  );
});
