// Core's record of the Claude ledger's physical identity. The ledger
// (managed-claude.sqlite) never describes itself: Core (state.json) is the
// trusted external state that says which file at the ledger path is the one
// this site created, and every composition, residual read and withdrawal
// compares the path against it. The record is written only by the trusted
// composition, inside a Core transaction, in one order:
//   - a ledger found at the path before Core knows any (an old or foreign
//     ledger, never created under an intent) is recorded as blocked, with its
//     physical identity and a content digest, and nothing composes on it. The
//     block is never lifted by this site: what the file holds now (empty,
//     unreadable, another kind of file) proves nothing about what it held, so
//     the record only accumulates observations, and leaving the path free
//     again changes nothing;
//   - a creation intent is persisted first, then the exclusively created
//     temporary ledger's physical identity is recorded, and only then is it
//     installed at the path by a non-overwriting atomic publish; the identity
//     is fixed (published) in Core before any route opens the file;
//   - once fixed, the record never changes: a missing or different file at the
//     path is refused, never adopted, never removed.
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const claudeLedgerKey = "claudeLedger";
const hex64 = /^[a-f0-9]{64}$/;
const epochMs = (v) => Number.isSafeInteger(v) && v >= 1;
const plain = (v) =>
  v && typeof v === "object" && !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype;
const handoverId = (v) =>
  typeof v === "string" && v.trim() && v.isWellFormed() && !v.includes("\0") &&
  Buffer.byteLength(v) <= 512 && !/[\x00-\x1f\x7f-\x9f]/u.test(v) &&
  v.trim() === v;
// The temporary ledger is created beside the official path, under a name only
// this module coins, so a later run can tell it from anything else.
export const claudeLedgerTempName =
  /^managed-claude\.sqlite\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
// Observations of a blocked path accumulate up to this many; beyond it the
// path stays blocked and nothing more is recorded.
export const claudeLedgerHistoryCap = 64;
const invalid = () =>
  Object.assign(new TypeError("Invalid Claude ledger identity"), {
    code: "CLAUDE_LEDGER_IDENTITY_INVALID",
  });

const phaseOf = (record) =>
  !record ? "unregistered"
  : record.intent ? "intent"
  : record.fileId ? "fixed"
  : "blocked";
// unregistered | blocked | intent | fixed, read from a Core snapshot.
export const claudeLedgerPhase = (state) => phaseOf(state?.[claudeLedgerKey]);
// The fixed identity, or null while nothing is fixed.
export const claudeLedgerFileId = (state) => state?.[claudeLedgerKey]?.fileId ?? null;
// The last observation of a blocked path, or null while nothing is blocked.
export const claudeLedgerBlocked = (state) =>
  claudeLedgerPhase(state) === "blocked" ? state[claudeLedgerKey].history.at(-1) : null;
// The handover projects Core's record names: every entry's handover (a
// blocked observation, a fix) and the pending intent's. These are the
// bindings the ledger at the path was ever composed for, by Core's own word —
// what a reader that cannot open the path fences, and nothing else.
export const claudeLedgerHandoverProjects = (state) => {
  const record = state?.[claudeLedgerKey];
  if (!record || claudeLedgerPhase(state) === "unregistered") return [];
  const named = new Set(
    (Array.isArray(record.history) ? record.history : [])
      .map((entry) => entry?.handover)
      .filter((v) => typeof v === "string" && v),
  );
  if (record.intent && typeof record.intent.handover === "string")
    named.add(record.intent.handover);
  return [...named];
};

function validateHistory(record) {
  if (!Array.isArray(record.history) || record.history.length > claudeLedgerHistoryCap)
    throw invalid();
  for (const [i, entry] of record.history.entries()) {
    if (!plain(entry) || !epochMs(entry.at) || !handoverId(entry.handover)) throw invalid();
    const keys = Reflect.ownKeys(entry);
    if (entry.kind === "blocked") {
      if (
        keys.length !== 7 || !["kind", "at", "handover", "fileId", "kindOfFile", "empty", "digest"].every((k) =>
          Object.hasOwn(entry, k),
        ) ||
        !(entry.fileId === null || hex64.test(entry.fileId)) ||
        !["ledger", "other"].includes(entry.kindOfFile) ||
        !(entry.empty === null || typeof entry.empty === "boolean") ||
        !(entry.digest === null || hex64.test(entry.digest))
      )
        throw invalid();
    } else if (entry.kind === "created") {
      if (
        keys.length !== 5 ||
        !["kind", "at", "handover", "generation", "fileId"].every((k) => Object.hasOwn(entry, k)) ||
        !hex64.test(entry.generation ?? "") ||
        !hex64.test(entry.fileId ?? "")
      )
        throw invalid();
    } else throw invalid();
    // Observations come first and together, and are never followed by a
    // creation: a blocked path is never created under an intent. One creation
    // closes the record.
    if (i > 0 && ((entry.kind === "blocked" && record.history[i - 1].kind !== "blocked") || entry.kind === "created"))
      throw invalid();
  }
}

/**
 * Core validation, additive to the existing rules. Phases:
 *  - blocked: a non-empty history of blocked observations; no generation, no
 *    intent — never lifted;
 *  - intent: a generation and an intent { generation, at, handover, temps }
 *    whose temps record every temporary ledger created under it (in order);
 *    history is empty;
 *  - fixed: a generation and the fixed fileId equal to the single creation
 *    entry; history is exactly that entry; no intent.
 * Transitions against the prior state: a block may be re-observed; an intent
 * may record one more temp or become fixed with the last temp's identity; a
 * fixed record never changes; the record never disappears. Every phase may be
 * carried unchanged through an unrelated write.
 */
export function validateClaudeLedgerIdentity(state, before) {
  const record = state[claudeLedgerKey];
  const previous = before?.[claudeLedgerKey];
  if (record === undefined) {
    if (previous !== undefined) throw invalid();
    return;
  }
  const phase = phaseOf(record);
  const expected =
    phase === "blocked" ? ["version", "history"]
    : phase === "intent" ? ["version", "history", "generation", "intent"]
    : ["version", "history", "generation", "fileId"];
  if (
    !plain(record) ||
    Reflect.ownKeys(record).length !== expected.length ||
    !expected.every((k) => Object.hasOwn(record, k)) ||
    record.version !== 1 ||
    (phase === "blocked" && record.history.length === 0) ||
    (phase !== "blocked" && !hex64.test(record.generation ?? "")) ||
    (phase === "fixed" && !hex64.test(record.fileId ?? ""))
  )
    throw invalid();
  validateHistory(record);
  const kinds = record.history.map((e) => e.kind);
  if (phase === "blocked" && !kinds.every((k) => k === "blocked")) throw invalid();
  if (phase === "fixed") {
    const creation = record.history.at(-1);
    if (
      record.history.length !== 1 ||
      creation.kind !== "created" ||
      creation.generation !== record.generation ||
      creation.fileId !== record.fileId
    )
      throw invalid();
  }
  if (phase === "intent") {
    const intent = record.intent;
    if (
      !plain(intent) ||
      Reflect.ownKeys(intent).length !== 4 ||
      !["generation", "at", "handover", "temps"].every((k) => Object.hasOwn(intent, k)) ||
      intent.generation !== record.generation ||
      !epochMs(intent.at) ||
      !handoverId(intent.handover) ||
      !Array.isArray(intent.temps) ||
      intent.temps.length > 16 ||
      kinds.length !== 0
    )
      throw invalid();
    for (const temp of intent.temps)
      if (
        !plain(temp) ||
        Reflect.ownKeys(temp).length !== 3 ||
        !["name", "fileId", "at"].every((k) => Object.hasOwn(temp, k)) ||
        typeof temp.name !== "string" ||
        !claudeLedgerTempName.test(temp.name) ||
        !hex64.test(temp.fileId ?? "") ||
        !epochMs(temp.at)
      )
        throw invalid();
  }
  if (!previous) return;
  const priorPhase = phaseOf(previous);
  if (
    previous.history.length > record.history.length ||
    !isDeepStrictEqual(record.history.slice(0, previous.history.length), previous.history)
  )
    throw invalid();
  const appended = record.history.slice(previous.history.length);
  // A record is also carried unchanged through any unrelated Core write (other
  // projects keep committing while a path is blocked or an intent is pending);
  // what a write may never do is shape the record any other way.
  if (priorPhase === "blocked") {
    if (phase !== "blocked" || appended.length > 1 || appended.some((e) => e.kind !== "blocked"))
      throw invalid();
  } else if (priorPhase === "intent") {
    if (record.generation !== previous.generation) throw invalid();
    const { temps, ...rest } = record.intent ?? {};
    const { temps: oldTemps, ...oldRest } = previous.intent;
    if (phase === "intent") {
      if (
        !isDeepStrictEqual(rest, oldRest) ||
        temps.length < oldTemps.length ||
        temps.length > oldTemps.length + 1 ||
        !isDeepStrictEqual(temps.slice(0, oldTemps.length), oldTemps)
      )
        throw invalid();
    } else if (phase === "fixed") {
      const last = oldTemps.at(-1);
      if (
        !last ||
        appended.length !== 1 ||
        appended[0].kind !== "created" ||
        appended[0].fileId !== last.fileId ||
        appended[0].handover !== previous.intent.handover
      )
        throw invalid();
    } else throw invalid();
  } else if (!isDeepStrictEqual(record, previous)) throw invalid();
}

export const newClaudeLedgerGeneration = () => randomBytes(32).toString("hex");
// Trusted composition, inside a Core transaction: record what was found at the
// ledger path before Core knew any ledger there. Observations are appended,
// so a swapped file leaves a trail; the caller appends only an observation
// that differs from the last one.
export function blockUnverifiedClaudeLedger(state, observation) {
  const record = state[claudeLedgerKey];
  if (record && phaseOf(record) !== "blocked") throw invalid();
  if (record?.history.length >= claudeLedgerHistoryCap) throw invalid();
  const entry = {
    kind: "blocked",
    at: observation.at,
    handover: observation.handover,
    fileId: observation.fileId ?? null,
    kindOfFile: observation.kindOfFile,
    empty: observation.empty ?? null,
    digest: observation.digest ?? null,
  };
  if (!record) state[claudeLedgerKey] = { version: 1, history: [entry] };
  else record.history.push(entry);
  return entry;
}
// Trusted composition, inside a Core transaction: the creation intent,
// persisted before any temporary ledger is created. Only a site Core knows
// no ledger at the path may begin one.
export function beginClaudeLedgerIntent(state, { at, handover }) {
  if (!epochMs(at) || !handoverId(handover)) throw invalid();
  if (state[claudeLedgerKey]) throw invalid();
  const generation = newClaudeLedgerGeneration();
  state[claudeLedgerKey] = {
    version: 1,
    generation,
    intent: { generation, at, handover, temps: [] },
    history: [],
  };
  return state[claudeLedgerKey].intent;
}
// Trusted composition, inside a Core transaction: the temporary ledger's
// physical identity, persisted before it is installed at the path.
export function recordClaudeLedgerTemp(state, { name, fileId, at }) {
  const record = state[claudeLedgerKey];
  if (
    !record ||
    phaseOf(record) !== "intent" ||
    typeof name !== "string" ||
    !claudeLedgerTempName.test(name) ||
    !hex64.test(fileId ?? "") ||
    !epochMs(at)
  )
    throw invalid();
  const temp = { name, fileId, at };
  record.intent.temps.push(temp);
  return temp;
}
// Trusted composition, inside a Core transaction: the identity is fixed to
// the last recorded temporary ledger's — the file now installed at the path.
export function fixClaudeLedgerIdentity(state, { at }) {
  const record = state[claudeLedgerKey];
  const last = record?.intent?.temps.at(-1);
  if (!last || !epochMs(at)) throw invalid();
  record.fileId = last.fileId;
  record.history.push({
    kind: "created",
    at,
    handover: record.intent.handover,
    generation: record.generation,
    fileId: last.fileId,
  });
  delete record.intent;
  return record.fileId;
}
