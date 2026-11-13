import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, createProject } from "../src/core.mjs";
import { Runtime } from "../src/runtime.mjs";
import { Lifecycle } from "../src/lifecycle.mjs";

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const tick = () => new Promise((r) => setImmediate(r));
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(fn(), "invitation boundary not reached");
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-invitation-"));
  const store = new Store(join(dir, "state.json"));
  await store.load();
  const slots = new Map([["app:source", "FAKE_SOURCE_SECRET"]]);
  const registration = deferred(),
    releases = [registration.resolve],
    sent = [];
  let now = Date.now(),
    options;
  const runtime = new Runtime({
    store,
    clock: () => now,
    secrets: {
      get: async (key) => slots.get(key),
      set: async (key, value) => slots.set(key, value),
    },
    orca: {
      send: async () => {
        throw new Error("MUST_NOT_LAUNCH");
      },
    },
    connectionFactory: () => ({
      connect: async () => {},
      close: async () => {},
      sendText: async (args) => {
        sent.push(args);
        return { messageId: "FAKE_RECEIPT" };
      },
    }),
    cliPath: join(dir, "FAKE_CLI"),
  });
  runtime.endpoint = "http://127.0.0.1:1";
  await store.transact((s) =>
    s.projects.push(
      createProject(
        {
          id: "source",
          name: "Source",
          workspacePath: join(dir, "source"),
          worktreeId: "SOURCE_W",
          terminalHandle: "SOURCE_T",
          appId: "SOURCE_APP",
          ownerId: "SOURCE_OWNER",
          bootstrapStatus: "delivered",
          introductionEstablished: true,
        },
        now,
      ),
    ),
  );
  runtime.connections.set("source", runtime.connectionFactory());
  const lifecycle = new Lifecycle({
    runtime,
    baseDir: dir,
    clock: () => now,
    registerBot: async (o) => {
      options = o;
      return registration.promise;
    },
  });
  const { id } = await lifecycle.start({
    name: "Fake project",
    brief: "Synthetic",
    workspacePath: dir,
    worktreeId: "FAKE_W",
    terminalHandle: "FAKE_T",
    sourceProjectId: "source",
  });
  await until(() => options);
  t.after(async () => {
    // Cancel before resolving any fake provider or held serial work.
    await lifecycle.close();
    for (const release of releases) release();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const publish = (url = "https://open.feishu.cn/FAKE_AUTHORIZATION") => {
    const work = options.onUrl(url, { expireIn: 600 });
    work.catch(() => {});
    return work;
  };
  const hold = async () => {
    const gate = deferred(),
      entered = deferred();
    releases.push(gate.resolve);
    const busy = runtime.serial(async () => {
      entered.resolve();
      await gate.promise;
    });
    await entered.promise;
    return { release: gate.resolve, busy };
  };
  return {
    dir,
    store,
    runtime,
    lifecycle,
    registration,
    slots,
    id,
    sent,
    publish,
    hold,
    releases,
    advance: (ms) => {
      now += ms;
    },
  };
}
const invitations = (f) =>
  f.store
    .snapshot()
    .messages.filter((m) => m.text?.includes("FAKE_AUTHORIZATION"));

test("cancelled onboarding cannot send an invitation held in the serial queue", async (t) => {
  const f = await fixture(t),
    gate = await f.hold(),
    published = f.publish();
  await until(() => invitations(f).length === 1);
  await f.lifecycle.cancel(f.id);
  gate.release();
  await gate.busy;
  await published;
  await f.runtime.tail;
  assert.equal(f.sent.length, 0);
  assert.equal(invitations(f)[0].status, "cancelled");
});

const invalidate = {
  cancelled: (s) => {
    s.onboardings[0].status = "cancelled";
  },
  interrupted: (s) => {
    s.onboardings[0].status = "interrupted";
  },
  failed: (s) => {
    s.onboardings[0].status = "failed";
  },
  confirmed: (s) => {
    s.onboardings[0].registrationStatus = "confirmed";
    s.onboardings[0].registration = {
      appId: "FAKE_APP",
      ownerId: "FAKE_OWNER",
      credentialRef: "onboarding-app:fake",
    };
  },
  expired: (_s, f) => {
    f.advance(600_001);
  },
  "expiry-changed": (s) => {
    s.onboardings[0].authorizationExpiresAt = 1;
  },
  "new-url": (s) => {
    s.onboardings[0].url = "https://open.feishu.cn/NEW_GENERATION";
  },
  "new-version": (s) => {
    s.onboardings[0].authorizationRevision =
      (s.onboardings[0].authorizationRevision ?? 0) + 1;
  },
  "source-paused": (s) => {
    s.projects[0].status = "paused";
  },
  "source-deleted": (s) => {
    s.projects = [];
  },
  "owner-changed": (s) => {
    s.projects[0].ownerId = "NEW_OWNER";
  },
  "app-changed": (s) => {
    s.projects[0].appId = "NEW_APP";
  },
};
for (const boundary of ["queued", "claimed"]) {
  for (const [reason, change] of Object.entries(invalidate)) {
    test(`authorization invitation rejects ${reason} at ${boundary} boundary`, async (t) => {
      const f = await fixture(t),
        gate = await f.hold(),
        published = f.publish();
      await until(() => invitations(f).length === 1);
      if (boundary === "queued") await f.store.transact((s) => change(s, f));
      else {
        const transact = f.store.transact.bind(f.store);
        let done = false;
        f.store.transact = async (fn) => {
          const out = await transact(fn);
          if (!done && invitations(f).some((m) => m.status === "sending")) {
            done = true;
            await transact((s) => change(s, f));
          }
          return out;
        };
      }
      gate.release();
      await gate.busy;
      await published;
      await f.runtime.tail;
      assert.equal(f.sent.length, 0, reason);
      assert.equal(invitations(f)[0].status, "cancelled");
    });
  }
}

for (const reason of [
  "cancelled",
  "interrupted",
  "failed",
  "confirmed",
  "expired",
]) {
  test(`replacement Runtime cannot replay ${reason} authorization invitation`, async (t) => {
    const f = await fixture(t),
      gate = await f.hold(),
      published = f.publish();
    await until(() => invitations(f).length === 1);
    await f.lifecycle.close();
    const closing = f.runtime.close();
    gate.release();
    await gate.busy;
    await published;
    await closing;
    const store = new Store(f.store.file);
    await store.load();
    await store.transact((s) => invalidate[reason](s, f));
    const next = new Runtime({
      store,
      secrets: f.runtime.secrets,
      clock: f.runtime.clock,
      orca: f.runtime.orca,
      connectionFactory: f.runtime.connectionFactory,
      cliPath: f.runtime.cliPath,
    });
    next.endpoint = f.runtime.endpoint;
    t.after(() => next.close());
    await next.recover();
    await next.start();
    assert.equal(f.sent.length, 0);
    assert.equal(
      store
        .snapshot()
        .messages.find((m) => m.text?.includes("FAKE_AUTHORIZATION")).status,
      "cancelled",
    );
  });
}

test("current unexpired invitation reaches only its original source owner once", async (t) => {
  const f = await fixture(t);
  await f.publish();
  await f.runtime.flush();
  const message = invitations(f)[0];
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].receiveId, "SOURCE_OWNER");
  assert.equal(message.kind, "onboarding-invitation");
  assert.equal(message.onboardingInvitation.intentId, f.id);
  assert.equal(
    message.onboardingInvitation.revision,
    f.store.snapshot().onboardings[0].authorizationRevision,
  );
  assert.equal(message.status, "sent");
  assert.equal(
    f.slots.size,
    1,
    "invitation read/wrote registration credentials",
  );
});

for (const outcome of ["sent", "uncertain"]) {
  test(`cancel preserves an already submitted invitation ${outcome} receipt`, async (t) => {
    const f = await fixture(t),
      gate = deferred(),
      entered = deferred();
    f.releases.push(gate.resolve);
    f.runtime.connections.set("source", {
      close: async () => {},
      sendText: async (args) => {
        f.sent.push(args);
        entered.resolve();
        await gate.promise;
        if (outcome === "uncertain") throw new Error("FAKE_NO_RECEIPT");
        return { messageId: "FAKE_CONFIRMED" };
      },
    });
    const published = f.publish();
    await entered.promise;
    await f.lifecycle.cancel(f.id);
    assert.equal(invitations(f)[0].status, "sending");
    gate.resolve();
    await published;
    assert.equal(invitations(f)[0].status, outcome);
    await f.runtime.flush();
    await f.runtime.recover();
    await f.runtime.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(invitations(f)[0].status, outcome);
  });
}

test("model send parameters cannot construct an internal invitation kind or marker", async (t) => {
  const f = await fixture(t);
  await f.runtime.agentAction("source", {
    action: "send",
    text: "ordinary fake reply",
    kind: "onboarding-invitation",
    purpose: "onboarding-invitation",
    onboardingInvitation: { intentId: f.id, revision: 1 },
    ownerId: "FORGED_OWNER",
  });
  const message = f.store.snapshot().messages.at(-1);
  assert.equal(message.kind, "message");
  assert.equal(message.onboardingInvitation, undefined);
  assert.equal(f.sent[0].receiveId, "SOURCE_OWNER");
  await assert.rejects(
    f.runtime.agentAction("source", {
      action: "onboarding-invitation",
      intentId: f.id,
    }),
  );
});

test("a new authorization URL generation cancels its predecessor and deduplicates its own delivery", async (t) => {
  const f = await fixture(t),
    gate = await f.hold();
  const first = f.publish();
  await until(() => invitations(f).length === 1);
  const second = f.publish("https://open.feishu.cn/FAKE_AUTHORIZATION_SECOND");
  await until(() => invitations(f).length === 2);
  gate.release();
  await gate.busy;
  await first;
  await second;
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /FAKE_AUTHORIZATION_SECOND/);
  assert.deepEqual(
    invitations(f).map((m) => m.status),
    ["cancelled", "sent"],
  );
  const row = f.store.snapshot().onboardings[0];
  await f.runtime.sendOnboardingInvitation(f.id, row.authorizationRevision);
  assert.equal(invitations(f).length, 2);
  assert.equal(f.sent.length, 1);
});

test("an owner change before URL publication cannot address the new owner", async (t) => {
  const f = await fixture(t);
  await f.store.transact((s) => {
    s.projects[0].ownerId = "NEW_OWNER";
  });
  await f.publish();
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.snapshot().messages.length, 0);
  assert.equal(f.store.snapshot().onboardings[0].sourceOwnerId, "SOURCE_OWNER");
});

for (const invalid of ["missing-proof", "missing-owner", "unknown-status"]) {
  test(`authorization invitation fails closed for ${invalid}`, async (t) => {
    const f = await fixture(t),
      gate = await f.hold(),
      published = f.publish();
    await until(() => invitations(f).length === 1);
    await f.store.transact((s) => {
      if (invalid === "missing-proof")
        delete s.messages[0].onboardingInvitation;
      if (invalid === "missing-owner") delete s.onboardings[0].sourceOwnerId;
      if (invalid === "unknown-status")
        s.onboardings[0].registrationStatus = "future-state";
    });
    gate.release();
    await gate.busy;
    await published;
    assert.equal(f.sent.length, 0);
    assert.equal(invitations(f)[0].status, "cancelled");
  });
}
