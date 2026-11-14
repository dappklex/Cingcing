// Trusted offline construction only. No production evidence source, host reads,
// journal initialization or I/O authority is provided by this proof producer.
import { assertPluginOwnerDomainActive } from "./plugin-owner.mjs";

const issuers = new WeakMap();
const unavailable = () =>
  Object.assign(new Error("Credential bootstrap unavailable"), {
    code: "credential_bootstrap_unavailable",
  });
function exact(value, allowed, required = allowed) {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).every(
      (key) =>
        typeof key === "string" &&
        allowed.includes(key) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"),
    ) &&
    required.every((key) => Object.hasOwn(value, key))
  );
}
function consumeRejection(value, depth = 0) {
  if (value === null || !["object", "function"].includes(typeof value)) return;
  try {
    void Promise.prototype.then.call(
      value,
      () => {},
      () => {},
    );
    return;
  } catch {}
  // A synchronous port cannot grant with a thenable. Observe rejections without
  // awaiting it; also consume a rejected native Promise thrown by its getter.
  if (depth >= 2) return;
  try {
    const then = value.then;
    if (typeof then === "function") {
      const reject = (error) => consumeRejection(error, depth + 1);
      try {
        consumeRejection(
          Reflect.apply(then, value, [() => {}, reject]),
          depth + 1,
        );
      } catch (error) {
        reject(error);
      }
    }
  } catch (error) {
    consumeRejection(error, depth + 1);
  }
}

function synchronousEvidence(evidence) {
  if (evidence === null || typeof evidence !== "object") throw unavailable();
  let nativePromise = false;
  try {
    void Promise.prototype.then.call(
      evidence,
      () => {},
      () => {},
    );
    nativePromise = true;
  } catch {}
  if (nativePromise) throw unavailable();
  // Reading a custom then may itself reenter/drain; the caller rechecks the
  // private active association before invoking any evidence verifier.
  if (typeof evidence.then === "function") {
    consumeRejection(evidence);
    throw unavailable();
  }
}

export function createCredentialBootstrapIssuer(options = {}) {
  let verifyFreshNamespaceEvidence, verifyPreJournalSettlementEvidence;
  try {
    if (
      !exact(
        options,
        ["verifyFreshNamespaceEvidence", "verifyPreJournalSettlementEvidence"],
        [],
      )
    )
      throw unavailable();
    ({ verifyFreshNamespaceEvidence, verifyPreJournalSettlementEvidence } =
      options);
    let invalid = false;
    for (const fn of [
      verifyFreshNamespaceEvidence,
      verifyPreJournalSettlementEvidence,
    ]) {
      if (fn !== undefined && typeof fn !== "function") {
        consumeRejection(fn);
        invalid = true;
      }
    }
    if (invalid) throw unavailable();
  } catch (error) {
    consumeRejection(error);
    throw unavailable();
  }
  // A separate map per issuer also rejects proofs minted by a different module
  // instance. Records never leave this closure; copied JSON is not provenance.
  const proofs = new WeakMap();
  let busy = false,
    reentered = false;
  function operation(fn) {
    if (busy) {
      reentered = true;
      throw unavailable();
    }
    busy = true;
    reentered = false;
    try {
      return fn();
    } catch (error) {
      consumeRejection(error);
      throw unavailable();
    } finally {
      busy = false;
    }
  }
  function active(owner, domain) {
    assertPluginOwnerDomainActive({ owner, domain });
    if (reentered) throw unavailable();
  }
  function verify(fn, evidence, owner, domain) {
    active(owner, domain);
    let result;
    try {
      synchronousEvidence(evidence);
      active(owner, domain); // A then getter can synchronously revoke admission.
      if (fn === undefined) return false;
      result = fn(
        evidence,
        Object.freeze({ namespaceRoot: domain.namespaceRoot, owner }),
      );
      // Only false is an ordinary non-match that can try the other evidence
      // class. Unknown/throw/async is a verification failure, never fallback.
      if (result !== true && result !== false) {
        consumeRejection(result);
        throw unavailable();
      }
    } catch (error) {
      consumeRejection(error);
      throw unavailable();
    } finally {
      active(owner, domain);
    }
    return result;
  }
  function current(proof, input) {
    if (!exact(input, ["owner", "domain"])) throw unavailable();
    const record = proofs.get(proof);
    if (
      !record ||
      record.invalid ||
      record.consumed ||
      record.owner !== input.owner ||
      record.domain !== input.domain
    )
      throw unavailable();
    try {
      if (
        !verify(record.verify, record.evidence, record.owner, record.domain) ||
        record.namespaceRoot !== record.domain.namespaceRoot
      )
        throw unavailable();
    } catch (error) {
      record.invalid = true; // Observed revocation cannot revive via evidence ABA.
      throw error;
    }
    return record;
  }
  const consume = (proof, input) =>
    operation(() => {
      current(proof, input).consumed = true;
    });
  const issuer = Object.freeze({
    issue(input) {
      return operation(() => {
        if (!exact(input, ["owner", "domain", "evidence"])) throw unavailable();
        const { owner, domain, evidence } = input;
        active(owner, domain); // Private exact association, never public duck typing.
        let verifyEvidence = verifyFreshNamespaceEvidence;
        if (!verify(verifyEvidence, evidence, owner, domain)) {
          verifyEvidence = verifyPreJournalSettlementEvidence;
          if (!verify(verifyEvidence, evidence, owner, domain))
            throw unavailable();
        }
        const proof = Object.freeze(Object.create(null));
        proofs.set(proof, {
          owner,
          domain,
          namespaceRoot: domain.namespaceRoot,
          evidence,
          verify: verifyEvidence,
          consumed: false,
          invalid: false,
        });
        return proof;
      });
    },
    assertCurrent(proof, input) {
      operation(() => {
        current(proof, input);
      });
    },
    consume,
  });
  issuers.set(issuer, consume);
  return issuer;
}

// INTERNAL constructor consumer: never dispatch a caller's public consume method.
export function consumeCredentialBootstrapProof(input) {
  try {
    if (!exact(input, ["issuer", "proof", "owner", "domain"]))
      throw unavailable();
    const consume = issuers.get(input.issuer);
    if (!consume) throw unavailable();
    consume(input.proof, { owner: input.owner, domain: input.domain });
  } catch (error) {
    consumeRejection(error);
    throw unavailable();
  }
}
