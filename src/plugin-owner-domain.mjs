// Trusted construction only. Production assembly must supply an installation-
// owned namespace root and actual loader/migration evidence, never route/env
// selected namespace or Boolean attestations. No listener or Store is opened here.
import { mkdir, realpath, stat } from "node:fs/promises";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import process from "node:process";

const backend = "tcp-ipv4-v1";
const address = "127.0.0.1";
const domains = new WeakMap();
const qualifications = new WeakMap();
const failure = (code) =>
  Object.assign(new Error("Plugin owner unavailable"), { code });
const unavailable = () => failure("owner_capability_unavailable");
const canonicalization = () => failure("owner_canonicalization_failed");
const exact = (value, allowed, required = allowed) =>
  value !== null &&
  typeof value === "object" &&
  Object.getPrototypeOf(value) === Object.prototype &&
  Reflect.ownKeys(value).every(
    (key) =>
      typeof key === "string" &&
      allowed.includes(key) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"),
  ) &&
  required.every((key) => Object.hasOwn(value, key));
const runtimeSnapshot = () =>
  Object.freeze({
    node: process.versions.node,
    v8: process.versions.v8,
    electron: process.versions.electron ?? null,
    platform: process.platform,
    arch: process.arch,
  });
const currentRuntime = (runtime) => {
  const now = runtimeSnapshot();
  return Object.keys(runtime).every((key) => runtime[key] === now[key]);
};
function consume(value) {
  if (value === null || !["object", "function"].includes(typeof value)) return;
  // Attach native rejection handling before looking at a possibly throwing then
  // getter. Returned Promises never turn a synchronous verifier into permission.
  try {
    void Promise.prototype.then.call(
      value,
      () => {},
      () => {},
    );
    return;
  } catch {}
  try {
    const then = value.then;
    if (typeof then === "function")
      void new Promise((resolve, reject) =>
        Reflect.apply(then, value, [resolve, reject]),
      ).catch(() => {});
  } catch {}
}
function verified(verify, evidence, context) {
  if (typeof verify !== "function") return false;
  try {
    const result = verify(evidence, context);
    if (result === true) return true;
    consume(result);
  } catch (error) {
    consume(error);
  }
  return false;
}
function inputPath(value) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    !value.isWellFormed() ||
    value.includes("\0") ||
    Buffer.byteLength(value, "utf8") > 4096 ||
    value.split(/[\\/]/).length > 128
  )
    throw canonicalization();
  return resolve(value);
}
const sameDirectory = (a, b) =>
  a.isDirectory() && b.isDirectory() && a.dev === b.dev && a.ino === b.ino;
async function directory(value) {
  const source = inputPath(value);
  await mkdir(source, { recursive: true, mode: 0o700 });
  const root = await realpath(source),
    identity = await stat(root, { bigint: true });
  if (!identity.isDirectory()) throw canonicalization();
  return { source, root, identity };
}
function assertDirectories(record) {
  try {
    for (const entry of record.directories) {
      if (
        realpathSync.native(entry.source) !== entry.root ||
        realpathSync.native(entry.root) !== entry.root ||
        !sameDirectory(entry.identity, statSync(entry.root, { bigint: true }))
      )
        throw canonicalization();
    }
  } catch {
    throw canonicalization();
  }
}
const port = (root) =>
  49152 +
  (createHash("sha256")
    .update(`cingcing-owner-v1\0${root}`, "utf8")
    .digest()
    .readUInt32BE(0) %
    16384);
function assertQualification(domain, qualification) {
  const record = domains.get(domain),
    proof = qualifications.get(qualification);
  if (
    !record ||
    !proof ||
    proof.domain !== domain ||
    proof.record !== record ||
    !currentRuntime(proof.context.runtime)
  )
    throw unavailable();
  assertDirectories(record);
  if (
    !verified(
      proof.verifyPlatformEvidence,
      proof.platformEvidence,
      proof.context,
    ) ||
    !verified(
      proof.verifyMigrationEvidence,
      proof.migrationEvidence,
      proof.context,
    )
  )
    throw unavailable();
  // Recheck after synchronous verifier hooks too; they cannot retarget a root
  // during qualification and still publish an apparently current capability.
  assertDirectories(record);
  if (!currentRuntime(proof.context.runtime)) throw unavailable();
}
// Internal cross-module port for Task2. Import this exact module instance; plain
// JSON, clones, equal roots or a caller-supplied verifier are never provenance.
export function assertOwnerDomainQualification(input) {
  if (!exact(input, ["domain", "qualification"])) throw unavailable();
  try {
    assertQualification(input.domain, input.qualification);
  } catch (error) {
    // Once a qualified identity is observed stale it cannot revive from a later
    // verifier true result. Fresh qualification is a new explicit operation.
    qualifications.delete(input.qualification);
    throw error;
  }
}
export function createOwnerDomainResolver(options) {
  if (
    !exact(options, ["verifyPlatformEvidence", "verifyMigrationEvidence"], [])
  )
    throw unavailable();
  const { verifyPlatformEvidence, verifyMigrationEvidence } = options;
  if (
    [verifyPlatformEvidence, verifyMigrationEvidence].some(
      (fn) => fn !== undefined && typeof fn !== "function",
    )
  )
    throw unavailable();
  const resolver = Object.freeze({});
  const runtime = runtimeSnapshot();
  return Object.freeze({
    async resolveOwnerDomain(input) {
      try {
        if (!exact(input, ["namespaceOwnerRoot", "stateDirectory"]))
          throw canonicalization();
        const namespace = await directory(input.namespaceOwnerRoot);
        const actual = await directory(input.stateDirectory);
        const record = { resolver, directories: [namespace, actual] };
        assertDirectories(record);
        const domain = Object.freeze({
          namespaceRoot: namespace.root,
          actualRoot: actual.root,
          address,
          backend,
          // Dedup only this owner's required set. Another domain/occupant using
          // an equal port must still contend in Task2; there is no fallback.
          ports: Object.freeze([
            ...new Set([port(namespace.root), port(actual.root)]),
          ]),
        });
        domains.set(domain, record);
        return domain;
      } catch {
        throw canonicalization();
      }
    },
    qualifyOwnerDomain(input) {
      if (
        !exact(
          input,
          ["domain", "platformEvidence", "migrationEvidence"],
          ["domain"],
        )
      )
        throw unavailable();
      const record = domains.get(input.domain);
      if (!record || record.resolver !== resolver || !currentRuntime(runtime))
        throw unavailable();
      assertDirectories(record);
      const context = Object.freeze({
        domain: input.domain,
        backend,
        address,
        runtime,
      });
      if (
        !verified(verifyPlatformEvidence, input.platformEvidence, context) ||
        !verified(verifyMigrationEvidence, input.migrationEvidence, context)
      )
        throw unavailable();
      assertDirectories(record);
      if (!currentRuntime(runtime)) throw unavailable();
      const qualification = Object.freeze(Object.create(null));
      qualifications.set(qualification, {
        record,
        domain: input.domain,
        context,
        verifyPlatformEvidence,
        verifyMigrationEvidence,
        platformEvidence: input.platformEvidence,
        migrationEvidence: input.migrationEvidence,
      });
      return qualification;
    },
  });
}
