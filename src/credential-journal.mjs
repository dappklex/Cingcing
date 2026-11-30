// Trusted namespace metadata only. No host API, values/hashes, settlement/reset,
// production evidence source or public I/O capability is supplied here.
import fs from "node:fs/promises";
import { constants, realpathSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { types } from "node:util";
import { assertPluginOwnerDomainActive } from "./plugin-owner.mjs";
import { consumeCredentialBootstrapProof } from "./credential-bootstrap.mjs";

const isProxy = types.isProxy;
const namespaces = new Map(),
  contexts = new WeakMap(),
  intents = new WeakMap(),
  journals = new WeakMap();
const limit = 1048576;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const errors = new WeakSet();
function fail(code, stage) {
  const error = Object.freeze(
    Object.assign(new Error("Credential journal unavailable"), {
      code,
      ...(stage ? { stage } : {}),
    }),
  );
  errors.add(error);
  return error;
}
function nativeCode(error) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, "code");
    return descriptor &&
      Object.hasOwn(descriptor, "value") &&
      typeof descriptor.value === "string"
      ? descriptor.value
      : null;
  } catch {
    return null;
  }
}
function exact(value, allowed, required = allowed) {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).every(
      (k) =>
        typeof k === "string" &&
        allowed.includes(k) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(value, k), "value"),
    ) &&
    required.every((k) => Object.hasOwn(value, k))
  );
}
function consume(value, depth = 0) {
  if (value === null || !["object", "function"].includes(typeof value)) return;
  try {
    void Promise.prototype.then.call(
      value,
      () => {},
      () => {},
    );
    return;
  } catch {}
  if (depth >= 2) return;
  try {
    const then = value.then;
    if (typeof then === "function") {
      const rejected = (error) => consume(error, depth + 1);
      try {
        consume(Reflect.apply(then, value, [() => {}, rejected]), depth + 1);
      } catch (error) {
        rejected(error);
      }
    }
  } catch (error) {
    consume(error, depth + 1);
  }
}
function rejection(error) {
  const p = Promise.reject(error);
  void p.catch(() => {});
  return p;
}
function validKey(key) {
  return (
    typeof key === "string" &&
    key.length > 0 &&
    key.isWellFormed() &&
    Buffer.byteLength(key, "utf8") <= 512
  );
}
function snapshot(value) {
  if (
    !exact(value, ["version", "keys"]) ||
    value.version !== 1 ||
    !value.keys ||
    typeof value.keys !== "object" ||
    Array.isArray(value.keys) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value.keys))
  )
    throw fail("journal_invalid");
  const keys = Object.create(null),
    ids = new Set();
  for (const key of Reflect.ownKeys(value.keys)) {
    const descriptor = Object.getOwnPropertyDescriptor(value.keys, key),
      r = descriptor?.value;
    if (
      !validKey(key) ||
      !descriptor ||
      !Object.hasOwn(descriptor, "value") ||
      !exact(r, ["epoch", "writeId", "phase"]) ||
      !Number.isSafeInteger(r.epoch) ||
      r.epoch < 0 ||
      Object.is(r.epoch, -0) ||
      !["writing", "acknowledged", "unreconciled"].includes(r.phase) ||
      (r.epoch === 0
        ? !(r.writeId === null && r.phase === "acknowledged")
        : typeof r.writeId !== "string" || !uuid.test(r.writeId)) ||
      (r.writeId !== null && ids.has(r.writeId))
    )
      throw fail("journal_invalid");
    if (r.writeId !== null) ids.add(r.writeId);
    keys[key] = Object.freeze({
      epoch: r.epoch,
      writeId: r.writeId,
      phase: r.phase,
    });
  }
  return Object.freeze({ version: 1, keys: Object.freeze(keys) });
}
function encode(value) {
  const data = Buffer.from(JSON.stringify(value));
  if (data.length > limit) throw fail("journal_capacity");
  return data;
}
function identity(s) {
  return `${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.mtimeNs}:${s.ctimeNs}`;
}
function file(s) {
  return s.isFile() && s.nlink === 1n && (s.mode & 0o077n) === 0n;
}
function roots(domain) {
  return [domain.namespaceRoot, domain.actualRoot].map((path) => ({
    path,
    stat: statSync(path, { bigint: true }),
  }));
}
function canonical(context) {
  try {
    for (const r of context.roots) {
      const s = statSync(r.path, { bigint: true });
      if (
        realpathSync.native(r.path) !== r.path ||
        !s.isDirectory() ||
        s.dev !== r.stat.dev ||
        s.ino !== r.stat.ino
      )
        throw 0;
    }
  } catch {
    throw fail("journal_unavailable");
  }
}
function latched(context, stage) {
  context.state.fault ??= stage; // Fence before stopAdmission callbacks, errors or repair.
  try {
    context.owner.beginDrain();
  } catch {}
}
function local(context) {
  if (context.state.fault)
    throw fail("journal_durability_unconfirmed", context.state.fault);
  if (context.verifying) {
    context.reentered = true;
    throw fail("journal_completion_unavailable");
  }
  if (context.sealed) throw fail("journal_sealed");
}
function active(context) {
  local(context);
  try {
    assertPluginOwnerDomainActive({
      owner: context.owner,
      domain: context.domain,
    });
    canonical(context);
  } catch {
    local(context); // Callback-induced faults/seals take priority over owner refusal.
    throw fail("journal_unavailable");
  }
  local(context); // Qualification verifiers can synchronously seal or fault us.
}
function trusted(context, fn) {
  if (context.verifying) {
    context.reentered = true;
    throw fail("journal_completion_unavailable");
  }
  context.verifying = true;
  context.reentered = false;
  try {
    const result = fn();
    if (result !== undefined) {
      consume(result);
      throw fail("journal_completion_unavailable");
    }
  } catch (e) {
    consume(e);
    throw fail("journal_completion_unavailable");
  } finally {
    context.verifying = false;
  }
  if (context.reentered) throw fail("journal_completion_unavailable");
}
async function readFile(context, check) {
  check();
  let before;
  try {
    before = await fs.lstat(context.path, { bigint: true });
  } catch (e) {
    check();
    if (nativeCode(e) === "ENOENT") return null;
    throw fail("journal_unavailable");
  }
  check();
  context.state.observed = true;
  if (!file(before) || before.size > BigInt(limit))
    throw fail("journal_invalid");
  let handle;
  try {
    handle = await fs.open(
      context.path,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    check();
    const initial = await handle.stat({ bigint: true });
    check();
    if (!file(initial) || identity(initial) !== identity(before))
      throw fail("journal_invalid");
    const buffer = Buffer.alloc(limit + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        used,
        buffer.length - used,
        used,
      );
      check();
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > limit) throw fail("journal_invalid");
    const after = await handle.stat({ bigint: true });
    check();
    const named = await fs.lstat(context.path, { bigint: true });
    check();
    if (
      identity(initial) !== identity(after) ||
      identity(after) !== identity(named) ||
      BigInt(used) !== initial.size
    )
      throw fail("journal_invalid");
    let decoded, parsed;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, used),
      );
      parsed = JSON.parse(decoded);
      // v1 is written only in this canonical JSON form. This also rejects
      // duplicate fields/keys and noncanonical/torn metadata instead of guessing.
      if (JSON.stringify(parsed) !== decoded) throw 0;
    } catch {
      throw fail("journal_invalid");
    }
    return {
      value: snapshot(parsed),
      identity: identity(after),
      bytes: buffer.subarray(0, used),
    };
  } catch (e) {
    if (errors.has(e)) throw e;
    throw fail(
      nativeCode(e) === "ELOOP" ? "journal_invalid" : "journal_unavailable",
    );
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch (e) {
        context.state.handles.add(handle);
        latched(context, "read_close"); // Physical cleanup is unknown, not a read-only refusal.
        consume(e);
        throw fail("journal_durability_unconfirmed", "read_close");
      }
      check(); // A later authority failure does not mean the FD failed to close.
    }
  }
}
async function sameFile(context, expected, check) {
  check();
  let current;
  try {
    current = await fs.lstat(context.path, { bigint: true });
  } catch (e) {
    if (nativeCode(e) !== "ENOENT") throw e;
  }
  check();
  if (
    expected === null
      ? current !== undefined
      : !current || !file(current) || identity(current) !== expected
  )
    throw fail("journal_invalid");
}
async function commit(context, value, expected, check) {
  check();
  const bytes = encode(value),
    temp = join(
      context.domain.namespaceRoot,
      `.credential-intents.${randomUUID()}.tmp`,
    );
  let handle,
    directory,
    created = false,
    renamed = false,
    closeAttempted = false,
    directoryCloseAttempted = false,
    stage = "temp_open";
  try {
    handle = await fs.open(temp, "wx", 0o600);
    created = true;
    check();
    stage = "temp_write";
    await handle.writeFile(bytes);
    check();
    stage = "temp_sync";
    await handle.sync();
    check();
    stage = "temp_close";
    closeAttempted = true;
    await handle.close();
    check();
    stage = "file_identity";
    await sameFile(context, expected, check);
    stage = "rename";
    check(); // sameFile's internal check precedes an additional await boundary.
    await fs.rename(temp, context.path);
    renamed = true;
    check();
    stage = "directory_open";
    directory = await fs.open(
      context.domain.namespaceRoot,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    check();
    stage = "directory_sync";
    await directory.sync();
    check();
    stage = "directory_close";
    directoryCloseAttempted = true;
    await directory.close();
    check();
  } catch (e) {
    latched(context, stage);
    if (handle && !closeAttempted) {
      try {
        await handle.close();
      } catch {
        context.state.handles.add(handle);
      }
    } else if (handle && stage === "temp_close")
      context.state.handles.add(handle);
    if (directory && !directoryCloseAttempted) {
      try {
        await directory.close();
      } catch {
        context.state.handles.add(directory);
      }
    } else if (directory && stage === "directory_close")
      context.state.handles.add(directory);
    if (created && !renamed) {
      try {
        await fs.unlink(temp);
      } catch {}
    }
    const unsupported = [
      "EINVAL",
      "ENOTSUP",
      "EOPNOTSUPP",
      "ENOSYS",
      "EXDEV",
    ].includes(nativeCode(e));
    throw fail(
      unsupported
        ? "journal_durability_unavailable"
        : "journal_durability_unconfirmed",
      stage,
    );
  }
}

function publication(context, check) {
  try {
    check();
  } catch (error) {
    latched(context, "publication");
    consume(error);
    throw fail("journal_durability_unconfirmed", "publication");
  }
}

export function createCredentialJournal(input) {
  let context, completionVerifier, bootstrapIssuer, bootstrapProof;
  try {
    if (
      !exact(
        input,
        [
          "owner",
          "domain",
          "bootstrapIssuer",
          "bootstrapProof",
          "completionVerifier",
        ],
        ["owner", "domain"],
      )
    )
      throw 0;
    const { owner, domain } = input;
    context = contexts.get(owner);
    if (context) {
      if (context.domain !== domain) throw 0;
      local(context);
    }
    assertPluginOwnerDomainActive({ owner, domain });
    if (!context) {
      let state = namespaces.get(domain.namespaceRoot);
      if (!state) {
        state = {
          queue: Promise.resolve(),
          fault: null,
          observed: false,
          handles: new Set(),
        };
        namespaces.set(domain.namespaceRoot, state);
      }
      context = {
        owner,
        domain,
        state,
        path: join(domain.namespaceRoot, "credential-intents.json"),
        roots: roots(domain),
        sealed: false,
        verifying: false,
        reentered: false,
      };
      contexts.set(owner, context);
    }
    local(context);
    canonical(context);
    ({ completionVerifier, bootstrapIssuer, bootstrapProof } = input);
    if (
      completionVerifier !== undefined &&
      typeof completionVerifier !== "function"
    ) {
      consume(completionVerifier);
      throw 0;
    }
    if (
      typeof constants.O_NOFOLLOW !== "number" ||
      typeof constants.O_DIRECTORY !== "number"
    )
      throw fail("journal_durability_unavailable");
  } catch (e) {
    if (
      errors.has(e) &&
      [
        "journal_durability_unconfirmed",
        "journal_sealed",
        "journal_durability_unavailable",
      ].includes(e.code)
    )
      throw e;
    consume(e);
    throw fail("journal_unavailable");
  }
  let journal;
  const ordinary = () => active(context);
  function exactIntent(intent) {
    const r = intents.get(intent);
    if (
      !r ||
      r.journal !== journal ||
      r.owner !== context.owner ||
      r.domain !== context.domain ||
      r.status !== "writing"
    )
      throw fail("journal_intent_unavailable");
    return r;
  }
  function completion(intent, proof) {
    local(context);
    exactIntent(intent);
    canonical(context);
    if (
      typeof completionVerifier !== "function" ||
      proof === null ||
      typeof proof !== "object"
    )
      throw fail("journal_completion_unavailable");
    trusted(context, () =>
      completionVerifier(
        proof,
        Object.freeze({ owner: context.owner, domain: context.domain, intent }),
      ),
    );
    local(context);
    canonical(context);
    exactIntent(intent);
  }
  function queued(check, work) {
    try {
      check();
    } catch (e) {
      return rejection(e);
    }
    const task = context.state.queue
      .then(() => {
        check();
        return work();
      })
      .catch((error) => {
        if (errors.has(error)) throw error;
        consume(error);
        throw fail("journal_unavailable");
      });
    context.state.queue = task.then(
      () => {},
      () => {},
    );
    void task.catch(() => {});
    return task;
  }
  async function read(check) {
    const found = await readFile(context, check);
    check();
    if (found) return found;
    if (context.state.observed) throw fail("journal_unavailable");
    try {
      trusted(context, () =>
        consumeCredentialBootstrapProof({
          issuer: bootstrapIssuer,
          proof: bootstrapProof,
          owner: context.owner,
          domain: context.domain,
        }),
      );
    } catch {
      throw fail("credential_bootstrap_unavailable");
    }
    check();
    const value = snapshot({ version: 1, keys: {} });
    await commit(context, value, null, check);
    publication(context, check);
    context.state.observed = true;
    const initialized = await readFile(context, check);
    check();
    if (!initialized) throw fail("journal_unavailable");
    return initialized;
  }
  async function transition(intent, phase, check) {
    const r = exactIntent(intent),
      found = await read(check);
    check();
    const current = found.value.keys[r.key];
    if (
      !Object.hasOwn(found.value.keys, r.key) ||
      current.phase !== "writing" ||
      current.epoch !== r.epoch ||
      current.writeId !== r.writeId
    )
      throw fail("journal_intent_unavailable");
    const keys = Object.assign(Object.create(null), found.value.keys);
    keys[r.key] = { ...current, phase };
    await commit(
      context,
      snapshot({ version: 1, keys }),
      found.identity,
      check,
    );
    publication(context, check);
    r.status = phase;
  }
  journal = Object.freeze({
    assertUsable: ordinary,
    read() {
      return queued(ordinary, async () => {
        const found = await read(ordinary);
        ordinary();
        return found.value;
      });
    },
    begin(key) {
      return queued(ordinary, async () => {
        if (!validKey(key)) throw fail("journal_invalid");
        const found = await read(ordinary);
        ordinary();
        const before = found.value.keys[key];
        // A writing intent anywhere is an in-flight host write: never begin
        // over it. A reviewed "unreconciled" entry is the terminal phase of
        // the offline settlement path: its identity (epoch/writeId) is kept
        // and a brand-new replacement write may begin over it at epoch+1.
        if (
          Object.hasOwn(found.value.keys, key) &&
          before.phase !== "acknowledged" &&
          before.phase !== "unreconciled"
        )
          throw fail("credential_write_unreconciled");
        if (before?.epoch === Number.MAX_SAFE_INTEGER)
          throw fail("journal_epoch_exhausted");
        const r = {
          key,
          epoch: (before?.epoch ?? 0) + 1,
          writeId: randomUUID(),
          phase: "writing",
        };
        const keys = Object.assign(Object.create(null), found.value.keys);
        keys[key] = { epoch: r.epoch, writeId: r.writeId, phase: r.phase };
        await commit(
          context,
          snapshot({ version: 1, keys }),
          found.identity,
          ordinary,
        );
        publication(context, ordinary);
        const intent = Object.freeze(Object.create(null));
        intents.set(intent, {
          ...r,
          journal,
          owner: context.owner,
          domain: context.domain,
          status: "writing",
        });
        return intent;
      });
    },
    ack(intent) {
      return queued(ordinary, () =>
        transition(intent, "acknowledged", ordinary),
      );
    },
    unreconciled(intent) {
      return queued(ordinary, () =>
        transition(intent, "unreconciled", ordinary),
      );
    },
    completeAck(intent, proof) {
      const check = () => completion(intent, proof);
      return queued(check, () => transition(intent, "acknowledged", check));
    },
    drain() {
      if (context.verifying) {
        context.reentered = true;
        return rejection(fail("journal_completion_unavailable"));
      }
      return (async () => {
        if (context.state.fault)
          throw fail("journal_durability_unconfirmed", context.state.fault);
        let tail;
        do {
          tail = context.state.queue;
          await tail;
        } while (tail !== context.state.queue);
        if (context.state.fault)
          throw fail("journal_durability_unconfirmed", context.state.fault);
      })();
    },
    seal() {
      if (context.verifying) context.reentered = true;
      context.sealed = true;
    },
  });
  journals.set(journal, { context, completionVerifier });
  return journal;
}

// INTERNAL, synchronous identity only: never an active/durable-writing/I/O permit.
// These ports also run inside completionVerifier during retained normal drain;
// ordinary assertUsable/local would reject context.verifying and must not run.
function journalIdentity(input, fields) {
  if (isProxy(input) || !exact(input, fields))
    throw fail("journal_intent_unavailable");
  const record = journals.get(input.journal);
  if (
    !record ||
    record.context.owner !== input.owner ||
    record.context.domain !== input.domain
  )
    throw fail("journal_intent_unavailable");
  if (record.context.state.fault)
    throw fail("journal_durability_unconfirmed", record.context.state.fault);
  if (record.context.sealed) throw fail("journal_sealed");
  return record;
}
export function assertCredentialJournalAssociation(input) {
  const record = journalIdentity(input, [
    "journal",
    "owner",
    "domain",
    "completionVerifier",
  ]);
  if (record.completionVerifier !== input.completionVerifier)
    throw fail("journal_intent_unavailable");
}
export function credentialIntentIdentity(input) {
  const record = journalIdentity(input, [
    "journal",
    "owner",
    "domain",
    "intent",
  ]);
  const intent = intents.get(input.intent);
  if (
    !intent ||
    intent.journal !== input.journal ||
    intent.owner !== record.context.owner ||
    intent.domain !== record.context.domain ||
    intent.status !== "writing"
  )
    throw fail("journal_intent_unavailable");
  return Object.freeze({
    key: intent.key,
    epoch: intent.epoch,
    writeId: intent.writeId,
  });
}

// Reviewed offline settlement path (plugin-owner-boundary-design.md:173-181):
// the only sanctioned reader/writer of the journal outside a live atomic
// owner. Legal solely when NO atomic instance is running for the namespace —
// the caller must prove quiescence (and a fresh host generation) before
// calling; there is no owner qualification, bootstrap admission or queue
// here. Reading and the durable rewrite still go exclusively through this
// module's own guarded file
// protocol (readFile / commit): canonical JSON + snapshot validation,
// O_NOFOLLOW, identity stability, temp+fsync+rename+directory-fsync with
// identity CAS. The journal holds nonsecret metadata only; no credential
// value is involved or returned.
function offlineContext(namespaceRoot) {
  if (typeof namespaceRoot !== "string" || !namespaceRoot)
    throw fail("journal_invalid");
  try {
    const stat = statSync(namespaceRoot, { bigint: true });
    if (
      !stat.isDirectory() ||
      realpathSync.native(namespaceRoot) !== namespaceRoot
    )
      throw 0;
  } catch {
    throw fail("journal_unavailable");
  }
  return {
    domain: { namespaceRoot },
    path: join(namespaceRoot, "credential-intents.json"),
    state: { fault: null, observed: true, handles: new Set() },
  };
}

export async function readCredentialIntentsFile(input) {
  try {
    if (!exact(input, ["namespaceRoot"])) throw fail("journal_invalid");
    const context = offlineContext(input.namespaceRoot);
    const found = await readFile(context, () => {});
    if (!found) throw fail("journal_intent_unavailable", "file_absent");
    return Object.freeze({
      value: found.value,
      bytes: found.bytes,
      identity: found.identity,
    });
  } catch (e) {
    if (errors.has(e)) throw e;
    consume(e);
    throw fail("journal_unavailable");
  }
}

export async function abandonWritingCredentialIntent(input) {
  try {
    if (!exact(input, ["namespaceRoot", "key", "writeId", "identity"]))
      throw fail("journal_invalid");
    const { namespaceRoot, key, writeId, identity: expected } = input;
    if (
      !validKey(key) ||
      typeof writeId !== "string" ||
      !uuid.test(writeId) ||
      typeof expected !== "string" ||
      !expected.length
    )
      throw fail("journal_invalid");
    const context = offlineContext(namespaceRoot);
    const found = await readFile(context, () => {});
    if (!found) throw fail("journal_intent_unavailable", "file_absent");
    const current = Object.hasOwn(found.value.keys, key)
      ? found.value.keys[key]
      : null;
    if (!current) throw fail("journal_intent_unavailable", "key_absent");
    if (current.phase !== "writing")
      throw fail("journal_intent_unavailable", "intent_phase");
    if (current.writeId !== writeId)
      throw fail("journal_intent_unavailable", "intent_mismatch");
    if (found.identity !== expected)
      throw fail("journal_intent_unavailable", "identity_changed");
    // Settlement keeps the exact outstanding intent's identity: epoch and
    // writeId are preserved and the phase reaches the reviewed terminal
    // state "unreconciled". The uncertain host write is never acknowledged
    // and never replayed; transport reads of this key refuse until a
    // brand-new begin over the unreconciled entry (epoch+1, fresh writeId)
    // completes a verified host write. No other key is touched and no
    // acknowledged state is fabricated.
    const keys = Object.assign(Object.create(null), found.value.keys);
    keys[key] = { ...current, phase: "unreconciled" };
    const value = snapshot({ version: 1, keys });
    await commit(context, value, found.identity, () => {});
    return Object.freeze({
      value,
      // Outstanding intents that still block the namespace: the settled key
      // itself is now terminal and does not count.
      remaining: Object.values(value.keys).filter(
        (r) => r.phase === "writing",
      ).length,
    });
  } catch (e) {
    if (errors.has(e)) throw e;
    consume(e);
    throw fail("journal_unavailable");
  }
}
