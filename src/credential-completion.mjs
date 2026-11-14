// INTERNAL trusted assembly, deliberately not imported by the live plugin.
// A fulfilled captured host set means its own normal write finished, not fsync,
// remote exclusivity, power-loss durability, or continuing value equality.
import { types } from "node:util";
import {
  assertPluginOwnerDomainActive,
  retainOwnerForCompletion,
  assertOwnerCompletionRetained,
} from "./plugin-owner.mjs";
import {
  assertCredentialJournalAssociation,
  credentialIntentIdentity,
} from "./credential-journal.mjs";
const scopes = new WeakMap(),
  groups = new WeakMap(),
  errors = new WeakSet();
function fail(code = "credential_completion_unavailable") {
  const e = Object.freeze(
    Object.assign(new Error("Credential completion unavailable"), { code }),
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
function methods(host) {
  if (
    !exact(host, ["get", "set"]) ||
    typeof host.get !== "function" ||
    typeof host.set !== "function"
  )
    throw fail();
  return { get: host.get, set: host.set };
}
function associated(r) {
  if (!r.journal) throw fail();
  assertCredentialJournalAssociation({
    journal: r.journal,
    owner: r.owner,
    domain: r.domain,
    completionVerifier: r.scope.verifyProof,
  });
}
function identity(r, intent) {
  associated(r);
  return credentialIntentIdentity({
    journal: r.journal,
    owner: r.owner,
    domain: r.domain,
    intent,
  });
}
function active(r, needsJournal = true) {
  if (r.checking) {
    r.reentered = true;
    throw fail();
  }
  r.checking = true;
  r.reentered = false;
  try {
    if (needsJournal) associated(r);
    if (r.group.failed || r.group.closed || r.closed) throw fail();
    assertPluginOwnerDomainActive({ owner: r.owner, domain: r.domain });
    if (needsJournal) associated(r); // qualification callbacks may seal/fault.
    if (r.reentered || r.group.failed || r.group.closed || r.closed)
      throw fail();
    const m = methods(r.host);
    if (m.get !== r.group.get || m.set !== r.group.set) throw fail();
  } catch (e) {
    throw safe(e);
  } finally {
    r.checking = false;
  }
}
function same(a, b) {
  return a.key === b.key && a.epoch === b.epoch && a.writeId === b.writeId;
}
function nativeResult(value) {
  return new Promise((resolve, reject) => {
    try {
      void Promise.prototype.then.call(
        value,
        (raw) => {
          // Validate the ORIGINAL fulfillment before using a Promise resolver:
          // resolving a nonvoid object would re-assimilate a subsequently added
          // then method and manufacture host-completed evidence.
          if (raw === undefined) resolve();
          else reject(fail("credential_settlement_unavailable"));
        },
        reject,
      );
    } catch (e) {
      consume(value);
      consume(e);
      reject(fail("credential_settlement_unavailable"));
    }
  });
}
export function createCredentialCompletionScope(input) {
  try {
    if (!input || types.isProxy(input)) throw fail();
    const fields = Object.hasOwn(input, "retentionPorts")
      ? ["owner", "domain", "hostSecrets", "retentionPorts"]
      : ["owner", "domain", "hostSecrets"];
    if (!exact(input, fields)) throw fail();
    const { owner, domain, hostSecrets: host } = input,
      m = methods(host);
    if (
      input.retentionPorts !== undefined &&
      (!exact(input.retentionPorts, [
        "retainOwnerForCompletion",
        "assertOwnerCompletionRetained",
      ]) ||
        input.retentionPorts.retainOwnerForCompletion !==
          retainOwnerForCompletion ||
        input.retentionPorts.assertOwnerCompletionRetained !==
          assertOwnerCompletionRetained)
    )
      throw fail();
    assertPluginOwnerDomainActive({ owner, domain });
    let group = groups.get(owner);
    if (
      group &&
      (group.host !== host ||
        group.get !== m.get ||
        group.set !== m.set ||
        group.failed ||
        group.closed)
    )
      throw fail();
    if (!group) {
      group = { host, ...m, failed: false, closed: false, scopes: new Set() };
      groups.set(owner, group);
    }
    const r = {
      owner,
      domain,
      host,
      group,
      journal: null,
      closed: false,
      checking: false,
      reentered: false,
      claimed: new WeakSet(),
      proofs: new WeakMap(),
      jobs: new Set(),
    };
    const scope = Object.freeze({
      bindJournal(journal) {
        try {
          if (r.journal) throw fail();
          active(r, false);
          assertCredentialJournalAssociation({
            journal,
            owner,
            domain,
            completionVerifier: scope.verifyProof,
          });
          r.journal = journal;
          active(r);
        } catch (e) {
          throw safe(e);
        }
      },
      verifyProof(proof, args) {
        if (r.proving || r.checking) {
          r.reentered = true;
          throw fail();
        }
        r.proving = true;
        r.reentered = false;
        try {
          if (
            !exact(args, ["owner", "domain", "intent"]) ||
            args.owner !== owner ||
            args.domain !== domain
          )
            throw fail();
          const p = r.proofs.get(proof);
          if (
            !p ||
            p.status !== "fulfilled" ||
            p.intent !== args.intent ||
            group.failed
          )
            throw fail();
          if (!same(identity(r, p.intent), p.identity)) throw fail();
          assertOwnerCompletionRetained(p.pin);
          // The retention verifier may synchronously seal or fault the journal.
          if (
            p.status !== "fulfilled" ||
            group.failed ||
            r.reentered ||
            !same(identity(r, p.intent), p.identity)
          )
            throw fail();
        } catch (e) {
          throw safe(e);
        } finally {
          r.proving = false;
        }
      },
      setWithIntent(intent, args) {
        if (r.checking || r.proving) {
          r.reentered = true;
          return Promise.reject(fail());
        }
        let job;
        const run = async () => {
          let completion,
            record,
            pin,
            admitted = false;
          try {
            active(r);
            if (
              !exact(args, ["key", "value"]) ||
              typeof args.value !== "string" ||
              !args.value.isWellFormed() ||
              Buffer.byteLength(args.value) > 1048576
            )
              throw fail("credential_invalid");
            const { key, value } = args;
            const id = identity(r, intent);
            if (id.key !== key || r.claimed.has(intent)) throw fail();
            r.claimed.add(intent);
            const snapshot = await r.journal.read();
            active(r);
            const current = snapshot.keys[key];
            if (
              !current ||
              current.phase !== "writing" ||
              !same({ ...current, key }, id)
            )
              throw fail();
            let resolve, reject;
            const promise = new Promise((a, b) => {
              resolve = a;
              reject = b;
            });
            void promise.catch(() => {});
            completion = { resolve, reject };
            pin = retainOwnerForCompletion(owner, promise);
            admitted = true;
            assertOwnerCompletionRetained(pin);
            active(r);
            identity(r, intent);
            // No await/queued dispatch here: active association + direct local checks
            // and actual pin admission immediately precede this single invocation.
            const result = Reflect.apply(group.set, host, [key, value]);
            const settled = await nativeResult(result);
            if (settled !== undefined)
              throw fail("credential_settlement_unavailable");
            record = { intent, identity: id, pin, status: "fulfilled" };
            const proof = Object.freeze(Object.create(null));
            r.proofs.set(proof, record);
            await r.journal.completeAck(intent, proof);
            record.status = "acknowledged";
            completion.resolve();
          } catch (e) {
            consume(e);
            if (admitted) {
              if (record) record.status = "failed";
              group.failed = true;
              owner.beginDrain();
              completion.reject(fail());
            } else if (completion) completion.reject(fail());
            throw safe(e);
          }
        };
        // Install in-flight ownership before the first trusted callback can reenter.
        job = Promise.resolve().then(run);
        r.jobs.add(job);
        void job.then(
          () => r.jobs.delete(job),
          () => r.jobs.delete(job),
        );
        return job;
      },
      async drain() {
        r.closed = true;
        group.closed = true;
        let jobs;
        do {
          jobs = [...r.jobs];
          await Promise.all(jobs);
        } while (r.jobs.size);
        if (group.failed) throw fail();
      },
    });
    r.scope = scope;
    scopes.set(scope, r);
    return scope;
  } catch (e) {
    throw safe(e);
  }
}
// INTERNAL callback-free constructor provenance, not a public completion permit.
export function assertCredentialCompletionScopeAssociation(input) {
  try {
    if (!exact(input, ["completionScope", "owner", "journal", "hostSecrets"]))
      throw fail();
    const r = scopes.get(input.completionScope);
    if (
      !r ||
      r.owner !== input.owner ||
      r.journal !== input.journal ||
      r.host !== input.hostSecrets
    )
      throw fail();
    associated(r);
    const m = methods(r.host);
    if (m.get !== r.group.get || m.set !== r.group.set) throw fail();
    if (r.group.failed || r.group.closed || r.closed) throw fail();
  } catch (e) {
    throw safe(e);
  }
}
