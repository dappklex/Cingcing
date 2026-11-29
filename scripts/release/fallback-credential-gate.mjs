// Per-key read denial for the ordinary (schema-6 fallback) entry's secrets
// channel — get/set/delete, through the host.call seam and the loader's
// top-level convenience members alike. This is the acceptance condition the
// release runbook records for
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
//   - every keys[*] entry must be {phase: "acknowledged" | "unreconciled"}
//     — the exact shape rule assertSettledJournal enforces at activation
//     (owner-pilot-site.mjs): a writing intent, a null, a phaseless or an
//     unknown-phase entry refuses the whole namespace
//     (credential_write_unreconciled);
//   - the requested key's phase === "unreconciled" refuses get, set and delete (the
//     uncertain write is never served and never replayed); other keys stay
//     available;
//   - a missing journal file is no keys at all (the assertSettledJournal
//     reading in owner-pilot-site.mjs);
//   - a journal that cannot be read as {version: 1, keys:{...}} — broken
//     JSON, a non-object top level, a missing keys table, or a version
//     other than the pinned 1 — refuses fail-closed
//     (credential_journal_unreadable).
// A refusal is thrown before the raw host call, so the underlying host sees
// nothing and no value ever crosses.
// Different from the transport's write mode by ruling (Codex REVIEW-2 Q4):
// metadata() lets an unreconciled key through when mode === "write" (a
// fresh set re-records it through journal.begin, epoch+1); this gate
// refuses set too — the fallback is not a re-record entry, re-recording
// goes through the atomic entry.
// Coverage boundary: the gate answers host.call("secrets.get"|"secrets.set"|
// "secrets.delete", params) AND the loader's top-level convenience members
// secrets.get(key)/set(key,value)/delete(key) — those close over the
// loader's own hostCall and would bypass the host seam entirely — each
// with the exact param shape the loader's own member delivers ({key} /
// {key,value} / {key}); everything else on the copy is the loader's own
// frozen object passed by reference.
//
// Host shape (coordinator finding B1 against the first gate commit, which
// used a Proxy): the loader that hands activate(host) to this entry is
// Orca's plugin-host-entry.js — the build whose sha256 the release pins
// through assertHost (read-only reference,
// /Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js,
// sha256 84e63c7a74775b5c…). Its host constructor ends with
//   return Object.freeze({ api: Object.freeze({...}), commands:
//     Object.freeze({...}), events: Object.freeze({...}), hooks:
//     Object.freeze({...}), host: Object.freeze({ call: (method, params,
//     options) => hostCall(method, params, options), has: (name) =>
//     approved.has(name) }), panels: Object.freeze({...}), storage:
//     Object.freeze({...}), settings: Object.freeze({...}), secrets:
//     Object.freeze({...}), grantedCapabilities: Object.freeze([...]),
//     log: ... })
// so the object activate() receives is frozen through and through: `host`
// is a non-writable, non-configurable data property, and the Proxy get
// invariant forces the original value back — any transparent substitution
// throws `TypeError: 'get' on proxy: property 'host' is a read-only and
// non-configurable data property …` on the first gated.host access (that
// Proxy design is what the first commit shipped; the frozen-shape test (g)
// is its standing red control). Hence this module returns a SHALLOW COPY,
// not a Proxy: Object.assign(Object.create(Object.getPrototypeOf(raw)),
// raw) with the `host` member replaced by { ...raw.host, call: gatedCall,
// has: (name) => raw.host.has(name) }, frozen again like the original.
// Every loader member is an own enumerable data property of that object
// literal (true of this loader build; the sha is pinned), so the copy
// carries panels/commands/events/hooks/storage/settings/grantedCapabilities/
// log by reference — the same frozen objects, whose methods bring their own
// receivers — and replaces only the two secrets-carrying members: the
// host.call arrow (this-independent) and the top-level secrets convenience
// member (which closes over the loader's own hostCall and must be
// re-pointed at the same gate). gatedCall forwards ALL arguments (the loader's call
// signature is (method, params, options) and the third argument carries
// the {signal} cancellation the loader resolves — it must never be
// dropped). The shape assumption is guaranteed jointly by test (g) (a
// frozen replica of the loader constructor's shape) and the pinned loader
// sha.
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
    journal.version !== 1 ||
    journal.keys === null ||
    typeof journal.keys !== "object" ||
    Array.isArray(journal.keys)
  )
    return { refused: UNREADABLE };
  return { keys: journal.keys };
}

// The secrets fence. It answers the host.call channel for
// secrets.get/set/delete AND the loader's top-level convenience members,
// which deliver the same method names with the same param shapes. A params
// object without a usable key property passes through so the host itself
// rejects malformed calls; only a string key is a key this gate must
// answer for.
function gateSecrets(name, params, stateDir) {
  if (
    name !== "secrets.get" &&
    name !== "secrets.set" &&
    name !== "secrets.delete"
  )
    return;
  if (params === null || typeof params !== "object") return;
  if (typeof params.key !== "string") return;
  const journal = readJournal(stateDir);
  if (journal.refused) throw refuse(journal.refused);
  const { keys } = journal;
  if (keys === null) return;
  // Every entry must be a settled-shape record — {phase: "acknowledged" |
  // "unreconciled"}, the shape rule assertSettledJournal enforces at
  // activation. A writing intent, a null, a phaseless or an unknown-phase
  // entry anywhere in the table refuses the whole namespace.
  for (const item of Object.values(keys))
    if (
      item === null ||
      typeof item !== "object" ||
      (item.phase !== "acknowledged" && item.phase !== "unreconciled")
    )
      throw refuse(UNRECONCILED);
  const entry = Object.hasOwn(keys, params.key) ? keys[params.key] : null;
  if (entry !== null && typeof entry === "object" && entry.phase === "unreconciled")
    throw refuse(UNRECONCILED);
}

export function withCredentialJournalGate(host, { stateDir } = {}) {
  const raw = host;
  const rawHost = raw.host;
  const rawSecrets = raw.secrets;
  // The refusal is a rejected promise, the same shape an unreachable host
  // call would have had — thrown inside the async call so callers that
  // await (the plugin's callHost) see it identically. Non-secrets calls
  // and every argument beyond the params are forwarded untouched.
  const gatedCall = async (name, ...rest) => {
    gateSecrets(name, rest[0], stateDir);
    return Reflect.apply(rawHost.call, rawHost, [name, ...rest]);
  };
  // The loader's convenience members close over ITS hostCall, so carrying
  // them by reference would leave an ungated secrets channel. Each
  // replacement answers through the same gateSecrets with the exact param
  // shape the loader's own member delivers ({key} / {key,value} / {key})
  // and delegates to the raw member otherwise; the refusal is a rejected
  // promise like gatedCall's.
  const gatedSecrets = {
    get: async (key) => {
      gateSecrets("secrets.get", { key }, stateDir);
      return rawSecrets.get(key);
    },
    set: async (key, value) => {
      gateSecrets("secrets.set", { key, value }, stateDir);
      return rawSecrets.set(key, value);
    },
    delete: async (key) => {
      gateSecrets("secrets.delete", { key }, stateDir);
      return rawSecrets.delete(key);
    },
  };
  return Object.freeze(
    Object.assign(Object.create(Object.getPrototypeOf(raw)), raw, {
      host: Object.freeze({ ...rawHost, call: gatedCall, has: (name) => rawHost.has(name) }),
      secrets: Object.freeze(gatedSecrets),
    }),
  );
}
