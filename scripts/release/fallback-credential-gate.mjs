// Per-key read denial for the ordinary (schema-6 fallback) entry's secrets
// channel. This is the acceptance condition the release runbook records for
// the day a "re-prepare after failed P2" path is ever delivered (runbook
// d558cfc, review R-r2-2): a staged candidate re-prepared on a fresh host
// would boot the schema-6 fallback (owner-pilot-fallback.mjs), whose secrets
// otherwise go straight to the host with no journal gate — an unreconciled
// key would be read as "no value" and carried forward. The gate wraps the
// host on the fallback side (src/ stays untouched; Codex REVIEW-2 Q4), so
// only this synthetic entry — the one that knows its stateDir — pays the
// journal read, and no generic credential override becomes selectable by
// other ordinary entries.
//
// Read-side semantics of the atomic entry's transport credentials
// (src/transport-credentials.mjs metadata()), mirrored here:
//   - any keys[*].phase === "writing" refuses the whole namespace (an
//     in-flight host write may still be pending);
//   - the requested key's phase === "unreconciled" refuses get and set (the
//     uncertain write is never served and never replayed); other keys stay
//     available;
//   - a missing journal file is no keys at all (the assertSettledJournal
//     reading in owner-pilot-site.mjs);
//   - a journal that cannot be read as {version, keys:{...}} refuses
//     fail-closed (credential_journal_unreadable).
// A refusal is thrown before any host call, so the underlying host sees
// nothing and no value ever crosses. Everything else — every other method,
// property, getter, receiver and identity on both proxy layers — is
// forwarded to the raw host unchanged; the gate never clones panels,
// commands or events, and a shallow spread would not do (non-enumerable
// members, frozen objects, `this`).
//
// Caveat, on record: a loader host that carries `host` as a non-writable,
// non-configurable own data property (e.g. a frozen host object) makes any
// transparent substitution impossible — the Proxy's get invariant would
// throw on the wrapped `host` member. The fallback entry receives the
// loader's live host, not a frozen publication (the freeze-and-spread in
// owner-pilot-entry.mjs builds its own published object), and a violated
// invariant fails loudly at activation rather than silently bypassing the
// gate.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const UNRECONCILED = "credential_write_unreconciled";
const UNREADABLE = "credential_journal_unreadable";

const refuse = (code) => Object.assign(new Error(code), { code });

// One synchronous, fail-closed journal read per intercepted secrets call.
// Returns { keys: null } when no journal exists, { refused } when the file
// exists but is not a readable journal, else { keys }.
function readJournal(stateDir) {
  if (typeof stateDir !== "string") return { refused: UNREADABLE };
  let body;
  try {
    body = readFileSync(join(stateDir, "credential-intents.json"), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { keys: null };
    return { refused: UNREADABLE };
  }
  let journal;
  try {
    journal = JSON.parse(body);
  } catch {
    return { refused: UNREADABLE };
  }
  if (
    journal === null ||
    typeof journal !== "object" ||
    Array.isArray(journal) ||
    journal.keys === null ||
    typeof journal.keys !== "object" ||
    Array.isArray(journal.keys)
  )
    return { refused: UNREADABLE };
  return { keys: journal.keys };
}

// The secrets fence. A params object without a usable key property passes
// through so the host itself rejects malformed calls; only a string key is
// a key this gate must answer for.
function gateSecrets(args, stateDir) {
  const [name, params] = args;
  if (name !== "secrets.get" && name !== "secrets.set") return;
  if (params === null || typeof params !== "object") return;
  if (typeof params.key !== "string") return;
  const journal = readJournal(stateDir);
  if (journal.refused) throw refuse(journal.refused);
  const { keys } = journal;
  if (keys === null) return;
  for (const item of Object.values(keys))
    if (item !== null && typeof item === "object" && item.phase === "writing")
      throw refuse(UNRECONCILED);
  const entry = Object.hasOwn(keys, params.key) ? keys[params.key] : null;
  if (entry !== null && typeof entry === "object" && entry.phase === "unreconciled")
    throw refuse(UNRECONCILED);
}

const forwards = (raw) => ({
  set: (t, prop, value) => Reflect.set(raw, prop, value, raw),
  defineProperty: (t, prop, descriptor) =>
    Reflect.defineProperty(raw, prop, descriptor),
  deleteProperty: (t, prop) => Reflect.deleteProperty(raw, prop),
  ownKeys: () => Reflect.ownKeys(raw),
  getOwnPropertyDescriptor: (t, prop) =>
    Reflect.getOwnPropertyDescriptor(raw, prop),
  has: (t, prop) => Reflect.has(raw, prop),
  setPrototypeOf: (t, proto) => Reflect.setPrototypeOf(raw, proto),
  getPrototypeOf: () => Reflect.getPrototypeOf(raw),
  isExtensible: () => Reflect.isExtensible(raw),
  preventExtensions: () => Reflect.preventExtensions(raw),
});

export function withCredentialJournalGate(host, { stateDir } = {}) {
  const raw = host;
  const rawInner = raw.host;
  const rawCall = rawInner.call;
  const rawHas = rawInner.has;
  const inner = new Proxy(rawInner, {
    get(t, prop) {
      // The refusal is a rejected promise, the same shape an unreachable
      // host call would have had — thrown inside the async call so callers
      // that await (the plugin's callHost) see it identically.
      if (prop === "call")
        return async (...args) => {
          gateSecrets(args, stateDir);
          return Reflect.apply(rawCall, rawInner, args);
        };
      if (prop === "has") return (...args) => Reflect.apply(rawHas, rawInner, args);
      return Reflect.get(rawInner, prop, rawInner);
    },
    ...forwards(rawInner),
  });
  return new Proxy(raw, {
    get(t, prop) {
      if (prop === "host") return inner;
      return Reflect.get(raw, prop, raw);
    },
    ...forwards(raw),
  });
}
