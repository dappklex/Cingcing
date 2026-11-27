// Independent review of 59f8603's pilot settlement (scripts/release/pilot-settlement.mjs).
// The implementer's two questions: does the retained identity tell a
// byte-identical other file or a rebuilt same-name file from the retained
// ledger, and can the read-only determination write anything beside the
// production ledger (bytes, -journal, -shm, -wal)? Every ledger is a real
// ConversationStore v6 file in a temporary directory; no site is touched.
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { ConversationStore } from "../src/conversation-store.mjs";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import { identity } from "../scripts/release/owner-pilot-site.mjs";
import { pilotLedgerFileId, pilotSettlement } from "../scripts/release/pilot-settlement.mjs";
import { assertAtomicPilotStopped } from "../scripts/release/owner-pilot-predecessor.mjs";

// The same physical shape as the implementer's settled site: one pilot
// enrollment, durably ended, one stopped launch with its receipt, one process
// exited with its receipt, no reservation, one blocked Core route.
function site(t, { wal = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-settlement-review-")));
  t.after(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  const ledgerFile = join(dir, "conversations.sqlite");
  new ConversationStore(ledgerFile).close();
  const db = new DatabaseSync(ledgerFile);
  if (wal) db.exec("PRAGMA journal_mode=WAL");
  db.exec(`INSERT INTO agents VALUES('p','owner'); INSERT INTO channels VALUES('p','dm:owner','private','owner');
    INSERT INTO conversations VALUES('c','p','dm:owner','owner');`);
  db.prepare("INSERT INTO managed_enrollments VALUES('e','c',?,'owner',1,'/tmp/ws','profile',0)").run(ownerPilotApprovalId);
  db.exec(`INSERT INTO managed_enrollment_lifecycle VALUES('e','disabled','shutdown');
    INSERT INTO managed_launches VALUES('l','e','owner','/tmp/ws','stopped','closed','receipt:stopped');
    INSERT INTO managed_processes VALUES('l','app-server','app-server',4242,'receipt:exited');`);
  db.close();
  const anchor = {
    approvalId: ownerPilotApprovalId,
    projectId: "p",
    ownerId: "owner",
    appId: "app",
    chatId: "oc_dm",
    bindingRevision: 1,
    ledgerFileId: pilotLedgerFileId(ledgerFile),
  };
  const activation = {
    activationId: "op_1",
    approvalId: ownerPilotApprovalId,
    enrollmentId: "e",
    state: "blocked",
    code: "closed",
    scope: { projectId: "p" },
  };
  const state = () => ({
    ownerPilotLedger: structuredClone(anchor),
    managedRuntimeRoutes: { version: 1, activations: [structuredClone(activation)] },
  });
  const settle = (file = ledgerFile, current = state()) =>
    pilotSettlement({ ledgerFile: file, state: current, projectId: "p" });
  return { dir, ledgerFile, anchor, state, settle };
}

// Everything a read could leave behind: the directory listing and its
// mtime, the bytes, the file's own mtime/ctime/size/inode/birthtime.
const observe = (file) => {
  const st = lstatSync(file, { bigint: true });
  return {
    listing: readdirSync(dirname(file)).sort(),
    dirMtimeNs: String(lstatSync(dirname(file), { bigint: true }).mtimeNs),
    sha: createHash("sha256").update(readFileSync(file)).digest("hex"),
    size: String(st.size),
    mtimeNs: String(st.mtimeNs),
    ctimeNs: String(st.ctimeNs),
    ino: String(st.ino),
    birthtimeNs: String(st.birthtimeNs),
  };
};
// SQLite header bytes 18/19: 1 = rollback journal, 2 = WAL (read without opening).
const headerMode = (file) => readFileSync(file).subarray(18, 20).join("/");
const settled = (result) => result.settled === true;
const code = (result) => (result.settled ? "settled" : result.code);

test("REVIEW-FACT R1: on the production-shaped ledger (rollback journal) the determination and the predecessor's own check leave the directory, the bytes and every timestamp exactly as found, in a writable and in a read-only directory", t => {
  const s = site(t);
  assert.equal(headerMode(s.ledgerFile), "1/1", "the ConversationStore default is a rollback-journal ledger");
  const before = observe(s.ledgerFile);
  assert.ok(settled(s.settle()));
  assert.deepEqual(observe(s.ledgerFile), before, "one determination writes nothing");
  assert.ok(settled(s.settle()), "the determination is repeatable");
  assert.deepEqual(observe(s.ledgerFile), before, "a second determination writes nothing");
  assertAtomicPilotStopped({ stateDir: s.dir, projectId: "p" }, s.state());
  assert.deepEqual(observe(s.ledgerFile), before, "the predecessor check writes nothing");
  chmodSync(s.dir, 0o555);
  assert.ok(settled(s.settle()), "a read-only directory does not stop the determination");
  assert.deepEqual(observe(s.ledgerFile), before, "nothing was created in the read-only directory either");
  assert.deepEqual(readdirSync(s.dir), ["conversations.sqlite"]);
});

test("REVIEW-FACT R2: on a WAL-mode ledger the determination changes no ledger byte, but its read-only connection creates -wal and -shm beside the ledger, leaves them there, and the next determination refuses the ledger as unsettled; in a read-only directory it throws instead of refusing", t => {
  const s = site(t, { wal: true });
  assert.equal(headerMode(s.ledgerFile), "2/2");
  const before = observe(s.ledgerFile);
  assert.deepEqual(before.listing, ["conversations.sqlite"], "the writer closed cleanly");
  assert.ok(settled(s.settle()), "the first determination settles");
  const after = observe(s.ledgerFile);
  assert.equal(after.sha, before.sha, "the ledger bytes are unchanged");
  assert.equal(after.mtimeNs, before.mtimeNs, "the ledger mtime is unchanged");
  assert.deepEqual(
    after.listing,
    ["conversations.sqlite", "conversations.sqlite-shm", "conversations.sqlite-wal"],
    "the read-only connection created a -shm and a -wal beside the ledger and did not remove them",
  );
  assert.equal(code(s.settle()), "PILOT_LEDGER_UNSETTLED", "the determination's own read makes the ledger look unsettled");
  const other = site(t, { wal: true });
  chmodSync(other.dir, 0o555);
  assert.throws(() => other.settle(), /readonly/i, "no coded refusal: the sidecar creation fails inside SQLite");
  assert.deepEqual(readdirSync(other.dir), ["conversations.sqlite"]);
});

test("REVIEW R2 desired: the determination never creates a file beside the ledger — a WAL-mode ledger is refused from its header before any connection, or opened immutable", { todo: "59f8603: a read-only connection to a WAL-mode ledger creates -wal/-shm beside the ledger and leaves them; the next determination refuses PILOT_LEDGER_UNSETTLED" }, t => {
  const s = site(t, { wal: true });
  assert.ok(settled(s.settle()), "the first determination settles");
  assert.deepEqual(readdirSync(s.dir), ["conversations.sqlite"], "no sidecar after the determination");
  assert.ok(settled(s.settle()), "and it is repeatable");
});

test("REVIEW-FACT R3 identity: a byte-identical file at another path, a same-name rebuild (unlink and copy, or rename over) and an APFS clone are refused as another file; the same file renamed away and back is accepted; a hard link is the same file; a symlink is refused; twenty same-name rebuilds never reuse the identity", t => {
  const other = site(t);
  const copy = join(other.dir, "copy.sqlite");
  copyFileSync(other.ledgerFile, copy);
  assert.equal(code(other.settle(copy)), "PILOT_LEDGER_IDENTITY", "a byte-identical file at another path");
  const rebuilt = site(t);
  const aside = join(rebuilt.dir, "aside.sqlite");
  copyFileSync(rebuilt.ledgerFile, aside);
  const retained = identity(rebuilt.ledgerFile);
  rmSync(rebuilt.ledgerFile);
  copyFileSync(aside, rebuilt.ledgerFile);
  assert.notEqual(identity(rebuilt.ledgerFile), retained, `rebuilt ${identity(rebuilt.ledgerFile)} vs retained ${retained}`);
  assert.equal(code(rebuilt.settle()), "PILOT_LEDGER_IDENTITY", "same-name rebuild: unlink, then copy back");
  const replaced = site(t);
  const spare = join(replaced.dir, "spare.sqlite");
  copyFileSync(replaced.ledgerFile, spare);
  renameSync(spare, replaced.ledgerFile);
  assert.equal(code(replaced.settle()), "PILOT_LEDGER_IDENTITY", "same-name rebuild: rename a byte-identical copy over the name");
  const cloned = site(t);
  const clone = join(cloned.dir, "clone.sqlite");
  execFileSync("/bin/cp", ["-c", cloned.ledgerFile, clone]);
  assert.equal(code(cloned.settle(clone)), "PILOT_LEDGER_IDENTITY", "an APFS clone shares the blocks, not the identity");
  const moved = site(t);
  const away = join(moved.dir, "away.sqlite");
  renameSync(moved.ledgerFile, away);
  renameSync(away, moved.ledgerFile);
  assert.equal(code(moved.settle()), "settled", "renamed away and back: the same file");
  const linked = site(t);
  const hard = join(linked.dir, "hard.sqlite");
  linkSync(linked.ledgerFile, hard);
  assert.equal(code(linked.settle(hard)), "settled", "a hard link is the same file");
  const sym = join(linked.dir, "sym.sqlite");
  symlinkSync(linked.ledgerFile, sym);
  assert.equal(code(linked.settle(sym)), "PILOT_LEDGER_IDENTITY", "a symlink path is refused even when it names the retained file");
  const ids = new Set();
  for (let i = 0; i < 20; i++) {
    rmSync(moved.ledgerFile);
    copyFileSync(aside, moved.ledgerFile);
    ids.add(identity(moved.ledgerFile));
  }
  assert.equal(ids.size, 20, "every rebuild has its own identity");
  assert.ok(!ids.has(retained), "no rebuild took the retained identity");
  assert.notEqual(lstatSync(moved.ledgerFile, { bigint: true }).birthtimeNs, 0n, "this host (darwin) reports a birth time");
});

test("REVIEW-FACT R4: a file copied over the retained name keeps the identity (same inode, same birth time), so the identity cannot tell an in-place substitution; the determination then rests on the rows alone", t => {
  const s = site(t);
  const retained = identity(s.ledgerFile);
  // A fresh, empty v6 ledger copied over the name: what a recreate-in-place looks like.
  const fresh = join(s.dir, "fresh.sqlite");
  new ConversationStore(fresh).close();
  execFileSync("/bin/cp", [fresh, s.ledgerFile]);
  assert.equal(identity(s.ledgerFile), retained, "in-place substitution keeps dev/ino/birthtime");
  assert.equal(code(s.settle()), "PILOT_ENROLLMENT_ACTIVE", "refused by the rows, not by the identity");
  // A settled pilot's ledger copied over the name is accepted as the retained ledger.
  const twin = site(t);
  execFileSync("/bin/cp", [twin.ledgerFile, s.ledgerFile]);
  assert.ok(settled(s.settle()), "another settled ledger in place of the retained one is accepted");
});

test("REVIEW R4 desired: an in-place substituted ledger is refused — needs a content fact retained with the anchor (dev/ino/birthtime cannot see it)", { todo: "59f8603: identity is dev/ino/birthtime; a file copied over the retained name keeps all three and is decided by its rows alone" }, t => {
  const s = site(t);
  const fresh = join(s.dir, "fresh.sqlite");
  new ConversationStore(fresh).close();
  execFileSync("/bin/cp", [fresh, s.ledgerFile]);
  assert.equal(code(s.settle()), "PILOT_LEDGER_IDENTITY");
});

test("REVIEW-FACT R5: a -journal, -wal or -shm of any content, even empty, makes the ledger unsettled before any connection is opened, and removing it settles the ledger again", t => {
  const s = site(t);
  const before = observe(s.ledgerFile);
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    writeFileSync(s.ledgerFile + suffix, "");
    assert.equal(code(s.settle()), "PILOT_LEDGER_UNSETTLED", suffix);
    rmSync(s.ledgerFile + suffix);
    assert.ok(settled(s.settle()), suffix + " removed");
  }
  writeFileSync(s.ledgerFile + "-journal", "hot journal of a crashed writer");
  assert.equal(code(s.settle()), "PILOT_LEDGER_UNSETTLED");
  rmSync(s.ledgerFile + "-journal");
  const { dirMtimeNs: _dirBefore, ...ledgerBefore } = before;
  const { dirMtimeNs: _dirAfter, ...ledgerAfter } = observe(s.ledgerFile);
  assert.deepEqual(ledgerAfter, ledgerBefore, "the ledger itself was never touched (only the directory mtime moved, because this test wrote and removed the sidecars)");
});
