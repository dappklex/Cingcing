// Read-only, row-by-row dump of a SQLite ledger, for before/after comparison
// of what a deactivation or a rollback left behind. Opens the file read-only
// and never writes, migrates or journals: a dump never changes its subject.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export function fileIdentity(path) {
  const s = lstatSync(path, { bigint: true });
  return [s.dev, s.ino, s.birthtimeNs].join("/");
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// Every user table, every row, in physical order, as plain objects. Columns
// are kept verbatim (BigInt stays BigInt) so a changed cell is a diff.
export function dumpSqlite(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    const out = { user_version: db.prepare("PRAGMA user_version").get().user_version, tables: {} };
    for (const name of tables) {
      const quoted = '"' + name.replaceAll('"', '""') + '"';
      let rows;
      try {
        rows = db.prepare(`SELECT rowid AS _rowid_, * FROM ${quoted} ORDER BY rowid`).all();
      } catch {
        rows = db.prepare(`SELECT * FROM ${quoted}`).all();
      }
      out.tables[name] = rows.map((r) => ({ ...r }));
    }
    return out;
  } finally {
    db.close();
  }
}

// Physical identity (device/inode/birth), byte digest and the row-by-row dump.
// A replaced file changes identity; a rewritten one changes the digest; a
// changed row shows up in the dump even when identity and digest are equal.
export function ledgerSnapshot(path) {
  return {
    identity: fileIdentity(path),
    sha: sha256File(path),
    size: lstatSync(path).size,
    ...dumpSqlite(path),
  };
}
