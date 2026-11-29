import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { fork } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnerDomainResolver } from "../src/plugin-owner-domain.mjs";
import {
  acquirePluginOwner,
  retainOwnerForCompletion,
  assertOwnerCompletionRetained,
} from "../src/plugin-owner.mjs";
import { createCredentialBootstrapIssuer } from "../src/credential-bootstrap.mjs";
const module = await import("../src/credential-journal.mjs").catch((e) => {
  if (
    e.code === "ERR_MODULE_NOT_FOUND" &&
    e.url === new URL("../src/credential-journal.mjs", import.meta.url).href
  )
    return {};
  throw e;
});
function create(input) {
  assert.equal(
    typeof module.createCredentialJournal,
    "function",
    "Task3B journal producer must exist",
  );
  return module.createCredentialJournal(input);
}
const token = () => Object.freeze(Object.create(null));
const error = (code) => ({ code });
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const entry = (epoch = 1, phase = "acknowledged", writeId = id(1)) => ({
  epoch,
  writeId,
  phase,
});
const snap = (keys) => ({
  version: 1,
  keys: Object.assign(Object.create(null), keys),
});
const empty = () => snap({});
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const hooks = () => ({
  stopAdmission() {},
  async drainOwnedWork() {},
  async stopWsAndConfirm() {},
  async persistFinalFacts() {},
  async sealAndDrain() {},
  assertReleaseReady() {},
});
async function bounded(p) {
  let timer;
  try {
    return await Promise.race([
      p,
      new Promise(
        (_, no) =>
          (timer = setTimeout(() => no(Error("fixture deadline")), 10000)),
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function domainAt(base, actual = "state", onCheck = () => {}) {
  const p = token(),
    m = token();
  const resolver = createOwnerDomainResolver({
    verifyPlatformEvidence: (e) => {
      onCheck();
      return e === p;
    },
    verifyMigrationEvidence: (e) => e === m,
  });
  const domain = await resolver.resolveOwnerDomain({
    namespaceOwnerRoot: join(base, "namespace"),
    stateDirectory: join(base, actual),
  });
  return {
    domain,
    qualification: resolver.qualifyOwnerDomain({
      domain,
      platformEvidence: p,
      migrationEvidence: m,
    }),
  };
}
async function fixture(t) {
  const base = await fs.mkdtemp(join(tmpdir(), "credential-journal-"));
  const owners = [];
  let journal,
    onCheck = () => {};
  t.after(async () => {
    for (const owner of owners) await owner.close();
    await fs.rm(base, { force: true, recursive: true });
  });
  const input = await domainAt(base, "state", () => onCheck());
  const acquire = async (info = input) => {
    const shutdown = hooks();
    shutdown.drainOwnedWork = async () => {
      await journal?.drain();
    };
    const owner = await acquirePluginOwner({ ...info, shutdown });
    owners.push(owner);
    return owner;
  };
  const owner = await acquire(),
    fresh = token();
  const issuer = createCredentialBootstrapIssuer({
    verifyFreshNamespaceEvidence: (e, c) =>
      e === fresh &&
      c.owner === owner &&
      c.namespaceRoot === input.domain.namespaceRoot,
  });
  const bootstrapProof = issuer.issue({
    owner,
    domain: input.domain,
    evidence: fresh,
  });
  const args = {
    owner,
    domain: input.domain,
    bootstrapIssuer: issuer,
    bootstrapProof,
  };
  const make = (extra = {}) => (journal = create({ ...args, ...extra }));
  return {
    base,
    ...input,
    owner,
    args,
    onCheck(fn) {
      onCheck = fn;
    },
    make,
    acquire,
    path: join(input.domain.namespaceRoot, "credential-intents.json"),
  };
}
async function text(path) {
  return fs.readFile(path, "utf8");
}
async function write(path, value) {
  await fs.writeFile(path, JSON.stringify(value), { mode: 0o600 });
}

test("eligible missing journal consumes real bootstrap once at namespace root with private mode", async (t) => {
  const f = await fixture(t),
    j = f.make();
  assert.equal(j.assertUsable(), undefined);
  assert.deepEqual(await j.read(), empty());
  assert.equal((await fs.stat(f.path)).mode & 0o777, 0o600);
  await assert.rejects(
    fs.stat(join(f.domain.actualRoot, "credential-intents.json")),
    { code: "ENOENT" },
  );
  assert.throws(
    () =>
      f.args.bootstrapIssuer.consume(f.args.bootstrapProof, {
        owner: f.owner,
        domain: f.domain,
      }),
    error("credential_bootstrap_unavailable"),
  );
  await fs.unlink(f.path);
  await assert.rejects(j.read(), error("journal_unavailable"));
  await assert.rejects(f.make().read(), error("journal_unavailable"));
});
test("missing journal cannot initialize through fake copied or missing issuer/proof", async (t) => {
  const f = await fixture(t);
  let called = 0;
  for (const extra of [
    { bootstrapIssuer: undefined, bootstrapProof: undefined },
    {
      bootstrapIssuer: {
        consume() {
          called++;
        },
      },
    },
    { bootstrapIssuer: { ...f.args.bootstrapIssuer } },
    { bootstrapProof: { ...f.args.bootstrapProof } },
  ])
    await assert.rejects(
      f.make(extra).read(),
      error("credential_bootstrap_unavailable"),
    );
  assert.equal(called, 0);
  await assert.rejects(fs.stat(f.path), { code: "ENOENT" });
  assert.deepEqual(await f.make().read(), empty());
});
test("existing valid file does not consume bootstrap and cannot be reinitialized when removed", async (t) => {
  const f = await fixture(t),
    prior = snap({ known: entry() });
  await write(f.path, prior);
  const j = f.make();
  assert.deepEqual(await j.read(), prior);
  f.args.bootstrapIssuer.assertCurrent(f.args.bootstrapProof, {
    owner: f.owner,
    domain: f.domain,
  });
  await fs.unlink(f.path);
  await assert.rejects(j.read(), error("journal_unavailable"));
});
test("begin commits writing before fake host boundary; ack preserves exact epoch/write identity", async (t) => {
  const f = await fixture(t),
    j = f.make(),
    intent = await j.begin("app:fake");
  assert.equal(Object.isFrozen(intent), true);
  assert.deepEqual(Reflect.ownKeys(intent), []);
  const before = await j.read();
  assert.equal(before.keys["app:fake"].phase, "writing");
  assert.equal(before.keys["app:fake"].epoch, 1);
  assert.match(before.keys["app:fake"].writeId, /^[a-f0-9-]{36}$/);
  await assert.rejects(
    j.begin("app:fake"),
    error("credential_write_unreconciled"),
  );
  await Promise.resolve(); // Explicit fake fulfilled host boundary, not a real set.
  await j.ack(intent);
  const after = await j.read();
  assert.deepEqual(after.keys["app:fake"], {
    ...before.keys["app:fake"],
    phase: "acknowledged",
  });
  const next = await j.begin("app:fake");
  await j.ack(next);
  assert.equal((await j.read()).keys["app:fake"].epoch, 2);
  await assert.rejects(j.ack(intent), error("journal_intent_unavailable"));
});
test("two wrappers on same owner serialize different keys and pending same-key attempts", async (t) => {
  const f = await fixture(t),
    a = f.make(),
    b = f.make();
  const [ia, ib] = await Promise.all([a.begin("a"), b.begin("b")]);
  await Promise.all([a.ack(ia), b.ack(ib)]);
  assert.deepEqual(Object.keys((await a.read()).keys).sort(), ["a", "b"]);
  const results = await Promise.allSettled([a.begin("c"), b.begin("c")]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].reason.code, "credential_write_unreconciled");
  await a.ack(results[0].value);
});
test("opaque intents bind exact journal/owner and reject copies or foreign module provenance", async (t) => {
  const f = await fixture(t),
    a = f.make(),
    b = f.make(),
    intent = await a.begin("key");
  for (const bad of [
    { ...intent },
    JSON.parse(JSON.stringify(intent)),
    {},
    null,
    true,
  ])
    await assert.rejects(a.ack(bad), error("journal_intent_unavailable"));
  await assert.rejects(b.ack(intent), error("journal_intent_unavailable"));
  const foreign = await import("../src/credential-journal.mjs?foreign-journal");
  const fj = foreign.createCredentialJournal(f.args);
  await assert.rejects(fj.ack(intent), error("journal_intent_unavailable"));
  await a.ack(intent);
});
test("unreconciled marks only exact pending intent; the only way forward is a fresh write at epoch+1 over it", async (t) => {
  const f = await fixture(t),
    j = f.make(),
    i = await j.begin("key");
  await j.unreconciled(i);
  const stuck = (await j.read()).keys.key;
  assert.equal(stuck.phase, "unreconciled");
  await assert.rejects(j.ack(i), error("journal_intent_unavailable"));
  // The reviewed terminal phase keeps the intent's identity; a replacement
  // write begins at epoch+1 with a new writeId — never an ack of the
  // abandoned intent.
  const fresh = await j.begin("key");
  const now = (await j.read()).keys.key;
  assert.equal(now.phase, "writing");
  assert.equal(now.epoch, stuck.epoch + 1);
  assert.notEqual(now.writeId, stuck.writeId);
  await j.ack(fresh);
  assert.equal((await j.read()).keys.key.phase, "acknowledged");
});
test("rootA to rootB handoff preserves same namespace residue and rejects old owner intent", async (t) => {
  const f = await fixture(t),
    a = f.make(),
    i = await a.begin("app:shared-fake-id");
  await f.owner.close();
  const info = await domainAt(f.base, "stateB"),
    owner = await f.acquire(info);
  const b = create({ owner, domain: info.domain });
  assert.equal((await b.read()).keys["app:shared-fake-id"].phase, "writing");
  await assert.rejects(b.ack(i), error("journal_intent_unavailable"));
  await assert.rejects(
    b.begin("app:shared-fake-id"),
    error("credential_write_unreconciled"),
  );
  await assert.rejects(
    fs.stat(join(info.domain.actualRoot, "credential-intents.json")),
    { code: "ENOENT" },
  );
});
test("prototype-named keys are own immutable metadata and cannot pollute object prototypes", async (t) => {
  const f = await fixture(t),
    j = f.make();
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const i = await j.begin(key);
    await j.ack(i);
  }
  const s = await j.read();
  assert.equal(Object.getPrototypeOf(s.keys), null);
  assert.equal(Object.hasOwn(s.keys, "__proto__"), true);
  assert.equal(s.keys.__proto__.epoch, 1);
  assert.equal(Object.isFrozen(s.keys.__proto__), true);
  assert.equal({}.epoch, undefined);
});
for (const [name, contents] of [
  ["unknown version", { version: 2, keys: {} }],
  ["extra envelope", { version: 1, keys: {}, secret: "FAKE-PRIVATE" }],
  ["negative epoch", snap({ a: entry(-1) })],
  ["unsafe epoch", snap({ a: entry(9007199254740992) })],
  ["unknown phase", snap({ a: entry(1, "sent") })],
  ["bad UUID", snap({ a: entry(1, "writing", "not-id") })],
  ["null writing ID", snap({ a: entry(1, "writing", null) })],
  ["extra record", snap({ a: { ...entry(), value: "FAKE-PRIVATE" } })],
  ["array map", { version: 1, keys: [] }],
  ["oversized key", snap({ ["界".repeat(171)]: entry() })],
])
  test(`invalid ${name} refuses without overwrite or bootstrap consumption`, async (t) => {
    const f = await fixture(t);
    await write(f.path, contents);
    const before = await text(f.path);
    await assert.rejects(f.make().read(), error("journal_invalid"));
    assert.equal(await text(f.path), before);
    f.args.bootstrapIssuer.assertCurrent(f.args.bootstrapProof, {
      owner: f.owner,
      domain: f.domain,
    });
  });
test("duplicate fields, invalid UTF8 and oversized envelopes are rejected with bounded reads", async (t) => {
  const f = await fixture(t);
  for (const value of [
    '{"version":1,"version":1,"keys":{}}',
    Buffer.from([0xff]),
    Buffer.alloc(1048577, 32),
  ]) {
    await fs.writeFile(f.path, value, { mode: 0o600 });
    await assert.rejects(f.make().read(), error("journal_invalid"));
  }
});
test("symlink and permissive file mode are refused without following/changing their contents", async (t) => {
  const f = await fixture(t),
    target = join(f.base, "target");
  await write(target, empty());
  await fs.symlink(target, f.path);
  await assert.rejects(f.make().read(), error("journal_invalid"));
  assert.equal(await text(target), JSON.stringify(empty()));
  await fs.unlink(f.path);
  await fs.writeFile(f.path, JSON.stringify(empty()), { mode: 0o644 });
  await assert.rejects(f.make().read(), error("journal_invalid"));
  assert.equal((await fs.stat(f.path)).mode & 0o777, 0o644);
});
test("epoch exhaustion and UTF8 key bound refuse before changing disk without poisoning owner", async (t) => {
  const f = await fixture(t);
  await write(f.path, snap({ full: entry(Number.MAX_SAFE_INTEGER) }));
  const j = f.make();
  const before = await text(f.path);
  await assert.rejects(j.begin("full"), error("journal_epoch_exhausted"));
  for (const key of ["", null, "界".repeat(171), "\ud800"])
    await assert.rejects(j.begin(key), error("journal_invalid"));
  assert.equal(await text(f.path), before);
  f.owner.assertActive();
  const i = await j.begin("界".repeat(170) + "ab");
  await j.ack(i);
});
test("capacity refuses rather than evict or reset existing epochs", async (t) => {
  const f = await fixture(t),
    keys = Object.create(null);
  let n = 0;
  while (true) {
    const key = `${n}-` + "k".repeat(450);
    keys[key] = entry(1, "acknowledged", id(++n));
    if (Buffer.byteLength(JSON.stringify(snap(keys))) > 1048576) {
      delete keys[key];
      break;
    }
  }
  await write(f.path, snap(keys));
  const before = await text(f.path),
    j = f.make();
  await assert.rejects(j.begin("x".repeat(512)), error("journal_capacity"));
  assert.equal(await text(f.path), before);
  f.owner.assertActive();
});
test("ordinary operations require active owner, and sealing is shared across wrappers", async (t) => {
  const f = await fixture(t),
    a = f.make(),
    b = f.make();
  await a.read();
  assert.equal(a.seal(), undefined);
  assert.throws(() => b.assertUsable(), error("journal_sealed"));
  await assert.rejects(b.begin("a"), error("journal_sealed"));
  await a.drain();
});
test("missing completion verifier cannot acknowledge through a fabricated completion proof", async (t) => {
  const f = await fixture(t),
    j = f.make(),
    i = await j.begin("key");
  await assert.rejects(
    j.completeAck(i, token()),
    error("journal_completion_unavailable"),
  );
  assert.equal((await j.read()).keys.key.phase, "writing");
  await j.ack(i);
});
test("real retained pin permits only exact fulfilled completion during normal drain", async (t) => {
  const f = await fixture(t),
    commit = deferred(),
    proof = token();
  let intent,
    retention,
    fulfilled = false;
  const verify = (p, c) => {
    assert.equal(p, proof);
    assert.equal(c.owner, f.owner);
    assert.equal(c.domain, f.domain);
    assert.equal(c.intent, intent);
    assert.equal(fulfilled, true);
    assertOwnerCompletionRetained(retention);
    assertOwnerCompletionRetained(retention);
  };
  const j = f.make({ completionVerifier: verify });
  intent = await j.begin("key");
  retention = retainOwnerForCompletion(f.owner, commit.promise);
  await assert.rejects(
    j.completeAck(intent, proof),
    error("journal_completion_unavailable"),
  );
  const closing = f.owner.close();
  await assert.rejects(j.read(), error("journal_unavailable"));
  fulfilled = true;
  await j.completeAck(intent, proof);
  commit.resolve();
  await bounded(closing);
  assert.equal(JSON.parse(await text(f.path)).keys.key.phase, "acknowledged");
  await assert.rejects(
    j.completeAck(intent, proof),
    error("journal_intent_unavailable"),
  );
});

async function peer(t, scenario) {
  const base = await fs.mkdtemp(join(tmpdir(), "journal-peer-"));
  const child = fork(
    new URL("fixtures/credential-journal-peer.mjs", import.meta.url),
    [],
    { env: {}, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  const exited = deferred(),
    messages = [],
    waiters = [];
  let stderr = "",
    bytes = 0;
  child.once("exit", (code, signal) => {
    exited.resolve({ code, signal });
    for (const w of waiters.splice(0))
      w.reject(Error(`fixture exit ${code}/${signal}: ${stderr}`));
  });
  child.on("error", (e) => {
    for (const w of waiters.splice(0)) w.reject(e);
  });
  child.on("message", (m) => {
    assert.ok(JSON.stringify(m).length < 8192);
    const w = waiters.shift();
    w ? w.resolve(m) : messages.push(m);
  });
  for (const s of [child.stdout, child.stderr])
    s.on("data", (b) => {
      bytes += b.length;
      if (bytes > 16384) child.kill("SIGKILL");
      else stderr += b.toString();
    });
  const next = () =>
    bounded(
      messages.length
        ? Promise.resolve(messages.shift())
        : new Promise((resolve, reject) => waiters.push({ resolve, reject })),
    );
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await bounded(exited.promise);
    await fs.rm(base, { force: true, recursive: true });
  });
  child.send({ base, scenario });
  return { base, child, next, exited: exited.promise };
}
for (const stage of [
  "temp_open",
  "temp_write",
  "temp_sync",
  "temp_close",
  "rename",
  "directory_open",
  "directory_sync",
  "directory_close",
  "unsupported_sync",
])
  test(`failed ${stage} commit latches namespace and retains real owner through drain/close`, async (t) => {
    const p = await peer(t, { kind: "fault", stage }),
      r = await p.next();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(
      r.first.code,
      stage === "unsupported_sync"
        ? "journal_durability_unavailable"
        : "journal_durability_unconfirmed",
    );
    assert.equal(r.refusals[5], "owner_cleanup_unconfirmed");
    assert.ok(
      r.refusals
        .filter((_, i) => i !== 5)
        .every((c) => c === "journal_durability_unconfirmed"),
    );
    assert.equal(r.newBoundaryCalls, 0);
    assert.equal(r.admission, "journal_durability_unconfirmed");
    const info = await domainAt(p.base);
    await assert.rejects(
      acquirePluginOwner({ ...info, shutdown: hooks() }),
      error("owner_busy"),
    );
    p.child.send({ exit: true });
    assert.equal((await bounded(p.exited)).code, 0);
  });
test("ack rename success plus dir-sync failure and refused repair can leave visible acknowledged bytes", async (t) => {
  const p = await peer(t, {
      kind: "fault",
      stage: "directory_sync",
      operation: "ack",
    }),
    r = await p.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.visible, "acknowledged");
  assert.equal(r.repair, "journal_durability_unconfirmed");
  assert.equal(r.fakeHostFulfilled, 1);
  assert.equal(r.newBoundaryCalls, 0);
  assert.equal(r.refusals[5], "owner_cleanup_unconfirmed");
  assert.ok(
    r.refusals
      .filter((_, i) => i !== 5)
      .every((c) => c === "journal_durability_unconfirmed"),
  );
  p.child.send({ exit: true });
  await bounded(p.exited);
  const info = await domainAt(p.base),
    owner = await acquirePluginOwner({ ...info, shutdown: hooks() });
  t.after(() => owner.close());
  const j = create({ owner, domain: info.domain });
  assert.equal(
    (await j.read()).keys["app:fake-private-key"].phase,
    "acknowledged",
  );
  // A new process sees protocol-produced ack, not the old process-local latch or proof of dir fsync.
});
for (const kind of [
  "before-intent",
  "after-intent",
  "unknown-host",
  "after-ack",
])
  test(`synthetic process crash ${kind} recovers exact metadata without replay`, async (t) => {
    const p = await peer(t, { kind }),
      r = await p.next();
    assert.equal(r.ok, true, JSON.stringify(r));
    p.child.send({ exit: true });
    await bounded(p.exited);
    const info = await domainAt(p.base),
      owner = await acquirePluginOwner({ ...info, shutdown: hooks() });
    t.after(() => owner.close());
    const j = create({ owner, domain: info.domain }),
      s = await j.read();
    assert.equal(
      s.keys["app:fake-private-key"].phase,
      ["after-intent", "unknown-host"].includes(kind)
        ? "writing"
        : "acknowledged",
    );
    assert.equal(
      s.keys["app:fake-private-key"].epoch,
      kind === "before-intent" ? 1 : 2,
    );
    if (["after-intent", "unknown-host"].includes(kind))
      await assert.rejects(
        j.begin("app:fake-private-key"),
        error("credential_write_unreconciled"),
      );
    await assert.rejects(j.ack({}), error("journal_intent_unavailable"));
    assert.equal(r.replayed, 0);
    if (kind === "unknown-host") {
      assert.equal(r.fakeHostStarted, 1);
      assert.equal(r.fakeHostFulfilled, 0);
    }
    if (kind === "after-ack") assert.equal(r.fakeHostFulfilled, 1);
  });

test("constructor refuses forged owner, equal domain copies and accessor injection", async (t) => {
  const f = await fixture(t);
  let called = 0;
  for (const args of [
    {
      ...f.args,
      owner: {
        assertActive() {
          called++;
        },
      },
    },
    { ...f.args, domain: { ...f.domain } },
    { ...f.args, fs },
    {
      ...f.args,
      get completionVerifier() {
        called++;
        return () => {};
      },
    },
  ])
    assert.throws(() => create(args), error("journal_unavailable"));
  assert.equal(called, 0);
});
test("completion verifier must return only undefined and consume rejected/throwing async results", async (t) => {
  const f = await fixture(t);
  let n = 0;
  for (const makeResult of [
    () => true,
    () => false,
    () => null,
    () => Promise.resolve(),
    () => Promise.reject(Error("FAKE-PRIVATE")),
    () => ({
      get then() {
        throw Promise.reject(Error("FAKE-PRIVATE-getter"));
      },
    }),
  ]) {
    const completion = deferred();
    let pin;
    const j = f.make({
      completionVerifier: () => {
        assertOwnerCompletionRetained(pin);
        return makeResult();
      },
    });
    const intent = await j.begin(`key${n++}`);
    pin = retainOwnerForCompletion(f.owner, completion.promise);
    await assert.rejects(
      j.completeAck(intent, token()),
      error("journal_completion_unavailable"),
    );
    await j.ack(intent);
    completion.resolve();
  }
  await new Promise((r) => setImmediate(r));
});
test("completion verifier reentry is refused even when its callback discards the nested rejection", async (t) => {
  const f = await fixture(t),
    completion = deferred();
  let j, pin;
  j = f.make({
    completionVerifier: () => {
      assertOwnerCompletionRetained(pin);
      void j.begin("other");
    },
  });
  const intent = await j.begin("key");
  pin = retainOwnerForCompletion(f.owner, completion.promise);
  await assert.rejects(
    j.completeAck(intent, token()),
    error("journal_completion_unavailable"),
  );
  assert.equal(Object.hasOwn((await j.read()).keys, "other"), false);
  await j.ack(intent);
  completion.resolve();
});
for (const stage of ["pre-rename", "post-rename", "post-commit"])
  test(`late completion invalidation ${stage} cannot falsely complete or publish after invalidity`, async (t) => {
    const p = await peer(t, { kind: "late-completion", stage }),
      r = await p.next();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.result, "journal_durability_unconfirmed");
    assert.equal(r.blocked, "journal_durability_unconfirmed");
    assert.equal(
      r.visible,
      stage === "pre-rename" ? "writing" : "acknowledged",
    );
    const info = await domainAt(p.base);
    await assert.rejects(
      acquirePluginOwner({ ...info, shutdown: hooks() }),
      error("owner_busy"),
    );
    p.child.send({ exit: true });
    await bounded(p.exited);
  });
for (const kind of ["read-replaced", "read-grew"])
  test(`metadata ${kind} refuses inconsistent file identity with bounded bytes`, async (t) => {
    const p = await peer(t, { kind }),
      r = await p.next();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.result, "journal_invalid");
    assert.ok(r.bytesRead <= 1048577);
    p.child.send({ exit: true });
    await bounded(p.exited);
  });
test("raw thrown error code accessors cannot leak constructor details", async (t) => {
  const f = await fixture(t),
    privateError = Object.defineProperty(
      Error("FAKE-PRIVATE-original"),
      "code",
      {
        get() {
          throw Error("FAKE-PRIVATE-accessor");
        },
      },
    );
  const args = new Proxy(f.args, {
    getPrototypeOf() {
      throw privateError;
    },
  });
  assert.throws(
    () => create(args),
    (e) =>
      e.code === "journal_unavailable" &&
      !String(e.stack).includes("FAKE-PRIVATE"),
  );
});
test("opaque intent must still match exact authoritative epoch and write UUID", async (t) => {
  const f = await fixture(t),
    j = f.make(),
    i = await j.begin("key"),
    initial = JSON.parse(await text(f.path));
  for (const replacement of [
    { ...initial.keys.key, epoch: 2 },
    { ...initial.keys.key, writeId: id(99) },
    { ...initial.keys.key, phase: "acknowledged" },
  ]) {
    await write(f.path, snap({ key: replacement }));
    const before = await text(f.path);
    await assert.rejects(j.ack(i), error("journal_intent_unavailable"));
    assert.equal(await text(f.path), before);
  }
});

for (const kind of ["init-fault", "init-race"])
  test(`bootstrap initialization ${kind} consumes once and never overwrites an unexpected journal`, async (t) => {
    const p = await peer(t, { kind }),
      r = await p.next();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.result, "journal_durability_unconfirmed");
    assert.equal(r.proofReuse, "credential_bootstrap_unavailable");
    assert.equal(r.blocked, "journal_durability_unconfirmed");
    assert.equal(r.admission, "journal_durability_unconfirmed");
    assert.equal(
      r.visible,
      kind === "init-race" ? JSON.stringify({ version: 99, keys: {} }) : null,
    );
    p.child.send({ exit: true });
    await bounded(p.exited);
  });
test("commit failure error accessors are sanitized after the namespace fence is latched", async (t) => {
  const p = await peer(t, {
      kind: "fault",
      stage: "temp_write",
      errorGetter: true,
    }),
    r = await p.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.first.code, "journal_durability_unconfirmed");
  assert.equal(r.admission, "journal_durability_unconfirmed");
  p.child.send({ exit: true });
  await bounded(p.exited);
});
function sizedEnvelope(target) {
  const keys = Object.create(null);
  let n = 1,
    bytes = Buffer.byteLength(JSON.stringify(snap(keys)));
  const cost = (key, r) =>
    Buffer.byteLength(JSON.stringify({ [key]: r })) -
    2 +
    (Object.keys(keys).length ? 1 : 0);
  while (true) {
    const key = `r${n}-` + "k".repeat(440),
      r = entry(1, "acknowledged", id(n++)),
      delta = cost(key, r);
    if (bytes + delta > target) break;
    keys[key] = r;
    bytes += delta;
  }
  while (true) {
    const r = entry(1, "acknowledged", id(n++)),
      extra = target - bytes - cost("", r);
    if (extra < 1) {
      const last = Object.keys(keys).at(-1);
      delete keys[last];
      bytes = Buffer.byteLength(JSON.stringify(snap(keys)));
      continue;
    }
    if (extra > 512) {
      const key = `fill${n}`;
      const delta = cost(key, r);
      keys[key] = r;
      bytes += delta;
      continue;
    }
    keys["~".repeat(extra)] = r;
    break;
  }
  const result = snap(keys);
  assert.equal(Buffer.byteLength(JSON.stringify(result)), target);
  return result;
}
test("canonical metadata envelope accepts exactly 1MiB and rejects a valid 1MiB-plus-one file", async (t) => {
  const f = await fixture(t);
  await write(f.path, sizedEnvelope(1048576));
  const j = f.make();
  assert.ok(Object.keys((await j.read()).keys).length > 1000);
  const oversized = sizedEnvelope(1048577);
  await write(f.path, oversized);
  await assert.rejects(j.read(), error("journal_invalid"));
  assert.equal(Buffer.byteLength(await text(f.path)), 1048577);
});

// Deferred Task4 integration matrix (not claimed by these Journal/fake-boundary
// tests): actual Credentials get/set/capture/verify/withValue/assertCurrent and
// already-captured leases for both the failed key and other keys; new wrappers;
// reconnect/registration/WS construction counters; actual CompletionScope exact
// host-fulfillment -> durable ack -> private pin resolution before Owner release.
// The same matrix must run for pre-rename failure, visible-ack/dir-sync failure,
// cross-root writing/unreconciled recovery and unknown host completion. No host
// API or production bootstrap/settlement evidence is supplied in Task3B.

test("unknown preparation errors are sanitized without claiming a failed durable commit", async (t) => {
  const p = await peer(t, { kind: "prepare-fault" }),
    r = await p.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result, "journal_unavailable");
  assert.equal(r.private, false);
  assert.equal(r.usable, "SUCCEEDED");
  p.child.send({ exit: true });
  await bounded(p.exited);
});

test("qualification callback sealing is rechecked before assertUsable grants admission", async (t) => {
  const f = await fixture(t),
    j = f.make();
  await j.read();
  f.onCheck(() => j.seal());
  assert.throws(() => j.assertUsable(), error("journal_sealed"));
  f.onCheck(() => {});
  await assert.rejects(j.begin("other"), error("journal_sealed"));
  await j.drain();
});
test("qualification callback local seal keeps priority when owner admission also drains", async (t) => {
  const f = await fixture(t),
    j = f.make();
  await j.read();
  f.onCheck(() => {
    j.seal();
    f.owner.beginDrain();
  });
  assert.throws(() => j.assertUsable(), error("journal_sealed"));
  f.onCheck(() => {});
});
test("final begin publication seal publishes no Intent and latches before drain/release", async (t) => {
  const p = await peer(t, { kind: "qualification-seal" }),
    r = await p.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result, "journal_durability_unconfirmed");
  assert.equal(r.published, false);
  assert.equal(r.after, "journal_durability_unconfirmed");
  assert.equal(r.ownerClose, "owner_cleanup_unconfirmed");
  const info = await domainAt(p.base);
  await assert.rejects(
    acquirePluginOwner({ ...info, shutdown: hooks() }),
    error("owner_busy"),
  );
  p.child.send({ exit: true });
  await bounded(p.exited);
});
test("unknown physical read close retains real FD, fences every wrapper and prevents listener release", async (t) => {
  const p = await peer(t, { kind: "read-close-fault" }),
    r = await p.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result, "journal_durability_unconfirmed");
  assert.equal(r.stage, "read_close");
  assert.equal(r.openBefore, true);
  assert.equal(r.openAfter, true);
  assert.equal(r.statAfter, "open");
  assert.equal(r.closeCalls, 1);
  assert.equal(r.opens, 1);
  assert.ok(r.refusals.every((c) => c === "journal_durability_unconfirmed"));
  assert.equal(r.ownerClose, "owner_cleanup_unconfirmed");
  assert.equal(r.admission, "journal_durability_unconfirmed");
  assert.equal(r.private, false);
  const info = await domainAt(p.base);
  await assert.rejects(
    acquirePluginOwner({ ...info, shutdown: hooks() }),
    error("owner_busy"),
  );
  p.child.send({ exit: true });
  await bounded(p.exited);
});
test("successful read close then qualification seal is not reported as an unknown FD close", async (t) => {
  const p = await peer(t, { kind: "read-close-success-seal" }),
    r = await p.next();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result, "journal_sealed");
  assert.equal(r.openAfter, false);
  assert.equal(r.statAfter, "EBADF");
  assert.equal(r.closeCalls, 1);
  assert.equal(r.stage, null);
  assert.equal(r.drain, "SUCCEEDED");
  assert.equal(r.ownerClose, "SUCCEEDED");
  const info = await domainAt(p.base),
    owner = await acquirePluginOwner({ ...info, shutdown: hooks() });
  await owner.close();
  p.child.send({ exit: true });
  await bounded(p.exited);
});
