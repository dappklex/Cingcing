import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, createProject } from "../src/core.mjs";
import { createAuthorityTracker } from "../src/authority-tracker.mjs";
import * as authorityProducer from "../src/authority-tracker.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-authority-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "state.json"));
  await store.load();
  await store.transact((s) =>
    s.projects.push(
      createProject({
        id: "p",
        name: "Fake",
        workspacePath: dir,
        worktreeId: "w",
        terminalHandle: "t",
        appId: "fake-app",
        ownerId: "fake-owner",
      }),
    ),
  );
  const tracker = createAuthorityTracker(store);
  t.after(() => tracker.close());
  return { store, tracker, dir };
}

test("authority proofs are opaque, tracker-local, invalid across restart and idempotent close", async (t) => {
  const { store, tracker } = await fixture(t),
    proof = tracker.capture("p");
  assert.deepEqual(Object.keys(proof), []);
  assert.equal(Object.isFrozen(proof), true);
  assert.equal(tracker.assertCurrent(proof).ownerId, "fake-owner");
  assert.throws(() => tracker.assertCurrent({}), { code: "AUTHORITY_CHANGED" });
  assert.throws(() => tracker.assertCurrent(null), {
    code: "AUTHORITY_CHANGED",
  });
  const other = createAuthorityTracker(store);
  assert.throws(() => other.assertCurrent(proof), {
    code: "AUTHORITY_CHANGED",
  });
  other.close();
  assert.equal(tracker.close(), undefined);
  assert.equal(tracker.close(), undefined);
  assert.throws(() => tracker.assertCurrent(proof), {
    code: "AUTHORITY_CHANGED",
  });
  assert.throws(() => tracker.capture("p"), { code: "AUTHORITY_CHANGED" });
});

test("authority proofs ignore health and failed writes but reject each committed ABA before final callbacks", async (t) => {
  const { store, tracker, dir } = await fixture(t),
    proof = tracker.capture("p");
  await store.transact((s) => {
    s.projects[0].connectionStatus = "connected";
    s.projects[0].lastError = null;
  });
  await assert.rejects(
    store.transact((s) => {
      s.projects[0].ownerId = "wrong";
      throw Error("fake rollback");
    }),
  );
  await assert.rejects(
    store.transact((s) => {
      s.projects[0].ownerId = null;
    }),
  );
  // A real filesystem failure must not publish a change or notify committed observers.
  let notices = 0;
  const unsubscribe = store.subscribeCommitted(() => notices++);
  const original = store.file;
  await writeFile(join(dir, "blocked"), "fake non-directory");
  store.file = join(dir, "blocked", "state.json");
  await assert.rejects(
    store.transact((s) => {
      s.projects[0].ownerId = "wrong";
    }),
  );
  store.file = original;
  assert.equal(notices, 0);
  unsubscribe();
  assert.equal(tracker.assertCurrent(proof).ownerId, "fake-owner");
  const changes = ["other", "fake-owner"].map((ownerId) =>
    store.transact((s) => {
      s.projects[0].ownerId = ownerId;
    }),
  );
  await Promise.all(changes);
  assert.throws(() => tracker.assertCurrent(proof), {
    code: "AUTHORITY_CHANGED",
  });
  const fresh = tracker.capture("p");
  assert.equal(tracker.assertCurrent(fresh).ownerId, "fake-owner");
});

test("authority removal/readdition, pause/regrant and group revoke/regrant cannot restore an old epoch", async (t) => {
  const { store, tracker } = await fixture(t);
  for (const transition of [
    [
      (p) => {
        p.status = "paused";
      },
      (p) => {
        p.status = "active";
      },
    ],
    [
      (p) => {
        p.allowedChatIds = ["group"];
      },
      (p) => {
        p.allowedChatIds = [];
      },
    ],
    [
      (p) => {
        p.appId = "other-app";
      },
      (p) => {
        p.appId = "fake-app";
      },
    ],
  ]) {
    const proof = tracker.capture("p");
    await store.transact((s) => transition[0](s.projects[0]));
    await store.transact((s) => transition[1](s.projects[0]));
    assert.throws(() => tracker.assertCurrent(proof), {
      code: "AUTHORITY_CHANGED",
    });
  }
  const p = store.snapshot().projects[0],
    proof = tracker.capture("p");
  await store.transact((s) => {
    s.projects = [];
  });
  await store.transact((s) => s.projects.push(p));
  assert.throws(() => tracker.assertCurrent(proof), {
    code: "AUTHORITY_CHANGED",
  });
});

test("authority capture refuses inactive or absent projects", async (t) => {
  const { store, tracker } = await fixture(t);
  assert.throws(() => tracker.capture("missing"), {
    code: "AUTHORITY_CHANGED",
  });
  await store.transact((s) => {
    s.projects[0].status = "paused";
  });
  assert.throws(() => tracker.capture("p"), { code: "AUTHORITY_CHANGED" });
});

const passive = (input) => {
  assert.equal(
    typeof authorityProducer.assertAuthorityTrackerProofCurrent,
    "function",
  );
  return authorityProducer.assertAuthorityTrackerProofCurrent(input);
};
const passiveArgs = (tracker, proof, projectId = "p") => ({
  tracker,
  proof,
  projectId,
});
test("passive producer recognizes actual factory tracker without snapshot or public callback", async (t) => {
  const { store, tracker } = await fixture(t),
    proof = tracker.capture("p");
  let callbacks = 0;
  assert.deepEqual(Object.keys(tracker).sort(), [
    "assertCurrent",
    "capture",
    "close",
  ]);
  store.snapshot = () => {
    callbacks++;
    throw Error("must not read snapshot");
  };
  Object.defineProperty(tracker, "assertCurrent", {
    get() {
      callbacks++;
      throw Error("must not invoke public method");
    },
  });
  assert.equal(passive(passiveArgs(tracker, proof)), undefined);
  assert.equal(callbacks, 0);
});
test("passive producer rejects tracker/proof copies foreign factories/modules and wrong project", async (t) => {
  const { tracker, store } = await fixture(t),
    proof = tracker.capture("p"),
    other = createAuthorityTracker(store);
  t.after(() => other.close());
  const foreign = await import("../src/authority-tracker.mjs?passive-foreign"),
    foreignTracker = foreign.createAuthorityTracker(store);
  t.after(() => foreignTracker.close());
  for (const input of [
    passiveArgs({ ...tracker }, proof),
    passiveArgs(other, proof),
    passiveArgs(foreignTracker, proof),
    passiveArgs(tracker, { ...proof }),
    passiveArgs(tracker, foreignTracker.capture("p")),
    passiveArgs(tracker, proof, "other"),
  ])
    assert.throws(() => passive(input), { code: "AUTHORITY_CHANGED" });
  assert.equal(typeof foreign.assertAuthorityTrackerProofCurrent, "function");
  assert.throws(
    () =>
      foreign.assertAuthorityTrackerProofCurrent(passiveArgs(tracker, proof)),
    { code: "AUTHORITY_CHANGED" },
  );
});
test("passive producer rejects descriptors Proxy traps thenables and unsafe primitive ids without callbacks", async (t) => {
  const { tracker } = await fixture(t),
    proof = tracker.capture("p");
  let calls = 0;
  const proxy = new Proxy(passiveArgs(tracker, proof), {
    getPrototypeOf() {
      calls++;
      throw Error("trap");
    },
    ownKeys() {
      calls++;
      throw Error("trap");
    },
    get() {
      calls++;
      throw Error("trap");
    },
  });
  const thenable = {
    then() {
      calls++;
    },
  };
  for (const input of [
    proxy,
    {
      tracker,
      proof,
      get projectId() {
        calls++;
        return "p";
      },
    },
    passiveArgs(tracker, proof, thenable),
    passiveArgs(tracker, proof, ""),
    passiveArgs(tracker, proof, "x".repeat(513)),
    passiveArgs(tracker, proof, "\ud800"),
    passiveArgs(tracker, thenable),
    { ...passiveArgs(tracker, proof), extra: true },
  ])
    assert.throws(() => passive(input), { code: "AUTHORITY_CHANGED" });
  assert.equal(calls, 0);
  passive(passiveArgs(tracker, proof));
});
test("passive epoch changes before committed transaction resolves and never revives after owner ABA", async (t) => {
  const { store, tracker } = await fixture(t),
    proof = tracker.capture("p");
  let notices = 0;
  const off = store.subscribeCommitted(() => {
    notices++;
    assert.throws(() => passive(passiveArgs(tracker, proof)), {
      code: "AUTHORITY_CHANGED",
    });
  });
  t.after(off);
  await store.transact((s) => {
    s.projects[0].ownerId = "other";
  });
  await store.transact((s) => {
    s.projects[0].ownerId = "fake-owner";
  });
  assert.equal(notices, 2);
  assert.throws(() => passive(passiveArgs(tracker, proof)), {
    code: "AUTHORITY_CHANGED",
  });
  passive(passiveArgs(tracker, tracker.capture("p")));
});
test("passive proofs refuse pause removal close and tracker restart but tolerate failed/health transactions", async (t) => {
  const { store, tracker } = await fixture(t);
  let proof = tracker.capture("p");
  await store.transact((s) => {
    s.projects[0].connectionStatus = "ready";
  });
  await assert.rejects(
    store.transact((s) => {
      s.projects[0].ownerId = "bad";
      throw Error("rollback");
    }),
  );
  passive(passiveArgs(tracker, proof));
  await store.transact((s) => {
    s.projects[0].status = "paused";
  });
  assert.throws(() => passive(passiveArgs(tracker, proof)), {
    code: "AUTHORITY_CHANGED",
  });
  await store.transact((s) => {
    s.projects[0].status = "active";
  });
  proof = tracker.capture("p");
  tracker.close();
  assert.throws(() => passive(passiveArgs(tracker, proof)), {
    code: "AUTHORITY_CHANGED",
  });
  const next = createAuthorityTracker(store);
  t.after(() => next.close());
  assert.throws(() => passive(passiveArgs(next, proof)), {
    code: "AUTHORITY_CHANGED",
  });
  const fresh = next.capture("p");
  await store.transact((s) => {
    s.projects = [];
  });
  assert.throws(() => passive(passiveArgs(next, fresh)), {
    code: "AUTHORITY_CHANGED",
  });
});
test("failed committed observer permanently breaks passive provenance even after snapshot recovery", async (t) => {
  const { store, tracker } = await fixture(t),
    proof = tracker.capture("p"),
    snapshot = store.snapshot.bind(store);
  store.snapshot = () => {
    throw Error("unknown observation");
  };
  await store.transact((s) => {
    s.projects[0].ownerId = "other";
  });
  store.snapshot = snapshot;
  await store.transact((s) => {
    s.projects[0].ownerId = "fake-owner";
  });
  assert.throws(() => passive(passiveArgs(tracker, proof)), {
    code: "AUTHORITY_CHANGED",
  });
  assert.throws(() => tracker.capture("p"), { code: "AUTHORITY_CHANGED" });
});

function healthyTracker(input) {
  assert.equal(
    typeof authorityProducer.assertAuthorityTrackerHealthy,
    "function",
    "Task5 passive Tracker health producer must exist",
  );
  return authorityProducer.assertAuthorityTrackerHealthy(input);
}

test("passive tracker health differs from ordinary revoked proof without Store access or recapture", async (t) => {
  assert.equal(
    typeof authorityProducer.assertAuthorityTrackerHealthy,
    "function",
  );
  const { store, tracker } = await fixture(t),
    proof = tracker.capture("p");
  assert.equal(healthyTracker({ tracker }), undefined);
  await store.transact((s) => {
    s.projects[0].status = "paused";
  });
  assert.throws(() => passive(passiveArgs(tracker, proof)), {
    code: "AUTHORITY_CHANGED",
  });
  const snapshot = store.snapshot;
  let reads = 0;
  store.snapshot = () => {
    reads++;
    throw Error("must not read");
  };
  assert.equal(healthyTracker({ tracker }), undefined);
  store.snapshot = snapshot;
  assert.equal(reads, 0);
  tracker.close();
  assert.throws(() => healthyTracker({ tracker }), {
    code: "AUTHORITY_TRACKER_UNAVAILABLE",
  });
});

test("passive tracker health detects sticky observer break before commit resolution and after recovery", async (t) => {
  assert.equal(
    typeof authorityProducer.assertAuthorityTrackerHealthy,
    "function",
  );
  const { store, tracker } = await fixture(t),
    snapshot = store.snapshot;
  let notices = 0;
  const off = store.subscribeCommitted(() => {
    notices++;
    assert.throws(() => healthyTracker({ tracker }), {
      code: "AUTHORITY_TRACKER_UNAVAILABLE",
    });
  });
  t.after(off);
  store.snapshot = () => {
    throw Error("SYNTHETIC_UNKNOWN_OBSERVATION");
  };
  await store.transact((s) => {
    s.projects[0].ownerId = "other";
  });
  store.snapshot = snapshot;
  await store.transact((s) => {
    s.projects[0].ownerId = "fake-owner";
  });
  assert.equal(notices, 2);
  assert.throws(() => healthyTracker({ tracker }), {
    code: "AUTHORITY_TRACKER_UNAVAILABLE",
  });
});

test("passive tracker health rejects fake copy foreign and trap inputs without callbacks", async (t) => {
  assert.equal(
    typeof authorityProducer.assertAuthorityTrackerHealthy,
    "function",
  );
  const { store, tracker } = await fixture(t);
  let calls = 0;
  const foreign = await import(
    new URL(
      "../src/authority-tracker.mjs?health-foreign-producer",
      import.meta.url,
    )
  );
  const foreignTracker = foreign.createAuthorityTracker(store);
  t.after(() => foreignTracker.close());
  for (const input of [
    { tracker: {} },
    { tracker: { ...tracker } },
    { tracker: foreignTracker },
    {
      tracker: new Proxy(tracker, {
        get() {
          calls++;
        },
      }),
    },
    new Proxy(
      { tracker },
      {
        get() {
          calls++;
        },
        ownKeys() {
          calls++;
          return [];
        },
      },
    ),
    {
      get tracker() {
        calls++;
        return tracker;
      },
    },
    { tracker, extra: true },
    Object.create({ tracker }),
    {
      tracker: {
        then() {
          calls++;
        },
      },
    },
    undefined,
  ])
    assert.throws(() => healthyTracker(input), {
      code: "AUTHORITY_TRACKER_UNAVAILABLE",
    });
  assert.throws(() => foreign.assertAuthorityTrackerHealthy({ tracker }), {
    code: "AUTHORITY_TRACKER_UNAVAILABLE",
  });
  assert.equal(calls, 0);
  assert.equal(healthyTracker({ tracker }), undefined);
});
