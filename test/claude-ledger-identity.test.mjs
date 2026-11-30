// The Claude ledger's identity (③): Core (state.json) is the trusted external
// state that says which file at the ledger path is the one this site created.
// The procedure runs in one order — a persisted creation intent (A), an
// exclusively created temporary ledger whose physical identity is recorded in
// Core (B) before a non-overwriting atomic publish installs it at the path,
// and the identity fixed in Core (C) before any route opens the file for
// writing — and every other state is refused with a typed code: a ledger Core
// never verified is recorded as blocked and stays blocked (what the file holds
// now proves nothing about what it held), a recorded temporary ledger missing
// from both its places is kept as evidence, a fixed identity whose file is
// missing or different is refused until the original is back. Nothing here
// adopts an unverified file and nothing deletes one. Isolated temporary
// directories and ledgers only; nothing reaches a model, Feishu or production.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/core.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import {
  claudeLedgerHandoverProjects,
  claudeLedgerPhase,
  claudeLedgerTempName,
} from "../src/managed-claude-ledger-identity.mjs";
import {
  claudeLedgerPathIdentity,
  claudeLedgerTrust,
  ensureClaudeLedger,
  isClaudeLedgerRefusal,
} from "../src/managed-claude-ledger.mjs";
import { openManagedClaudeClaims } from "../src/managed-claude-routing.mjs";

const CRASH = Object.assign(new Error("simulated process death"), { crash: true });
const hex64 = /^[a-f0-9]{64}$/;
const invalid = { code: "CLAUDE_LEDGER_IDENTITY_INVALID" };
const refusal = (code) => (error) => error?.code === code;
const sha256 = async (path) => createHash("sha256").update(await readFile(path)).digest("hex");
const mtime = (path) => lstatSync(path).mtimeMs;
const tempsIn = (dir) =>
  readdirSync(dir).filter((name) => claudeLedgerTempName.test(name)).sort();

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-claude-ledger-identity-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, "state.json");
  const file = join(dir, "managed-claude.sqlite");
  const open = async () => {
    const store = new Store(stateFile);
    await store.load();
    return store;
  };
  const core = await open();
  const ensure = (handover = "p", crash) => ensureClaudeLedger({ file, core, handover, crash });
  const state = () => core.snapshot().claudeLedger;
  // The record as the next process reads it: a fresh store on the same file.
  const restart = async () => {
    const next = await open();
    return {
      core: next,
      ensure: (handover = "p", crash) => ensureClaudeLedger({ file, core: next, handover, crash }),
      state: () => next.snapshot().claudeLedger,
    };
  };
  return { dir, file, core, ensure, state, restart };
}
// A ledger this product's ordinary entry created before Core knew any ledger
// at the path — the shape of a legacy ledger: built, and holding a claim.
async function legacyLedger(file) {
  const store = new ConversationStore(file, { claudeRouting: true });
  store.registerAgent({ projectId: "p", agentId: "claude" });
  store.registerChannel({ projectId: "p", channelId: "dm:ou_owner", kind: "private", mainAgentId: "claude" });
  store.claimClaudeSource({
    projectId: "p", channelId: "dm:ou_owner", messageId: "om_old", eventId: "evt_old",
    actorId: "ou_owner", claimedAt: 1,
  });
  store.close();
}

test("Core validation: the record's phases, shapes and the only transitions it allows", async (t) => {
  const f = await fixture(t);
  const change = (fn) => f.core.transact(fn);
  const generation = "b".repeat(64);
  const fileId = "c".repeat(64);
  const at = Date.now();
  // Nothing to something: only an intent or a blocked observation begins a
  // record — never a fixed identity, never a record without its required keys.
  await refused(f.core, (s) => { s.claudeLedger = { version: 1, generation, fileId, history: [] }; });
  await refused(f.core, (s) => { s.claudeLedger = { version: 1, history: [] }; });
  await refused(f.core, (s) => { s.claudeLedger = { version: 2, history: [] }; });
  // An intent: generation, intent and an empty history, nothing else.
  await change((s) => {
    s.claudeLedger = { version: 1, generation, intent: { generation, at, handover: "p", temps: [] }, history: [] };
  });
  assert.equal(claudeLedgerPhase(f.core.snapshot()), "intent");
  await refused(f.core, (s) => { delete s.claudeLedger.intent; });
  await refused(f.core, (s) => { s.claudeLedger.intent.generation = "d".repeat(64); });
  await refused(f.core, (s) => { s.claudeLedger.intent.temps.push({ name: "managed-claude.sqlite.not-a-uuid.tmp", fileId, at }); });
  await refused(f.core, (s) => { s.claudeLedger.intent.temps.push({ name: "managed-claude.sqlite.00000000-0000-4000-8000-000000000000.tmp", fileId, at, extra: 1 }); });
  // A temp's identity is recorded once, in order; the fix takes the last one's.
  const temp = { name: "managed-claude.sqlite.00000000-0000-4000-8000-000000000000.tmp", fileId, at };
  await change((s) => { s.claudeLedger.intent.temps.push(structuredClone(temp)); });
  await refused(f.core, (s) => { s.claudeLedger.intent.temps[0].fileId = "e".repeat(64); });
  await refused(f.core, (s) => { s.claudeLedger.intent.temps = []; });
  // A block never follows an intent, and an intent never becomes a block.
  await refused(f.core, (s) => { s.claudeLedger.history.push({ kind: "blocked", at, handover: "p", fileId: null, kindOfFile: "other", empty: null, digest: null }); });
  // Fixed with anything but the last temp's identity: refused.
  await refused(f.core, (s) => {
    s.claudeLedger.fileId = "f".repeat(64);
    s.claudeLedger.history.push({ kind: "created", at, handover: "p", generation, fileId: "f".repeat(64) });
    delete s.claudeLedger.intent;
  });
  // Fixed: the identity is the last temp's, the creation entry closes the
  // history, the intent is gone, and the record never changes again.
  await change((s) => {
    s.claudeLedger.fileId = fileId;
    s.claudeLedger.history.push({ kind: "created", at, handover: "p", generation, fileId });
    delete s.claudeLedger.intent;
  });
  const fixed = structuredClone(f.state());
  assert.equal(claudeLedgerPhase(f.core.snapshot()), "fixed");
  await refused(f.core, (s) => { s.claudeLedger.fileId = "f".repeat(64); });
  await refused(f.core, (s) => { s.claudeLedger.history.push({ kind: "blocked", at, handover: "p", fileId: null, kindOfFile: "other", empty: null, digest: null }); });
  await refused(f.core, (s) => { delete s.claudeLedger; });
  assert.deepEqual(f.state(), fixed);
  // The record round-trips through Core's own file as the next process reads it.
  const r = await f.restart();
  assert.deepEqual(r.state(), fixed);
  // A blocked record: observations only, never lifted into an intent.
  const g = await fixture(t);
  await g.core.transact((s) => {
    s.claudeLedger = { version: 1, history: [
      { kind: "blocked", at, handover: "p", fileId: null, kindOfFile: "other", empty: null, digest: null },
    ] };
  });
  assert.equal(claudeLedgerPhase(g.core.snapshot()), "blocked");
  const blocked = structuredClone(g.state());
  await refused(g.core, (s) => {
    s.claudeLedger = { version: 1, generation, intent: { generation, at, handover: "p", temps: [] }, history: [] };
  });
  await refused(g.core, (s) => {
    s.claudeLedger.history.push({ kind: "lifted", at, handover: "p" });
  });
  await refused(g.core, (s) => { s.claudeLedger.history = []; });
  await refused(g.core, (s) => { s.claudeLedger.fileId = fileId; });
  assert.deepEqual(g.state(), blocked);
  await g.core.transact((s) => {
    s.claudeLedger.history.push({ kind: "blocked", at: at + 1, handover: "p", fileId, kindOfFile: "ledger", empty: false, digest: "a".repeat(64) });
  });
  assert.equal(g.state().history.length, 2);
  // An unrelated Core write still commits beside the record, carried
  // unchanged.
  await g.core.transact((s) => { s.unrelatedFact = { ok: true }; });
  assert.equal(g.core.snapshot().unrelatedFact.ok, true);
});
// A change Core must refuse, through the real transaction: it rejects with the
// identity code and the live record — the record the next process would read —
// is not touched.
async function refused(core, change) {
  const before = core.snapshot();
  await assert.rejects(core.transact(change), invalid);
  assert.deepEqual(core.snapshot(), before);
}

test("a fresh site under a handover: intent → exclusive temporary ledger → identity recorded → non-overwriting publish → fixed, in that order, before any writable open", async (t) => {
  const f = await fixture(t);
  const seen = [];
  const probe = (point) => {
    const snapshot = f.state();
    const record = { point, phase: claudeLedgerPhase(f.core.snapshot()), temps: snapshot?.intent?.temps.length ?? null, path: claudeLedgerPathIdentity(f.file), dir: tempsIn(f.dir) };
    seen.push(record);
    if (point === "fixed") throw CRASH;
  };
  await assert.rejects(f.ensure("p", probe), (e) => e === CRASH);
  assert.deepEqual(
    seen.map((r) => [r.point, r.phase, r.temps, r.path !== null, r.dir.length]),
    [
      // A persisted: an intent, no temporary ledger yet, nothing at the path.
      ["intent", "intent", 0, false, 0],
      // The temporary ledger is built (and synced) before Core knows it.
      ["created", "intent", 0, false, 1],
      // B persisted: the temporary ledger's identity is Core's; still nothing
      // at the path.
      ["recorded", "intent", 1, false, 1],
      // Published: the path holds the recorded file; the coined name still
      // links to it; Core is not fixed yet.
      ["published", "intent", 1, true, 1],
      // The coined name is gone; the path holds the file; Core is not fixed
      // yet — no writable open happened before this point.
      ["installed", "intent", 1, true, 0],
      // C persisted: fixed.
      ["fixed", "fixed", null, true, 0],
    ],
  );
  const record = f.state();
  assert.match(record.generation, hex64);
  assert.match(record.fileId, hex64);
  assert.equal(record.fileId, claudeLedgerPathIdentity(f.file));
  assert.deepEqual(record.history.map((e) => [e.kind, e.handover, e.fileId, e.generation]), [["created", "p", record.fileId, record.generation]]);
  assert.equal(record.intent, undefined);
  // The fixed file is the ledger the route will open, and it describes itself
  // nowhere: no identity table, no stamp.
  const store = new ConversationStore(f.file, { claudeRouting: true });
  try {
    assert.equal(store.ledgerFileId, record.fileId);
    const tables = new DatabaseSync(f.file, { readOnly: true }).prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    assert.equal(tables.some((name) => /identity|stamp/i.test(name)), false);
    assert.ok(tables.includes("claude_dm_sources"));
  } finally {
    store.close();
  }
  assert.equal(lstatSync(f.file).mode & 0o777, 0o600);
  // A second composition verifies alone: the same identity, the record
  // unchanged, nothing created.
  assert.deepEqual(await f.ensure("p"), { phase: "fixed", fileId: record.fileId });
  assert.deepEqual(f.state(), record);
  assert.equal(tempsIn(f.dir).length, 0);
});

test("crash points before the identity is recorded (after A, after the temporary ledger): the same intent continues with a new temporary ledger; what was left behind is never deleted", async (t) => {
  for (const point of ["intent", "created"]) {
    const f = await fixture(t);
    await assert.rejects(f.ensure("p", (p) => { if (p === point) throw CRASH; }), (e) => e === CRASH);
    const before = f.state();
    assert.equal(claudeLedgerPhase(f.core.snapshot()), "intent");
    assert.equal(before.intent.temps.length, 0);
    const leftover = tempsIn(f.dir);
    assert.equal(leftover.length, point === "created" ? 1 : 0);
    assert.equal(claudeLedgerPathIdentity(f.file), null);
    // The next process: the recorded intent names no temporary ledger, so one
    // is created under the same generation and the identity is fixed to it.
    const r = await f.restart();
    assert.deepEqual(await r.ensure("p"), { phase: "fixed", fileId: claudeLedgerPathIdentity(f.file) });
    const after = r.state();
    assert.equal(after.generation, before.generation);
    // The unrecorded leftover stays where it was (nothing adopts or deletes it).
    assert.deepEqual(tempsIn(f.dir), leftover);
    assert.equal(claudeLedgerPathIdentity(f.file), after.fileId);
  }
});

test("crash after B with the recorded temporary ledger intact: the next process publishes that very file and fixes its identity; with the file gone from both places or swapped under its name, it refuses and keeps the evidence", async (t) => {
  // Intact: the recorded temporary ledger is published.
  {
    const f = await fixture(t);
    await assert.rejects(f.ensure("p", (p) => { if (p === "recorded") throw CRASH; }), (e) => e === CRASH);
    const temp = f.state().intent.temps[0];
    const tempPath = join(f.dir, temp.name);
    assert.equal(claudeLedgerPathIdentity(tempPath), temp.fileId);
    assert.equal(claudeLedgerPathIdentity(f.file), null);
    const r = await f.restart();
    assert.deepEqual(await r.ensure("p"), { phase: "fixed", fileId: temp.fileId });
    assert.equal(r.state().history.at(-1).fileId, temp.fileId);
    // The coined name is gone (it was the installed file's second link); the
    // path holds the recorded file.
    assert.deepEqual(tempsIn(f.dir), []);
    assert.equal(claudeLedgerPathIdentity(f.file), temp.fileId);
  }
  // Gone from both places: refused, evidence kept, nothing created.
  {
    const f = await fixture(t);
    await assert.rejects(f.ensure("p", (p) => { if (p === "recorded") throw CRASH; }), (e) => e === CRASH);
    const temp = f.state().intent.temps[0];
    await rm(join(f.dir, temp.name));
    const r = await f.restart();
    await assert.rejects(r.ensure("p"), refusal("claude_handover_ledger_unconfirmed"));
    assert.equal(claudeLedgerPhase(r.core.snapshot()), "intent");
    assert.deepEqual(r.state().intent.temps, [temp]);
    assert.equal(claudeLedgerPathIdentity(f.file), null);
    assert.deepEqual(tempsIn(f.dir), []);
    // The ordinary entry does not continue it either.
    await assert.rejects(r.ensure(null), refusal("claude_handover_ledger_pending"));
  }
  // Swapped under its recorded name: refused, the swap untouched.
  {
    const f = await fixture(t);
    await assert.rejects(f.ensure("p", (p) => { if (p === "recorded") throw CRASH; }), (e) => e === CRASH);
    const temp = f.state().intent.temps[0];
    const tempPath = join(f.dir, temp.name);
    await rename(tempPath, tempPath + ".kept");
    await writeFile(tempPath, "not the recorded ledger");
    const [digest, mtimeBefore] = [await sha256(tempPath), mtime(tempPath)];
    const r = await f.restart();
    await assert.rejects(r.ensure("p"), refusal("claude_handover_ledger_unconfirmed"));
    assert.equal(await sha256(tempPath), digest);
    assert.equal(mtime(tempPath), mtimeBefore);
    assert.deepEqual(r.state().intent.temps, [temp]);
    assert.equal(claudeLedgerPathIdentity(f.file), null);
  }
});

test("crash after the publish and before the fix: the next process fixes the identity of the file already at the path; a swap at the path in that window is refused, the swap untouched and the fix never written", async (t) => {
  // Published, coined name still linked: fix alone.
  {
    const f = await fixture(t);
    await assert.rejects(f.ensure("p", (p) => { if (p === "published") throw CRASH; }), (e) => e === CRASH);
    const temp = f.state().intent.temps[0];
    assert.equal(claudeLedgerPathIdentity(f.file), temp.fileId);
    assert.equal(claudeLedgerPathIdentity(join(f.dir, temp.name)), temp.fileId);
    const r = await f.restart();
    assert.deepEqual(await r.ensure("p"), { phase: "fixed", fileId: temp.fileId });
    assert.deepEqual(tempsIn(f.dir), []);
  }
  // Installed (coined name gone), not fixed: fix alone.
  {
    const f = await fixture(t);
    await assert.rejects(f.ensure("p", (p) => { if (p === "installed") throw CRASH; }), (e) => e === CRASH);
    const temp = f.state().intent.temps[0];
    assert.equal(claudeLedgerPathIdentity(f.file), temp.fileId);
    const r = await f.restart();
    assert.deepEqual(await r.ensure("p"), { phase: "fixed", fileId: temp.fileId });
  }
  // The identity race: after the publish, another file takes the path before
  // the fix — the composition refuses, the path keeps the swap, the record
  // stays an intent, and the next process refuses too.
  {
    const f = await fixture(t);
    await assert.rejects(f.ensure("p", (p) => { if (p === "published") throw CRASH; }), (e) => e === CRASH);
    const temp = f.state().intent.temps[0];
    await rename(f.file, join(f.dir, "installed.kept"));
    await writeFile(f.file, "a swap at the ledger path");
    const [digest, mtimeBefore] = [await sha256(f.file), mtime(f.file)];
    const r = await f.restart();
    await assert.rejects(r.ensure("p"), refusal("claude_handover_ledger_replaced"));
    assert.equal(await sha256(f.file), digest);
    assert.equal(mtime(f.file), mtimeBefore);
    assert.equal(claudeLedgerPhase(r.core.snapshot()), "intent");
    assert.deepEqual(r.state().intent.temps, [temp]);
    // The recorded file, moved aside, and the swap are both left alone; the
    // recorded temporary name still links to the recorded file.
    assert.equal(claudeLedgerPathIdentity(join(f.dir, temp.name)), temp.fileId);
    assert.equal(claudeLedgerPathIdentity(join(f.dir, "installed.kept")), temp.fileId);
    assert.deepEqual(tempsIn(f.dir), [temp.name]);
  }
});

test("a fixed identity: the original back in place composes; missing, a byte-identical copy or a backup copy at the path is refused with nothing modified", async (t) => {
  const f = await fixture(t);
  const { fileId } = await f.ensure("p");
  const record = f.state();
  const original = join(f.dir, "original.kept");
  // Moved away: refused; nothing is created at the path; the record is unchanged.
  await rename(f.file, original);
  await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_replaced"));
  await assert.rejects(f.ensure(null), refusal("claude_handover_ledger_replaced"));
  assert.equal(existsSync(f.file), false);
  assert.deepEqual(f.state(), record);
  assert.equal(claudeLedgerTrust(f.core.snapshot(), f.file).code, "claude_handover_ledger_replaced");
  // No reader trusts the empty path either: Core's record decides before the
  // path's existence does — a residual on the record alone (the fixed file is
  // `replaced` by its absence), the record-named project's sources stay off
  // the ordinary path, any other project is not its business, and nothing is
  // created at the path.
  const missingReader = openManagedClaudeClaims({ file: f.file, core: f.core });
  assert.deepEqual(missingReader.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_replaced" });
  assert.deepEqual(missingReader.projects(), ["p"]);
  assert.equal(missingReader.claims("p", "oc_dm", "om_any"), true);
  assert.equal(missingReader.retained("p"), true);
  assert.equal(missingReader.claims("q", "oc_q", "om_any"), false);
  assert.equal(missingReader.retained("q"), false);
  missingReader.close();
  assert.equal(existsSync(f.file), false);
  // The original back in place (same inode): the same fixed identity composes.
  await rename(original, f.file);
  assert.deepEqual(await f.ensure("p"), { phase: "fixed", fileId });
  assert.deepEqual(f.state(), record);
  // A byte-identical copy (another inode) at the path: refused — a copy is not
  // the file Core fixed — and the copy is untouched.
  await rename(f.file, original);
  await cp(original, f.file);
  const [digest, mtimeBefore] = [await sha256(f.file), mtime(f.file)];
  assert.equal(digest, await sha256(original));
  await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_replaced"));
  await assert.rejects(f.ensure(null), refusal("claude_handover_ledger_replaced"));
  assert.equal(await sha256(f.file), digest);
  assert.equal(mtime(f.file), mtimeBefore);
  assert.deepEqual(f.state(), record);
  // No reader trusts it either: a residual on the record alone — nothing is
  // read, the record-named project's sources stay off the ordinary path, and
  // any other project is not its business.
  const copyReader = openManagedClaudeClaims({ file: f.file, core: f.core });
  assert.deepEqual(copyReader.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_replaced" });
  assert.deepEqual(copyReader.projects(), ["p"]);
  assert.equal(copyReader.claims("p", "oc_dm", "om_any"), true);
  assert.equal(copyReader.retained("p"), true);
  assert.equal(copyReader.claims("q", "oc_q", "om_any"), false);
  assert.equal(copyReader.retained("q"), false);
  assert.equal(mtime(f.file), mtimeBefore);
  assert.equal(await sha256(f.file), digest);
  copyReader.close();
  assert.deepEqual(claudeLedgerTrust(f.core.snapshot(), f.file), { phase: "fixed", fileId: null, code: "claude_handover_ledger_replaced" });
  // The original back again: composes, to the same identity.
  await rm(f.file);
  await rename(original, f.file);
  assert.deepEqual(await f.ensure("p"), { phase: "fixed", fileId });
  // Truly deleted (not moved): refused; no in-product exit creates a new one.
  await rm(f.file);
  await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_replaced"));
  assert.equal(existsSync(f.file), false);
  assert.deepEqual(f.state(), record);
  assert.deepEqual(tempsIn(f.dir), []);
});

test("a file at the path Core never verified, under a handover: recorded as blocked in the same attempt and refused; the file is untouched", async (t) => {
  const f = await fixture(t);
  await legacyLedger(f.file);
  const [digest, mtimeBefore] = [await sha256(f.file), mtime(f.file)];
  await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_untrusted"));
  const record = f.state();
  assert.equal(claudeLedgerPhase(f.core.snapshot()), "blocked");
  assert.equal(record.version, 1);
  assert.equal(record.generation, undefined);
  assert.equal(record.fileId, undefined);
  assert.deepEqual(
    record.history.map((e) => [e.kind, e.handover, e.fileId, e.kindOfFile, e.empty, e.digest]),
    [["blocked", "p", claudeLedgerPathIdentity(f.file), "ledger", false, digest]],
  );
  assert.equal(await sha256(f.file), digest);
  assert.equal(mtime(f.file), mtimeBefore);
  assert.equal(tempsIn(f.dir).length, 0);
  // The ordinary entry and readers isolate the path as well: no reader opens
  // it, and the residual stands on the record alone (the handover it names).
  await assert.rejects(f.ensure(null), refusal("claude_handover_ledger_blocked"));
  const blockedReader = openManagedClaudeClaims({ file: f.file, core: f.core });
  assert.deepEqual(blockedReader.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_blocked" });
  assert.equal(blockedReader.claims("p", "oc_dm", "om_any"), true);
  assert.equal(blockedReader.claims("q", "oc_q", "om_any"), false);
  assert.equal(mtime(f.file), mtimeBefore);
  assert.deepEqual(claudeLedgerTrust(f.core.snapshot(), f.file), { phase: "blocked", fileId: null, code: "claude_handover_ledger_blocked" });
  assert.deepEqual(f.state(), record);
});

test("a block is never lifted: moving the old ledger away and restarting, swapping it for an empty file, moving that away — every restart still refuses, nothing is created, and the observations only accumulate", async (t) => {
  const f = await fixture(t);
  await legacyLedger(f.file);
  await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_untrusted"));
  const first = f.state();
  // Moved away, restart: still blocked — a free path is no proof of a first
  // initialization — and nothing is created there.
  await rename(f.file, join(f.dir, "legacy.kept"));
  let r = await f.restart();
  await assert.rejects(r.ensure("p"), refusal("claude_handover_ledger_blocked"));
  await assert.rejects(r.ensure(null), refusal("claude_handover_ledger_blocked"));
  assert.equal(existsSync(f.file), false);
  assert.deepEqual(r.state(), first);
  assert.deepEqual(tempsIn(f.dir), []);
  // The reader stands on the record alone over the empty path too: the block
  // names the project its observation was recorded for, and nothing is read.
  const movedReader = openManagedClaudeClaims({ file: f.file, core: r.core });
  assert.deepEqual(movedReader.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_blocked" });
  assert.deepEqual(movedReader.projects(), ["p"]);
  assert.equal(movedReader.claims("p", "oc_dm", "om_any"), true);
  assert.equal(movedReader.claims("q", "oc_q", "om_any"), false);
  movedReader.close();
  assert.equal(existsSync(f.file), false);
  // Back in place: the same observation adds nothing.
  await rename(join(f.dir, "legacy.kept"), f.file);
  await assert.rejects(r.ensure("p"), refusal("claude_handover_ledger_blocked"));
  assert.deepEqual(r.state(), first);
  // Swapped for an empty file: a second observation (what it is now), still
  // blocked — the earlier non-empty observation is not overwritten.
  await rename(f.file, join(f.dir, "legacy.kept"));
  await writeFile(f.file, "");
  const [digest, mtimeBefore] = [await sha256(f.file), mtime(f.file)];
  await assert.rejects(r.ensure("p"), refusal("claude_handover_ledger_blocked"));
  const second = r.state();
  assert.equal(second.history.length, 2);
  assert.deepEqual(
    second.history.map((e) => [e.kindOfFile, e.empty]),
    [["ledger", false], ["other", null]],
  );
  assert.equal(second.history[1].digest, digest);
  assert.equal(await sha256(f.file), digest);
  assert.equal(mtime(f.file), mtimeBefore);
  // The empty file moved away, restart: still blocked; the record is unchanged.
  await rename(f.file, join(f.dir, "empty.kept"));
  r = await f.restart();
  await assert.rejects(r.ensure("p"), refusal("claude_handover_ledger_blocked"));
  assert.equal(existsSync(f.file), false);
  assert.deepEqual(r.state(), second);
  assert.deepEqual(tempsIn(f.dir), []);
});

test("what is recorded of an unverified path: an unidentifiable file and a directory are 'other' without identity claims; an empty ledger this product's shape built is 'ledger', empty", async (t) => {
  // An unidentifiable file.
  {
    const f = await fixture(t);
    await writeFile(f.file, "not a ledger at all");
    await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_untrusted"));
    const [e] = f.state().history;
    assert.deepEqual([e.kindOfFile, e.empty, e.fileId !== null, e.digest], ["other", null, true, await sha256(f.file)]);
    // Moved away, restart: still blocked (an unidentifiable file may have been
    // a truncated or replaced ledger).
    await rename(f.file, join(f.dir, "kept"));
    const r = await f.restart();
    await assert.rejects(r.ensure("p"), refusal("claude_handover_ledger_blocked"));
    assert.equal(existsSync(f.file), false);
  }
  // A directory at the path.
  {
    const f = await fixture(t);
    await mkdir(f.file);
    await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_untrusted"));
    const [e] = f.state().history;
    assert.deepEqual([e.kindOfFile, e.empty, e.fileId, e.digest], ["other", null, null, null]);
    await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_blocked"));
    assert.equal(f.state().history.length, 1);
  }
  // An empty ledger of this product's shape (built by the ordinary entry,
  // never claimed).
  {
    const f = await fixture(t);
    new ConversationStore(f.file, { claudeRouting: true }).close();
    await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_untrusted"));
    const [e] = f.state().history;
    assert.deepEqual([e.kindOfFile, e.empty, e.fileId], ["ledger", true, claudeLedgerPathIdentity(f.file)]);
    await rename(f.file, join(f.dir, "kept"));
    const r = await f.restart();
    await assert.rejects(r.ensure("p"), refusal("claude_handover_ledger_blocked"));
    assert.equal(existsSync(f.file), false);
  }
});

test("the strict rule for the ordinary entry: an unregistered site behaves as before; a registered site is verified alone and never creates or adopts", async (t) => {
  // Unregistered, no handover: nothing is verified, created or recorded.
  const f = await fixture(t);
  assert.deepEqual(await f.ensure(null), { phase: "unregistered", fileId: null });
  assert.equal(existsSync(f.file), false);
  assert.equal(f.state(), undefined);
  // Nothing to guard for the reader either: an unregistered site without a
  // file has no residual at all.
  assert.equal(openManagedClaudeClaims({ file: f.file, core: f.core }), null);
  // An intent the handover has not continued: the ordinary entry waits.
  await assert.rejects(f.ensure("p", (p) => { if (p === "intent") throw CRASH; }), (e) => e === CRASH);
  await assert.rejects(f.ensure(null), refusal("claude_handover_ledger_pending"));
  assert.equal(existsSync(f.file), false);
  // The reader over the empty path under the intent: on the record alone
  // (pending) — the intent's handover project fenced, nothing read, nothing
  // created.
  const pendingReader = openManagedClaudeClaims({ file: f.file, core: f.core });
  assert.deepEqual(pendingReader.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_pending" });
  assert.deepEqual(pendingReader.projects(), ["p"]);
  assert.equal(pendingReader.claims("p", "oc_dm", "om_any"), true);
  assert.equal(pendingReader.claims("q", "oc_q", "om_any"), false);
  pendingReader.close();
  assert.equal(existsSync(f.file), false);
  // Other projects' Core writes commit while the intent is pending; the record
  // is carried unchanged.
  await f.core.transact((s) => { s.unrelatedFact = { ok: true }; });
  assert.equal(f.core.snapshot().unrelatedFact.ok, true);
  assert.equal(claudeLedgerPhase(f.core.snapshot()), "intent");
  // Fixed: the ordinary entry composes on the verified file alone.
  const r = await f.restart();
  await r.ensure("p");
  assert.deepEqual(await r.ensure(null), { phase: "fixed", fileId: claudeLedgerPathIdentity(f.file) });
  // Unregistered with a file: the ordinary entry's existing behavior is to
  // read it (a residual without Core reads as before).
  const g = await fixture(t);
  await legacyLedger(g.file);
  assert.deepEqual(await g.ensure(null), { phase: "unregistered", fileId: null });
  const residual = openManagedClaudeClaims({ file: g.file, core: g.core });
  try {
    assert.deepEqual(residual.trust, { phase: "unregistered", fileId: null });
    assert.equal(residual.claims("p", "dm:ou_owner", "om_old"), true);
    // No fixed identity: the audit reads, and nothing is ever written.
    assert.deepEqual(residual.settle("p"), { settled: [], refused: null });
  } finally {
    residual.close();
  }
});

test("a residual reader trusts Core's fixed file alone, reads it read-only, and writes only what an audit found to settle — into that same file", async (t) => {
  const f = await fixture(t);
  const { fileId } = await f.ensure("p");
  const [digest, mtimeBefore] = [await sha256(f.file), mtime(f.file)];
  const residual = openManagedClaudeClaims({ file: f.file, core: f.core });
  assert.deepEqual(residual.trust, { phase: "fixed", fileId });
  residual.assertLedgerFile();
  assert.equal(residual.claims("p", "dm:ou_owner", "om_none"), false);
  assert.deepEqual(residual.projects(), []);
  assert.equal(residual.retained("p"), false);
  // The audit is read-only: nothing to settle, nothing written, not a byte
  // changed (no schema creation, no migration, no journal).
  assert.deepEqual(residual.settle("p"), { settled: [], refused: null });
  assert.deepEqual(residual.settle("p", { write: false }), { settled: [], refused: null });
  residual.close();
  assert.equal(await sha256(f.file), digest);
  assert.equal(mtime(f.file), mtimeBefore);
  assert.deepEqual(readdirSync(f.dir).filter((n) => n.startsWith("managed-claude.sqlite")), ["managed-claude.sqlite"]);
  // After the file was swapped: no reader opens it; the residual stands on
  // the record alone, for the project the record names.
  await rename(f.file, join(f.dir, "kept"));
  await cp(join(f.dir, "kept"), f.file);
  const swapped = openManagedClaudeClaims({ file: f.file, core: f.core });
  assert.deepEqual(swapped.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_replaced" });
  assert.equal(swapped.claims("p", "dm:ou_owner", "om_none"), true);
  assert.equal(swapped.claims("q", "dm:ou_owner", "om_none"), false);
  // The copy is as it was made: not a byte of it changed by the reader.
  assert.equal(await sha256(f.file), digest);
});

test("a fixed identity whose file no longer holds a ledger — the same file emptied, overwritten, truncated, made unreadable, or holding another schema in place: refused as damaged, read only, nothing modified, no reader opens it and no read-write constructor reaches it; the original content back in the same file composes, and its claims deny again", async (t) => {
  const f = await fixture(t);
  const { fileId } = await f.ensure("p");
  // The fixed ledger holds a claim: a source that must never run again.
  {
    const store = new ConversationStore(f.file, { claudeRouting: true });
    store.registerAgent({ projectId: "p", agentId: "claude" });
    store.registerChannel({ projectId: "p", channelId: "dm:ou_owner", kind: "private", mainAgentId: "claude" });
    store.claimClaudeSource({
      projectId: "p", channelId: "dm:ou_owner", messageId: "om_old", eventId: "evt_old",
      actorId: "ou_owner", claimedAt: 1,
    });
    store.close();
  }
  const record = f.state();
  const original = await readFile(f.file);
  const mode = () => lstatSync(f.file).mode & 0o777;
  const shape = async () => [await sha256(f.file), mtime(f.file), mode()];
  // `unreadable`: the file cannot be digested while it is refused, so its
  // time and mode are what the refusals must leave alone (its digest is
  // compared once it is readable again).
  const refused = async (reason, detail, { unreadable = false } = {}) => {
    const was = unreadable ? [mtime(f.file), mode()] : await shape();
    const attempt = await f.ensure("p").then(() => null, (error) => error);
    assert.ok(isClaudeLedgerRefusal(attempt), "a typed refusal of the ledger procedure");
    assert.equal(attempt.code, "claude_handover_ledger_damaged");
    assert.equal(attempt.detail.reason, reason);
    if (detail) assert.deepEqual(attempt.detail[detail[0]], detail[1]);
    // Core's identity is untouched by the damage: the record still names the
    // file and the identity reader still finds it — the structure is what
    // refuses, and the record is not reshaped by it.
    assert.deepEqual(claudeLedgerTrust(f.core.snapshot(), f.file), { phase: "fixed", fileId, code: null });
    assert.deepEqual(f.state(), record);
    // A reader opens nothing: the residual stands on the record alone — every
    // private source of the project the record names is kept from the
    // ordinary path, claimed or not; another project is not its business; a
    // withdrawal over it is refused on the record's code.
    const residual = openManagedClaudeClaims({ file: f.file, core: f.core });
    assert.deepEqual(residual.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_damaged" });
    assert.equal(residual.claims("p", "dm:ou_owner", "om_old"), true);
    assert.equal(residual.claims("p", "dm:ou_owner", "om_never"), true);
    assert.equal(residual.claims("q", "dm:ou_owner", "om_old"), false);
    assert.deepEqual(residual.status(), { status: "record-only", code: "claude_handover_ledger_damaged" });
    assert.equal(residual.settle("p").refused.ledger, "claude_handover_ledger_damaged");
    residual.close();
    // The refusals modified nothing: not a byte, not a time, not a mode (no
    // chmod, no journal, no schema creation), and nothing appeared beside it.
    assert.deepEqual(unreadable ? [mtime(f.file), mode()] : await shape(), was);
    assert.deepEqual(readdirSync(f.dir).filter((n) => n.startsWith("managed-claude.sqlite")), ["managed-claude.sqlite"]);
  };
  const restored = async () => {
    await writeFile(f.file, original);
    assert.equal(claudeLedgerPathIdentity(f.file), fileId);
    assert.deepEqual(await f.ensure("p"), { phase: "fixed", fileId });
    assert.deepEqual(f.state(), record);
    const residual = openManagedClaudeClaims({ file: f.file, core: f.core });
    assert.deepEqual(residual.trust, { phase: "fixed", fileId });
    assert.equal(residual.claims("p", "dm:ou_owner", "om_old"), true);
    assert.equal(residual.claims("p", "dm:ou_owner", "om_never"), false);
    residual.close();
  };
  // Emptied in place: the same inode, zero bytes — what a read-write
  // constructor would silently initialize as a fresh ledger.
  await writeFile(f.file, "");
  await refused("empty");
  await restored();
  // Overwritten in place with other bytes.
  await writeFile(f.file, "not a database\n");
  await refused("not_a_database");
  await restored();
  // Truncated: the header page alone survives.
  await writeFile(f.file, original.subarray(0, 4096));
  await refused("integrity");
  await restored();
  // Another schema in the same file: a version this build's ledger never has.
  {
    const db = new DatabaseSync(f.file);
    db.exec("PRAGMA user_version=1; CREATE TABLE x(a)");
    db.close();
  }
  await refused("schema", ["version", 1]);
  await restored();
  // This build's version with one of the route's tables gone.
  {
    const db = new DatabaseSync(f.file);
    db.exec("DROP TABLE claude_dm_sources");
    db.close();
  }
  await refused("schema", ["missing", ["claude_dm_sources"]]);
  await restored();
  // Unreadable: the mode alone — the identity, the bytes and the times as
  // they were; readable again, the same file composes.
  const whole = await sha256(f.file);
  await chmod(f.file, 0o000);
  await refused("unreadable", null, { unreadable: true });
  await chmod(f.file, 0o600);
  assert.equal(await sha256(f.file), whole);
  assert.deepEqual(await f.ensure("p"), { phase: "fixed", fileId });
  assert.deepEqual(f.state(), record);
});

test("the recorded temporary ledger installed at the path but not yet fixed, emptied before the next process: refused as damaged before the fix and the record stays an intent; the content back lets the fix complete", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.ensure("p", (p) => { if (p === "installed") throw CRASH; }), (e) => e === CRASH);
  const temp = f.state().intent.temps[0];
  const original = await readFile(f.file);
  await writeFile(f.file, "");
  const r = await f.restart();
  const attempt = await r.ensure("p").then(() => null, (error) => error);
  assert.equal(attempt?.code, "claude_handover_ledger_damaged");
  assert.equal(attempt.detail.reason, "empty");
  assert.equal(claudeLedgerPhase(r.core.snapshot()), "intent");
  assert.equal((await readFile(f.file)).length, 0);
  assert.deepEqual(r.state().intent.temps, [temp]);
  await writeFile(f.file, original);
  assert.deepEqual(await r.ensure("p"), { phase: "fixed", fileId: temp.fileId });
  assert.deepEqual(tempsIn(f.dir), []);
});

test("a Core transaction the shutdown fenced (no outcome) is no record: the procedure refuses instead of continuing without its record", async (t) => {
  const f = await fixture(t);
  // A store whose writes resolve without an outcome, as the atomic host's
  // fenced transactions do.
  const fenced = {
    snapshot: () => f.core.snapshot(),
    transact: async () => undefined,
  };
  await assert.rejects(
    ensureClaudeLedger({ file: f.file, core: fenced, handover: "p" }),
    refusal("claude_handover_ledger_pending"),
  );
  assert.equal(existsSync(f.file), false);
  assert.deepEqual(tempsIn(f.dir), []);
});

test("the handover projects Core's record names: none while unregistered, the observed handover once blocked, the intent's once begun, the fixed entry's once fixed — read from the record alone", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(claudeLedgerHandoverProjects(f.core.snapshot()), []);
  // Blocked: the observation names the handover it was made for.
  await legacyLedger(f.file);
  await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_untrusted"));
  assert.deepEqual(claudeLedgerHandoverProjects(f.core.snapshot()), ["p"]);
  // A second handover observing the very same file adds nothing: the trail
  // records observations of the file, not per handover.
  await assert.rejects(f.ensure("q"), refusal("claude_handover_ledger_blocked"));
  assert.deepEqual(f.state().history.map((e) => e.handover), ["p"]);
  assert.deepEqual(claudeLedgerHandoverProjects(f.core.snapshot()), ["p"]);
  // Intent and fixed: the handover the intent was begun for.
  const g = await fixture(t);
  const halt = Object.assign(new Error("crash at intent"), { code: "CRASH" });
  await assert.rejects(g.ensure("r", (step) => { if (step === "intent") throw halt; }), halt);
  assert.equal(claudeLedgerPhase(g.core.snapshot()), "intent");
  assert.deepEqual(claudeLedgerHandoverProjects(g.core.snapshot()), ["r"]);
  const r = await g.restart();
  await r.ensure("r");
  assert.deepEqual(claudeLedgerHandoverProjects(r.core.snapshot()), ["r"]);
  assert.deepEqual(r.state().history.map((e) => e.handover), ["r"]);
  // A record that names nothing (no handover in any entry) names nothing.
  const bare = { claudeLedger: { version: 1, history: [], generation: "a".repeat(64), fileId: "b".repeat(64) } };
  assert.deepEqual(claudeLedgerHandoverProjects(bare), []);
  assert.deepEqual(claudeLedgerHandoverProjects({}), []);
  assert.deepEqual(claudeLedgerHandoverProjects(undefined), []);
});
