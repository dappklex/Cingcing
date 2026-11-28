// The Claude ledger (managed-claude.sqlite) beside Core's, at the publisher's
// seal, seal-rollback and reconcile. Verified read-only by what the file
// physically is — the fallback entry's own criteria (owner-pilot-fallback.mjs,
// verifyClaudeLedgerFile): full integrity, this route's structure, the
// claimed-source tables answering — and against Core's fixed identity. The copy
// the publisher takes is evidence and controlled recovery input only: it is
// recorded under the live file's identity, never its own, and nothing here ever
// replaces the file at the path.
import { constants, copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import {
  claudeLedgerFileId,
  claudeLedgerPhase,
} from "../../src/managed-claude-ledger-identity.mjs";
import { absent, identity, need, sha } from "./owner-pilot-site.mjs";

export const claudeLedgerName = "managed-claude.sqlite";
export const claudeLedgerFile = (stateDir) => join(stateDir, claudeLedgerName);
const sidecars = (file) => ["-wal", "-shm", "-journal"].every((suffix) => absent(file + suffix));

/**
 * Read-only: a sqlite database that passes full integrity and carries the
 * conversation structure this route's writer creates, with the claimed-source
 * tables the rollback's denials live in. The file's size is never proof.
 */
export function verifyClaudeLedgerFile(file) {
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    need(
      db.prepare("PRAGMA quick_check").get().quick_check === "ok" &&
        !db.prepare("PRAGMA foreign_key_check").get(),
      "Claude ledger integrity failed",
    );
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((row) => row.name),
    );
    need(
      [
        "agents",
        "channels",
        "conversations",
        "messages",
        "claude_dm_sources",
        "claude_fenced_sources",
        "claude_withdrawn_turns",
      ].every((name) => tables.has(name)),
      "Claude ledger structure is not this route's ledger",
    );
    for (const name of ["claude_dm_sources", "claude_fenced_sources", "claude_withdrawn_turns"])
      db.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Claude ledger")) throw error;
    throw Error("Claude ledger cannot be read as a database");
  } finally {
    db?.close();
  }
}

/**
 * The Claude ledger at the path against Core's record, read-only: null when the
 * path is free and Core knows no ledger there. A path Core still records with
 * no file, a file Core did not fix, a journal beside it or a file that is not an
 * intact ledger of this route each refuse.
 */
export function claudeLedgerAt({ stateDir, core }) {
  const file = claudeLedgerFile(stateDir);
  const live = absent(file) ? null : identity(file);
  if (!live) {
    need(claudeLedgerPhase(core) === "unregistered", "Claude ledger is gone while Core still records it");
    return null;
  }
  need(
    claudeLedgerPhase(core) === "fixed" && claudeLedgerFileId(core) === sha(live),
    "Claude ledger is not the file Core fixed",
  );
  need(sidecars(file), "Claude ledger snapshot is not standalone");
  verifyClaudeLedgerFile(file);
  need(identity(file) === live, "Claude ledger changed during verification");
  return { identity: live, fileId: sha(live) };
}

/**
 * The seal before the candidate runs: prepare's record decides what may be at
 * the path. No ledger staged means the path is free (anything there appeared
 * before any candidate of this release and nobody can attribute it); a staged
 * identity means that very file, then verified as above.
 */
export function sealedClaudeLedger({ stateDir, claudeLedgerId, core }) {
  need(
    claudeLedgerId === null || typeof claudeLedgerId === "string",
    "Unstaged Claude ledger requires a re-staged release",
  );
  const live = absent(claudeLedgerFile(stateDir)) ? null : identity(claudeLedgerFile(stateDir));
  if (claudeLedgerId === null)
    need(!live, "Claude ledger appeared before the seal; re-stage the release");
  else {
    need(live, "Old Claude ledger is gone since prepare");
    need(live === claudeLedgerId, "Old Claude ledger replaced since prepare");
  }
  return claudeLedgerAt({ stateDir, core });
}

/**
 * The paired copy beside Core's files: the live file's bytes, recorded under
 * the live file's identity — a copy is another file and is never a ledger's
 * identity. Never overwrites; the live file must still be the sealed one.
 */
export function copyClaudeLedgerBackup(stateDir, backupDir, sealed) {
  const file = claudeLedgerFile(stateDir);
  const copy = join(backupDir, claudeLedgerName);
  copyFileSync(file, copy, constants.COPYFILE_EXCL);
  const digest = sha(readFileSync(copy));
  need(
    identity(file) === sealed.identity && sha(readFileSync(file)) === digest,
    "Claude ledger changed during backup",
  );
  return { file: claudeLedgerName, identity: sealed.identity, fileId: sealed.fileId, sha256: digest };
}

// The rows a rollback must preserve, by the key the table is unique under.
const retainedTables = [
  ["claude_dm_sources", ["project", "message_id"]],
  ["claude_fenced_sources", ["project", "message_id"]],
  ["claude_withdrawn_turns", ["project", "turn_id"]],
  ["messages", ["id"]],
  ["tasks", ["id"]],
];

/**
 * After the rollback: Core's record of the ledger is unchanged, the handover
 * record only ever grows (the sealed decisions are a prefix), and every row the
 * sealed copy holds — old claims, fenced sources, withdrawn turns, messages and
 * their known or unknown receipts — is still in the live ledger unchanged. The
 * live file is the sealed one (same identity; its bytes may differ by the
 * fallback writer's header-only write), the copy the sealed bytes. Returns the
 * retention counts; writes nothing.
 */
export function claudeLedgerRetention({ stateDir, stage, current, post }) {
  const handoff = JSON.parse(readFileSync(join(stage, "postpilot-backup", "handoff.json"), "utf8"));
  need(Object.hasOwn(handoff, "claudeLedger"), "Sealed handoff carries no Claude ledger record");
  const sealed = handoff.claudeLedger;
  need(isDeepStrictEqual(current.claudeLedger, post.claudeLedger), "Claude ledger record changed");
  const before = post.ownerPilotClaudeHandover;
  const now = current.ownerPilotClaudeHandover;
  need(
    !before ||
      (now?.version === before.version &&
        now.projectId === before.projectId &&
        Array.isArray(now.handovers) &&
        now.handovers.length >= before.handovers.length &&
        isDeepStrictEqual(now.handovers.slice(0, before.handovers.length), before.handovers)),
    "Claude handover record lost a retained decision",
  );
  need(before || !now, "Claude handover appeared after the seal");
  const claudeHandoversRetained = before ? before.handovers.length : 0;
  const file = claudeLedgerFile(stateDir);
  const live = absent(file) ? null : identity(file);
  if (sealed === null) {
    need(!live, "Claude ledger appeared after the seal");
    return { claudeLedger: null, claudeHandoversRetained };
  }
  need(live, "Claude ledger is gone since the seal");
  need(live === sealed.identity, "Claude ledger replaced since the seal");
  const copy = join(stage, "postpilot-backup", claudeLedgerName);
  need(sha(readFileSync(copy)) === sealed.sha256, "Sealed Claude ledger copy changed");
  verifyClaudeLedgerFile(file);
  const db = new DatabaseSync(file, { readOnly: true });
  const backup = new DatabaseSync(copy, { readOnly: true });
  const counts = {};
  try {
    for (const [table, keys] of retainedTables) {
      const rows = backup.prepare(`SELECT * FROM "${table}"`).all();
      const lookup = db.prepare(
        `SELECT * FROM "${table}" WHERE ${keys.map((key) => `"${key}"=?`).join(" AND ")}`,
      );
      for (const row of rows) {
        const match = lookup.get(...keys.map((key) => row[key]));
        need(match, "Missing retained Claude ledger row");
        for (const key of Object.keys(row))
          if (row[key] !== null)
            need(isDeepStrictEqual(match[key], row[key]), "Retained Claude ledger row changed");
      }
      counts[table] = rows.length;
    }
  } finally {
    db.close();
    backup.close();
  }
  return {
    claudeLedger: {
      sameFile: true,
      bytesUnchanged: sha(readFileSync(file)) === sealed.sha256,
      claudeDmSources: counts.claude_dm_sources,
      claudeFencedSources: counts.claude_fenced_sources,
      claudeWithdrawnTurns: counts.claude_withdrawn_turns,
      claudeMessages: counts.messages,
      claudeTasks: counts.tasks,
    },
    claudeHandoversRetained,
  };
}
