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
// sources, a fenced one, a withdrawn turn and the message/task they belong to —
// and the managed route's own receipts: a session, two turns (one completed with
// its result, outbox row and delivery, one uncertain), the dispatch, launch and
// process they ran under, with the second delivery sent and the third uncertain.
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
    INSERT INTO claude_dm_sources(project,channel,message_id,event_id,actor_id,claimed_at)
      VALUES('p','oc_dm','om_old_1','evt_1','o',1),('p','oc_dm','om_old_2','evt_2','o',2);
    INSERT INTO claude_fenced_sources VALUES('p','oc_dm','om_old_3','evt_3','uncertain delivery',3);
    INSERT INTO claude_withdrawn_turns VALUES('p','turn_1','interrupted','k9',4);
    INSERT INTO managed_enrollments VALUES('e1','c1','approval_1','owner',1,'/ws/one','prof',0);
    INSERT INTO owned_sessions VALUES('s1','c1','claude','ps1','cv1',1,'contract_v1','owner',1,'creation_1','new-owned','read-only','private','active','contract_1',NULL,0,0);
    INSERT INTO messages VALUES(2,'m2','p','oc_dm','k2','c1','owner','o','second');
    INSERT INTO tasks VALUES('t2','m2','completed');
    INSERT INTO managed_turns VALUES('turn_2','c1','s1',1,1,'t2','m2','{}',1,'completed',0,'sub_2','pt_2','acc_2','term_2',NULL);
    INSERT INTO managed_results VALUES('turn_2','result text');
    INSERT INTO managed_outbox(id,logical_key,turn_id,conversation,target_json,status) VALUES('ob_2','managed-turn:turn_2:final','turn_2','c1','{"projectId":"p"}','pending');
    INSERT INTO managed_dispatches(id,enrollment,task,message,source_key,input_json) VALUES('d1','e1','t2','m2','k2','{}');
    INSERT INTO managed_send_targets VALUES('d1','{"endpointId":"ep1"}','${"a".repeat(64)}');
    INSERT INTO managed_dispatch_targets VALUES('d1','{"channelId":"oc_dm"}');
    INSERT INTO managed_deliveries(outbox_id,logical_key,runtime_owner,dispatch,target_digest,endpoint_id,state,attempt_id,attempted_at,external_message_id,receipt_id,receipt_json,blocked_code)
      VALUES('ob_2','managed-turn:turn_2:final','owner','d1','${"a".repeat(64)}','ep1','sent','att_2',100,'om_out_2','rcpt_2','{"attemptId":"att_2"}',NULL);
    INSERT INTO messages VALUES(3,'m3','p','oc_dm','k3','c1','owner','o','third');
    INSERT INTO tasks VALUES('t3','m3','uncertain');
    INSERT INTO managed_turns VALUES('turn_3','c1','s1',1,1,'t3','m3','{}',2,'uncertain',0,'sub_3','pt_3','acc_3',NULL,'submission_unknown');
    INSERT INTO managed_receipts VALUES('s1','acc_2','turn_2','accepted','h_acc2');
    INSERT INTO managed_receipts VALUES('s1','term_2','turn_2','completed','h_term2');
    INSERT INTO managed_receipts VALUES('s1','contract_1','s1','contract','h_contract');
    INSERT INTO managed_launches VALUES('l1','e1','owner','/ws/one','active',NULL,NULL);
    INSERT INTO managed_workspace_reservations VALUES('/ws/one','l1');
    INSERT INTO managed_processes VALUES('l1','app-server','app-server',4242,NULL);
    INSERT INTO managed_processes VALUES('l1','probe','probe',4243,'exit_1');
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
// `beforeSeal` is SQL run on the ledger before the copy is taken.
function retained(t, { sealed = true, handovers = 1, beforeSeal } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-claude-retained-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "data"), postpilot = join(root, "postpilot-backup");
  mkdirSync(stateDir);
  mkdirSync(postpilot, { mode: 0o700 });
  const file = routeLedger(claudeLedgerFile(stateDir));
  if (beforeSeal) new DatabaseSync(file).exec(beforeSeal);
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
    {
      claudeDmSources: 2, claudeFencedSources: 1, claudeWithdrawnTurns: 1, claudeMessages: 3, claudeTasks: 3,
      managedTurns: 2, managedOutbox: 1, managedDeliveries: 1, managedSentDeliveries: 1, managedUncertainDeliveries: 0,
      managedDispatches: 1, managedLaunches: 1, managedSessions: 1, managedReceipts: 3, managedResults: 1,
      managedProcesses: 2, managedEnrollments: 1,
    },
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

// The managed route's own receipts: the sent delivery, the completed and the
// uncertain turn, the dispatch, the launch and its processes, the session.
// Deletion, a status rewrite, an external-ID rewrite and a NULL column becoming
// a value each refuse — the sealed row is compared whole, NULLs included.
test("reconcile: sent and uncertain receipts are frozen — deletion, status, external ID and a NULL becoming a value all refuse", async (t) => {
  const each = [
    ["a sent delivery deleted", "DELETE FROM managed_deliveries WHERE outbox_id='ob_2'", /Missing retained Claude ledger row/],
    ["the sent delivery rewritten to uncertain", "UPDATE managed_deliveries SET state='uncertain',blocked_code='INVALID_RESPONSE' WHERE outbox_id='ob_2'"],
    ["the external ID rewritten", "UPDATE managed_deliveries SET external_message_id='om_other' WHERE outbox_id='ob_2'"],
    ["the receipt payload rewritten", "UPDATE managed_deliveries SET receipt_json='{}' WHERE outbox_id='ob_2'"],
    ["the attempt rewritten", "UPDATE managed_deliveries SET attempt_id='att_other',attempted_at=101 WHERE outbox_id='ob_2'"],
    ["the uncertain turn rewritten to completed", "UPDATE managed_turns SET status='completed',terminal_receipt='term_x' WHERE id='turn_3'"],
    ["the completed turn rewritten to failed", "UPDATE managed_turns SET status='failed' WHERE id='turn_2'"],
    ["the uncertain turn's reason rewritten", "UPDATE managed_turns SET uncertain_reason='connection_lost' WHERE id='turn_3'"],
    ["the turn's receipt rewritten", "UPDATE managed_turns SET terminal_receipt='term_other' WHERE id='turn_2'"],
    ["the task's status rewritten", "UPDATE tasks SET status='completed' WHERE id='t3'"],
    ["the result text rewritten", "UPDATE managed_results SET text='edited' WHERE turn_id='turn_2'"],
    ["the receipt row deleted", "DELETE FROM managed_receipts WHERE receipt='term_2'", /Missing retained Claude ledger row/],
    ["the outbox target rewritten", "UPDATE managed_outbox SET target_json='{}' WHERE id='ob_2'"],
    ["the dispatch's source key rewritten", "UPDATE managed_dispatches SET source_key='k_other' WHERE id='d1'"],
    ["a NULL launch code becoming a value", "UPDATE managed_launches SET code='orphan_reason' WHERE id='l1'"],
    ["the launch rewritten to orphaned with no code", "UPDATE managed_launches SET state='orphaned' WHERE id='l1'"],
    ["a settled process's exit receipt rewritten", "UPDATE managed_processes SET exit_receipt='exit_other' WHERE process_key='probe'"],
    ["the session released without the epoch advancing", "UPDATE owned_sessions SET state='released',stop_receipt='stop_1' WHERE id='s1'"],
    ["the session's contract receipt rewritten", "UPDATE owned_sessions SET contract_receipt='contract_x' WHERE id='s1'"],
    ["the dispatch target rewritten", "UPDATE managed_dispatch_targets SET target_json='{}' WHERE dispatch='d1'"],
    ["a withdrawn turn's NULL source key becoming a value", "UPDATE claude_withdrawn_turns SET source_key='k1' WHERE turn_id='turn_1'"],
  ];
  for (const [name, sql, pattern = /Retained Claude ledger row changed/] of each) {
    const r = retained(t);
    r.db().exec(sql);
    assert.throws(r.run, pattern, name);
  }
  // The product's own exit receipt and physical stop are retained transitions.
  const exits = retained(t);
  exits.db().exec("UPDATE managed_processes SET exit_receipt='exit_2' WHERE process_key='app-server'");
  assert.equal(exits.run().claudeLedger.managedProcesses, 2);
  const stops = retained(t);
  stops.db().exec("UPDATE owned_sessions SET state='released',stop_receipt='stop_1',ownership_epoch=2 WHERE id='s1'");
  assert.equal(stops.run().claudeLedger.managedSessions, 1);
});

// What the product itself does to a sealed row after the fallback is up: only
// the forward transitions it owns, each with exactly the columns it writes.
test("reconcile: the product's own forward transitions pass and appends are free", async (t) => {
  const r = retained(t);
  const db = r.db();
  // A late result and outbox row for the uncertain turn, a pending delivery.
  db.exec(`INSERT INTO managed_results VALUES('turn_3','late result');
    INSERT INTO managed_outbox(id,logical_key,turn_id,conversation,target_json,status) VALUES('ob_3','managed-turn:turn_3:final','turn_3','c1','{"projectId":"p"}','pending');
    INSERT INTO managed_deliveries(outbox_id,logical_key,runtime_owner,dispatch,target_digest,endpoint_id,state)
      VALUES('ob_3','managed-turn:turn_3:final','owner','d1','${"a".repeat(64)}','ep1','pending');`);
  let result = r.run();
  // The counts are the sealed rows retained; the appended rows show in the live state below.
  assert.equal(result.claudeLedger.managedOutbox, 1);
  assert.equal(result.claudeLedger.managedDeliveries, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM managed_outbox").get().n, 2);
  // pending → sending: attempt id and time appear together, a capacity slot taken.
  db.exec(`UPDATE managed_deliveries SET state='sending',attempt_id='att_3',attempted_at=200 WHERE outbox_id='ob_3';
    INSERT INTO managed_delivery_capacity VALUES(1,'ob_3',8192);`);
  assert.equal(r.run().claudeLedger.managedSentDeliveries, 1);
  // sending → sent: external ID and receipt appear together, the slot released.
  db.exec(`UPDATE managed_deliveries SET state='sent',external_message_id='om_out_3',receipt_id='rcpt_3',receipt_json='{"attemptId":"att_3"}',blocked_code=NULL WHERE outbox_id='ob_3';
    DELETE FROM managed_delivery_capacity WHERE outbox_id='ob_3';`);
  result = r.run();
  assert.equal(result.claudeLedger.managedSentDeliveries, 2);
  // The fallback's composed writer opened the ledger: a header-only write is row-level only.
  const bytes = readFileSync(r.file);
  bytes.writeUInt32BE(3045000, 96);
  writeFileSync(r.file, bytes);
  result = r.run();
  assert.equal(result.claudeLedger.bytesUnchanged, false);
  assert.equal(result.claudeLedger.managedSentDeliveries, 2);
});

// Every forward transition the product owns on a sealed row, written as the
// product writes it, is retained. Reconcile compares the live row with the
// sealed one, so each transition is taken from the sealed state on its own site:
// the uncertain turn's late acceptance or completion, the launch's orphan and
// stop, the dispatch binding and block, the session's contract receipt, cursors
// and physical stop, the process exit.
test("reconcile: each of the product's own transitions on a sealed row is retained", async (t) => {
  const each = [
    // acceptTurn on an uncertain turn: the same provider turn, its receipt, reason cleared; task accepted.
    "UPDATE managed_turns SET status='accepted',provider_turn='pt_3',accept_receipt='acc_x',uncertain_reason=NULL WHERE id='turn_3'; UPDATE tasks SET status='accepted' WHERE id='t3'",
    // #terminal completed on an uncertain turn: terminal receipt, reason cleared; result appended; task completed.
    "UPDATE managed_turns SET status='completed',writer_held=0,terminal_receipt='term_x',uncertain_reason=NULL WHERE id='turn_3'; UPDATE tasks SET status='completed' WHERE id='t3'; INSERT INTO managed_results VALUES('turn_3','done')",
    // #terminal failed on an uncertain turn.
    "UPDATE managed_turns SET status='failed',writer_held=0,terminal_receipt='term_x',uncertain_reason=NULL WHERE id='turn_3'; UPDATE tasks SET status='uncertain' WHERE id='t3'",
    // endTurn interrupted on an uncertain turn: the worker's interrupted outcome through #terminal.
    "UPDATE managed_turns SET status='interrupted',writer_held=0,terminal_receipt='term_x',uncertain_reason=NULL WHERE id='turn_3'; UPDATE tasks SET status='uncertain' WHERE id='t3'",
    // markOrphan: state and code=coalesce(code, ?) with a NULL code.
    "UPDATE managed_launches SET state='orphaned',code='app_server_exited' WHERE id='l1'",
    // releaseLaunch from active: stop receipt (processes settled, session released), reservation deleted.
    "UPDATE managed_processes SET exit_receipt='exit_2' WHERE process_key='app-server'; UPDATE owned_sessions SET state='released',stop_receipt='stop_1',ownership_epoch=2 WHERE id='s1'; UPDATE managed_launches SET state='stopped',stop_receipt='receipt:stopped' WHERE id='l1'; DELETE FROM managed_workspace_reservations WHERE workspace='/ws/one'",
    // bindSession: launch, session, generation and epoch together on the unbound dispatch.
    "UPDATE managed_dispatches SET launch='l1',session='s1',generation=1,epoch=1 WHERE id='d1'",
    // blockDispatch: code NULL → value.
    "UPDATE managed_dispatches SET code='launch_not_running' WHERE id='d1'",
    // prepare/accept move the cursors forward; the physical stop of the session.
    "UPDATE owned_sessions SET prepared_cursor=5,accepted_cursor=4 WHERE id='s1'",
    "UPDATE owned_sessions SET state='released',stop_receipt='stop_1',ownership_epoch=2 WHERE id='s1'",
    // recordExit on a live process.
    "UPDATE managed_processes SET exit_receipt='exit_2' WHERE process_key='app-server'",
    // pending → uncertain with a blocked code (a blocked target).
    "INSERT INTO messages VALUES(4,'m4','p','oc_dm','k4','c1','owner','o','fourth'); INSERT INTO tasks VALUES('t4','m4','completed'); INSERT INTO managed_turns VALUES('turn_4','c1','s1',1,1,'t4','m4','{}',3,'completed',0,'sub_4','pt_4','acc_4','term_4',NULL); INSERT INTO managed_results VALUES('turn_4','late'); INSERT INTO managed_outbox(id,logical_key,turn_id,conversation,target_json,status) VALUES('ob_4','managed-turn:turn_4:final','turn_4','c1','{}','pending'); INSERT INTO managed_deliveries(outbox_id,logical_key,runtime_owner,state,blocked_code) VALUES('ob_4','managed-turn:turn_4:final','owner','pending','target_unavailable'); UPDATE managed_deliveries SET state='uncertain' WHERE outbox_id='ob_4'",
  ];
  for (const sql of each) {
    const r = retained(t);
    r.db().exec(sql);
    assert.doesNotThrow(r.run, sql);
  }
  // confirmContract on a session sealed before its receipt: the receipt appears once.
  const contract = retained(t, { beforeSeal: "UPDATE owned_sessions SET contract_receipt=NULL WHERE id='s1'" });
  contract.db().exec("UPDATE owned_sessions SET contract_receipt='contract_9' WHERE id='s1'");
  assert.doesNotThrow(contract.run);
});

// A prepared turn sealed with its writer held: submitting, interrupted by the
// physical stop, or accepted and ended failed — each the product's way.
test("reconcile: a prepared sealed turn's own ways forward are retained", async (t) => {
  const prepared = (t) => {
    const r = retained(t);
    r.db().exec(`INSERT INTO messages VALUES(4,'m4','p','oc_dm','k4','c1','owner','o','fourth');
      INSERT INTO tasks VALUES('t4','m4','queued');
      INSERT INTO managed_turns VALUES('turn_4','c1','s1',1,1,'t4','m4','{}',3,'prepared',1,NULL,NULL,NULL,NULL,NULL)`);
    return r;
  };
  const submitting = prepared(t);
  submitting.db().exec("UPDATE managed_turns SET status='submitting',submission_id='sub_4' WHERE id='turn_4'; UPDATE tasks SET status='uncertain' WHERE id='t4'");
  assert.equal(submitting.run().claudeLedger.managedTurns, 2);
  const stopped = prepared(t);
  stopped.db().exec("UPDATE managed_turns SET status='interrupted',writer_held=0 WHERE id='turn_4'; UPDATE tasks SET status='uncertain' WHERE id='t4'");
  assert.equal(stopped.run().claudeLedger.managedTurns, 2);
  const failed = prepared(t);
  failed.db().exec(`UPDATE managed_turns SET status='submitting',submission_id='sub_4' WHERE id='turn_4';
    UPDATE managed_turns SET status='accepted',provider_turn='pt_4',accept_receipt='acc_4',uncertain_reason=NULL WHERE id='turn_4';
    UPDATE managed_turns SET status='failed',writer_held=0,terminal_receipt='term_4',uncertain_reason=NULL WHERE id='turn_4';
    UPDATE tasks SET status='uncertain' WHERE id='t4'`);
  assert.equal(failed.run().claudeLedger.managedTurns, 2);
  // The physical stop on a submitting turn: uncertain, writer released, the stop reason.
  const physical = prepared(t);
  physical.db().exec(`UPDATE managed_turns SET status='submitting',submission_id='sub_4' WHERE id='turn_4';
    UPDATE managed_turns SET status='uncertain',writer_held=0,uncertain_reason='physical_stop_unreconciled' WHERE id='turn_4';
    UPDATE owned_sessions SET state='released',stop_receipt='stop_1',ownership_epoch=2 WHERE id='s1'`);
  assert.equal(physical.run().claudeLedger.managedTurns, 2);
});

// The transitions that are not the product's refuse: a step back, a change
// without the columns that move with it, a row gone without its owner stopping.
test("reconcile: transitions the product never writes refuse", async (t) => {
  const each = [
    // sending without the attempt: the product sets them in one statement.
    ["sending without an attempt", "UPDATE managed_deliveries SET state='sending' WHERE outbox_id='ob_2'"],
    // A sent delivery carrying another receipt: the schema allows it, the product never writes it.
    ["a sent delivery carrying another receipt", "UPDATE managed_deliveries SET receipt_id='rcpt_other',receipt_json='{\"attemptId\":\"att_other\"}' WHERE outbox_id='ob_2'"],
    // An uncertain turn (sealed with its writer released) rewritten as submitting: never a way back.
    ["an uncertain turn back to submitting", "UPDATE managed_turns SET status='submitting' WHERE id='turn_3'"],
    // The task status not following its turn.
    ["the task completed while its turn is uncertain", "UPDATE tasks SET status='completed' WHERE id='t3'"],
    // A launch stopped with no stop receipt.
    ["a launch stopped without a receipt", "UPDATE managed_launches SET state='stopped' WHERE id='l1'"],
    // The reservation gone while the launch is still active (the product deletes it only on release).
    ["the reservation gone under an active launch", "DELETE FROM managed_workspace_reservations WHERE workspace='/ws/one'"],
    // A dispatch bound without all four of launch, session, generation and epoch.
    ["a dispatch bound to a launch alone", "UPDATE managed_dispatches SET launch='l1' WHERE id='d1'"],
    // An uncertain turn's reason outside the product's vocabulary.
    ["an uncertainty reason the product never writes", "UPDATE managed_turns SET uncertain_reason='because' WHERE id='turn_3'"],
  ];
  for (const [name, sql] of each) {
    const r = retained(t);
    r.db().exec(sql);
    assert.throws(r.run, undefined, name);
  }
  // The session's cursor moved backwards (sealed at 3, now 2).
  const cursor = retained(t, { beforeSeal: "UPDATE owned_sessions SET prepared_cursor=3 WHERE id='s1'" });
  cursor.db().exec("UPDATE owned_sessions SET prepared_cursor=2 WHERE id='s1'");
  assert.throws(cursor.run, /Retained Claude ledger row changed/, "the prepared cursor moved backwards");
});

test("reconcile: a launch the product released takes its reservation with it", async (t) => {
  const r = retained(t);
  // releaseLaunch: processes settled, no active session, stop receipt, reservation deleted.
  r.db().exec(`UPDATE managed_processes SET exit_receipt='exit_2' WHERE process_key='app-server';
    UPDATE owned_sessions SET state='released',stop_receipt='stop_1',ownership_epoch=2 WHERE id='s1';
    UPDATE managed_launches SET state='stopped',stop_receipt='receipt:stopped' WHERE id='l1';
    DELETE FROM managed_workspace_reservations WHERE workspace='/ws/one';`);
  const result = r.run();
  assert.equal(result.claudeLedger.managedLaunches, 1);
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
