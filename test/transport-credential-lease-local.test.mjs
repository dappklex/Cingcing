import test from "node:test";
import assert from "node:assert/strict";
import * as transport from "../src/transport-credentials.mjs";
import { fixture } from "./fixtures/credential-boundary.mjs";

const assertLocal = transport.assertTransportCredentialLeaseLocallyCurrent;

async function leaseFixture(t) {
  assert.equal(typeof assertLocal, "function");
  const f = await fixture(t);
  const value = () =>
    f.credentials.capture({
      projectId: "p",
      authorityProof: f.authority.capture("p"),
    });
  const lease = await value();
  const input = {
    credentials: f.credentials,
    lease,
    owner: f.owner,
    projectId: "p",
  };
  return { ...f, value, input };
}

test("passive credential assertion pins the exact wrapper lease owner and project without callbacks", async (t) => {
  const f = await leaseFixture(t);
  const other = transport.createTransportCredentials({
    owner: f.owner,
    journal: f.journal,
    authority: f.authority,
    hostSecrets: f.hostSecrets,
    completionScope: f.scope,
  });
  let callbacks = 0;
  f.setQualificationHook(() => {
    callbacks++;
  });
  assert.equal(assertLocal(f.input), undefined);
  for (const input of [
    { ...f.input, credentials: other },
    { ...f.input, credentials: { ...f.credentials } },
    { ...f.input, lease: Object.freeze({ ...f.input.lease }) },
    { ...f.input, owner: { ...f.owner } },
    { ...f.input, projectId: "other" },
    {
      ...f.input,
      get lease() {
        callbacks++;
        return f.input.lease;
      },
    },
    new Proxy(f.input, {
      ownKeys() {
        callbacks++;
        return [];
      },
    }),
  ]) {
    assert.throws(() => assertLocal(input), {
      code: "credential_lease_unavailable",
    });
  }
  assert.equal(callbacks, 0);
});

test("passive credential assertion refuses a released lease and namespace-close leases", async (t) => {
  const f = await leaseFixture(t);
  f.credentials.release(f.input.lease);
  assert.throws(() => assertLocal(f.input), {
    code: "credential_lease_unavailable",
  });
  const active = { ...f.input, lease: await f.value() };
  assert.equal(assertLocal(active), undefined);
  const closing = f.credentials.close();
  assert.throws(() => assertLocal(active), {
    code: "credential_lease_unavailable",
  });
  await closing;
});

test("credential rotation invalidates old lease immediately and value ABA cannot restore it", async (t) => {
  const f = await leaseFixture(t);
  await f.credentials.set("app:p", "FAKE-B");
  assert.throws(() => assertLocal(f.input), {
    code: "credential_lease_unavailable",
  });
  await f.credentials.set("app:p", "FAKE-A");
  assert.throws(() => assertLocal(f.input), {
    code: "credential_lease_unavailable",
  });
  assert.equal(assertLocal({ ...f.input, lease: await f.value() }), undefined);
});
