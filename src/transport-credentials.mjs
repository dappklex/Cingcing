// Private, disabled all-writer wrapper. No production importer or host fallback.
import { types } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { assertCredentialCompletionScopeAssociation } from "./credential-completion.mjs";
import { assertAuthorityTrackerProofCurrent } from "./authority-tracker.mjs";
const apply = Reflect.apply;
const groups = new WeakMap(),
  wrappers = new WeakMap(),
  leases = new WeakMap(),
  errors = new WeakSet(),
  executing = new AsyncLocalStorage();
function fail(code = "credential_unavailable") {
  const e = Object.freeze(
    Object.assign(new Error("Credential unavailable"), { code }),
  );
  errors.add(e);
  return e;
}
const consumed = new WeakSet();
function consume(v) {
  if (v == null || (typeof v !== "object" && typeof v !== "function")) return;
  if (consumed.has(v)) return;
  consumed.add(v);
  try {
    void Promise.prototype.then.call(
      v,
      () => {},
      () => {},
    );
    return;
  } catch {}
  try {
    const then = v.then;
    if (typeof then === "function")
      void new Promise((a, b) => Reflect.apply(then, v, [a, b])).catch(
        () => {},
      );
  } catch {}
}
// Only static refusal codes cross module boundaries; never read a code getter,
// copy a cause/message/path, or interpret a foreign error as successful evidence.
const refusedCodes = new Set([
  "journal_durability_unconfirmed",
  "journal_durability_unavailable",
  "journal_sealed",
  "journal_invalid",
  "journal_capacity",
  "journal_epoch_exhausted",
  "credential_write_unreconciled",
  "credential_completion_unavailable",
  "credential_settlement_unavailable",
]);
function safe(e) {
  consume(e);
  if (errors.has(e)) return e;
  if (
    e &&
    (typeof e === "object" || typeof e === "function") &&
    !types.isProxy(e)
  ) {
    const code = Object.getOwnPropertyDescriptor(e, "code")?.value;
    if (refusedCodes.has(code)) return fail(code);
  }
  return fail();
}
function exact(v, keys) {
  return (
    v &&
    !types.isProxy(v) &&
    Object.getPrototypeOf(v) === Object.prototype &&
    Reflect.ownKeys(v).length === keys.length &&
    keys.every(
      (k) =>
        Object.hasOwn(v, k) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(v, k), "value"),
    )
  );
}
function keyOK(k) {
  return (
    typeof k === "string" &&
    k.length > 0 &&
    k.isWellFormed() &&
    Buffer.byteLength(k) <= 512
  );
}
function nativeResult(v) {
  return new Promise((a, b) => {
    try {
      void Promise.prototype.then.call(
        v,
        (raw) => {
          // Never assimilate unsupported raw objects into a text/null result.
          try {
            if (
              raw === null ||
              (typeof raw === "string" &&
                raw.isWellFormed() &&
                Buffer.byteLength(raw) <= 1048576)
            )
              a(raw);
            else b(fail());
          } catch (e) {
            consume(e);
            b(fail());
          }
        },
        b,
      );
    } catch (e) {
      consume(v);
      consume(e);
      b(fail());
    }
  });
}

// INTERNAL last-mile identity/invalidation only. An actual withValue admission,
// original source and passive current authority/attempt checks are still required.
export function assertTransportCredentialLeaseLocallyCurrent(input) {
  if (!exact(input, ["credentials", "lease", "owner", "projectId"]))
    throw fail("credential_lease_unavailable");
  const { credentials, lease, owner, projectId } = input;
  const context = wrappers.get(credentials);
  const record = leases.get(lease);
  if (
    !context ||
    !record ||
    record.context !== context ||
    context.owner !== owner ||
    record.projectId !== projectId ||
    groups.get(owner) !== context.group ||
    context.group.closed ||
    record.invalid ||
    record.released ||
    !context.group.live.has(lease) ||
    context.group.generations.get(record.key) !== record.generation
  )
    throw fail("credential_lease_unavailable");
}

export function createTransportCredentials(input) {
  try {
    if (
      !exact(input, [
        "owner",
        "journal",
        "authority",
        "hostSecrets",
        "completionScope",
      ])
    )
      throw fail();
    const { owner, journal, authority, hostSecrets, completionScope } = input;
    assertCredentialCompletionScopeAssociation({
      completionScope,
      owner,
      journal,
      hostSecrets,
    });
    if (!authority || types.isProxy(authority)) throw fail();
    const descriptor = Object.getOwnPropertyDescriptor(
      authority,
      "assertCurrent",
    );
    if (
      !descriptor ||
      !Object.hasOwn(descriptor, "value") ||
      typeof descriptor.value !== "function"
    )
      throw fail();
    const assertAuthority = descriptor.value;
    const hostGet = Object.getOwnPropertyDescriptor(hostSecrets, "get")?.value;
    const hostSet = Object.getOwnPropertyDescriptor(hostSecrets, "set")?.value;
    if (typeof hostGet !== "function" || typeof hostSet !== "function")
      throw fail();
    let group = groups.get(owner);
    if (group && (group.host !== hostSecrets || group.closed)) throw fail();
    if (!group) {
      group = {
        host: hostSecrets,
        queue: Promise.resolve(),
        closed: false,
        checking: false,
        reentered: false,
        generations: new Map(),
        live: new Set(),
        wrappers: new Set(),
      };
      groups.set(owner, group);
    }
    const context = {
      owner,
      journal,
      completionScope,
      hostSecrets,
      authority,
      assertAuthority,
      group,
    };
    group.wrappers.add(context);
    function check() {
      if (group.checking) {
        group.reentered = true;
        throw fail();
      }
      group.checking = true;
      group.reentered = false;
      try {
        if (group.closed) throw fail();
        journal.assertUsable();
        assertCredentialCompletionScopeAssociation({
          completionScope,
          owner,
          journal,
          hostSecrets,
        });
        if (
          group.closed ||
          group.reentered ||
          Object.getOwnPropertyDescriptor(hostSecrets, "get")?.value !==
            hostGet ||
          Object.getOwnPropertyDescriptor(hostSecrets, "set")?.value !== hostSet
        )
          throw fail();
      } catch (e) {
        throw safe(e);
      } finally {
        group.checking = false;
      }
    }
    function currentAuthority(proof, projectId) {
      check();
      let p;
      if (group.authorityChecking) {
        group.authorityReentered = true;
        throw fail();
      }
      group.authorityChecking = true;
      group.authorityReentered = false;
      try {
        p = Reflect.apply(assertAuthority, authority, [proof]);
        if (group.authorityReentered) throw fail();
        if (
          !p ||
          types.isProxy(p) ||
          types.isPromise(p) ||
          typeof p !== "object" ||
          Object.getPrototypeOf(p) !== Object.prototype ||
          Object.hasOwn(p, "then")
        ) {
          consume(p);
          throw fail();
        }
        const id = Object.getOwnPropertyDescriptor(p, "id"),
          status = Object.getOwnPropertyDescriptor(p, "status");
        if (
          !id ||
          !status ||
          !Object.hasOwn(id, "value") ||
          !Object.hasOwn(status, "value") ||
          id.value !== projectId ||
          status.value !== "active"
        ) {
          consume(p);
          throw fail();
        }
      } catch (e) {
        consume(p);
        throw safe(e);
      } finally {
        group.authorityChecking = false;
      }
      check();
      // LAST: the preceding Owner qualification callbacks may have closed or
      // revoked this exact real Tracker. This port cannot call back into Owner.
      assertAuthorityTrackerProofCurrent({
        tracker: authority,
        proof,
        projectId,
      });
      return p;
    }
    function queue(fn) {
      try {
        if (executing.getStore() === group) {
          if (group.checking) group.reentered = true;
          if (group.authorityChecking) group.authorityReentered = true;
          throw fail();
        }
        check();
      } catch (e) {
        return Promise.reject(safe(e));
      }
      const job = group.queue.then(() =>
        executing.run(group, async () => {
          try {
            check();
            return await fn();
          } catch (e) {
            throw safe(e);
          }
        }),
      );
      group.queue = job.catch(() => {});
      return job;
    }
    function checked(guard) {
      check();
      if (guard) guard();
    }
    // mode "read" (the default) serves get/capture/lease verification; mode
    // "write" is the set() preflight on its own key. A "writing" intent
    // anywhere means an in-flight host write may still be pending: the whole
    // namespace refuses. A reviewed "unreconciled" entry (the offline
    // settlement's terminal phase) blocks only its own key's reads — the
    // uncertain write is never served and never replayed — while other keys
    // and a fresh replacement set() over that same key (journal.begin over
    // unreconciled, epoch+1) stay available.
    async function metadata(key, guard, mode = "read") {
      if (!keyOK(key)) throw fail("credential_invalid");
      checked(guard);
      const s = await journal.read();
      checked(guard);
      const entry = Object.hasOwn(s.keys, key) ? s.keys[key] : null;
      if (Object.values(s.keys).some((item) => item.phase === "writing"))
        throw fail("credential_write_unreconciled");
      if (entry?.phase === "unreconciled" && mode !== "write")
        throw fail("credential_write_unreconciled");
      return entry ?? { epoch: 0, writeId: null, phase: "acknowledged" };
    }
    function invalidate(key) {
      group.generations.set(key, Symbol());
      for (const lease of group.live) {
        const r = leases.get(lease);
        if (r.key === key) {
          r.value = null;
          r.invalid = true;
          group.live.delete(lease);
        }
      }
    }
    function local(lease) {
      const r = leases.get(lease);
      if (
        !r ||
        r.context !== context ||
        r.invalid ||
        r.released ||
        group.generations.get(r.key) !== r.generation
      )
        throw fail("credential_lease_unavailable");
      currentAuthority(r.proof, r.projectId);
      if (
        r.invalid ||
        r.released ||
        group.generations.get(r.key) !== r.generation
      )
        throw fail("credential_lease_unavailable");
      return r;
    }
    async function verified(lease) {
      const r = local(lease),
        m = await metadata(r.key);
      local(lease);
      if (m.epoch !== r.epoch || m.writeId !== r.writeId)
        throw fail("credential_lease_unavailable");
      return r;
    }
    async function value(key, guard) {
      const m = await metadata(key, guard);
      checked(guard);
      // No await or callback-capable property lookup between the final passive
      // capture proof check above and this one captured host invocation.
      const v = await nativeResult(apply(hostGet, hostSecrets, [key]));
      checked(guard);
      if (
        v !== null &&
        (typeof v !== "string" ||
          !v.isWellFormed() ||
          Buffer.byteLength(v) > 1048576)
      ) {
        consume(v);
        throw fail();
      }
      const after = await metadata(key, guard);
      checked(guard);
      if (m.epoch !== after.epoch || m.writeId !== after.writeId) throw fail();
      return { v, m };
    }
    let closing;
    const credentials = Object.freeze({
      get(key) {
        return queue(async () => {
          const { v } = await value(key);
          check();
          return v;
        });
      },
      set(key, v) {
        return queue(async () => {
          if (
            typeof v !== "string" ||
            !v.isWellFormed() ||
            Buffer.byteLength(v) > 1048576
          )
            throw fail("credential_invalid");
          await metadata(key, undefined, "write");
          invalidate(key);
          const intent = await journal.begin(key);
          await completionScope.setWithIntent(intent, { key, value: v });
        });
      },
      capture(args) {
        return queue(async () => {
          if (
            !exact(args, ["projectId", "authorityProof"]) ||
            typeof args.projectId !== "string" ||
            !keyOK("app:" + args.projectId) ||
            !args.projectId
          )
            throw fail("credential_invalid");
          const { projectId, authorityProof } = args;
          currentAuthority(authorityProof, projectId);
          const key = "app:" + projectId,
            { v, m } = await value(key, () =>
              currentAuthority(authorityProof, projectId),
            );
          currentAuthority(authorityProof, projectId);
          if (v === null) throw fail("credential_lease_unavailable");
          if (!group.generations.has(key)) group.generations.set(key, Symbol());
          const lease = Object.freeze(Object.create(null));
          leases.set(lease, {
            context,
            key,
            projectId,
            proof: authorityProof,
            value: v,
            ...m,
            generation: group.generations.get(key),
            invalid: false,
            released: false,
          });
          group.live.add(lease);
          local(lease);
          return lease;
        });
      },
      verify(lease) {
        return queue(async () => {
          await verified(lease);
          local(lease);
        });
      },
      assertCurrent(lease) {
        try {
          local(lease);
        } catch (e) {
          throw safe(e);
        }
      },
      withValue(lease, fn) {
        return queue(async () => {
          if (typeof fn !== "function") throw fail("credential_invalid");
          const r = await verified(lease);
          local(lease);
          let result;
          try {
            result = apply(fn, undefined, [r.value]);
            const answer = await result;
            await verified(lease);
            local(lease);
            return answer;
          } catch (e) {
            consume(result);
            throw safe(e);
          }
        });
      },
      release(lease) {
        const r = leases.get(lease);
        if (!r || r.context !== context)
          throw fail("credential_lease_unavailable");
        r.value = null;
        r.released = true;
        group.live.delete(lease);
      },
      close() {
        // A trusted withValue/host callback cannot join the operation currently
        // owning this queue. Refuse before changing state; external close still
        // fences admission synchronously and joins the namespace exactly once.
        if (executing.getStore() === group) return Promise.reject(fail());
        if (closing) return closing;
        group.closed = true;
        for (const lease of group.live) {
          const r = leases.get(lease);
          r.value = null;
          r.invalid = true;
        }
        group.live.clear();
        owner.beginDrain();
        closing = (async () => {
          await group.queue;
          for (const c of group.wrappers) await c.completionScope.drain();
          for (const c of group.wrappers) await c.journal.drain();
          for (const c of group.wrappers) c.journal.seal();
        })();
        void closing.catch(() => {});
        return closing;
      },
    });
    wrappers.set(credentials, context);
    check();
    return credentials;
  } catch (e) {
    throw safe(e);
  }
}
