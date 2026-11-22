import fs from "node:fs/promises";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { createOwnerDomainResolver } from "../../src/plugin-owner-domain.mjs";
import {
  acquirePluginOwner,
  retainOwnerForCompletion,
  assertOwnerCompletionRetained,
} from "../../src/plugin-owner.mjs";
import { createCredentialBootstrapIssuer } from "../../src/credential-bootstrap.mjs";
import { createCredentialJournal } from "../../src/credential-journal.mjs";
const code = async (fn) => {
  try {
    await fn();
    return "SUCCEEDED";
  } catch (e) {
    return e.code;
  }
};
const hooks = () => ({
  stopAdmission() {},
  async drainOwnedWork() {},
  async stopWsAndConfirm() {},
  async persistFinalFacts() {},
  async sealAndDrain() {},
  assertReleaseReady() {},
});
const key = "app:fake-private-key";
async function run({ base, scenario }) {
  const p = {},
    m = {},
    fresh = {};
  let onCheck = () => {};
  const resolver = createOwnerDomainResolver({
    verifyPlatformEvidence: (e) => {
      onCheck();
      return e === p;
    },
    verifyMigrationEvidence: (e) => e === m,
  });
  const domain = await resolver.resolveOwnerDomain({
    namespaceOwnerRoot: join(base, "namespace"),
    stateDirectory: join(base, "state"),
  });
  const qualification = resolver.qualifyOwnerDomain({
    domain,
    platformEvidence: p,
    migrationEvidence: m,
  });
  let j, admission;
  const shutdown = hooks();
  shutdown.stopAdmission = () => {
    try {
      j?.assertUsable();
      admission = "ALLOWED";
    } catch (e) {
      admission = e.code;
    }
  };
  shutdown.drainOwnedWork = async () => j.drain();
  const owner = await acquirePluginOwner({ domain, qualification, shutdown });
  const issuer = createCredentialBootstrapIssuer({
    verifyFreshNamespaceEvidence: (e, c) =>
      e === fresh &&
      c.owner === owner &&
      c.namespaceRoot === domain.namespaceRoot,
  });
  const args = {
    owner,
    domain,
    bootstrapIssuer: issuer,
    bootstrapProof: issuer.issue({ owner, domain, evidence: fresh }),
  };
  j = createCredentialJournal(args);
  const path = join(domain.namespaceRoot, "credential-intents.json");
  if (scenario.kind === "init-fault" || scenario.kind === "init-race") {
    const open = fs.open;
    fs.open = async (...a) => {
      if (String(a[0]).endsWith(".tmp")) {
        if (scenario.kind === "init-fault")
          throw Object.assign(Error("FAKE-PRIVATE"), { code: "EIO" });
        await fs.writeFile(path, JSON.stringify({ version: 99, keys: {} }), {
          mode: 0o600,
        });
      }
      return open(...a);
    };
    const result = await code(() => j.read());
    const proofReuse = await code(() =>
      issuer.consume(args.bootstrapProof, { owner, domain }),
    );
    return {
      ok: true,
      result,
      proofReuse,
      admission,
      blocked: await code(() => createCredentialJournal(args).read()),
      visible: await fs.readFile(path, "utf8").catch(() => null),
    };
  }
  await j.read();
  if (scenario.kind === "qualification-seal") {
    const original = fs.open;
    let closed = false,
      checks = 0,
      published = false;
    fs.open = async (...args) => {
      const h = await original(...args);
      if (args[0] === domain.namespaceRoot) {
        const close = h.close.bind(h);
        h.close = async () => {
          await close();
          closed = true;
        };
      }
      return h;
    };
    onCheck = () => {
      if (closed && ++checks === 2) j.seal();
    };
    const result = await code(async () => {
      await j.begin(key);
      published = true;
    });
    onCheck = () => {};
    return {
      ok: true,
      result,
      published,
      after: await code(() => j.assertUsable()),
      ownerClose: await code(() => owner.close()),
      checks,
    };
  }
  if (
    scenario.kind === "read-close-fault" ||
    scenario.kind === "read-close-success-seal"
  ) {
    const original = fs.open;
    let held,
      closeCalls = 0,
      opens = 0;
    fs.open = async (...args) => {
      const h = await original(...args);
      if (args[0] === path) {
        held = h;
        opens++;
        const close = h.close.bind(h);
        h.close = async () => {
          closeCalls++;
          if (scenario.kind === "read-close-fault")
            throw Object.assign(Error("FAKE-PRIVATE failed read close"), {
              code: "EIO",
            });
          await close();
          onCheck = () => j.seal();
        };
      }
      return h;
    };
    let result,
      stage = null,
      isPrivate = false;
    try {
      await j.read();
      result = "SUCCEEDED";
    } catch (e) {
      result = e.code;
      stage = e.stage ?? null;
      isPrivate = String(e.stack).includes("FAKE-PRIVATE");
    }
    const fdStatus = async () => {
      try {
        await held.stat();
        return "open";
      } catch (error) {
        return error.code ?? "unknown";
      }
    };
    const openBefore = (await fdStatus()) === "open";
    onCheck = () => {};
    const refusals = [];
    if (scenario.kind === "read-close-fault")
      for (const fn of [
        () => j.assertUsable(),
        () => j.read(),
        () => j.begin(key),
        () => j.begin("other"),
        () => j.ack({}),
        () => j.completeAck({}, {}),
        () => createCredentialJournal(args).read(),
        () => j.drain(),
      ])
        refusals.push(await code(fn));
    const drain = await code(() => j.drain()),
      ownerClose = await code(() => owner.close());
    const statAfter = await fdStatus();
    return {
      ok: true,
      result,
      stage,
      private: isPrivate,
      openBefore,
      openAfter: statAfter === "open",
      statAfter,
      closeCalls,
      opens,
      refusals,
      drain,
      ownerClose,
      admission,
    };
  }
  if (scenario.kind === "prepare-fault") {
    crypto.randomUUID = () => {
      throw Error("FAKE-PRIVATE preparation failure");
    };
    syncBuiltinESMExports();
    try {
      await j.begin(key);
      return { ok: false };
    } catch (e) {
      return {
        ok: true,
        result: e.code ?? null,
        private: String(e.stack).includes("FAKE-PRIVATE"),
        usable: await code(() => j.assertUsable()),
      };
    }
  }
  const open = fs.open,
    rename = fs.rename;
  let enabled = false,
    renames = 0,
    dirSyncs = 0;
  function failure() {
    const error = Object.assign(
      Error("FAKE-PRIVATE body/path must never escape"),
      {
        code: scenario.stage === "unsupported_sync" ? "ENOTSUP" : "EIO",
      },
    );
    if (scenario.errorGetter)
      Object.defineProperty(error, "code", {
        get() {
          throw Error("FAKE-PRIVATE getter must not escape");
        },
      });
    return error;
  }
  fs.open = async function (path, flags, ...rest) {
    const temp = String(path).endsWith(".tmp"),
      directory = path === domain.namespaceRoot;
    if (
      enabled &&
      ((temp && scenario.stage === "temp_open") ||
        (directory && scenario.stage === "directory_open"))
    )
      throw failure();
    const f = await open.call(fs, path, flags, ...rest);
    for (const method of ["writeFile", "sync", "close"]) {
      const original = f[method].bind(f);
      f[method] = async (...a) => {
        const selected = temp
          ? { writeFile: "temp_write", sync: "temp_sync", close: "temp_close" }[
              method
            ]
          : directory
            ? { sync: "directory_sync", close: "directory_close" }[method]
            : null;
        if (
          enabled &&
          ((selected && selected === scenario.stage) ||
            (directory &&
              method === "sync" &&
              scenario.stage === "unsupported_sync"))
        ) {
          if (method === "close") await original(...a);
          throw failure();
        }
        if (directory && method === "sync") dirSyncs++;
        return original(...a);
      };
    }
    return f;
  };
  fs.rename = async (...a) => {
    if (enabled && scenario.stage === "rename") throw failure();
    const r = await rename.apply(fs, a);
    renames++;
    return r;
  };
  if (scenario.kind === "late-completion") {
    const proof = {},
      completion = new Promise(() => {});
    let valid = true,
      pin,
      intent,
      directoryClosed = false;
    j = createCredentialJournal({
      ...args,
      completionVerifier: (p, c) => {
        if (
          p !== proof ||
          c.owner !== owner ||
          c.domain !== domain ||
          c.intent !== intent ||
          !valid
        )
          throw Error("invalid fake completion");
        assertOwnerCompletionRetained(pin);
        assertOwnerCompletionRetained(pin);
        if (directoryClosed && scenario.stage === "post-commit")
          queueMicrotask(() => {
            valid = false;
          });
      },
    });
    intent = await j.begin(key);
    pin = retainOwnerForCompletion(owner, completion);
    owner.beginDrain();
    const originalOpen = fs.open,
      originalStat = fs.lstat,
      originalRename = fs.rename;
    let armed = false;
    fs.open = async (...a) => {
      const f = await originalOpen(...a);
      if (String(a[0]).endsWith(".tmp")) armed = true;
      if (a[0] === domain.namespaceRoot) {
        const close = f.close.bind(f);
        f.close = async (...args) => {
          const r = await close(...args);
          directoryClosed = true;
          return r;
        };
      }
      return f;
    };
    fs.lstat = async (...a) => {
      const r = await originalStat(...a);
      if (armed && a[0] === path && scenario.stage === "pre-rename")
        queueMicrotask(() =>
          queueMicrotask(() => {
            valid = false;
          }),
        );
      return r;
    };
    fs.rename = async (...a) => {
      const r = await originalRename(...a);
      if (scenario.stage === "post-rename") valid = false;
      return r;
    };
    const result = await code(() => j.completeAck(intent, proof));
    return {
      ok: true,
      result,
      blocked: await code(() => j.assertUsable()),
      visible: JSON.parse(await fs.readFile(path, "utf8")).keys[key].phase,
    };
  }
  if (scenario.kind === "read-replaced" || scenario.kind === "read-grew") {
    const originalOpen = fs.open;
    let changed = false,
      bytesRead = 0;
    fs.open = async (...a) => {
      const f = await originalOpen(...a);
      if (a[0] === path) {
        const read = f.read.bind(f);
        f.read = async (...a) => {
          const result = await read(...a);
          bytesRead += result.bytesRead;
          if (!changed) {
            changed = true;
            if (scenario.kind === "read-replaced") {
              const replacement = join(domain.namespaceRoot, "replacement");
              await fs.writeFile(
                replacement,
                JSON.stringify({ version: 1, keys: {} }),
                { mode: 0o600 },
              );
              await rename(replacement, path);
            } else await fs.appendFile(path, Buffer.alloc(1048577, 32));
          }
          return result;
        };
      }
      return f;
    };
    return { ok: true, result: await code(() => j.read()), bytesRead };
  }
  let intent,
    first,
    fakeHostFulfilled = 0;
  if (scenario.kind === "fault") {
    if (scenario.operation === "ack") {
      intent = await j.begin(key);
      await Promise.resolve();
      fakeHostFulfilled++;
    }
    enabled = true;
    try {
      scenario.operation === "ack" ? await j.ack(intent) : await j.begin(key);
    } catch (e) {
      first = { code: e.code, stage: e.stage };
      if (String(e.stack).includes("FAKE-PRIVATE")) throw Error("privacy leak");
    }
    const refusals = [];
    let newBoundaryCalls = 0;
    for (const fn of [
      () => j.read(),
      () => j.begin(key),
      () => j.begin("other"),
      () => j.ack(intent),
      () => j.drain(),
      () => owner.close(),
      () => createCredentialJournal(args).read(),
      () => {
        j.assertUsable();
        newBoundaryCalls++;
      },
      async () => {
        await j.read();
        newBoundaryCalls++;
      },
      () => j.completeAck(intent, {}),
    ])
      refusals.push(await code(fn));
    const repair = await code(() => j.unreconciled(intent));
    let visible = null;
    try {
      visible =
        JSON.parse(await fs.readFile(path, "utf8")).keys[key]?.phase ?? null;
    } catch {}
    return {
      ok: true,
      first,
      refusals,
      newBoundaryCalls,
      repair,
      visible,
      fakeHostFulfilled,
      renames,
      dirSyncs,
      admission,
    };
  }
  const old = await j.begin(key);
  await j.ack(old);
  if (scenario.kind === "before-intent") return { ok: true, replayed: 0 };
  intent = await j.begin(key);
  if (scenario.kind === "after-intent")
    return { ok: true, replayed: 0, fakeHostStarted: 0, fakeHostFulfilled: 0 };
  if (scenario.kind === "unknown-host") {
    void new Promise(() => {}); // Explicit fake host invocation, completion unknown.
    return { ok: true, replayed: 0, fakeHostStarted: 1, fakeHostFulfilled: 0 };
  }
  await Promise.resolve(); // Explicit fulfilled fake operation before legitimate ack.
  await j.ack(intent);
  return { ok: true, replayed: 0, fakeHostStarted: 1, fakeHostFulfilled: 1 };
}
process.on("message", async (message) => {
  if (message.exit) {
    process.exit(0);
    return;
  }
  try {
    process.send(await run(message));
  } catch (e) {
    process.send({
      ok: false,
      code: e.code ?? "fixture_failed",
      message: e.message,
    });
    process.exitCode = 1;
  }
});
