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

// A whole row, NULLs included: the default, and what a sealed sent or uncertain
// receipt, a completed turn, a dispatch, a result or a receipt always gets.
const changed = "Retained Claude ledger row changed";
const same = (before, after) => (isDeepStrictEqual(before, after) ? null : changed);
const isValue = (v) => v !== null && v !== undefined;
const reasons = ["submission_unknown", "connection_lost", "restart_unreconciled"];

// Exactly `columns` may differ, each only along one of its listed moves; every
// other column stays as sealed. A move is [from, to]; `to` may be a predicate.
// A column's entry is one move or a list of alternative moves.
function moves(columns) {
  return (before, after) => {
    for (const key of Object.keys(before)) {
      const entry = columns[key];
      if (!entry) {
        if (!isDeepStrictEqual(before[key], after[key])) return changed;
        continue;
      }
      const alternatives = Array.isArray(entry[0]) ? entry : [entry];
      const ok = alternatives.some(
        ([from, to]) =>
          isDeepStrictEqual(before[key], from) &&
          (typeof to === "function" ? to(after[key]) : isDeepStrictEqual(after[key], to)),
      );
      if (!ok) return changed;
    }
    return null;
  };
}
const fromNull = [null, isValue];
const keep = (v) => [v, v];

// The managed route's own forward transitions, each exactly as the product
// writes it (managed-outbound-store.mjs, conversation-store.mjs,
// managed-executor-store.mjs): the state and the columns that move with it, in
// one statement. A step back, a change without its companions, a terminal row
// rewritten — none of these is the product's and none is retained.
const deliveries = (before, after) => {
  if (before.state === after.state && isDeepStrictEqual(before, after)) return null;
  const attempt = { attempt_id: fromNull, attempted_at: [null, (w) => typeof w === "number" && w > 0] };
  switch (before.state) {
    case "pending":
      if (after.state === "sending") return moves({ state: [["pending", "sending"]], ...attempt })(before, after);
      if (after.state === "uncertain") return moves({ state: [["pending", "uncertain"]], blocked_code: [keep(before.blocked_code), fromNull] })(before, after);
      return changed;
    case "sending":
      if (after.state === "sent")
        return moves({
          state: [["sending", "sent"]],
          external_message_id: fromNull,
          receipt_id: fromNull,
          receipt_json: fromNull,
          blocked_code: [keep(before.blocked_code), [before.blocked_code, null]],
        })(before, after);
      if (after.state === "uncertain")
        return moves({ state: [["sending", "uncertain"]], blocked_code: [[null, "INVALID_RESPONSE"], keep(before.blocked_code), fromNull] })(before, after);
      return changed;
    default:
      // sent and uncertain are the receipts: frozen as sealed.
      return changed;
  }
};
const turns = (before, after) => {
  if (isDeepStrictEqual(before, after)) return null;
  // acceptTurn sets provider_turn (the same one, when already there) and its
  // receipt; #terminal writes writer_held=0 whatever it was.
  const accept = (from) =>
    moves({
      status: [[from, "accepted"]],
      provider_turn: [[before.provider_turn, before.provider_turn], fromNull],
      accept_receipt: [[before.accept_receipt, isValue]],
      uncertain_reason: [[before.uncertain_reason, null]],
    })(before, after);
  // #terminal, from accepted or uncertain: completeTurn's completed, or
  // endTurn's failed / interrupted (the worker's own outcome); writer_held=0
  // whatever it was.
  const terminal = (to) =>
    moves({
      status: [[before.status, to]],
      writer_held: [[1, 0], [0, 0]],
      terminal_receipt: [[before.terminal_receipt, isValue]],
      uncertain_reason: [[before.uncertain_reason, null]],
    })(before, after);
  const uncertain = () =>
    moves({ status: [[before.status, "uncertain"]], uncertain_reason: [[before.uncertain_reason, (w) => reasons.includes(w)]] })(before, after) ??
    moves({ status: [[before.status, "uncertain"]], writer_held: [[1, 0]], uncertain_reason: [[before.uncertain_reason, "physical_stop_unreconciled"]] })(before, after) ??
    changed;
  switch (before.status) {
    case "prepared":
      if (after.status === "submitting") return moves({ status: [["prepared", "submitting"]], submission_id: fromNull })(before, after);
      if (after.status === "interrupted") return moves({ status: [["prepared", "interrupted"]], writer_held: [[1, 0]] })(before, after);
      return changed;
    case "submitting":
      if (after.status === "accepted") return accept("submitting");
      return uncertain();
    case "accepted":
      if (["completed", "failed", "interrupted"].includes(after.status)) return terminal(after.status);
      return uncertain();
    case "uncertain":
      if (after.status === "accepted") return accept("uncertain");
      if (["completed", "failed", "interrupted"].includes(after.status)) return terminal(after.status);
      return changed;
    default:
      // completed, failed, interrupted: terminal as sealed.
      return changed;
  }
};
// confirmContract writes contract_receipt; accept/prepare move cursors forward
// only; the physical stop releases the session with a receipt and the epoch+1.
const sessions = (before, after) => {
  if (isDeepStrictEqual(before, after)) return null;
  const released = before.state === "active" && after.state === "released";
  return moves({
    contract_receipt: [keep(before.contract_receipt), fromNull],
    prepared_cursor: [[before.prepared_cursor, (w) => typeof w === "number" && w >= before.prepared_cursor]],
    accepted_cursor: [[before.accepted_cursor, (w) => typeof w === "number" && w >= before.accepted_cursor]],
    ...(released && { state: [["active", "released"]], stop_receipt: fromNull, ownership_epoch: [[before.ownership_epoch, before.ownership_epoch + 1]] }),
  })(before, after);
};
// bindSession sets launch, session, generation and epoch together on an unbound
// dispatch; blockDispatch sets a code once.
const dispatches = (before, after) => {
  if (isDeepStrictEqual(before, after)) return null;
  const unbound = before.launch === null && before.session === null;
  const bound = unbound
    ? moves({ launch: fromNull, session: fromNull, generation: fromNull, epoch: fromNull, code: keep(before.code) })(before, after)
    : changed;
  const blocked = moves({ code: [keep(before.code), fromNull] })(before, after);
  return bound === null || blocked === null ? null : changed;
};
// markOrphan: state and code=coalesce(code, ?) — a NULL code becomes a value, a
// set one stays; releaseLaunch: state and stop receipt, never from stopped.
const launches = (before, after) => {
  if (isDeepStrictEqual(before, after)) return null;
  switch (before.state) {
    case "active":
      if (after.state === "orphaned")
        return moves({ state: [["active", "orphaned"]], code: before.code === null ? fromNull : keep(before.code) })(before, after);
      if (after.state === "stopped") return moves({ state: [["active", "stopped"]], stop_receipt: fromNull })(before, after);
      return changed;
    case "orphaned":
      if (after.state === "stopped") return moves({ state: [["orphaned", "stopped"]], stop_receipt: fromNull })(before, after);
      return changed;
    default:
      return changed;
  }
};
const processes = (before, after) => moves({ exit_receipt: [keep(before.exit_receipt), fromNull] })(before, after);
// The task status is the projection of its turn's live status (the product sets
// both in one transaction); a task with no turn keeps its sealed status.
const taskStatusOf = { prepared: "queued", submitting: "uncertain", accepted: "accepted", completed: "completed", failed: "uncertain", interrupted: "uncertain", uncertain: "uncertain" };

// The rows a rollback must preserve, by the key the table is unique under and
// the rule the live row must satisfy against the sealed one. A rule is null when
// the row is retained as sealed, a message otherwise; absent from the sealed
// copy's schema, the table is skipped.
const retainedTables = [
  ["claude_dm_sources", ["project", "message_id"], same],
  ["claude_fenced_sources", ["project", "message_id"], same],
  ["claude_withdrawn_turns", ["project", "turn_id"], same],
  ["messages", ["id"], same],
  ["tasks", ["id"], null],
  ["owned_sessions", ["id"], sessions],
  ["managed_turns", ["id"], turns],
  ["managed_results", ["turn_id"], same],
  ["managed_outbox", ["id"], same],
  ["managed_deliveries", ["outbox_id"], deliveries],
  ["managed_dispatches", ["id"], dispatches],
  ["managed_send_targets", ["dispatch"], same],
  ["managed_dispatch_targets", ["dispatch"], same],
  ["managed_receipts", ["session", "receipt"], same],
  ["managed_enrollments", ["id"], same],
  ["managed_enrollment_lifecycle", ["enrollment"], same],
  ["managed_restricted_logins", ["enrollment"], same],
  ["managed_launches", ["id"], launches],
  ["managed_processes", ["launch", "process_key"], processes],
  ["managed_workspace_reservations", ["workspace"], null],
];

/**
 * After the rollback: Core's record of the ledger is unchanged, the handover
 * record only ever grows (the sealed decisions are a prefix), and every row the
 * sealed copy holds is still in the live ledger — whole, NULLs included: the old
 * claims, fenced sources and withdrawn turns, messages, the managed route's
 * turns, results, outbox rows, deliveries (a sent or uncertain receipt exactly as
 * sealed), dispatches, receipts, launches and processes. Only the product's own
 * forward transitions after the seal are accepted, each with exactly the columns
 * it writes; a task's status follows its turn's; a workspace reservation may go
 * only with its launch's stop. The live file is the sealed one (same identity;
 * its bytes may differ by the fallback writer's header-only write), the copy the
 * sealed bytes. Returns the retention counts; writes nothing.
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
  let deliveryStates = {};
  try {
    const sealedTables = new Set(
      backup
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((row) => row.name),
    );
    for (const [table, keys, rule] of retainedTables) {
      if (!sealedTables.has(table)) continue;
      const rows = backup.prepare(`SELECT * FROM "${table}"`).all();
      const lookup = db.prepare(
        `SELECT * FROM "${table}" WHERE ${keys.map((key) => `"${key}"=?`).join(" AND ")}`,
      );
      for (const row of rows) {
        const match = lookup.get(...keys.map((key) => row[key]));
        if (table === "managed_workspace_reservations") {
          // releaseLaunch deletes the reservation together with the launch's stop.
          if (!match) {
            const launch = db.prepare("SELECT state FROM managed_launches WHERE id=?").get(row.launch);
            need(launch?.state === "stopped", "Missing retained Claude ledger row");
            continue;
          }
          need(isDeepStrictEqual(match, row), changed);
          continue;
        }
        need(match, "Missing retained Claude ledger row");
        if (table === "tasks") {
          // The status is the projection of the turn's live status; all else as sealed.
          const { status, ...rest } = match;
          const { status: sealedStatus, ...sealedRest } = row;
          need(isDeepStrictEqual(rest, sealedRest), changed);
          const turn = db.prepare("SELECT status FROM managed_turns WHERE task=?").get(row.id);
          need(status === (turn ? taskStatusOf[turn.status] : sealedStatus), changed);
          continue;
        }
        const verdict = rule(row, match);
        need(verdict === null, verdict);
      }
      counts[table] = rows.length;
    }
    deliveryStates = Object.fromEntries(
      db
        .prepare("SELECT state, COUNT(*) AS count FROM managed_deliveries GROUP BY state")
        .all()
        .map((row) => [row.state, row.count]),
    );
  } finally {
    db.close();
    backup.close();
  }
  return {
    claudeLedger: {
      sameFile: true,
      bytesUnchanged: sha(readFileSync(file)) === sealed.sha256,
      claudeDmSources: counts.claude_dm_sources ?? 0,
      claudeFencedSources: counts.claude_fenced_sources ?? 0,
      claudeWithdrawnTurns: counts.claude_withdrawn_turns ?? 0,
      claudeMessages: counts.messages ?? 0,
      claudeTasks: counts.tasks ?? 0,
      managedTurns: counts.managed_turns ?? 0,
      managedOutbox: counts.managed_outbox ?? 0,
      managedDeliveries: counts.managed_deliveries ?? 0,
      managedSentDeliveries: deliveryStates.sent ?? 0,
      managedUncertainDeliveries: deliveryStates.uncertain ?? 0,
      managedDispatches: counts.managed_dispatches ?? 0,
      managedLaunches: counts.managed_launches ?? 0,
      managedSessions: counts.owned_sessions ?? 0,
      managedReceipts: counts.managed_receipts ?? 0,
      managedResults: counts.managed_results ?? 0,
      managedProcesses: counts.managed_processes ?? 0,
      managedEnrollments: counts.managed_enrollments ?? 0,
    },
    claudeHandoversRetained,
  };
}
