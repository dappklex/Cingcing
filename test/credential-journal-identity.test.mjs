import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import {
  acquirePluginOwner,
  retainOwnerForCompletion,
  assertOwnerCompletionRetained,
} from "../src/plugin-owner.mjs";
import { createCredentialBootstrapIssuer } from "../src/credential-bootstrap.mjs";
import * as producer from "../src/credential-journal.mjs";
const unavailable = { code: "journal_intent_unavailable" };
function association(args) {
  assert.equal(typeof producer.assertCredentialJournalAssociation, "function");
  return producer.assertCredentialJournalAssociation(args);
}
function identity(args) {
  assert.equal(typeof producer.credentialIntentIdentity, "function");
  return producer.credentialIntentIdentity(args);
}
const hooks = () => ({
  stopAdmission() {},
  async drainOwnedWork() {},
  async stopWsAndConfirm() {},
  async persistFinalFacts() {},
  async sealAndDrain() {},
  assertReleaseReady() {},
});
async function fixture(t, completionVerifier = () => {}) {
  const base = await fs.mkdtemp(join(tmpdir(), "journal-identity-")),
    platform = {},
    migration = {},
    fresh = {};
  let j;
  const r = createOwnerDomainResolver({
    verifyPlatformEvidence: (e) => e === platform,
    verifyMigrationEvidence: (e) => e === migration,
  });
  const domain = await r.resolveOwnerDomain({
    namespaceOwnerRoot: join(base, "namespace"),
    stateDirectory: join(base, "state"),
  });
  const qualification = r.qualifyOwnerDomain({
    domain,
    platformEvidence: platform,
    migrationEvidence: migration,
  });
  const shutdown = hooks();
  shutdown.drainOwnedWork = async () => j?.drain();
  const owner = await acquirePluginOwner({ domain, qualification, shutdown });
  t.after(async () => {
    await owner.close();
    await fs.rm(base, { recursive: true, force: true });
  });
  const issuer = createCredentialBootstrapIssuer({
    verifyFreshNamespaceEvidence: (e) => e === fresh,
  });
  j = producer.createCredentialJournal({
    owner,
    domain,
    bootstrapIssuer: issuer,
    bootstrapProof: issuer.issue({ owner, domain, evidence: fresh }),
    completionVerifier,
  });
  return { owner, domain, journal: j, completionVerifier, base };
}
const associationArgs = (f) => ({
  journal: f.journal,
  owner: f.owner,
  domain: f.domain,
  completionVerifier: f.completionVerifier,
});
const identityArgs = (f, intent) => ({
  journal: f.journal,
  owner: f.owner,
  domain: f.domain,
  intent,
});
test("producer associates actual factory journal and exposes only frozen exact writing identity", async (t) => {
  const f = await fixture(t);
  association(associationArgs(f));
  const intent = await f.journal.begin("app:fake");
  const result = identity(identityArgs(f, intent));
  assert.equal(Object.isFrozen(result), true);
  assert.deepEqual(Object.keys(result).sort(), ["epoch", "key", "writeId"]);
  assert.equal(result.key, "app:fake");
  assert.equal(result.epoch, 1);
  assert.equal(
    result.writeId,
    (await f.journal.read()).keys["app:fake"].writeId,
  );
  assert.deepEqual(Object.keys(f.journal).sort(), [
    "ack",
    "assertUsable",
    "begin",
    "completeAck",
    "drain",
    "read",
    "seal",
    "unreconciled",
  ]);
  await f.journal.ack(intent);
  assert.throws(() => identity(identityArgs(f, intent)), unavailable);
});
test("association rejects copied fake journals, owners, domains and different same-shaped verifier", async (t) => {
  const f = await fixture(t);
  let called = 0;
  const args = associationArgs(f);
  for (const extra of [
    { journal: { ...f.journal } },
    {
      journal: {
        assertUsable() {
          called++;
        },
      },
    },
    { owner: { ...f.owner } },
    { domain: { ...f.domain } },
    { completionVerifier: () => {} },
  ])
    assert.throws(() => association({ ...args, ...extra }), unavailable);
  assert.equal(called, 0);
  association(args);
});
test("identity rejects copied/foreign/consumed intents and another journal even on same real owner", async (t) => {
  const f = await fixture(t),
    intent = await f.journal.begin("key"),
    other = producer.createCredentialJournal({
      owner: f.owner,
      domain: f.domain,
    });
  for (const bad of [
    { ...intent },
    JSON.parse(JSON.stringify(intent)),
    {},
    null,
    true,
  ])
    assert.throws(() => identity(identityArgs(f, bad)), unavailable);
  assert.throws(
    () => identity({ ...identityArgs(f, intent), journal: other }),
    unavailable,
  );
  await f.journal.unreconciled(intent);
  assert.throws(() => identity(identityArgs(f, intent)), unavailable);
});
test("foreign producer module cannot adopt local journal identity", async (t) => {
  const f = await fixture(t),
    intent = await f.journal.begin("key"),
    foreign = await import(
      "../src/credential-journal.mjs?foreign-identity-producer"
    );
  assert.throws(
    () => foreign.assertCredentialJournalAssociation(associationArgs(f)),
    unavailable,
  );
  assert.throws(
    () => foreign.credentialIntentIdentity(identityArgs(f, intent)),
    unavailable,
  );
  const other = foreign.createCredentialJournal({
    owner: f.owner,
    domain: f.domain,
    completionVerifier: f.completionVerifier,
  });
  assert.throws(
    () => association({ ...associationArgs(f), journal: other }),
    unavailable,
  );
  await f.journal.ack(intent);
});
test("producer validation never invokes getters or proxy traps or captured verifier", async (t) => {
  let calls = 0;
  const f = await fixture(t, () => {
      calls++;
    }),
    intent = await f.journal.begin("key");
  for (const args of [
    Object.defineProperty({ ...associationArgs(f) }, "completionVerifier", {
      get() {
        calls++;
        return f.completionVerifier;
      },
    }),
    new Proxy(associationArgs(f), {
      getPrototypeOf() {
        calls++;
        return Object.prototype;
      },
    }),
  ])
    assert.throws(() => association(args), unavailable);
  const proxy = new Proxy(identityArgs(f, intent), {
    ownKeys() {
      calls++;
      return [];
    },
  });
  assert.throws(() => identity(proxy), unavailable);
  association(associationArgs(f));
  identity(identityArgs(f, intent));
  assert.equal(calls, 0);
  await f.journal.ack(intent);
});
test("identity/association direct seal checks refuse without ordinary active checks", async (t) => {
  const f = await fixture(t),
    intent = await f.journal.begin("key");
  f.journal.seal();
  assert.throws(() => association(associationArgs(f)), {
    code: "journal_sealed",
  });
  assert.throws(() => identity(identityArgs(f, intent)), {
    code: "journal_sealed",
  });
});
test("producer works inside completionVerifier during retained normal drain", async (t) => {
  assert.equal(typeof producer.credentialIntentIdentity, "function");
  let f,
    intent,
    pin,
    resolve,
    calls = 0;
  const completion = new Promise((r) => (resolve = r)),
    proof = {};
  f = await fixture(t, (p, c) => {
    assert.equal(p, proof);
    assert.equal(c.intent, intent);
    association(associationArgs(f));
    identity(identityArgs(f, intent));
    assertOwnerCompletionRetained(pin);
    calls++;
  });
  intent = await f.journal.begin("key");
  pin = retainOwnerForCompletion(f.owner, completion);
  const closing = f.owner.close();
  await f.journal.completeAck(intent, proof);
  resolve();
  await closing;
  assert.ok(calls > 2);
});
test("both identity producers preserve sticky namespace fault priority", async (t) => {
  assert.equal(typeof producer.assertCredentialJournalAssociation, "function");
  const base = await fs.mkdtemp(join(tmpdir(), "identity-fault-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const script = `import fs from 'node:fs/promises';import {createOwnerDomainResolver} from './src/plugin-owner-domain.mjs';import {acquirePluginOwner} from './src/plugin-owner.mjs';import {createCredentialBootstrapIssuer} from './src/credential-bootstrap.mjs';import * as p from './src/credential-journal.mjs';const root=process.argv[1],r=createOwnerDomainResolver({verifyPlatformEvidence:()=>true,verifyMigrationEvidence:()=>true}),domain=await r.resolveOwnerDomain({namespaceOwnerRoot:root+'/ns',stateDirectory:root+'/state'}),qualification=r.qualifyOwnerDomain({domain}),owner=await acquirePluginOwner({domain,qualification,shutdown:{stopAdmission(){},async drainOwnedWork(){},async stopWsAndConfirm(){},async persistFinalFacts(){},async sealAndDrain(){},assertReleaseReady(){}}}),e={},i=createCredentialBootstrapIssuer({verifyFreshNamespaceEvidence:x=>x===e}),v=()=>{},journal=p.createCredentialJournal({owner,domain,completionVerifier:v,bootstrapIssuer:i,bootstrapProof:i.issue({owner,domain,evidence:e})});await journal.read();const intent=await journal.begin('key'),open=fs.open;fs.open=async(...args)=>{if(String(args[0]).endsWith('.tmp'))throw Error('FAKE');return open(...args)};try{await journal.ack(intent)}catch{}const out=[];for(const f of [()=>p.assertCredentialJournalAssociation({journal,owner,domain,completionVerifier:v}),()=>p.credentialIntentIdentity({journal,owner,domain,intent})])try{f();out.push('success')}catch(e){out.push(e.code)}process.stdout.write(JSON.stringify(out));process.exit(0)`;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, base],
    {
      cwd: process.cwd(),
      env: {},
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 8192,
    },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [
    "journal_durability_unconfirmed",
    "journal_durability_unconfirmed",
  ]);
});
