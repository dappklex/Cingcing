import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, createProject } from "../src/core.mjs";
import { createAuthorityTracker } from "../src/authority-tracker.mjs";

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
