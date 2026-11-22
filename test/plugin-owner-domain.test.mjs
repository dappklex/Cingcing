import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  symlink,
  writeFile,
  readFile,
  rename,
  rm,
  realpath,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import {
  createOwnerDomainResolver,
  assertOwnerDomainQualification,
} from "../src/plugin-owner-domain.mjs";
const unavailable = { code: "owner_capability_unavailable" };
const canonicalization = { code: "owner_canonicalization_failed" };
const port = (root) =>
  49152 +
  (createHash("sha256")
    .update(`cingcing-owner-v1\0${root}`, "utf8")
    .digest()
    .readUInt32BE(0) %
    16384);
async function fixture(t, overrides = {}) {
  const base = await mkdtemp(join(tmpdir(), "owner-domain-"));
  t.after(() => rm(base, { force: true, recursive: true }));
  const ns = join(base, "namespace"),
    actual = join(base, "state");
  await mkdir(ns);
  await mkdir(actual);
  const platform = Object.freeze({}),
    migration = Object.freeze({});
  let valid = true;
  const resolver = createOwnerDomainResolver({
    verifyPlatformEvidence: (p, context) =>
      p === platform &&
      valid &&
      context.backend === "tcp-ipv4-v1" &&
      context.address === "127.0.0.1" &&
      context.runtime.node === process.versions.node,
    verifyMigrationEvidence: (p) => p === migration && valid,
    ...overrides,
  });
  const domain = await resolver.resolveOwnerDomain({
    namespaceOwnerRoot: ns,
    stateDirectory: actual,
  });
  return {
    base,
    ns,
    actual,
    resolver,
    domain,
    platform,
    migration,
    invalidate() {
      valid = false;
    },
    restore() {
      valid = true;
    },
    qualify(domainArg = domain) {
      return resolver.qualifyOwnerDomain({
        domain: domainArg,
        platformEvidence: platform,
        migrationEvidence: migration,
      });
    },
  };
}
test("canonical roots map to frozen numeric IPv4 v1 ports with namespace first", async (t) => {
  const f = await fixture(t),
    d = f.domain;
  assert.equal(d.namespaceRoot, await realpath(f.ns));
  assert.equal(d.actualRoot, await realpath(f.actual));
  assert.equal(d.address, "127.0.0.1");
  assert.equal(d.backend, "tcp-ipv4-v1");
  assert.deepEqual(d.ports, [
    ...new Set([port(d.namespaceRoot), port(d.actualRoot)]),
  ]);
  assert.ok(
    d.ports.every((p) => Number.isInteger(p) && p >= 49152 && p <= 65535),
  );
  assert.equal(Object.isFrozen(d), true);
  assert.equal(Object.isFrozen(d.ports), true);
  assert.throws(() => d.ports.push(12345), TypeError);
});
test("relative and real symlink aliases resolve identically without replacing namespace", async (t) => {
  const f = await fixture(t),
    link = join(f.base, "alias");
  try {
    await symlink(f.actual, link, "dir");
  } catch (e) {
    if (["EPERM", "ENOTSUP"].includes(e.code))
      return t.skip("directory symlinks unavailable");
    throw e;
  }
  const d = await f.resolver.resolveOwnerDomain({
    namespaceOwnerRoot: relative(process.cwd(), f.ns),
    stateDirectory: relative(process.cwd(), link),
  });
  assert.deepEqual(d, f.domain);
});
test("distinct actual roots in one namespace always share its first reservation", async (t) => {
  const f = await fixture(t),
    other = join(f.base, "other");
  await mkdir(other);
  const d = await f.resolver.resolveOwnerDomain({
    namespaceOwnerRoot: f.ns,
    stateDirectory: other,
  });
  assert.equal(d.namespaceRoot, f.domain.namespaceRoot);
  assert.equal(d.ports[0], f.domain.ports[0]);
  assert.notEqual(d.actualRoot, f.domain.actualRoot);
});
test("case aliases use filesystem realpath rather than unconditional lowercase", async (t) => {
  const f = await fixture(t),
    upper = join(f.base, "MixedCase"),
    lower = join(f.base, "mixedcase");
  await mkdir(upper);
  let aliases = true;
  try {
    await stat(lower);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    aliases = false;
    await mkdir(lower);
  }
  const resolve = (p) =>
    f.resolver.resolveOwnerDomain({
      namespaceOwnerRoot: f.ns,
      stateDirectory: p,
    });
  const a = await resolve(upper),
    b = await resolve(lower);
  if (aliases) assert.equal(a.actualRoot, b.actualRoot);
  else assert.notEqual(a.actualRoot, b.actualRoot);
  t.diagnostic(
    aliases
      ? "case-insensitive alias exercised"
      : "case-sensitive distinct directories exercised; insensitive alias unsupported here",
  );
});
test("bounded directory creation yields canonical directories", async (t) => {
  const f = await fixture(t),
    missing = join(f.base, "new", "nested");
  const d = await f.resolver.resolveOwnerDomain({
    namespaceOwnerRoot: f.ns,
    stateDirectory: missing,
  });
  assert.equal(d.actualRoot, await realpath(missing));
  assert.equal((await stat(missing)).isDirectory(), true);
});
test("real v1 collision deduplicates only one domain's required ports, never identity", async (t) => {
  const f = await fixture(t),
    canonicalBase = await realpath(f.base),
    seen = new Map();
  let pair;
  for (let i = 0; i <= 16384; i++) {
    const root = join(canonicalBase, `collision-${i}`),
      p = port(root);
    if (seen.has(p)) {
      pair = [seen.get(p), root];
      break;
    }
    seen.set(p, root);
  }
  assert.ok(pair);
  await mkdir(pair[0]);
  await mkdir(pair[1]);
  const d = await f.resolver.resolveOwnerDomain({
    namespaceOwnerRoot: pair[0],
    stateDirectory: pair[1],
  });
  assert.notEqual(d.namespaceRoot, d.actualRoot);
  assert.deepEqual(d.ports, [port(pair[0])]);
  const q = f.qualify(d),
    samePortOtherIdentity = await f.resolver.resolveOwnerDomain({
      namespaceOwnerRoot: pair[0],
      stateDirectory: pair[0],
    });
  assert.throws(
    () =>
      assertOwnerDomainQualification({
        domain: samePortOtherIdentity,
        qualification: q,
      }),
    unavailable,
  );
});
test("opaque qualification requires both exact trusted proofs and same domain/resolver/module", async (t) => {
  const f = await fixture(t),
    q = f.qualify();
  assert.equal(Object.isFrozen(q), true);
  assert.equal(
    assertOwnerDomainQualification({ domain: f.domain, qualification: q }),
    undefined,
  );
  for (const qualification of [
    {},
    JSON.parse(JSON.stringify(q)),
    Object.freeze({ qualified: true }),
  ])
    assert.throws(
      () => assertOwnerDomainQualification({ domain: f.domain, qualification }),
      unavailable,
    );
  assert.throws(() => f.qualify({ ...f.domain }), unavailable);
  const foreign = createOwnerDomainResolver({
    verifyPlatformEvidence: () => true,
    verifyMigrationEvidence: () => true,
  });
  assert.throws(
    () =>
      foreign.qualifyOwnerDomain({
        domain: f.domain,
        platformEvidence: f.platform,
        migrationEvidence: f.migration,
      }),
    unavailable,
  );
  const reloaded = await import(
    `../src/plugin-owner-domain.mjs?foreign-domain-test`
  );
  assert.throws(
    () =>
      reloaded.assertOwnerDomainQualification({
        domain: f.domain,
        qualification: q,
      }),
    unavailable,
  );
  for (const backend of ["sqlite", "tcp-ipv4-v2", "unknown"])
    assert.throws(
      () =>
        f.resolver.qualifyOwnerDomain({
          domain: f.domain,
          platformEvidence: f.platform,
          migrationEvidence: f.migration,
          backend,
        }),
      unavailable,
    );
  f.invalidate();
  assert.throws(
    () =>
      assertOwnerDomainQualification({ domain: f.domain, qualification: q }),
    unavailable,
  );
  f.restore();
  assert.throws(
    () =>
      assertOwnerDomainQualification({ domain: f.domain, qualification: q }),
    unavailable,
  );
  assert.equal(
    assertOwnerDomainQualification({
      domain: f.domain,
      qualification: f.qualify(),
    }),
    undefined,
  );
});
test("missing and forged platform/migration proof never qualifies or touches legacy marker", async (t) => {
  const f = await fixture(t),
    marker = join(f.actual, "worker.lock");
  await writeFile(marker, "fixture-marker");
  for (const [platformEvidence, migrationEvidence] of [
    [null, null],
    [{ ok: true }, f.migration],
    [f.platform, { quiescent: true }],
    [f.platform, undefined],
  ])
    assert.throws(
      () =>
        f.resolver.qualifyOwnerDomain({
          domain: f.domain,
          platformEvidence,
          migrationEvidence,
        }),
      unavailable,
    );
  assert.equal(await readFile(marker, "utf8"), "fixture-marker");
});
for (const kind of [
  "throw",
  "promise-reject",
  "promise-resolve",
  "thenable-reject",
  "then-getter-throw",
  "native-then-getter-throw",
  "unknown",
])
  test(`verifier ${kind} refuses synchronously and consumes asynchronous rejection`, async (t) => {
    const result = () => {
      if (kind === "throw") throw Error("PRIVATE");
      if (kind === "promise-reject") return Promise.reject(Error("PRIVATE"));
      if (kind === "promise-resolve") return Promise.resolve(true);
      if (kind === "thenable-reject")
        return {
          then(_r, reject) {
            reject(Error("PRIVATE"));
          },
        };
      if (kind === "then-getter-throw")
        return Object.defineProperty({}, "then", {
          get() {
            throw Error("PRIVATE");
          },
        });
      if (kind === "native-then-getter-throw")
        return Object.defineProperty(Promise.reject(Error("PRIVATE")), "then", {
          get() {
            throw Error("PRIVATE");
          },
        });
      return { ok: true };
    };
    for (const key of ["verifyPlatformEvidence", "verifyMigrationEvidence"]) {
      const f = await fixture(t, { [key]: result });
      assert.throws(
        () => f.qualify(),
        (e) => e.code === unavailable.code && !e.message.includes("PRIVATE"),
      );
    }
    await new Promise((r) => setImmediate(r)); // node:test also fails on unhandled rejections.
  });
test("unsupported network/backend/runtime evidence is not inferred from local paths", async (t) => {
  const f = await fixture(t, {
    verifyPlatformEvidence: (_p, c) =>
      c.backend === "unknown" ||
      c.runtime.node === "unsupported-fixture-runtime",
  });
  assert.throws(() => f.qualify(), unavailable);
});
test("unknown verifier ports stay unavailable; input cannot supply a verifier", async (t) => {
  const f = await fixture(t),
    r = createOwnerDomainResolver({});
  const domain = await r.resolveOwnerDomain({
    namespaceOwnerRoot: f.ns,
    stateDirectory: f.actual,
  });
  assert.throws(
    () =>
      r.qualifyOwnerDomain({
        domain,
        platformEvidence: {},
        migrationEvidence: {},
      }),
    unavailable,
  );
  assert.throws(
    () =>
      f.resolver.qualifyOwnerDomain({
        domain: f.domain,
        platformEvidence: f.platform,
        migrationEvidence: f.migration,
        verifyPlatformEvidence: () => true,
      }),
    unavailable,
  );
});
test("malformed roots, files and unresolved symlinks fail with sanitized canonicalization code", async (t) => {
  const f = await fixture(t),
    file = join(f.base, "not-directory"),
    broken = join(f.base, "broken");
  await writeFile(file, "fixture");
  await symlink(join(f.base, "absent"), broken);
  for (const root of [
    null,
    1,
    "",
    "x\0PRIVATE",
    "x".repeat(4097),
    file,
    join(file, "child"),
    broken,
  ])
    await assert.rejects(
      f.resolver.resolveOwnerDomain({
        namespaceOwnerRoot: f.ns,
        stateDirectory: root,
      }),
      (e) =>
        e.code === canonicalization.code &&
        !e.message.includes("PRIVATE") &&
        !e.message.includes(f.base),
    );
  await assert.rejects(
    f.resolver.resolveOwnerDomain({
      namespaceOwnerRoot: f.ns,
      stateDirectory: f.actual,
      backend: "alternate",
    }),
    canonicalization,
  );
});
test("directory replacement and symlink retarget invalidate prior qualifications", async (t) => {
  const f = await fixture(t),
    q = f.qualify();
  await rename(f.actual, `${f.actual}-old`);
  await mkdir(f.actual);
  assert.throws(
    () =>
      assertOwnerDomainQualification({ domain: f.domain, qualification: q }),
    canonicalization,
  );
  const alias = join(f.base, "alias");
  await symlink(f.ns, alias, "dir");
  const d = await f.resolver.resolveOwnerDomain({
      namespaceOwnerRoot: f.ns,
      stateDirectory: alias,
    }),
    aliasQ = f.qualify(d);
  await rm(alias);
  await symlink(f.actual, alias, "dir");
  assert.throws(
    () => assertOwnerDomainQualification({ domain: d, qualification: aliasQ }),
    canonicalization,
  );
});
