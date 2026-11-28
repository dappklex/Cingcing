// The publisher's two-ledger seal and retention comparison, isolated: the Claude
// ledger (managed-claude.sqlite) beside Core's is verified read-only by what it
// physically is (integrity, this route's structure, Core's fixed identity), copied
// beside Core's files under the live file's own identity — evidence and
// controlled recovery input only, never a replacement — and after the rollback
// every row the sealed copy holds is still there unchanged. No host, model or
// Feishu; the publisher's own actions are host-bound and are pinned by position.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ConversationStore } from "../src/conversation-store.mjs";
import { identity, sha } from "../scripts/release/owner-pilot-site.mjs";
import {
  claudeLedgerFile,
  claudeLedgerName,
  claudeLedgerRetention,
  claudeLedgerAt,
  copyClaudeLedgerBackup,
  sealedClaudeLedger,
  verifyClaudeLedgerFile,
} from "../scripts/release/claude-ledger-retention.mjs";

// A real route-shaped ledger with the rows a rollback must preserve: two claimed
// sources, a fenced one, a withdrawn turn and the message/task they belong to.
function routeLedger(file) {
  new ConversationStore(file, { claudeRouting: true }).close();
  const db = new DatabaseSync(file);
  db.exec(`
    INSERT INTO agents VALUES('p','owner');
    INSERT INTO channels VALUES('p','oc_dm','private','owner');
    INSERT INTO conversations VALUES('c1','p','oc_dm','owner');
    INSERT INTO messages(id,project,channel,source_key,conversation,agent,actor,body)
      VALUES('m1','p','oc_dm','k1','c1','owner','o','answered once');
    INSERT INTO tasks VALUES('t1','m1','uncertain');
    INSERT INTO claude_dm_sources VALUES('p','oc_dm','om_old_1','evt_1','o',1);
    INSERT INTO claude_dm_sources VALUES('p','oc_dm','om_old_2','evt_2','o',2);
    INSERT INTO claude_fenced_sources VALUES('p','oc_dm','om_old_3','evt_3','uncertain delivery',3);
    INSERT INTO claude_withdrawn_turns VALUES('p','turn_1','interrupted','k9',4);
  `);
  db.close();
  return file;
}

async function stage(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-claude-retention-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "data");
  mkdirSync(stateDir);
  return { root, stateDir, backup: join(root, "backup"), postpilot: join(root, "postpilot-backup") };
}

const refuses = (run, pattern) => {
  assert.throws(run, pattern);
};

test("verifyClaudeLedgerFile: read-only, by what the file physically is", async (t) => {
  const s = await stage(t);
  const file = routeLedger(claudeLedgerFile(s.stateDir));
  const before = { bytes: sha(readFileSync(file)), identity: identity(file) };
  assert.equal(verifyClaudeLedgerFile(file), undefined);
  assert.deepEqual({ bytes: sha(readFileSync(file)), identity: identity(file) }, before, "verification writes nothing");
  assert.equal(claudeLedgerName, "managed-claude.sqlite");
  refuses(() => verifyClaudeLedgerFile(join(s.root, "absent")), /cannot be read as a database/);
  const junk = join(s.root, "junk");
  writeFileSync(junk, "not a database at all");
  refuses(() => verifyClaudeLedgerFile(junk), /cannot be read as a database/);
  const other = join(s.root, "other");
  new DatabaseSync(other).close();
  refuses(() => verifyClaudeLedgerFile(other), /structure is not this route's ledger/);
  // The same file emptied in place is not a ledger any more, whatever its size says.
  const emptied = join(s.root, "emptied");
  writeFileSync(emptied, "");
  refuses(() => verifyClaudeLedgerFile(emptied), /structure is not this route's ledger/);
});

test("seal: the Claude ledger as the stopped site has it, against what prepare staged and Core fixed", async (t) => {
  const s = await stage(t);
  const file = claudeLedgerFile(s.stateDir);
  const unregistered = {};
  // First site: prepare recorded no ledger and the path is free.
  assert.equal(sealedClaudeLedger({ stateDir: s.stateDir, claudeLedgerId: null, core: unregistered }), null);
  // A ledger nobody staged refuses the seal before any candidate ran.
  const staged = routeLedger(file);
  const live = identity(staged);
  const fixed = { claudeLedger: { version: 1, history: [], generation: "a".repeat(64), fileId: sha(live) } };
  refuses(() => sealedClaudeLedger({ stateDir: s.stateDir, claudeLedgerId: null, core: fixed }), /appeared before the seal/);
  refuses(() => sealedClaudeLedger({ stateDir: s.stateDir, claudeLedgerId: null, core: unregistered }), /appeared before the seal/);
  // A site prepare never described refuses as well.
  refuses(() => sealedClaudeLedger({ stateDir: s.stateDir, claudeLedgerId: undefined, core: fixed }), /re-staged/);
  // An existing ledger: prepare's identity, Core's fixed fileId, readable and intact.
  const bytes = sha(readFileSync(staged));
  assert.deepEqual(sealedClaudeLedger({ stateDir: s.stateDir, claudeLedgerId: live, core: fixed }), { identity: live, fileId: sha(live) });
  assert.equal(sha(readFileSync(staged)), bytes, "the seal reads only");
  refuses(() => sealedClaudeLedger({ stateDir: s.stateDir, claudeLedgerId: live, core: unregistered }), /not the file Core fixed/);
  refuses(
    () => sealedClaudeLedger({ stateDir: s.stateDir, claudeLedgerId: live, core: { claudeLedger: { fileId: "0".repeat(64) } } }),
    /not the file Core fixed/,
  );
  // Replaced since prepare: another file at the path is not the staged ledger.
  rmSync(staged);
  routeLedger(staged);
  refuses(() => sealedClaudeLedger({ stateDir: s.stateDir, claudeLedgerId: live, core: fixed }), /replaced since prepare/);
  const replaced = identity(staged);
  assert.notEqual(replaced, live);
  // Gone since prepare.
  rmSync(staged);
  refuses(() => sealedClaudeLedger({ stateDir: s.stateDir, claudeLedgerId: live, core: fixed }), /gone since prepare/);
  // The staged identity on a path that is no longer a ledger.
  writeFileSync(claudeLedgerFile(s.stateDir), "candidate-era ledger");
  const unreadableId = identity(claudeLedgerFile(s.stateDir));
  refuses(
    () => sealedClaudeLedger({ stateDir: s.stateDir, claudeLedgerId: unreadableId, core: { claudeLedger: { fileId: sha(unreadableId) } } }),
    /cannot be read as a database/,
  );
});

test("seal-rollback: the live ledger against Core's fixed identity, read-only", async (t) => {
  const s = await stage(t);
  const file = routeLedger(claudeLedgerFile(s.stateDir));
  const live = identity(file);
  const bytes = sha(readFileSync(file));
  const fixed = { claudeLedger: { version: 1, history: [], generation: "b".repeat(64), fileId: sha(live) } };
  assert.deepEqual(claudeLedgerAt({ stateDir: s.stateDir, core: fixed }), { identity: live, fileId: sha(live) });
  assert.equal(sha(readFileSync(file)), bytes);
  refuses(() => claudeLedgerAt({ stateDir: s.stateDir, core: {} }), /not the file Core fixed/);
  refuses(() => claudeLedgerAt({ stateDir: s.stateDir, core: { claudeLedger: { fileId: sha(live), intent: {} } } }), /not the file Core fixed/);
  // A journal beside the ledger is not a standalone snapshot.
  writeFileSync(file + "-journal", "hot");
  t.after(() => rmSync(file + "-journal", { force: true }));
  refuses(() => claudeLedgerAt({ stateDir: s.stateDir, core: fixed }), /not standalone/);
  rmSync(file + "-journal");
  // A path Core still records with no file at all.
  rmSync(file);
  refuses(() => claudeLedgerAt({ stateDir: s.stateDir, core: fixed }), /gone while Core still records it/);
  assert.equal(claudeLedgerAt({ stateDir: s.stateDir, core: {} }), null);
});

test("paired backup: bytes equal to the live file, recorded under the live file's identity, never overwriting", async (t) => {
  const s = await stage(t);
  mkdirSync(s.backup, { mode: 0o700 });
  const file = routeLedger(claudeLedgerFile(s.stateDir));
  const live = identity(file);
  const sealed = { identity: live, fileId: sha(live) };
  const copy = copyClaudeLedgerBackup(s.stateDir, s.backup, sealed);
  assert.deepEqual(copy, { file: claudeLedgerName, identity: live, fileId: sha(live), sha256: sha(readFileSync(file)) });
  assert.equal(sha(readFileSync(join(s.backup, claudeLedgerName))), copy.sha256);
  // The copy is another file: its own identity is not the ledger's and is never recorded.
  assert.notEqual(identity(join(s.backup, claudeLedgerName)), copy.identity);
  assert.equal(identity(file), copy.identity, "the live file is untouched");
  refuses(() => copyClaudeLedgerBackup(s.stateDir, s.backup, sealed), /EEXIST/);
  // The live file replaced between the seal and the copy is not copied as sealed.
  rmSync(file);
  routeLedger(file);
  mkdirSync(join(s.root, "backup-2"), { mode: 0o700 });
  refuses(() => copyClaudeLedgerBackup(s.stateDir, join(s.root, "backup-2"), sealed), /changed during backup/);
});

// The fallback is up: `current` is Core's state now, `post` the sealed copy's.
function retained(t, { sealed = true, handovers = 1 } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-claude-retained-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "data"), postpilot = join(root, "postpilot-backup");
  mkdirSync(stateDir);
  mkdirSync(postpilot, { mode: 0o700 });
  const file = routeLedger(claudeLedgerFile(stateDir));
  const record = { version: 1, history: [], generation: "c".repeat(64), fileId: sha(identity(file)) };
  const entry = { decidedAt: 5, notBefore: 4, anchorDigest: "d".repeat(64), activationsDigest: "e".repeat(64) };
  const post = { claudeLedger: record, ownerPilotClaudeHandover: { version: 1, projectId: "p", handovers: [entry] } };
  const current = structuredClone(post);
  let sealedCopy = null;
  if (!sealed) {
    rmSync(file);
    delete post.claudeLedger;
    delete post.ownerPilotClaudeHandover;
    delete current.claudeLedger;
    delete current.ownerPilotClaudeHandover;
  } else sealedCopy = copyClaudeLedgerBackup(stateDir, postpilot, { identity: identity(file), fileId: record.fileId });
  writeFileSync(join(postpilot, "handoff.json"), JSON.stringify({ claudeLedger: sealedCopy }));
  if (sealed && handovers === 2) current.ownerPilotClaudeHandover.handovers.push({ ...entry, decidedAt: 9, notBefore: 8 });
  const run = () => claudeLedgerRetention({ stateDir, stage: root, current, post });
  const db = (path = file) => new DatabaseSync(path);
  return { root, stateDir, postpilot, file, post, current, run, db };
}

test("reconcile: every sealed Claude ledger row and record is retained", async (t) => {
  const r = retained(t);
  const sealedBytes = sha(readFileSync(r.file));
  const result = r.run();
  assert.equal(result.claudeLedger.sameFile, true);
  assert.equal(result.claudeLedger.bytesUnchanged, true);
  const { sameFile, bytesUnchanged, ...counts } = result.claudeLedger;
  assert.deepEqual(
    counts,
    { claudeDmSources: 2, claudeFencedSources: 1, claudeWithdrawnTurns: 1, claudeMessages: 1, claudeTasks: 1 },
  );
  assert.equal(result.claudeHandoversRetained, 1);
  // Nothing was written by the comparison: the ledger and the copy keep their bytes.
  assert.equal(sha(readFileSync(r.file)), sealedBytes);
  assert.equal(sha(readFileSync(join(r.postpilot, claudeLedgerName))), sealedBytes);
});

test("reconcile: a header-only write by the fallback's composed writer is row-level only", async (t) => {
  const r = retained(t);
  // The writer's open rewrote page 1's library version; same file, same rows.
  const bytes = readFileSync(r.file);
  bytes.writeUInt32BE(3045000, 96);
  writeFileSync(r.file, bytes);
  assert.notEqual(sha(readFileSync(r.file)), sha(readFileSync(join(r.postpilot, claudeLedgerName))));
  const result = r.run();
  assert.equal(result.claudeLedger.sameFile, true);
  assert.equal(result.claudeLedger.bytesUnchanged, false);
  assert.equal(result.claudeLedger.claudeDmSources, 2);
});

test("reconcile: a lost or changed row, a replaced or damaged ledger and a changed record refuse", async (t) => {
  // A claimed source gone: it would fall to the ordinary path.
  const gone = retained(t);
  gone.db().exec("DELETE FROM claude_dm_sources WHERE message_id='om_old_1'");
  refuses(gone.run, /Missing retained Claude ledger row/);
  // A fenced source's reason rewritten.
  const changed = retained(t);
  changed.db().exec("UPDATE claude_fenced_sources SET reason='answered' WHERE message_id='om_old_3'");
  refuses(changed.run, /Retained Claude ledger row changed/);
  // An unknown receipt turned known.
  const receipt = retained(t);
  receipt.db().exec("UPDATE tasks SET status='completed' WHERE id='t1'");
  refuses(receipt.run, /Retained Claude ledger row changed/);
  // Another file at the path, same bytes.
  const replaced = retained(t);
  rmSync(replaced.file);
  writeFileSync(replaced.file, readFileSync(join(replaced.postpilot, claudeLedgerName)));
  refuses(replaced.run, /replaced since the seal/);
  // The sealed copy tampered with.
  const tampered = retained(t);
  const copy = join(tampered.postpilot, claudeLedgerName);
  const bytes = readFileSync(copy);
  bytes.writeUInt32BE(3045000, 96);
  writeFileSync(copy, bytes);
  refuses(tampered.run, /Sealed Claude ledger copy changed/);
  // The ledger gone after the seal.
  const missing = retained(t);
  rmSync(missing.file);
  refuses(missing.run, /gone since the seal/);
  // The ledger unreadable under the same identity.
  const unreadable = retained(t);
  chmodSync(unreadable.file, 0o000);
  refuses(unreadable.run, /cannot be read as a database/);
  chmodSync(unreadable.file, 0o600);
  // Core's record of the ledger changed.
  const record = retained(t);
  record.current.claudeLedger.fileId = "0".repeat(64);
  refuses(record.run, /Claude ledger record changed/);
  // The handover record lost or rewrote a retained decision; it only ever grows.
  const lost = retained(t);
  lost.current.ownerPilotClaudeHandover.handovers = [];
  refuses(lost.run, /lost a retained decision/);
  const rewrote = retained(t);
  rewrote.current.ownerPilotClaudeHandover.handovers[0].decidedAt = 6;
  refuses(rewrote.run, /lost a retained decision/);
  const grew = retained(t, { handovers: 2 });
  assert.equal(grew.run().claudeHandoversRetained, 1);
});

test("reconcile: a site that never had a Claude ledger stays without one", async (t) => {
  const none = retained(t, { sealed: false });
  const result = none.run();
  assert.equal(result.claudeLedger, null);
  assert.equal(result.claudeHandoversRetained, 0);
  writeFileSync(join(none.stateDir, claudeLedgerName), "late");
  refuses(none.run, /appeared after the seal/);
  // A seal that recorded nothing about the Claude ledger is not read as "none".
  const unrecorded = retained(t, { sealed: false });
  writeFileSync(join(unrecorded.postpilot, "handoff.json"), JSON.stringify({ files: {} }));
  refuses(unrecorded.run, /carries no Claude ledger record/);
});

test("the publisher seals, backs up and reconciles the Claude ledger beside Core's", async () => {
  const source = readFileSync(new URL("../scripts/stage-owner-pilot.mjs", import.meta.url), "utf8");
  const block = (from, to) => source.slice(source.indexOf(from), to ? source.indexOf(to) : undefined);
  const seal = block('} else if (action === "seal") {', 'if (action === "switch-claude-handover") {');
  const rollback = block('if (action === "seal-rollback") {', 'if (action === "reconcile") {');
  const reconcile = block('if (action === "reconcile") {');
  assert.match(seal, /sealedClaudeLedger\(\{ stateDir: spec\.stateDir, claudeLedgerId: spec\.claudeLedgerId, core: state \}\)/);
  assert.match(seal, /copyClaudeLedgerBackup\(spec\.stateDir, spec\.backup, /);
  assert.match(seal, /claudeLedger: claudeLedger(Copy)? \?\? null,/);
  assert.match(rollback, /claudeLedgerAt\(\{ stateDir: spec\.stateDir, core \}\)/);
  assert.match(rollback, /copyClaudeLedgerBackup\(spec\.stateDir, dir, /);
  assert.match(rollback, /claudeLedger: claudeLedger(Copy)? \?\? null,/);
  assert.match(reconcile, /claudeLedgerRetention\(\{ stateDir: spec\.stateDir, stage, current, post \}\)/);
  assert.match(reconcile, /claudeLedger, claudeHandoversRetained/);
});
