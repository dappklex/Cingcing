// Independent re-verification of the Claude ledger's physical identity (③:
// implementer commits 9df8aed → b9c681d → 33bbd2e → 0ca8944 → 42b3392) at the
// unit level, by a
// method of its own: a real process death (SIGKILL from inside the creation
// procedure's own hook — no finally, no close, no flush) at every step, with
// the next process reading Core's record from disk; Core's state file, the
// directory's entries and the ledger's bytes fingerprinted across every
// refusal; the residual reader's read-only-ness measured on the file
// (user_version, table set, bytes, journal sidecars); and the record-named
// scope when nothing is at the path. Real Core store and real files in
// isolated temporary directories; no model, no Feishu, nothing of production.
//
// A/B contract: a FACT pins the behaviour of the reviewed revision; a desired
// test (todo) states the expectation and must pass once the todo flag is
// removed.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/core.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { claudeLedgerPhase, claudeLedgerTempName } from "../src/managed-claude-ledger-identity.mjs";
import {
  claudeLedgerPathIdentity,
  claudeLedgerTrust,
  ensureClaudeLedger,
} from "../src/managed-claude-ledger.mjs";
import { openManagedClaudeClaims } from "../src/managed-claude-routing.mjs";

// 9df8aed (③): Core records the ledger's physical identity.
const CORE = /export async function ensureClaudeLedger/.test(
  readFileSync(new URL("../src/managed-claude-ledger.mjs", import.meta.url), "utf8"),
);
// b9c681d (③b): a registered path no reader may open leaves a residual that
// reads nothing and stands on the record alone.
const RECORD_ONLY = CORE && /record-only/.test(
  readFileSync(new URL("../src/managed-claude-routing.mjs", import.meta.url), "utf8"),
);
// 0ca8944: a Core-fixed file is checked read only — non-empty, SQLite, of this
// build's schema, intact — before any reader opens it; a failure is the typed
// refusal claude_handover_ledger_damaged and nothing opens.
const DAMAGED = CORE && /export function claudeLedgerStructure/.test(
  readFileSync(new URL("../src/managed-claude-ledger.mjs", import.meta.url), "utf8"),
);
// 42b3392: Core's record decides before the path's existence does — a
// registered path holding nothing leaves a record-only residual on Core's code,
// and the ordinary entry guards on a file or a record (claudeLedgerGuarded).
const GUARDED = RECORD_ONLY && /claudeLedgerGuarded/.test(
  readFileSync(new URL("../src/main.mjs", import.meta.url), "utf8"),
);

const worker = fileURLToPath(new URL("./fixtures/claude-ledger-create-worker.mjs", import.meta.url));
const hex64 = /^[a-f0-9]{64}$/;
const refusal = (code) => (error) => error?.code === code;
const STEPS = ["intent", "created", "recorded", "published", "installed", "fixed"];
const sha256 = async (path) => createHash("sha256").update(await readFileSync(path)).digest("hex");
const tempsIn = (dir) =>
  readdirSync(dir).filter((name) => claudeLedgerTempName.test(name)).sort();

async function fixture(t) {
  assert.ok(CORE, "9df8aed: Core records the ledger's identity");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cingcing-review-ledger-core-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, "state.json");
  const file = join(dir, "managed-claude.sqlite");
  const marker = join(dir, "marker.txt");
  const open = async () => {
    const store = new Store(stateFile);
    await store.load();
    return store;
  };
  const core = await open();
  const ensure = (handover = "p", crash) => ensureClaudeLedger({ file, core, handover, crash });
  const state = () => core.snapshot().claudeLedger;
  const restart = async () => {
    const next = await open();
    return {
      core: next,
      ensure: (handover = "p", crash) => ensureClaudeLedger({ file, core: next, handover, crash }),
      state: () => next.snapshot().claudeLedger,
    };
  };
  return { dir, stateFile, file, marker, core, ensure, state, restart, original: join(dir, "original.kept") };
}

// A ledger this product's ordinary entry created before Core knew any ledger
// at the path — the shape of a legacy ledger: built, and holding a claim.
function legacyLedger(file) {
  const store = new ConversationStore(file, { claudeRouting: true });
  store.registerAgent({ projectId: "p", agentId: "claude" });
  store.registerChannel({ projectId: "p", channelId: "dm:oc_dm", kind: "private", mainAgentId: "claude" });
  store.claimClaudeSource({
    projectId: "p",
    channelId: "dm:oc_dm",
    messageId: "om_old",
    eventId: "evt_old",
    actorId: "ou_owner",
    claimedAt: 1,
  });
  store.close();
}

// A process running the creation procedure until its hook kills it at `step`.
const dieAt = (f, step, handover = "p") =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, f.stateFile, f.file, handover, step, f.marker], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal, out }));
  });

// Everything a refusal could have touched: Core's file, the directory's
// entries with their inodes, and the ledger's bytes and header.
async function fingerprint(f) {
  const entries = readdirSync(f.dir).map((name) => [name, lstatSync(join(f.dir, name)).ino]);
  const result = {
    state: existsSync(f.stateFile) ? await sha256(f.stateFile) : null,
    entries: entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  };
  if (existsSync(f.file)) {
    const db = new DatabaseSync(f.file, { readOnly: true });
    try {
      result.ledger = await sha256(f.file);
      result.userVersion = db.prepare("PRAGMA user_version").get().user_version;
      result.tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all()
        .map((r) => r.name);
    } finally {
      db.close();
    }
  }
  return result;
}

test(
  "REVIEW-FACT U1 (③) creation under a real process death: killed at each step — after the intent, after the temporary ledger, after its identity was recorded, after the publish, after the install — the next process reads Core's record from disk and brings the path to the one fixed file: the same generation, the recorded temporary ledger published as it was, an unrecorded leftover never deleted, the identity fixed before any writable open; the original moved aside and back composes again to that identity",
  { timeout: 120000, skip: CORE ? false : "9df8aed: Core-recorded identity" },
  async (t) => {
    const shapes = {
      // step: [temps recorded, temporary ledgers in the directory, a file at the path]
      intent: [0, 0, false],
      created: [0, 1, false],
      recorded: [1, 1, false],
      published: [1, 1, true],
      installed: [1, 0, true],
    };
    for (const [step, [temps, inDir, atPath]] of Object.entries(shapes)) {
      const f = await fixture(t);
      const death = await dieAt(f, step);
      assert.equal(death.signal, "SIGKILL", step + ": the process died at its hook — " + death.out);
      assert.deepEqual(
        readFileSync(f.marker, "utf8").trim().split("\n"),
        STEPS.slice(0, STEPS.indexOf(step) + 1),
        step + ": the steps the procedure reached, in order",
      );
      // What the next process finds, read without any store: the record as
      // Core's file holds it, the directory, the path.
      const onDisk = JSON.parse(readFileSync(f.stateFile, "utf8")).claudeLedger;
      assert.equal(claudeLedgerPhase({ claudeLedger: onDisk }), "intent", step);
      assert.equal(onDisk.intent.temps.length, temps, step);
      assert.equal(tempsIn(f.dir).length, inDir, step);
      const recorded = onDisk.intent.temps.at(-1) ?? null;
      if (atPath) assert.equal(claudeLedgerPathIdentity(f.file), recorded.fileId, step);
      else assert.equal(claudeLedgerPathIdentity(f.file), null, step);
      if (recorded && inDir) assert.equal(claudeLedgerPathIdentity(join(f.dir, recorded.name)), recorded.fileId, step);
      const leftover = tempsIn(f.dir).filter((name) => name !== recorded?.name);
      // The next process continues the recorded intent.
      const next = await f.restart();
      const result = await next.ensure("p");
      const after = next.state();
      assert.deepEqual([result.phase, result.fileId === claudeLedgerPathIdentity(f.file)], ["fixed", true], step);
      assert.equal(after.generation, onDisk.generation, step + ": the same generation");
      assert.equal(after.intent, undefined, step);
      assert.deepEqual(
        after.history.map((e) => [e.kind, e.handover, e.fileId, e.generation]),
        [["created", "p", result.fileId, after.generation]],
        step,
      );
      assert.equal(lstatSync(f.file).mode & 0o777, 0o600, step);
      if (recorded) assert.equal(result.fileId, recorded.fileId, step + ": the recorded file is the fixed file");
      else assert.notEqual(result.fileId, undefined, step);
      // The unrecorded leftover stays where it was; the coined name of the
      // published ledger is gone. The marker file is this test's own.
      assert.deepEqual(
        tempsIn(f.dir),
        leftover,
        step + ": nothing deleted, nothing left but the unrecorded leftover",
      );
      // The record round-trips once more, and the original back in place
      // composes to the same identity after being moved aside.
      const again = await f.restart();
      assert.deepEqual(await again.ensure("p"), result, step);
      await rename(f.file, f.original);
      await assert.rejects(again.ensure("p"), refusal("claude_handover_ledger_replaced"), step);
      assert.equal(existsSync(f.file), false, step);
      await rename(f.original, f.file);
      assert.deepEqual(await again.ensure("p"), result, step);
      t.diagnostic(step + " → fixed " + (recorded ? "the recorded file" : "a new temporary ledger") + ", leftover " + leftover.length);
    }
  },
);

test(
  "REVIEW-FACT U2 (③) refusals write nothing in place: a fixed identity replaced by a byte-identical copy — the handover composition, the ordinary rule, the trust query and the residual reader's audit all refuse, and Core's state file, the directory's entries and the copy's bytes are the same before and after; the original back composes to the same identity with the record unchanged; a deleted original has no exit",
  { timeout: 60000, skip: CORE ? false : "9df8aed: Core-recorded identity" },
  async (t) => {
    const f = await fixture(t);
    const { fileId } = await f.ensure("p");
    const record = f.state();
    await rename(f.file, f.original);
    await cp(f.original, f.file);
    assert.equal(await sha256(f.file), await sha256(f.original));
    const before = await fingerprint(f);
    await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_replaced"));
    await assert.rejects(f.ensure(null), refusal("claude_handover_ledger_replaced"));
    assert.equal(claudeLedgerTrust(f.core.snapshot(), f.file).code, "claude_handover_ledger_replaced");
    const reader = openManagedClaudeClaims({ file: f.file, core: f.core });
    if (!RECORD_ONLY) {
      // 9df8aed: no reader at all for a path that is not the fixed file — and
      // so nothing left to deny the ordinary path (the hole ③b closed).
      assert.equal(reader, null);
    } else {
      assert.deepEqual(reader.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_replaced" });
      assert.deepEqual(reader.projects(), ["p"]);
      assert.equal(reader.claims("p", "oc_dm", "om_old"), true);
      assert.equal(reader.retained("p"), true);
      assert.equal(reader.claims("q", "oc_q", "om_x"), false);
      assert.throws(() => reader.assertLedgerFile(), refusal("claude_handover_ledger_untrusted"));
      assert.deepEqual(await reader.receive(), { status: "ignored" });
      assert.equal(reader.status().code, "claude_handover_ledger_replaced");
      assert.deepEqual(reader.settle("p").refused.ledger, "claude_handover_ledger_replaced");
    }
    if (reader) reader.close();
    assert.deepEqual(await fingerprint(f), before, "not a byte, not an entry, not a header changed");
    assert.deepEqual(f.state(), record);
    assert.equal(tempsIn(f.dir).length, 0);
    // The original back (the same inode): composes, the record unchanged.
    await rm(f.file);
    await rename(f.original, f.file);
    assert.deepEqual(await f.ensure("p"), { phase: "fixed", fileId });
    assert.deepEqual(f.state(), record);
    // Truly deleted: refused, nothing created, the record unchanged — the
    // in-product exit is the original file alone.
    await rm(f.file);
    const beforeDeleted = await fingerprint(f);
    await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_replaced"));
    await assert.rejects(f.ensure(null), refusal("claude_handover_ledger_replaced"));
    assert.deepEqual(await fingerprint(f), beforeDeleted);
    assert.deepEqual(f.state(), record);
  },
);

test(
  "REVIEW-FACT U2b (③) an unverified path: the one write is the blocked observation in Core (by design, with the file's identity and one sha256); the file, its mtime and the directory are otherwise untouched; the next refusals — the same file, the file moved away, the ordinary rule — change nothing on disk",
  { timeout: 60000, skip: CORE ? false : "9df8aed: Core-recorded identity" },
  async (t) => {
    const f = await fixture(t);
    legacyLedger(f.file);
    const [digest, mtime] = [await sha256(f.file), lstatSync(f.file).mtimeMs];
    const stateBefore = existsSync(f.stateFile) ? await sha256(f.stateFile) : null;
    await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_untrusted"));
    const record = f.state();
    assert.equal(claudeLedgerPhase(f.core.snapshot()), "blocked");
    assert.deepEqual(
      record.history.map((e) => [e.kind, e.handover, e.fileId, e.kindOfFile, e.empty, e.digest]),
      [["blocked", "p", claudeLedgerPathIdentity(f.file), "ledger", false, digest]],
    );
    assert.notEqual(await sha256(f.stateFile), stateBefore, "the observation is the one write");
    assert.equal(await sha256(f.file), digest);
    assert.equal(lstatSync(f.file).mtimeMs, mtime);
    assert.equal(tempsIn(f.dir).length, 0);
    const before = await fingerprint(f);
    await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_blocked"));
    await assert.rejects(f.ensure(null), refusal("claude_handover_ledger_blocked"));
    assert.equal(claudeLedgerTrust(f.core.snapshot(), f.file).code, "claude_handover_ledger_blocked");
    assert.deepEqual(await fingerprint(f), before, "a repeated refusal writes nothing");
    assert.deepEqual(f.state(), record);
    // The file moved away: still blocked, nothing created in its place.
    await rename(f.file, f.original);
    const beforeMoved = await fingerprint(f);
    await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_blocked"));
    await assert.rejects(f.ensure(null), refusal("claude_handover_ledger_blocked"));
    assert.deepEqual(await fingerprint(f), beforeMoved);
    assert.equal(existsSync(f.file), false);
    assert.deepEqual(f.state(), record);
  },
);

test(
  "REVIEW-FACT U3 (③) the residual reader of a Core-fixed ledger is read-only through and through: user_version, the table set, the file's bytes, its mtime and the directory are the same before and after claims, retained, projects, the audit and a write-requested settle with nothing to settle; no journal or wal sidecar appears; the claims it holds still deny the ordinary path; a fixed file of an older shape (tables of the current shape missing) is neither completed nor migrated",
  { timeout: 60000, skip: CORE ? false : "9df8aed: Core-recorded identity" },
  async (t) => {
    // The current shape, holding a claim.
    const f = await fixture(t);
    const { fileId } = await f.ensure("p");
    const writer = new ConversationStore(f.file, { claudeRouting: true });
    assert.equal(writer.ledgerFileId, fileId);
    writer.registerAgent({ projectId: "p", agentId: "claude" });
    writer.registerChannel({ projectId: "p", channelId: "dm:oc_dm", kind: "private", mainAgentId: "claude" });
    writer.claimClaudeSource({
      projectId: "p",
      channelId: "dm:oc_dm",
      messageId: "om_old",
      eventId: "evt_old",
      actorId: "ou_owner",
      claimedAt: 1,
    });
    writer.close();
    const before = await fingerprint(f);
    assert.ok(before.tables.includes("claude_withdrawn_turns") && before.tables.includes("claude_fenced_sources"));
    const reader = openManagedClaudeClaims({ file: f.file, core: f.core });
    assert.deepEqual(reader.trust, { phase: "fixed", fileId });
    reader.assertLedgerFile();
    assert.equal(reader.claims("p", "dm:oc_dm", "om_old"), true);
    assert.equal(reader.claims("p", "dm:oc_dm", "om_none"), false);
    assert.equal(reader.claims("q", "dm:oc_dm", "om_old"), false);
    assert.deepEqual(reader.projects(), ["p"]);
    assert.equal(reader.retained("p"), true);
    assert.deepEqual(reader.settle("p"), { settled: [], refused: null });
    assert.deepEqual(reader.settle("p", { write: false }), { settled: [], refused: null });
    reader.close();
    assert.deepEqual(await fingerprint(f), before, "read-only: not a byte, not a header, not an entry");
    assert.equal(lstatSync(f.file).mode & 0o777, 0o600);
    // An older shape: tables the current shape has are missing. The reader
    // neither creates nor migrates them; whatever it answers, the file is as
    // it was. 0ca8944+: the read-only structure check refuses the file before
    // any reader opens it — nothing opens, and the record alone fences the
    // named projects, with the damaged code.
    const older = await fixture(t);
    await older.ensure("p");
    const g = new DatabaseSync(older.file);
    g.exec("DROP TABLE claude_withdrawn_turns; DROP TABLE claude_fenced_sources;");
    g.close();
    const beforeOlder = await fingerprint(older);
    assert.equal(beforeOlder.tables.includes("claude_withdrawn_turns"), false);
    const oldReader = openManagedClaudeClaims({ file: older.file, core: older.core });
    if (DAMAGED) {
      assert.deepEqual(oldReader.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_damaged" });
      assert.deepEqual(oldReader.projects(), ["p"]);
      assert.equal(oldReader.claims("p", "oc_dm", "om_any"), true);
      assert.equal(oldReader.claims("q", "oc_q", "om_any"), false);
    } else {
      assert.deepEqual(oldReader.trust, { phase: "fixed", fileId: claudeLedgerPathIdentity(older.file) });
    }
    const answers = {};
    for (const [name, call] of [
      ["claims", () => oldReader.claims("p", "dm:oc_dm", "om_old")],
      ["projects", () => oldReader.projects()],
      ["retained", () => oldReader.retained("p")],
      ["settle", () => oldReader.settle("p")],
      ["settle(write:false)", () => oldReader.settle("p", { write: false })],
    ]) {
      try {
        answers[name] = JSON.stringify(call());
      } catch (error) {
        answers[name] = "throws " + (error.code ?? error.message);
      }
    }
    t.diagnostic("older shape → " + JSON.stringify(answers));
    oldReader.close();
    assert.deepEqual(await fingerprint(older), beforeOlder, "an older fixed file is neither completed nor migrated");
  },
);

test(
  "REVIEW-FACT U4 (③b b9c681d) with a registered path no reader may open and the file present, the residual stands on the record alone: every private source of a record-named project is denied the ordinary path (a claim it cannot read from one never made), another project is not its business, nothing is received, a withdrawal over it is refused with the record's code; named are the handover projects of the record's entries and of its intent, and a project whose handover is in effect",
  { timeout: 60000, skip: RECORD_ONLY ? false : "b9c681d: record-only residual" },
  async (t) => {
    // Blocked: the observation names p.
    const f = await fixture(t);
    legacyLedger(f.file);
    await assert.rejects(f.ensure("p"), refusal("claude_handover_ledger_untrusted"));
    const before = await fingerprint(f);
    const blocked = openManagedClaudeClaims({ file: f.file, core: f.core });
    assert.deepEqual(blocked.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_blocked" });
    assert.deepEqual(blocked.projects(), ["p"]);
    assert.equal(blocked.claims("p", "oc_dm", "om_any"), true);
    assert.equal(blocked.claims("p", "oc_other", "om_any"), true);
    assert.equal(blocked.claims("q", "oc_q", "om_any"), false);
    assert.equal(blocked.retained("p"), true);
    assert.equal(blocked.retained("q"), false);
    assert.deepEqual(await blocked.receive(), { status: "ignored" });
    assert.deepEqual(blocked.status(), { status: "record-only", code: "claude_handover_ledger_blocked" });
    assert.equal(blocked.settle("p").refused.ledger, "claude_handover_ledger_blocked");
    assert.throws(() => blocked.assertLedgerFile(), refusal("claude_handover_ledger_untrusted"));
    blocked.close();
    assert.deepEqual(await fingerprint(f), before, "the file is not opened: not a byte, not an entry");
    // An intent begun for r, not continued: named by the intent alone.
    const g = await fixture(t);
    const halt = Object.assign(new Error("crash at intent"), { code: "CRASH" });
    await assert.rejects(g.ensure("r", (step) => { if (step === "intent") throw halt; }), halt);
    const pending = openManagedClaudeClaims({ file: g.file, core: g.core });
    if (GUARDED) {
      // 42b3392: an intent in progress already names its handover's project;
      // with nothing at the path the residual stands on the record alone.
      assert.deepEqual(pending.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_pending" });
      assert.deepEqual(pending.projects(), ["r"]);
      assert.equal(pending.claims("r", "oc_dm", "om_any"), true);
      assert.equal(pending.claims("p", "oc_dm", "om_any"), false);
      assert.equal(existsSync(g.file), false);
      pending.close();
    } else {
      // Nothing at the path yet: no reader at all (U5).
      assert.equal(pending, null);
    }
    // Fixed for r, then replaced: named by the fixed entry alone.
    const next = await g.restart();
    await next.ensure("r");
    await rename(g.file, g.original);
    await cp(g.original, g.file);
    const replaced = openManagedClaudeClaims({ file: g.file, core: next.core });
    assert.deepEqual(replaced.trust, { phase: "record-only", fileId: null, code: "claude_handover_ledger_replaced" });
    assert.deepEqual(replaced.projects(), ["r"]);
    assert.equal(replaced.claims("r", "oc_dm", "om_any"), true);
    assert.equal(replaced.claims("p", "oc_dm", "om_any"), false);
    replaced.close();
  },
);

test(
  `REVIEW-FACT U5 (③b b9c681d${GUARDED ? "; 42b3392: closed — the record decides before the path's existence" : ", open"}) with nothing at the path: a fixed identity whose file was deleted, and a blocked path whose file was moved away — ${GUARDED ? "the reader factory leaves a record-only residual on Core's own code for each: the record-named project's private sources are denied the ordinary path, another project is not its business, nothing is created at the path" : "there is no residual at all: both leave the reader factory with null — the ordinary entry gates on the file's existence (src/main.mjs), so nothing denies the record-named project's sources the ordinary path and nothing is said (entry level: probes B9-c and B9-d)"}`,
  { timeout: 60000, skip: RECORD_ONLY ? false : "b9c681d: record-only residual" },
  async (t) => {
    const f = await fixture(t);
    await f.ensure("p");
    await rm(f.file);
    assert.equal(claudeLedgerTrust(f.core.snapshot(), f.file).code, "claude_handover_ledger_replaced");
    const deleted = openManagedClaudeClaims({ file: f.file, core: f.core });
    const g = await fixture(t);
    legacyLedger(g.file);
    await assert.rejects(g.ensure("p"), refusal("claude_handover_ledger_untrusted"));
    await rename(g.file, g.original);
    assert.equal(claudeLedgerTrust(g.core.snapshot(), g.file).code, "claude_handover_ledger_blocked");
    const moved = openManagedClaudeClaims({ file: g.file, core: g.core });
    if (!GUARDED) {
      assert.equal(deleted, null, "fixed, deleted");
      assert.equal(moved, null, "blocked, moved away");
      return;
    }
    for (const [label, reader, code, file] of [
      ["fixed, deleted", deleted, "claude_handover_ledger_replaced", f.file],
      ["blocked, moved away", moved, "claude_handover_ledger_blocked", g.file],
    ]) {
      assert.deepEqual(reader.trust, { phase: "record-only", fileId: null, code }, label);
      assert.deepEqual(reader.projects(), ["p"], label);
      assert.equal(reader.claims("p", "oc_dm", "om_any"), true, label);
      assert.equal(reader.claims("p", "oc_other", "om_any"), true, label);
      assert.equal(reader.claims("q", "oc_q", "om_any"), false, label);
      assert.deepEqual(await reader.receive(), { status: "ignored" }, label);
      assert.equal(reader.settle("p").refused.ledger, code, label);
      assert.equal(existsSync(file), false, label + ": nothing is created at the path");
      reader.close();
      assert.equal(existsSync(file), false, label + ": still nothing after close");
    }
  },
);

test(
  "REVIEW U5 desired: a registered path (fixed or blocked) with nothing at it keeps the record-named projects' private sources off the ordinary path on the record alone, with the same diagnostic — the record, not the file's presence, says what may be served",
  {
    timeout: 60000,
    skip: RECORD_ONLY ? false : "b9c681d: record-only residual",
    todo: GUARDED
      ? undefined
      : "b9c681d/33bbd2e: the residual is opened only when the path exists (two existsSync gates in main.mjs and the factory's own), so a deleted fixed ledger or a blocked path emptied lets the old answered sources take the ordinary path again, replayed, with no diagnostic",
  },
  async (t) => {
    const f = await fixture(t);
    await f.ensure("p");
    await rm(f.file);
    const reader = openManagedClaudeClaims({ file: f.file, core: f.core });
    assert.notEqual(reader, null);
    assert.equal(reader.claims("p", "oc_dm", "om_any"), true);
    assert.equal(reader.claims("q", "oc_q", "om_any"), false);
  },
);
