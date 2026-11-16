import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  Store,
  createProject,
  getStoreBeforeCommitHook,
} from "../src/core.mjs";
import { createAuthorityTracker } from "../src/authority-tracker.mjs";
const project = (id) =>
  createProject({
    id,
    name: id,
    workspacePath: "/tmp/synthetic",
    worktreeId: "w",
    terminalHandle: "t",
    appId: "a",
    ownerId: "owner",
  });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "core-managed-fence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  const store = new Store(file, options);
  await store.load();
  return { store, file, dir };
}

test("private precommit candidate is frozen and retained draft cannot change disk or publication", async (t) => {
  const entered = deferred(),
    gate = deferred();
  let retained, observation;
  const { store, file } = await fixture(t, {
    beforeCommit(input) {
      observation = input;
      entered.resolve();
      return gate.promise;
    },
  });
  const tx = store.transact((s) => {
    retained = s;
    s.events.push({ kind: "original" });
  });
  await entered.promise;
  assert.ok(Object.isFrozen(observation));
  assert.ok(Object.isFrozen(observation.draft.events[0]));
  assert.throws(() => observation.draft.events.push({ kind: "foreign" }));
  retained.events[0].kind = "changed";
  gate.resolve({ kind: "allow" });
  await tx;
  retained.events.push({ kind: "late" });
  assert.deepEqual(store.snapshot().events, [{ kind: "original" }]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), store.snapshot());
});

test("blocked hook outcome is durable, and a failed hook blocks only authority changes", async (t) => {
  let response = { kind: "allow" };
  const { store, file } = await fixture(t, {
    beforeCommit() {
      if (response instanceof Error) throw response;
      return response;
    },
  });
  await store.transact((s) => s.projects.push(project("p"), project("q")));
  response = { kind: "blocked", projectIds: ["p"] };
  await store.transact((s) => {
    s.projects[0].ownerId = "new";
  });
  assert.deepEqual(store.snapshot().managedAuthorityFence, {
    blockedProjectIds: ["p"],
    allBlocked: false,
  });
  response = Error("private failure must not escape");
  await store.transact((s) => {
    s.projects[1].appId = "new";
  });
  assert.deepEqual(store.snapshot().managedAuthorityFence.blockedProjectIds, [
    "p",
    "q",
  ]);
  const reopened = new Store(file);
  await reopened.load();
  assert.deepEqual(reopened.snapshot(), store.snapshot());
});

for (const change of [
  (s) => delete s.managedAuthorityFence,
  (s) => (s.managedAuthorityFence.blockedProjectIds = []),
  (s) =>
    (s.managedAuthorityFence = { blockedProjectIds: [], allBlocked: true }),
])
  test(
    "every no-hook transaction refuses tombstone removal including global downgrade " +
      String(change),
    async (t) => {
      const { store } = await fixture(t);
      await store.transact((s) => {
        s.managedAuthorityFence = {
          blockedProjectIds: ["p"],
          allBlocked: false,
        };
      });
      await assert.rejects(store.transact(change), {
        code: "MANAGED_FENCE_INVALID",
      });
      assert.deepEqual(
        store.snapshot().managedAuthorityFence.blockedProjectIds,
        ["p"],
      );
    },
  );

test("delete/recreate and restart cannot revive a blocked project; unrelated tracker proof remains current", async (t) => {
  const { store, file } = await fixture(t);
  await store.transact((s) => s.projects.push(project("p"), project("q")));
  const tracker = createAuthorityTracker(store);
  t.after(() => tracker.close());
  const p = tracker.capture("p"),
    q = tracker.capture("q");
  await store.transact((s) => {
    s.managedAuthorityFence = { blockedProjectIds: ["p"], allBlocked: false };
  });
  assert.throws(() => tracker.assertCurrent(p), { code: "AUTHORITY_CHANGED" });
  assert.throws(() => tracker.capture("p"), { code: "AUTHORITY_CHANGED" });
  assert.equal(tracker.assertCurrent(q).id, "q");
  await store.transact((s) => {
    s.projects = s.projects.filter((p) => p.id !== "p");
  });
  await store.transact((s) => s.projects.push(project("p")));
  const reopened = new Store(file);
  await reopened.load();
  const other = createAuthorityTracker(reopened);
  t.after(() => other.close());
  assert.throws(() => other.capture("p"), { code: "AUTHORITY_CHANGED" });
  await assert.rejects(
    store.transact((s) => {
      s.managedAuthorityFence.allBlocked = true;
      s.managedAuthorityFence.blockedProjectIds = [];
    }),
    { code: "MANAGED_FENCE_INVALID" },
  );
});

test("64 exact tombstones then overflow is absorbing global denial, not a product project limit", async (t) => {
  let ids = [];
  const { store } = await fixture(t, {
    beforeCommit: () => ({ kind: "blocked", projectIds: ids }),
  });
  await store.transact((s) => {
    for (let i = 0; i < 70; i++) s.projects.push(project("p" + i));
  });
  ids = Array.from({ length: 64 }, (_, i) => "p" + i);
  await store.transact(() => {});
  assert.equal(store.snapshot().managedAuthorityFence.allBlocked, false);
  const tracker = createAuthorityTracker(store);
  t.after(() => tracker.close());
  const proof = tracker.capture("p69");
  ids = ["p64"];
  await store.transact(() => {});
  assert.equal(store.snapshot().projects.length, 70);
  assert.equal(
    store.snapshot().managedAuthorityFence.blockedProjectIds.length,
    64,
  );
  assert.equal(store.snapshot().managedAuthorityFence.allBlocked, true);
  assert.throws(() => tracker.assertCurrent(proof), {
    code: "AUTHORITY_CHANGED",
  });
  await assert.rejects(
    store.transact((s) => {
      s.managedAuthorityFence.allBlocked = false;
    }),
    { code: "MANAGED_FENCE_INVALID" },
  );
});

test("fence schemas and descriptors are checked before getters and loaded state is validated", async (t) => {
  const { store, file } = await fixture(t);
  let calls = 0;
  await assert.rejects(
    store.transact((s) => {
      Object.defineProperty(s, "managedAuthorityFence", {
        enumerable: true,
        get() {
          calls++;
          return {};
        },
      });
    }),
  );
  assert.equal(calls, 0);
  for (const fence of [
    { blockedProjectIds: ["p", "p"], allBlocked: false },
    { blockedProjectIds: [""], allBlocked: false },
    { blockedProjectIds: [], allBlocked: false, grant: true },
  ])
    await assert.rejects(
      store.transact((s) => {
        s.managedAuthorityFence = fence;
      }),
      { code: "MANAGED_FENCE_INVALID" },
    );
  await writeFile(
    file,
    JSON.stringify({
      ...store.snapshot(),
      managedAuthorityFence: { blockedProjectIds: [], allBlocked: "yes" },
    }),
  );
  await assert.rejects(new Store(file).load(), {
    code: "MANAGED_FENCE_INVALID",
  });
});

test("failed disk publication retains committed fence and leaves tracker current", async (t) => {
  const { store, file } = await fixture(t);
  await store.transact((s) => {
    s.projects.push(project("p"));
    s.managedAuthorityFence = { blockedProjectIds: ["old"], allBlocked: false };
  });
  const tracker = createAuthorityTracker(store);
  t.after(() => tracker.close());
  const proof = tracker.capture("p");
  const saved = store.snapshot();
  await rm(file);
  await mkdir(file);
  await assert.rejects(
    store.transact((s) => {
      s.managedAuthorityFence.blockedProjectIds.push("p");
    }),
  );
  assert.deepEqual(store.snapshot(), saved);
  assert.equal(tracker.assertCurrent(proof).id, "p");
});

test("healthy no-hook state has no fence and preserves exact IDs rather than normalizing aliases", async (t) => {
  const { store } = await fixture(t);
  await store.transact((s) => {
    s.projects.push(project(" p "), project("p"));
    s.managedAuthorityFence = { blockedProjectIds: [" p "], allBlocked: false };
  });
  const tracker = createAuthorityTracker(store);
  t.after(() => tracker.close());
  assert.equal(tracker.assertCurrent(tracker.capture("p")).id, "p");
  assert.throws(() => tracker.capture(" p "));
  const f = await fixture(t);
  await f.store.transact((s) => s.events.push({ ordinary: true }));
  assert.equal(
    Object.hasOwn(f.store.snapshot(), "managedAuthorityFence"),
    false,
  );
});

test("noncanonical hook receipts never run getters/thenables and cannot make an authority switch usable", async (t) => {
  let mode = "allow",
    calls = 0;
  const { store } = await fixture(t, {
    beforeCommit() {
      if (mode === "allow") return { kind: "allow" };
      if (mode === "getter")
        return Object.defineProperty({}, "kind", {
          enumerable: true,
          get() {
            calls++;
            return "allow";
          },
        });
      return {
        then() {
          calls++;
        },
      };
    },
  });
  await store.transact((s) => s.projects.push(project("p")));
  mode = "getter";
  await store.transact((s) => {
    s.projects[0].ownerId = "next";
  });
  assert.equal(calls, 0);
  assert.deepEqual(store.snapshot().managedAuthorityFence.blockedProjectIds, [
    "p",
  ]);
  mode = "thenable";
  await store.transact((s) => {
    s.projects[0].ownerId = "third";
  });
  assert.equal(calls, 0);
});

test("deny-only hook failure cannot stop an unrelated legacy receipt transaction", async (t) => {
  let failing = false;
  const { store } = await fixture(t, {
    beforeCommit() {
      if (failing) throw Error("private hook failure");
      return { kind: "allow" };
    },
  });
  await store.transact((s) => s.projects.push(project("p")));
  failing = true;
  await store.transact((s) => {
    s.deliveries.push({ id: "legacy-receipt", projectId: "p", status: "sent" });
  });
  assert.equal(store.snapshot().deliveries[0].status, "sent");
  assert.equal(store.snapshot().managedAuthorityFence, undefined);
});

test("fixed hook deadline retains unknown source, blocks changes and never adopts its late allow receipt", async (t) => {
  const source = deferred(),
    entered = deferred();
  let hold = false,
    calls = 0;
  const { store } = await fixture(t, {
    beforeCommit() {
      if (!hold) return { kind: "allow" };
      calls++;
      entered.resolve();
      return source.promise;
    },
  });
  await store.transact((s) => s.projects.push(project("p"), project("q")));
  hold = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const write = store.transact((s) => {
    s.projects[0].ownerId = "next";
  });
  await entered.promise;
  t.mock.timers.tick(5000);
  await write;
  assert.deepEqual(store.snapshot().managedAuthorityFence.blockedProjectIds, [
    "p",
  ]);
  await store.transact((s) => {
    s.projects[1].appId = "next";
  });
  assert.equal(calls, 1);
  assert.deepEqual(store.snapshot().managedAuthorityFence.blockedProjectIds, [
    "p",
    "q",
  ]);
  source.resolve({ kind: "allow" });
  await Promise.resolve();
  await store.transact((s) => {
    s.events.push({ kind: "late-original-receipt-not-authorization" });
  });
  assert.deepEqual(store.snapshot().managedAuthorityFence.blockedProjectIds, [
    "p",
    "q",
  ]);
});

test("first intrinsic hook observer sees raw mutable receipt and never assimilates its later then accessor", async (t) => {
  let hold = false,
    calls = 0;
  const source = deferred(),
    entered = deferred();
  const { store } = await fixture(t, {
    beforeCommit() {
      if (!hold) return { kind: "allow" };
      entered.resolve();
      return source.promise;
    },
  });
  await store.transact((s) => s.projects.push(project("p")));
  hold = true;
  const write = store.transact((s) => {
    s.projects[0].ownerId = "next";
  });
  await entered.promise;
  const receipt = { kind: "allow" };
  source.resolve(receipt);
  Object.defineProperty(receipt, "then", {
    enumerable: true,
    get() {
      calls++;
      return () => {};
    },
  });
  await write;
  assert.equal(calls, 0);
  assert.deepEqual(store.snapshot().managedAuthorityFence.blockedProjectIds, [
    "p",
  ]);
});

test("passive Core hook identity is descriptor-safe and constructor-captured without callbacks or reads", async (t) => {
  const hook = () => ({ kind: "allow" }),
    options = { beforeCommit: hook };
  const f = await fixture(t, options);
  options.beforeCommit = () => ({ kind: "blocked", projectIds: ["p"] });
  let calls = 0;
  const original = f.store.snapshot;
  f.store.snapshot = () => {
    calls++;
    throw Error("must not read");
  };
  assert.equal(getStoreBeforeCommitHook({ store: f.store }), hook);
  const getter = Object.defineProperty({}, "store", {
    enumerable: true,
    get() {
      calls++;
      return f.store;
    },
  });
  assert.throws(() => getStoreBeforeCommitHook(getter));
  const proxy = new Proxy(
    { store: f.store },
    {
      getPrototypeOf() {
        calls++;
        throw Error("trap");
      },
    },
  );
  assert.throws(() => getStoreBeforeCommitHook(proxy));
  assert.throws(() =>
    getStoreBeforeCommitHook({ store: Object.create(Store.prototype) }),
  );
  assert.equal(calls, 0);
  f.store.snapshot = original;
  const other = new Store(join(f.dir, "other-hook.json"), {
    beforeCommit: hook,
  });
  assert.throws(() => getStoreBeforeCommitHook({ store: f.store }));
  assert.throws(() => getStoreBeforeCommitHook({ store: other }));
});

test("Core constructor beforeCommit options refuse Proxy traps and accessors before invocation", () => {
  let calls = 0;
  const proxy = new Proxy(
    { beforeCommit: () => ({ kind: "allow" }) },
    {
      getPrototypeOf() {
        calls++;
        throw Error("proxy trap");
      },
    },
  );
  assert.throws(() => new Store("/unused-synthetic-core.json", proxy));
  assert.equal(calls, 0);
  const getter = Object.defineProperty({}, "beforeCommit", {
    enumerable: true,
    get() {
      calls++;
      return () => ({ kind: "allow" });
    },
  });
  assert.throws(() => new Store("/unused-synthetic-core.json", getter));
  assert.equal(calls, 0);
});
