// The Claude ledger's identity procedure: what the trusted composition does
// with Core's record (managed-claude-ledger-identity.mjs) and the file at the
// ledger path, in the one order Core records it:
//   A. a creation intent is persisted (Core knows no ledger at the path);
//   -  a temporary ledger is created exclusively beside the path, built and
//      synced, and its physical identity recorded in Core (B) before ...
//   -  ... it is installed at the path by a non-overwriting atomic publish,
//      verified there against the recorded identity, its temporary name
//      unlinked, and the identity fixed in Core (C) — all before any route
//      opens the file for writing.
// Nothing here adopts a file Core did not record, and nothing here deletes
// one: the only name this module unlinks is the temporary ledger it coined,
// after that very file is installed at the path and verified. A path that
// held anything before Core knew a ledger is recorded as blocked and stays
// blocked: what the file holds now proves nothing about what it held.
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ConversationStore, fileIdentity } from "./conversation-store.mjs";
import {
  beginClaudeLedgerIntent,
  blockUnverifiedClaudeLedger,
  claudeLedgerBlocked,
  claudeLedgerFileId,
  claudeLedgerHistoryCap,
  claudeLedgerPhase,
  fixClaudeLedgerIdentity,
  recordClaudeLedgerTemp,
} from "./managed-claude-ledger-identity.mjs";

// Every typed refusal of this procedure. A composition refused with one of
// these isolates the Claude route alone; everything else is a composition
// failure as before.
export const claudeLedgerRefusals = Object.freeze([
  "claude_handover_ledger_untrusted",
  "claude_handover_ledger_blocked",
  "claude_handover_ledger_pending",
  "claude_handover_ledger_unconfirmed",
  "claude_handover_ledger_replaced",
  "claude_handover_ledger_damaged",
]);
export const isClaudeLedgerRefusal = (error) =>
  claudeLedgerRefusals.includes(error?.code);
const refusal = (code, message, detail) =>
  Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });

// What the file Core fixed must still hold before anything opens it for
// writing: this build's ledger — a non-empty SQLite database carrying the
// schema this build's constructor builds, intact. Core's record says which
// file; this says whether that file still holds a ledger. A read-only
// connection checks it (no chmod, no schema creation, no migration, not a
// byte written), so a file that fails any of it is refused as damaged before
// the read-write constructor is reached: that constructor initializes an
// empty file in place, and every claimed source would run again. What this
// cannot see is a file rewritten in place with a valid structure — the
// boundary the release notes keep.
const claudeLedgerTables = Object.freeze([
  "agents", "channels", "conversations", "messages", "tasks",
  "owned_sessions", "managed_turns", "managed_receipts", "managed_results", "managed_outbox",
  "managed_enrollments", "managed_launches", "managed_workspace_reservations",
  "managed_processes", "managed_dispatches", "managed_dispatch_targets",
  "managed_enrollment_lifecycle", "managed_send_targets", "managed_deliveries",
  "managed_delivery_capacity", "managed_restricted_logins",
  "claude_dm_sources", "claude_fenced_sources", "claude_withdrawn_turns",
]);
// The schema version this build's constructor leaves: its last migration's.
const claudeLedgerSchemaVersion = 6;
const sqliteHeader = Buffer.from("SQLite format 3\0", "latin1");
const sqliteReasons = Object.freeze({ 11: "integrity", 14: "unreadable", 26: "not_a_database" });

/**
 * Checks the file at the path read only: it must be the file Core fixed (the
 * caller's identity check, repeated here against nothing else), non-empty, an
 * SQLite database, of this build's schema (its version and every table the
 * constructor builds) and intact. Throws the typed refusal
 * `claude_handover_ledger_damaged` (detail.reason says which check failed)
 * otherwise; a path that holds nothing is Core's `replaced`.
 */
export function claudeLedgerStructure(file) {
  const damaged = (reason, detail) =>
    refusal(
      "claude_handover_ledger_damaged",
      `The file Core fixed at the Claude ledger path no longer holds an intact ledger of this product's schema (${reason}); put the original content back`,
      { reason, ...detail },
    );
  let size;
  try {
    size = lstatSync(file, { bigint: true }).size;
  } catch (error) {
    if (error.code === "ENOENT")
      throw refusal(
        "claude_handover_ledger_replaced",
        "The Claude ledger at the path is not the file Core fixed; put the original back",
      );
    throw error;
  }
  if (size === 0n) throw damaged("empty");
  let fd;
  try {
    fd = openSync(file, "r");
    const header = Buffer.alloc(16);
    if (readSync(fd, header, 0, 16, 0) !== 16 || !header.equals(sqliteHeader))
      throw damaged("not_a_database");
  } catch (error) {
    if (error?.code === "claude_handover_ledger_damaged") throw error;
    throw damaged("unreadable", { error: error.message });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const { user_version } = db.prepare("PRAGMA user_version").get();
    if (user_version !== claudeLedgerSchemaVersion)
      throw damaged("schema", { version: user_version });
    const present = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name),
    );
    const missing = claudeLedgerTables.filter((name) => !present.has(name));
    if (missing.length) throw damaged("schema", { missing });
    const findings = db
      .prepare("PRAGMA integrity_check")
      .all()
      .map((row) => Object.values(row)[0]);
    if (findings.length !== 1 || findings[0] !== "ok")
      throw damaged("integrity", { findings: findings.slice(0, 5) });
  } catch (error) {
    if (error?.code === "claude_handover_ledger_damaged") throw error;
    throw damaged(sqliteReasons[error?.errcode] ?? "unreadable", { error: error.message });
  } finally {
    db?.close();
  }
}

// The physical identity of the regular file at a path, or null: absent, or
// not a regular file (a directory, a symlink, a device).
export function claudeLedgerPathIdentity(file) {
  let stat;
  try {
    stat = lstatSync(file, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  return fileIdentity(stat) ?? null;
}

const fsyncPath = (path) => {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

// What is at a path Core never verified — an observation for the record, and
// nothing more: it describes the file, it never vouches for it.
async function observeUnverified(file, handover, at) {
  let stat;
  try {
    stat = lstatSync(file, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const observation = {
    at,
    handover,
    fileId: fileIdentity(stat) ?? null,
    kindOfFile: "other",
    empty: null,
    digest: null,
  };
  if (!observation.fileId) return observation;
  try {
    observation.digest = createHash("sha256").update(await readFile(file)).digest("hex");
  } catch {
    // Unreadable: recorded without a digest.
  }
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name);
    if (!tables.includes("conversations")) return observation;
    observation.kindOfFile = "ledger";
    let empty = true;
    for (const name of tables) {
      const { count } = db
        .prepare(`SELECT COUNT(*) AS count FROM "${name.replaceAll('"', '""')}"`)
        .get();
      if (count > 0) empty = false;
    }
    observation.empty = empty;
  } catch {
    // Not readable as this product's ledger: recorded as other.
  } finally {
    db?.close();
  }
  return observation;
}
const sameObservation = (a, b) =>
  a && b &&
  a.fileId === b.fileId &&
  a.kindOfFile === b.kindOfFile &&
  a.empty === b.empty &&
  a.digest === b.digest;

// A Core transaction that must have happened: one the shutdown fenced resolves
// without an outcome, which is no record at all.
async function record(core, change) {
  if (typeof core.transact !== "function")
    throw new TypeError("Core store required: the Claude ledger identity is recorded in Core");
  const result = await core.transact(change);
  if (result === undefined)
    throw refusal(
      "claude_handover_ledger_pending",
      "The Core transaction recording the Claude ledger identity did not commit",
    );
  return result;
}

// B and the publish of a temporary ledger whose identity Core holds: install
// it at the path without ever overwriting, verify the installed file against
// the recorded identity, remove the coined name, and fix the identity in Core
// — the identity is re-verified inside the fixing transaction, against the
// file actually at the path.
async function publishAndFix({ file, dir, core, temp, crash, installed }) {
  const tempPath = join(dir, temp.name);
  if (!installed) {
    if (claudeLedgerPathIdentity(tempPath) !== temp.fileId)
      throw refusal(
        "claude_handover_ledger_unconfirmed",
        "The temporary ledger Core recorded is no longer the file under its name",
        { temp: temp.name },
      );
    try {
      linkSync(tempPath, file);
    } catch (error) {
      if (error.code === "EEXIST")
        throw refusal(
          "claude_handover_ledger_replaced",
          "A file appeared at the Claude ledger path before the recorded ledger was installed",
          { temp: temp.name },
        );
      throw error;
    }
    fsyncPath(dir);
    crash?.("published");
  }
  // The identity race: whatever is at the path now, and under the coined name
  // now, must still be the recorded file — nothing else is ever unlinked.
  if (claudeLedgerPathIdentity(file) !== temp.fileId)
    throw refusal(
      "claude_handover_ledger_replaced",
      "The file at the Claude ledger path is not the ledger Core recorded",
      { temp: temp.name },
    );
  if (claudeLedgerPathIdentity(tempPath) === temp.fileId) {
    unlinkSync(tempPath);
    fsyncPath(dir);
  }
  crash?.("installed");
  const fileId = await record(core, (draft) => {
    if (claudeLedgerPathIdentity(file) !== temp.fileId)
      throw refusal(
        "claude_handover_ledger_replaced",
        "The file at the Claude ledger path changed before its identity was fixed",
        { temp: temp.name },
      );
    return fixClaudeLedgerIdentity(draft, { at: Date.now() });
  });
  crash?.("fixed");
  return { phase: "fixed", fileId };
}

async function createTempAndFix({ file, dir, core, crash }) {
  const name = `managed-claude.sqlite.${randomUUID()}.tmp`;
  const tempPath = join(dir, name);
  closeSync(openSync(tempPath, "wx", 0o600));
  const built = new ConversationStore(tempPath, { claudeRouting: true });
  let fileId;
  try {
    fileId = built.ledgerFileId;
  } finally {
    built.close();
  }
  if (!fileId)
    throw refusal(
      "claude_handover_ledger_pending",
      "The temporary Claude ledger has no physical identity on this filesystem",
      { temp: name },
    );
  fsyncPath(tempPath);
  fsyncPath(dir);
  crash?.("created");
  const temp = await record(core, (draft) =>
    recordClaudeLedgerTemp(draft, { name, fileId, at: Date.now() }),
  );
  crash?.("recorded");
  return publishAndFix({ file, dir, core, temp, crash, installed: false });
}

/**
 * Brings the ledger path to the one state a route may open: Core's fixed
 * identity, and that very file at the path — still holding an intact ledger
 * of this build's schema, checked read only (`claudeLedgerStructure`); the
 * same file emptied or overwritten in place is refused as damaged, and no
 * read-write constructor ever opens it. `handover` is the anchor project
 * of a handover decision in effect — only that composition may create the
 * ledger, or record what it found unverified; every other composition
 * verifies against the record and never creates or adopts anything once Core
 * knows a ledger at the path (the strict rule: a registered site's ordinary
 * entry is isolated alone, other projects keep serving). An unregistered
 * site without a handover keeps the ordinary entry's existing behavior.
 * `crash` is the test hook standing for a process death at each step.
 */
export async function ensureClaudeLedger({ file, core, handover = null, crash }) {
  if (typeof file !== "string" || !file)
    throw new TypeError("Claude ledger path required");
  if (!core || typeof core.snapshot !== "function")
    throw new TypeError("Core store required");
  const dir = dirname(file);
  const state = core.snapshot();
  const phase = claudeLedgerPhase(state);
  const at = Date.now();
  if (phase === "unregistered") {
    if (!handover) return { phase: "unregistered", fileId: null };
    const observation = await observeUnverified(file, handover, at);
    if (observation) {
      await record(core, (draft) => blockUnverifiedClaudeLedger(draft, observation));
      throw refusal(
        "claude_handover_ledger_untrusted",
        "A ledger Core never verified is at the Claude ledger path; recorded as blocked, nothing composes on it",
        { observation },
      );
    }
    await record(core, (draft) => beginClaudeLedgerIntent(draft, { at, handover }));
    crash?.("intent");
    return createTempAndFix({ file, dir, core, crash });
  }
  if (phase === "blocked") {
    // A later observation only adds to the trail; it lifts nothing, and a
    // path that is free again changes nothing.
    if (handover) {
      const last = claudeLedgerBlocked(state);
      const observation = await observeUnverified(file, handover, at);
      if (
        observation &&
        !sameObservation(observation, last) &&
        state.claudeLedger.history.length < claudeLedgerHistoryCap
      )
        await record(core, (draft) => blockUnverifiedClaudeLedger(draft, observation));
    }
    const history = core.snapshot().claudeLedger.history;
    throw refusal(
      "claude_handover_ledger_blocked",
      "The Claude ledger path is blocked by Core's record: nothing composes, creates or adopts there (an authorized recovery flow is required)",
      { observations: history.length, last: history.at(-1) },
    );
  }
  if (phase === "intent") {
    if (!handover)
      throw refusal(
        "claude_handover_ledger_pending",
        "Core holds a Claude ledger creation intent; only the handover's composition may continue it",
      );
    const temps = state.claudeLedger.intent.temps;
    const temp = temps.at(-1) ?? null;
    const present = claudeLedgerPathIdentity(file);
    if (present) {
      if (temp && present === temp.fileId) {
        // The publish happened and the fix did not: the path holds the
        // recorded file, so the fix is all that remains — once that file
        // still holds the ledger it was built as (read only, nothing written).
        claudeLedgerStructure(file);
        return publishAndFix({ file, dir, core, temp, crash, installed: true });
      }
      throw refusal(
        temp ? "claude_handover_ledger_replaced" : "claude_handover_ledger_unconfirmed",
        "A file Core never recorded is at the Claude ledger path",
        { temp: temp?.name ?? null },
      );
    }
    // Only an intent that never recorded a temporary ledger may create one:
    // a recorded file missing from both its places is kept as evidence, never
    // replaced by a new ledger.
    if (temp) {
      if (claudeLedgerPathIdentity(join(dir, temp.name)) !== temp.fileId)
        throw refusal(
          "claude_handover_ledger_unconfirmed",
          "The temporary ledger Core recorded is not at its path as recorded; kept as evidence, nothing is created in its place",
          { temp: temp.name },
        );
      return publishAndFix({ file, dir, core, temp, crash, installed: false });
    }
    return createTempAndFix({ file, dir, core, crash });
  }
  const fileId = claudeLedgerFileId(state);
  if (claudeLedgerPathIdentity(file) !== fileId)
    throw refusal(
      "claude_handover_ledger_replaced",
      "The Claude ledger at the path is not the file Core fixed; put the original back",
      { fileId },
    );
  // The same file, read only, must still hold the ledger it was fixed as:
  // the same file emptied or overwritten in place keeps its identity and
  // nothing else — refused as damaged, before any read-write open.
  claudeLedgerStructure(file);
  return { phase: "fixed", fileId };
}

/**
 * What a reader of the ledger path may trust, from a Core snapshot: the file
 * at the path is the one Core fixed (fileId), or nothing (code says why).
 * An unregistered site reads as before (fileId null, code null).
 */
export function claudeLedgerTrust(state, file) {
  const phase = claudeLedgerPhase(state);
  if (phase === "unregistered") return { phase, fileId: null, code: null };
  const fileId = phase === "fixed" ? claudeLedgerFileId(state) : null;
  if (fileId && claudeLedgerPathIdentity(file) === fileId)
    return { phase, fileId, code: null };
  return {
    phase,
    fileId: null,
    code:
      phase === "fixed" ? "claude_handover_ledger_replaced"
      : phase === "blocked" ? "claude_handover_ledger_blocked"
      : "claude_handover_ledger_pending",
  };
}

export const claudeLedgerUntrusted = (detail) =>
  refusal(
    "claude_handover_ledger_untrusted",
    "No Claude ledger Core fixed is available; the withdrawal has nothing it can confirm a drain from",
    detail,
  );
