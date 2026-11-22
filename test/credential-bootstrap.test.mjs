import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, rename, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import { acquirePluginOwner } from "../src/plugin-owner.mjs";
import { createCredentialBootstrapIssuer as issuer } from "../src/credential-bootstrap.mjs";
import * as bootstrapModule from "../src/credential-bootstrap.mjs";
const consumeInternal = (input) => {
  assert.equal(
    typeof bootstrapModule.consumeCredentialBootstrapProof,
    "function",
  );
  return bootstrapModule.consumeCredentialBootstrapProof(input);
};

const unavailable = { code: "credential_bootstrap_unavailable" };
const token = () => Object.freeze(Object.create(null));
const turn = () => new Promise((resolve) => setImmediate(resolve));
const shutdown = () => ({
  stopAdmission() {},
  async drainOwnedWork() {},
  async stopWsAndConfirm() {},
  async persistFinalFacts() {},
  async sealAndDrain() {},
  assertReleaseReady() {},
});
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "credential-bootstrap-"));
  const platform = token(),
    migration = token(),
    fresh = token(),
    settled = token();
  let valid = true,
    onVerify = () => {};
  const resolver = createOwnerDomainResolver({
    verifyPlatformEvidence: (e) => {
      onVerify();
      return valid && e === platform;
    },
    verifyMigrationEvidence: (e) => valid && e === migration,
  });
  const domain = await resolver.resolveOwnerDomain({
    namespaceOwnerRoot: join(base, "namespace"),
    stateDirectory: join(base, "state"),
  });
  const qualify = () =>
    resolver.qualifyOwnerDomain({
      domain,
      platformEvidence: platform,
      migrationEvidence: migration,
    });
  const qualification = qualify(),
    owners = [];
  const acquire = async (proof = qualification) => {
    // The real resolver chooses this domain's fixed ports; no fallback/retry or
    // killing existing listeners. Top-level tests/files run serially.
    const owner = await acquirePluginOwner({
      domain,
      qualification: proof,
      shutdown: shutdown(),
    });
    owners.push(owner);
    return owner;
  };
  t.after(async () => {
    for (const owner of owners) await owner.close();
    await rm(base, { recursive: true, force: true });
  });
  const owner = await acquire();
  const options = {
    verifyFreshNamespaceEvidence: (e, c) =>
      e === fresh &&
      c.namespaceRoot === domain.namespaceRoot &&
      c.owner === owner,
    verifyPreJournalSettlementEvidence: (e, c) =>
      e === settled &&
      c.namespaceRoot === domain.namespaceRoot &&
      c.owner === owner,
  };
  return {
    base,
    domain,
    owner,
    qualification,
    resolver,
    fresh,
    settled,
    options,
    acquire,
    qualify,
    invalidate() {
      valid = false;
    },
    restore() {
      valid = true;
    },
    onVerify(fn) {
      onVerify = fn;
    },
  };
}
function input(f, evidence) {
  if (arguments.length === 1) evidence = f.fresh;
  return { owner: f.owner, domain: f.domain, evidence };
}
const tuple = (f) => ({ owner: f.owner, domain: f.domain });

test("recognized fresh evidence creates an opaque exact-owner proof consumed once", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options);
  const proof = i.issue(input(f));
  assert.equal(Object.isFrozen(i), true);
  assert.equal(Object.isFrozen(proof), true);
  assert.deepEqual(Reflect.ownKeys(proof), []);
  assert.equal(JSON.stringify(proof), "{}");
  assert.equal(i.assertCurrent(proof, tuple(f)), undefined);
  assert.equal(i.consume(proof, tuple(f)), undefined);
  assert.throws(() => i.assertCurrent(proof, tuple(f)), unavailable);
  assert.throws(() => i.consume(proof, tuple(f)), unavailable);
});
test("settlement recognition works without a fresh verifier and gets frozen exact context", async (t) => {
  const f = await fixture(t);
  const i = issuer({
    verifyPreJournalSettlementEvidence(e, c) {
      assert.equal(Object.isFrozen(c), true);
      assert.deepEqual(Object.keys(c).sort(), ["namespaceRoot", "owner"]);
      return (
        e === f.settled &&
        c.namespaceRoot === f.domain.namespaceRoot &&
        c.owner === f.owner
      );
    },
  });
  const proof = i.issue(input(f, f.settled));
  i.consume(proof, tuple(f));
});
test("a false fresh recognizer can select the distinct settlement class", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options);
  const proof = i.issue(input(f, f.settled));
  i.assertCurrent(proof, tuple(f));
});
test("default missing production verifiers cannot certify a namespace", async (t) => {
  const f = await fixture(t);
  for (const i of [
    issuer(),
    issuer({}),
    issuer({ verifyFreshNamespaceEvidence: undefined }),
  ])
    assert.throws(() => i.issue(input(f)), unavailable);
});
test("qualification, bind, equal-value and plain JSON claims are not recognized evidence", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options);
  for (const evidence of [
    f.qualification,
    f.owner,
    f.domain,
    {},
    token(),
    { fresh: true },
    { quiescent: true },
    { currentEqual: true },
    { get: null },
  ])
    assert.throws(() => i.issue(input(f, evidence)), unavailable);
});
for (const evidence of [
  true,
  false,
  undefined,
  null,
  "fresh",
  0,
  1,
  Symbol("proof"),
]) {
  test(`primitive ${String(evidence)} cannot be evidence even with permissive injected port`, async (t) => {
    const f = await fixture(t),
      i = issuer({ verifyFreshNamespaceEvidence: () => true });
    assert.throws(() => i.issue(input(f, evidence)), unavailable);
  });
}
for (const [name, result] of [
  ["false", false],
  ["undefined", undefined],
  ["null", null],
  ["string", "true"],
  ["number", 1],
  ["boxed boolean", Object(true)],
  ["object", {}],
]) {
  test(`verifier result ${name} cannot mint a proof`, async (t) => {
    const f = await fixture(t),
      i = issuer({ verifyFreshNamespaceEvidence: () => result });
    assert.throws(() => i.issue(input(f)), unavailable);
  });
}
test("unknown, throwing or asynchronous fresh verification cannot fall back to success", async (t) => {
  const f = await fixture(t);
  for (const verify of [
    () => undefined,
    () => {
      throw Error("private-credential-path");
    },
    async () => true,
    () => Promise.reject(Error("private-rejection")),
    () => {
      throw Promise.reject(Error("private-thrown-promise"));
    },
  ]) {
    const i = issuer({
      verifyFreshNamespaceEvidence: verify,
      verifyPreJournalSettlementEvidence: () => true,
    });
    assert.throws(
      () => i.issue(input(f)),
      (error) => {
        assert.equal(error.code, unavailable.code);
        assert.equal(`${error.stack}`.includes("private-"), false);
        assert.equal(error.cause, undefined);
        return true;
      },
    );
  }
  await turn(); // node:test also rejects escaped/unhandled native rejections.
});
test("settlement verifier also rejects and consumes rejected async results", async (t) => {
  const f = await fixture(t);
  for (const result of [
    Promise.resolve(true),
    Promise.reject(Error("secret")),
    {
      then(resolve, reject) {
        reject(Error("secret"));
      },
    },
  ]) {
    const i = issuer({ verifyPreJournalSettlementEvidence: () => result });
    assert.throws(() => i.issue(input(f, f.settled)), unavailable);
  }
  await turn();
});
test("native rejected verifier promise with throwing then getter is consumed", async (t) => {
  const f = await fixture(t),
    rejected = Promise.reject(Error("hidden"));
  Object.defineProperty(rejected, "then", {
    get() {
      throw Error("getter");
    },
  });
  const i = issuer({ verifyFreshNamespaceEvidence: () => rejected });
  assert.throws(() => i.issue(input(f)), unavailable);
  await turn();
});
test("constructor and operation descriptors fail closed without invoking accessors", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options);
  let called = 0;
  const getter = {
    get verifyFreshNamespaceEvidence() {
      called++;
      return () => true;
    },
  };
  for (const options of [
    null,
    [],
    true,
    { extra: 1 },
    getter,
    { verifyFreshNamespaceEvidence: true },
  ])
    assert.throws(() => issuer(options), unavailable);
  for (const value of [
    null,
    [],
    { ...input(f), extra: true },
    { owner: f.owner, domain: f.domain },
    {
      ...tuple(f),
      get evidence() {
        called++;
        return f.fresh;
      },
    },
  ])
    assert.throws(() => i.issue(value), unavailable);
  const proof = i.issue(input(f));
  assert.throws(
    () => i.consume(proof, { ...tuple(f), extra: true }),
    unavailable,
  );
  assert.equal(called, 0);
  i.consume(proof, tuple(f));
});
test("public assertActive impostor and copied/equal domains do not prove real ownership", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options);
  let calls = 0;
  const fake = {
    assertActive() {
      calls++;
    },
  };
  for (const owner of [fake, { ...f.owner }, {}, null])
    assert.throws(() => i.issue({ ...input(f), owner }), unavailable);
  const equal = await f.resolver.resolveOwnerDomain({
    namespaceOwnerRoot: f.domain.namespaceRoot,
    stateDirectory: f.domain.actualRoot,
  });
  assert.deepEqual(equal, f.domain);
  for (const domain of [{ ...f.domain }, equal, {}, null])
    assert.throws(() => i.issue({ ...input(f), domain }), unavailable);
  assert.equal(calls, 0);
  f.owner.assertActive();
});
test("fresh evidence for a different canonical namespace is rejected at issue", async (t) => {
  const f = await fixture(t);
  const i = issuer({
    verifyFreshNamespaceEvidence: (e, c) =>
      e === f.fresh && c.namespaceRoot === join(f.base, "foreign-namespace"),
  });
  assert.throws(() => i.issue(input(f)), unavailable);
});
test("proof copies, JSON, foreign issuer and foreign module cannot consume another issuer proof", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options),
    other = issuer(f.options);
  const proof = i.issue(input(f));
  for (const copy of [
    { ...proof },
    structuredClone(proof),
    JSON.parse(JSON.stringify(proof)),
    f.fresh,
    f.qualification,
    null,
    true,
  ])
    assert.throws(() => i.consume(copy, tuple(f)), unavailable);
  assert.throws(() => other.assertCurrent(proof, tuple(f)), unavailable);
  assert.throws(() => other.consume(proof, tuple(f)), unavailable);
  const foreign = await import(
    "../src/credential-bootstrap.mjs?foreign-bootstrap"
  );
  assert.throws(
    () =>
      foreign
        .createCredentialBootstrapIssuer(f.options)
        .consume(proof, tuple(f)),
    unavailable,
  );
  i.consume(proof, tuple(f));
});
test("foreign owner module does not recognize the local owner association", async (t) => {
  const f = await fixture(t);
  await f.owner.close();
  const foreign = await import(
    "../src/plugin-owner.mjs?bootstrap-owner-foreign"
  );
  const owner = await foreign.acquirePluginOwner({
    domain: f.domain,
    qualification: f.qualify(),
    shutdown: shutdown(),
  });
  t.after(() => owner.close());
  const i = issuer({ verifyFreshNamespaceEvidence: () => true });
  assert.throws(() => i.issue({ ...input(f), owner }), unavailable);
});
test("proof exact tuple cannot be swapped to a different owner or namespace", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options),
    proof = i.issue(input(f));
  const otherDomain = await f.resolver.resolveOwnerDomain({
    namespaceOwnerRoot: join(f.base, "other"),
    stateDirectory: f.domain.actualRoot,
  });
  for (const replacement of [
    { owner: { ...f.owner }, domain: f.domain },
    { owner: f.owner, domain: otherDomain },
  ]) {
    assert.throws(() => i.assertCurrent(proof, replacement), unavailable);
    assert.throws(() => i.consume(proof, replacement), unavailable);
  }
  i.consume(proof, tuple(f));
});
test("drain permanently refuses issue and proof consumption, even before sockets close", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options),
    proof = i.issue(input(f));
  f.owner.beginDrain();
  assert.throws(() => i.issue(input(f)), unavailable);
  assert.throws(() => i.assertCurrent(proof, tuple(f)), unavailable);
  assert.throws(() => i.consume(proof, tuple(f)), unavailable);
});
test("closed predecessor proof cannot authorize an active successor on the same domain", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options),
    proof = i.issue(input(f));
  await f.owner.close();
  const owner = await f.acquire(f.qualify());
  assert.throws(
    () => i.assertCurrent(proof, { owner, domain: f.domain }),
    unavailable,
  );
  assert.throws(() => i.consume(proof, tuple(f)), unavailable);
  const next = issuer({
    verifyFreshNamespaceEvidence: (e, c) => e === f.fresh && c.owner === owner,
  });
  next.consume(next.issue({ owner, domain: f.domain, evidence: f.fresh }), {
    owner,
    domain: f.domain,
  });
});
test("revoked qualification invalidates proof permanently even after evidence ABA", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options),
    proof = i.issue(input(f));
  f.invalidate();
  assert.throws(() => i.assertCurrent(proof, tuple(f)), unavailable);
  f.restore();
  assert.throws(() => i.consume(proof, tuple(f)), unavailable);
});
test("directory identity replacement invalidates active association before issue", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options);
  await rename(f.domain.namespaceRoot, join(f.base, "old-namespace"));
  await mkdir(f.domain.namespaceRoot);
  assert.throws(() => i.issue(input(f)), unavailable);
});
test("revoked bootstrap evidence never switches recognized class or revives after ABA", async (t) => {
  const f = await fixture(t);
  let valid = true,
    fallback = false;
  const i = issuer({
    verifyFreshNamespaceEvidence: () => valid,
    verifyPreJournalSettlementEvidence: () => fallback,
  });
  const proof = i.issue(input(f));
  valid = false;
  fallback = true;
  assert.throws(() => i.assertCurrent(proof, tuple(f)), unavailable);
  valid = true;
  assert.throws(() => i.consume(proof, tuple(f)), unavailable);
});
for (const action of ["drain", "revoke"]) {
  test(`issue detects ${action} inside successful fresh verifier before publishing proof`, async (t) => {
    const f = await fixture(t);
    const i = issuer({
      verifyFreshNamespaceEvidence() {
        action === "drain" ? f.owner.beginDrain() : f.invalidate();
        return true;
      },
    });
    assert.throws(() => i.issue(input(f)), unavailable);
  });
}
test("post-false verifier owner check prevents settlement callback after drain", async (t) => {
  const f = await fixture(t);
  let settlementCalls = 0;
  const i = issuer({
    verifyFreshNamespaceEvidence() {
      f.owner.beginDrain();
      return false;
    },
    verifyPreJournalSettlementEvidence() {
      settlementCalls++;
      return true;
    },
  });
  assert.throws(() => i.issue(input(f)), unavailable);
  assert.equal(settlementCalls, 0);
});
test("current proof verifier cannot drain then consume or return success", async (t) => {
  const f = await fixture(t);
  let drain = false;
  const i = issuer({
    verifyFreshNamespaceEvidence() {
      if (drain) f.owner.beginDrain();
      return true;
    },
  });
  const proof = i.issue(input(f));
  drain = true;
  assert.throws(() => i.consume(proof, tuple(f)), unavailable);
});
test("reentrant issue caught by verifier still poisons the outer issuance", async (t) => {
  const f = await fixture(t);
  let i,
    entered = false;
  i = issuer({
    verifyFreshNamespaceEvidence() {
      if (!entered) {
        entered = true;
        assert.throws(() => i.issue(input(f)), unavailable);
      }
      return true;
    },
  });
  assert.throws(() => i.issue(input(f)), unavailable);
  const proof = i.issue(input(f));
  i.consume(proof, tuple(f));
});
test("reentrant consume cannot double-use or bless a proof even if callback catches refusal", async (t) => {
  const f = await fixture(t);
  let i,
    proof,
    reenter = false;
  i = issuer({
    verifyFreshNamespaceEvidence() {
      if (reenter) assert.throws(() => i.consume(proof, tuple(f)), unavailable);
      return true;
    },
  });
  proof = i.issue(input(f));
  reenter = true;
  assert.throws(() => i.consume(proof, tuple(f)), unavailable);
  reenter = false;
  assert.throws(() => i.consume(proof, tuple(f)), unavailable);
});
test("qualification callback reentry is refused before outer proof publication", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options);
  let entered = false;
  f.onVerify(() => {
    if (!entered) {
      entered = true;
      assert.throws(() => i.issue(input(f)), unavailable);
    }
  });
  assert.throws(() => i.issue(input(f)), unavailable);
});
test("rejected then getter may reenter/drain but never grant or escape rejection", async (t) => {
  const f = await fixture(t);
  const result = {
    get then() {
      f.owner.beginDrain();
      throw Promise.reject(Error("private"));
    },
  };
  const i = issuer({ verifyFreshNamespaceEvidence: () => result });
  assert.throws(() => i.issue(input(f)), unavailable);
  await turn();
});
for (const [name, makeEvidence] of [
  ["native fulfilled", () => Promise.resolve(true)],
  ["native rejected", () => Promise.reject(Error("private-evidence"))],
  [
    "custom thenable",
    () => ({
      then(resolve) {
        resolve(true);
      },
    }),
  ],
]) {
  test(`asynchronous ${name} evidence is refused rather than branded as opaque`, async (t) => {
    const f = await fixture(t),
      i = issuer({ verifyFreshNamespaceEvidence: () => true });
    assert.throws(() => i.issue(input(f, makeEvidence())), unavailable);
    await turn();
  });
}
test("thenable evidence accessor cannot drain while returning an otherwise accepted object", async (t) => {
  const f = await fixture(t);
  const evidence = {
    get then() {
      f.owner.beginDrain();
      return undefined;
    },
  };
  const i = issuer({ verifyFreshNamespaceEvidence: () => true });
  assert.throws(() => i.issue(input(f, evidence)), unavailable);
});
test("proof revalidation rejects asynchronous results and permanently invalidates that proof", async (t) => {
  const f = await fixture(t);
  for (const makeResult of [
    () => Promise.resolve(true),
    () => Promise.reject(Error("private")),
    () => ({
      then(resolve, reject) {
        reject(Error("private"));
      },
    }),
  ]) {
    let checking = false;
    const i = issuer({
      verifyFreshNamespaceEvidence: () => (checking ? makeResult() : true),
    });
    const proof = i.issue(input(f));
    checking = true;
    assert.throws(() => i.assertCurrent(proof, tuple(f)), unavailable);
    checking = false;
    assert.throws(() => i.consume(proof, tuple(f)), unavailable);
  }
  await turn();
});
test("revoked qualification refuses issuance before bootstrap verifier is invoked", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const i = issuer({
    verifyFreshNamespaceEvidence: () => {
      calls++;
      return true;
    },
  });
  f.invalidate();
  assert.throws(() => i.issue(input(f)), unavailable);
  assert.equal(calls, 0);
});
test("post-verifier qualification callback drain cannot publish a proof", async (t) => {
  const f = await fixture(t);
  const i = issuer({
    verifyFreshNamespaceEvidence() {
      f.onVerify(() => f.owner.beginDrain());
      return true;
    },
  });
  assert.throws(() => i.issue(input(f)), unavailable);
});
test("an observed asynchronous evidence mutation invalidates its already-issued proof", async (t) => {
  const f = await fixture(t),
    evidence = {};
  const i = issuer({ verifyFreshNamespaceEvidence: (e) => e === evidence });
  const proof = i.issue(input(f, evidence));
  evidence.then = (resolve) => resolve(true);
  assert.throws(() => i.assertCurrent(proof, tuple(f)), unavailable);
  delete evidence.then;
  assert.throws(() => i.consume(proof, tuple(f)), unavailable);
});
test("invalid async verifier ports and constructor-thrown promises are consumed on refusal", async () => {
  assert.throws(
    () =>
      issuer({
        verifyFreshNamespaceEvidence: Promise.reject(Error("private-fresh")),
        verifyPreJournalSettlementEvidence: Promise.reject(
          Error("private-settlement"),
        ),
      }),
    unavailable,
  );
  const options = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw Promise.reject(Error("private-options"));
      },
    },
  );
  assert.throws(() => issuer(options), unavailable);
  await turn();
});

test("internal consumption accepts only the factory-issued issuer and consumes once", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options),
    proof = i.issue(input(f));
  assert.deepEqual(Object.keys(i).sort(), [
    "assertCurrent",
    "consume",
    "issue",
  ]);
  assert.equal(consumeInternal({ issuer: i, proof, ...tuple(f) }), undefined);
  assert.throws(
    () => consumeInternal({ issuer: i, proof, ...tuple(f) }),
    unavailable,
  );
  assert.throws(() => i.consume(proof, tuple(f)), unavailable);
});
test("internal consumption rejects ducktype, copy and foreign issuer without calling their methods", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options),
    proof = i.issue(input(f));
  let called = 0;
  const fake = {
    consume() {
      called++;
    },
  };
  for (const candidate of [fake, { ...i }, issuer(f.options), null])
    assert.throws(
      () => consumeInternal({ issuer: candidate, proof, ...tuple(f) }),
      unavailable,
    );
  assert.equal(called, 0);
  consumeInternal({ issuer: i, proof, ...tuple(f) });
});
test("internal issuer proof consumer rejects foreign module brands in both directions", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options),
    proof = i.issue(input(f));
  const foreign = await import(
    "../src/credential-bootstrap.mjs?internal-foreign"
  );
  assert.throws(
    () =>
      foreign.consumeCredentialBootstrapProof({
        issuer: i,
        proof,
        ...tuple(f),
      }),
    unavailable,
  );
  const other = foreign.createCredentialBootstrapIssuer(f.options),
    otherProof = other.issue(input(f));
  assert.throws(
    () => consumeInternal({ issuer: other, proof: otherProof, ...tuple(f) }),
    unavailable,
  );
  consumeInternal({ issuer: i, proof, ...tuple(f) });
});
test("internal consumer validates exact tuples and descriptors without burning a good proof", async (t) => {
  const f = await fixture(t),
    i = issuer(f.options),
    proof = i.issue(input(f));
  let called = 0;
  for (const args of [
    null,
    { issuer: i, proof },
    { issuer: i, proof, ...tuple(f), extra: true },
    { issuer: i, proof, owner: { ...f.owner }, domain: f.domain },
    {
      proof,
      ...tuple(f),
      get issuer() {
        called++;
        return i;
      },
    },
  ])
    assert.throws(() => consumeInternal(args), unavailable);
  assert.equal(called, 0);
  consumeInternal({ issuer: i, proof, ...tuple(f) });
});
test("internal consume reentry from verifier cannot bypass private issuer operation fence", async (t) => {
  const f = await fixture(t);
  let i,
    proof,
    enter = false;
  i = issuer({
    verifyFreshNamespaceEvidence() {
      if (enter)
        assert.throws(
          () => consumeInternal({ issuer: i, proof, ...tuple(f) }),
          unavailable,
        );
      return true;
    },
  });
  proof = i.issue(input(f));
  enter = true;
  assert.throws(
    () => consumeInternal({ issuer: i, proof, ...tuple(f) }),
    unavailable,
  );
  enter = false;
  assert.throws(
    () => consumeInternal({ issuer: i, proof, ...tuple(f) }),
    unavailable,
  );
});
test("issuer reentry through internal consumer while issuing cannot publish a new proof", async (t) => {
  const f = await fixture(t);
  let i, nested;
  i = issuer({
    verifyFreshNamespaceEvidence() {
      try {
        consumeInternal({ issuer: i, proof: {}, ...tuple(f) });
      } catch (error) {
        nested = error;
      }
      return true;
    },
  });
  assert.throws(() => i.issue(input(f)), unavailable);
  assert.equal(nested?.code, unavailable.code);
});
