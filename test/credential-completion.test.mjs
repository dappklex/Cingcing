import test from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/credential-completion.mjs";
import { createCredentialJournal } from "../src/credential-journal.mjs";
import { fixture, deferred } from "./fixtures/credential-boundary.mjs";
import {
  retainOwnerForCompletion,
  assertOwnerCompletionRetained,
} from "../src/plugin-owner.mjs";

test("scope binds only the actual exact-verifier journal once", async (t) => {
  const f = await fixture(t);
  assert.equal(Object.isFrozen(f.scope), true);
  assert.throws(() => f.scope.bindJournal(f.journal));
  const other = api.createCredentialCompletionScope({
    owner: f.owner,
    domain: f.domain,
    hostSecrets: f.hostSecrets,
  });
  assert.throws(() => other.bindJournal(f.journal));
  assert.throws(() => other.bindJournal({ ...f.journal }));
  const j = createCredentialJournal({
    owner: f.owner,
    domain: f.domain,
    completionVerifier: other.verifyProof,
  });
  other.bindJournal(j);
});
test("scope owns one actual host Promise and exact durable acknowledgement", async (t) => {
  const gate = deferred(),
    entered = deferred();
  let sets = 0;
  const f = await fixture(t, {
    hostSecrets: {
      async get() {
        return null;
      },
      set() {
        sets++;
        entered.resolve();
        return gate.promise;
      },
    },
  });
  const intent = await f.journal.begin("app:p");
  const run = f.scope.setWithIntent(intent, {
    key: "app:p",
    value: "FAKE-SECRET",
  });
  await entered.promise;
  assert.equal((await f.journal.read()).keys["app:p"].phase, "writing");
  gate.resolve();
  await run;
  assert.equal(sets, 1);
  assert.equal((await f.journal.read()).keys["app:p"].phase, "acknowledged");
  await assert.rejects(
    f.scope.setWithIntent(intent, { key: "app:p", value: "FAKE-SECRET" }),
  );
  assert.equal(sets, 1);
});
test("normal close waits for original host, durable metadata and actual owner release", async (t) => {
  const gate = deferred(),
    entered = deferred();
  let sets = 0,
    closed = false;
  const f = await fixture(t, {
    hostSecrets: {
      async get() {
        return null;
      },
      set() {
        sets++;
        entered.resolve();
        return gate.promise;
      },
    },
  });
  const intent = await f.journal.begin("app:p");
  const run = f.scope.setWithIntent(intent, { key: "app:p", value: "FAKE" });
  await entered.promise;
  const close = f.owner.close().then(() => {
    closed = true;
  });
  await assert.rejects(f.credentials.get("app:p"));
  assert.equal(closed, false);
  gate.resolve();
  await run;
  await close;
  assert.equal(sets, 1);
  assert.equal(closed, true);
  // owner close has sealed metadata. A physically released predecessor cannot mint a proof.
  assert.throws(() =>
    f.scope.verifyProof({}, { owner: f.owner, domain: f.domain, intent }),
  );
});
test("pre-host drain refuses without inventing fulfilled metadata or a host call", async (t) => {
  const f = await fixture(t);
  const intent = await f.journal.begin("app:p");
  f.owner.beginDrain();
  await assert.rejects(
    f.scope.setWithIntent(intent, { key: "app:p", value: "FAKE" }),
  );
  assert.equal(f.calls.set, 0);
});
test("private scope provenance refuses copies, foreign journals, owner and host ports", async (t) => {
  const f = await fixture(t);
  const args = {
    completionScope: f.scope,
    owner: f.owner,
    journal: f.journal,
    hostSecrets: f.hostSecrets,
  };
  api.assertCredentialCompletionScopeAssociation(args);
  for (const extra of [
    { completionScope: { ...f.scope } },
    { owner: { ...f.owner } },
    { journal: { ...f.journal } },
    { hostSecrets: { ...f.hostSecrets } },
  ])
    assert.throws(() =>
      api.assertCredentialCompletionScopeAssociation({ ...args, ...extra }),
    );
  const foreign = await import(
    "../src/credential-completion.mjs?foreign-task4"
  );
  assert.throws(() => foreign.assertCredentialCompletionScopeAssociation(args));
});
test("actual retention ports cannot be substituted with fake hold booleans", async (t) => {
  const f = await fixture(t);
  assert.throws(() =>
    api.createCredentialCompletionScope({
      owner: f.owner,
      domain: f.domain,
      hostSecrets: f.hostSecrets,
      retentionPorts: {
        retainOwnerForCompletion() {
          return true;
        },
        assertOwnerCompletionRetained() {},
      },
    }),
  );
  const s = api.createCredentialCompletionScope({
    owner: f.owner,
    domain: f.domain,
    hostSecrets: f.hostSecrets,
    retentionPorts: { retainOwnerForCompletion, assertOwnerCompletionRetained },
  });
  assert.equal(Object.isFrozen(s), true);
});
test("forged completed claims never authorize completeAck", async (t) => {
  const f = await fixture(t),
    intent = await f.journal.begin("app:p");
  for (const proof of [
    {},
    true,
    { completed: true },
    Promise.reject(Error("FAKE-SECRET")),
  ]) {
    void (proof instanceof Promise && proof.catch(() => {}));
    await assert.rejects(f.journal.completeAck(intent, proof));
  }
  assert.equal((await f.journal.read()).keys["app:p"].phase, "writing");
  assert.equal(f.calls.set, 0);
});

// Unknown/faulted completions intentionally retain the real listener. The parent
// terminates only its own synthetic process after observing refusal and exit.
for (const scenario of [
  "rejected",
  "sync-throw",
  "dispatch-only",
  "thenable",
  "rejected-hidden-then",
  "unknown",
  "sealed",
  "completion-callback-seal",
  "lost",
  "ack-sync-fault",
  "read-close",
  "normal-close",
])
  test(`real owner/fake host boundary: ${scenario}`, async (t) => {
    const { peer } = await import("./fixtures/credential-peer-client.mjs");
    const p = await peer(t, scenario);
    const result = await p.next();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(p.stderr().includes("FAKE-SECRET"), false);
  });
test("forged/copied/cross-key intents and accessor arguments refuse before host invocation", async (t) => {
  const f = await fixture(t),
    intent = await f.journal.begin("app:p");
  let getters = 0;
  for (const [token, args] of [
    [{ ...intent }, { key: "app:p", value: "FAKE" }],
    [intent, { key: "token:p", value: "FAKE" }],
    [
      intent,
      {
        key: "app:p",
        get value() {
          getters++;
          throw Error("FAKE-SECRET");
        },
      },
    ],
  ])
    await assert.rejects(f.scope.setWithIntent(token, args));
  assert.equal(getters, 0);
  assert.equal(f.calls.set, 0);
  assert.equal((await f.journal.read()).keys["app:p"].phase, "writing");
});
test("qualification callback seal is rechecked before scope grants any host admission", async (t) => {
  const f = await fixture(t),
    intent = await f.journal.begin("app:p");
  f.setQualificationHook(() => f.journal.seal());
  await assert.rejects(
    f.scope.setWithIntent(intent, { key: "app:p", value: "FAKE" }),
  );
  f.setQualificationHook(() => {});
  assert.equal(f.calls.set, 0);
});
test("qualification callback scope reentry cannot queue a hidden host operation", async (t) => {
  const f = await fixture(t),
    intent = await f.journal.begin("app:p");
  let nested;
  f.setQualificationHook(() => {
    nested = f.scope.setWithIntent(intent, { key: "app:p", value: "FAKE" });
    void nested.catch(() => {});
  });
  await assert.rejects(
    f.scope.setWithIntent(intent, { key: "app:p", value: "FAKE" }),
  );
  f.setQualificationHook(() => {});
  await assert.rejects(nested);
  assert.equal(f.calls.set, 0);
});
test("default/forged domain owner and malformed callback ports cannot create a Scope", () => {
  const hostSecrets = {
    async get() {
      return null;
    },
    async set() {},
  };
  for (const input of [
    {},
    { owner: { assertActive() {} }, domain: {}, hostSecrets },
    {
      get owner() {
        throw Promise.reject(Error("FAKE-SECRET"));
      },
      domain: {},
      hostSecrets,
    },
  ])
    assert.throws(() => api.createCredentialCompletionScope(input));
});
test("concurrent submission of the same opaque intent cannot invoke host twice", async (t) => {
  const entered = deferred(),
    gate = deferred();
  let sets = 0;
  const f = await fixture(t, {
      hostSecrets: {
        async get() {
          return null;
        },
        set() {
          sets++;
          entered.resolve();
          return gate.promise;
        },
      },
    }),
    intent = await f.journal.begin("app:p");
  const first = f.scope.setWithIntent(intent, { key: "app:p", value: "FAKE" });
  await entered.promise;
  await assert.rejects(
    f.scope.setWithIntent(intent, { key: "app:p", value: "FAKE" }),
  );
  assert.equal(sets, 1);
  gate.resolve();
  await first;
});
test("scope drain prevents reopening another scope on the same owner without allowing new host work", async (t) => {
  const f = await fixture(t);
  await f.scope.drain();
  assert.throws(() =>
    api.createCredentialCompletionScope({
      owner: f.owner,
      domain: f.domain,
      hostSecrets: f.hostSecrets,
    }),
  );
  await assert.rejects(f.credentials.get("app:p"));
  assert.equal(f.calls.get, 0);
});
test("raw native nonvoid fulfillment cannot become a fulfilled proof through mutable then assimilation", async (t) => {
  const { peer } = await import("./fixtures/credential-peer-client.mjs"),
    p = await peer(t, "mutable-receipt"),
    result = await p.next();
  assert.equal(result.ok, true);
  assert.equal(
    result.outcome,
    "credential_settlement_unavailable",
    JSON.stringify(result),
  );
  assert.equal(result.thenCalls, 0);
  assert.equal(result.phase, "writing");
  assert.equal(result.close, "retained");
  assert.equal(result.counts.set, 1);
});

test("synchronous normal close inside captured host set cannot outrun an admitted actual pin", async (t) => {
  const gate = deferred(),
    entered = deferred();
  let f,
    closing,
    closed = false,
    sets = 0;
  f = await fixture(t, {
    skipScopeDrain: true,
    hostSecrets: {
      async get() {
        return null;
      },
      set() {
        sets++;
        closing = f.owner.close().then(() => {
          closed = true;
        });
        entered.resolve();
        return gate.promise;
      },
    },
  });
  const intent = await f.journal.begin("app:p"),
    run = f.scope.setWithIntent(intent, { key: "app:p", value: "FAKE" });
  await entered.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  gate.resolve();
  await run;
  await closing;
  assert.equal(closed, true);
  assert.equal(sets, 1);
});
