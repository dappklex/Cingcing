// Reviewed settlement of one stuck "writing" credential intent (offline tool).
// Pure/temporary only: synthetic owner/journal fixture, never the production
// state directory, never a plugin unload/load, never a real stage action.
import test from "node:test";
import fs from "node:fs/promises";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { fixture } from "./fixtures/credential-boundary.mjs";
import {
  readCredentialIntentsFile,
  settleWritingCredentialIntent,
} from "../src/credential-journal.mjs";

const script = fileURLToPath(
  new URL("../scripts/release/settle-credential-intent.mjs", import.meta.url),
);
const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
const runTool = (...args) =>
  new Promise((resolve) =>
    execFile(
      process.execPath,
      [script, ...args],
      { encoding: "utf8" },
      (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : (error.code ?? 1), stdout, stderr }),
    ),
  );
const backups = async (root) =>
  (await fs.readdir(root))
    .filter((name) => name.startsWith("credential-intents.backup."))
    .sort();

test("settles the exact writing intent; backup byte-identical; real transport set then succeeds", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  // Residue of a failed host-side write: a durable writing intent that no
  // in-process API can reach any more (fresh journal instance, no intent object).
  const intent = await f.journal.begin("app:p");
  const stuck = (await f.journal.read()).keys["app:p"];
  const before = await fs.readFile(journalPath);
  const confirm = sha256(before);
  assert.equal(stuck.phase, "writing");
  // Before settlement the real transport path refuses before any host I/O.
  await assert.rejects(f.credentials.set("app:p", "FAKE-A"), {
    code: "credential_write_unreconciled",
  });
  assert.equal(f.calls.set, 0);
  // The module's own offline read validates the file and exposes the exact intent.
  const seen = await readCredentialIntentsFile({ namespaceRoot: root });
  assert.deepEqual(seen.value.keys["app:p"], {
    epoch: stuck.epoch,
    writeId: stuck.writeId,
    phase: "writing",
  });
  assert.equal(seen.bytes.equals(before), true);
  const result = await runTool(root, "app:p", stuck.writeId, "--confirm", confirm);
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.settled, "app:p");
  assert.equal(receipt.writeId, stuck.writeId);
  assert.equal(receipt.journalSha256Before, confirm);
  assert.equal(receipt.remainingUnreconciled, 0);
  assert.match(
    basename(receipt.backup),
    /^credential-intents\.backup\.\d{8}T\d{6}Z\.[0-9a-f]{6}\.json$/,
  );
  assert.equal(dirnameSafe(receipt.backup), root);
  // Backup is byte-identical to the pre-settlement journal and mode 0600.
  assert.equal((await fs.readFile(receipt.backup)).equals(before), true);
  assert.equal(((await fs.stat(receipt.backup)).mode & 0o777), 0o600);
  // The journal no longer holds the pending key and still validates.
  const after = await readCredentialIntentsFile({ namespaceRoot: root });
  assert.equal(Object.hasOwn(after.value.keys, "app:p"), false);
  assert.equal(after.bytes.equals(before), false);
  // A brand-new write on the real transport path now succeeds end to end:
  // a fresh intent is begun, the host set runs, the journal reaches acknowledged.
  await f.credentials.set("app:p", "FAKE-A");
  assert.equal(await f.credentials.get("app:p"), "FAKE-A");
  assert.equal(f.calls.set, 1);
  const final = (await f.journal.read()).keys["app:p"];
  assert.equal(final.phase, "acknowledged");
  assert.notEqual(final.writeId, stuck.writeId);
  void intent;
});

test("refuses wrong writeId, unknown key and acknowledged phase with zero writes", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.credentials.set("app:p", "FAKE-A"); // real path: acknowledged
  const intent = await f.journal.begin("token:p"); // stuck writing
  const snap = await f.journal.read();
  const before = await fs.readFile(journalPath);
  const confirm = sha256(before);
  for (const [key, writeId] of [
    ["token:p", randomUUID()], // wrong writeId
    ["nope:p", snap.keys["token:p"].writeId], // unknown key
    ["app:p", snap.keys["app:p"].writeId], // acknowledged phase
  ]) {
    const r = await runTool(root, key, writeId, "--confirm", confirm);
    assert.equal(r.code, 1, `${key} ${writeId}: ${r.stdout}`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^refusing: /);
  }
  assert.equal((await fs.readFile(journalPath)).equals(before), true);
  assert.deepEqual(await backups(root), []);
  // Module-level: any other shape of input is refused before touching the file.
  await assert.rejects(settleWritingCredentialIntent({ namespaceRoot: root, key: "token:p", writeId: randomUUID(), identity: "x" }), {
    code: "journal_intent_unavailable",
  });
  await assert.rejects(settleWritingCredentialIntent({ namespaceRoot: root, key: "token:p", writeId: randomUUID(), identity: sha256(before) }), {
    code: "journal_intent_unavailable",
  });
  await assert.rejects(settleWritingCredentialIntent({ namespaceRoot: root }), {
    code: "journal_invalid",
  });
  await assert.rejects(readCredentialIntentsFile({ namespaceRoot: join(tmpdir(), "credential-settlement-absent") }), {
    code: "journal_unavailable",
  });
  void intent;
});

test("refuses a stale --confirm digest and a changed file with zero writes", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  const staleConfirm = sha256(await fs.readFile(journalPath));
  const staleIdentity = (await readCredentialIntentsFile({ namespaceRoot: root })).identity;
  const staleWriteId = (await f.journal.read()).keys["app:p"].writeId;
  // The file moves underneath the confirmation: a second begin on another key.
  await f.journal.begin("token:p");
  const now = await fs.readFile(journalPath);
  const r = await runTool(root, "app:p", staleWriteId, "--confirm", staleConfirm);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^refusing: /);
  assert.equal((await fs.readFile(journalPath)).equals(now), true);
  assert.deepEqual(await backups(root), []);
  // Module-level parallel: a settlement pinned to the stale identity refuses.
  await assert.rejects(
    settleWritingCredentialIntent({ namespaceRoot: root, key: "app:p", writeId: staleWriteId, identity: staleIdentity }),
    { code: "journal_intent_unavailable" },
  );
  assert.equal((await fs.readFile(journalPath)).equals(now), true);
});

test("refuses while the namespace has a live writer: worker.lock present or journal held open", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  const writeId = (await f.journal.read()).keys["app:p"].writeId;
  const before = await fs.readFile(journalPath);
  const confirm = sha256(before);
  // The atomic writer interlock of this tree: worker.lock (writerExclusion).
  await fs.writeFile(join(root, "worker.lock"), `${process.pid}\n`, { mode: 0o600 });
  const locked = await runTool(root, "app:p", writeId, "--confirm", confirm);
  assert.equal(locked.code, 1);
  assert.equal(locked.stdout, "");
  assert.match(locked.stderr, /^refusing: /);
  await fs.rm(join(root, "worker.lock"));
  assert.equal((await fs.readFile(journalPath)).equals(before), true);
  // A process still holding the journal open for writing (lsof writableHolders).
  const handle = await fs.open(journalPath, "r+");
  let held;
  try {
    held = await runTool(root, "app:p", writeId, "--confirm", confirm);
  } finally {
    await handle.close();
  }
  assert.equal(held.code, 1);
  assert.equal(held.stdout, "");
  assert.match(held.stderr, /^refusing: /);
  assert.equal((await fs.readFile(journalPath)).equals(before), true);
  assert.deepEqual(await backups(root), []);
  // Quiescent again, the same invocation now settles.
  const ok = await runTool(root, "app:p", writeId, "--confirm", confirm);
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.equal(JSON.parse(ok.stdout).ok, true);
});

test("refuses missing, unreadable and invalid journals with zero writes", async (t) => {
  const empty = await fs.mkdtemp(join(tmpdir(), "credential-settle-empty-"));
  try {
    const r = await runTool(empty, "app:p", randomUUID(), "--confirm", "0".repeat(64));
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^refusing: /);
    assert.deepEqual(await fs.readdir(empty), []);
  } finally {
    await fs.rm(empty, { recursive: true, force: true });
  }
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  // A journal that fails the module's integrity validation: garbage is not
  // parsed, repaired or initialized; the tool refuses without writing.
  await fs.writeFile(journalPath, '{"version":1,"keys":{}} extra', { mode: 0o600 });
  const garbage = await fs.readFile(journalPath);
  const r = await runTool(root, "app:p", randomUUID(), "--confirm", sha256(garbage));
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^refusing: /);
  assert.equal((await fs.readFile(journalPath)).equals(garbage), true);
});

test("one unresolved intent keeps blocking the namespace until each intent is settled", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  await f.journal.begin("token:p");
  const snap = await f.journal.read();
  const first = await runTool(
    root, "app:p", snap.keys["app:p"].writeId,
    "--confirm", sha256(await fs.readFile(journalPath)),
  );
  assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`);
  assert.equal(JSON.parse(first.stdout).remainingUnreconciled, 1);
  await assert.rejects(f.credentials.set("token:p", "FAKE-TOKEN"), {
    code: "credential_write_unreconciled",
  });
  assert.equal(f.calls.set, 0);
  const second = await runTool(
    root, "token:p", snap.keys["token:p"].writeId,
    "--confirm", sha256(await fs.readFile(journalPath)),
  );
  assert.equal(second.code, 0, `${second.stdout}\n${second.stderr}`);
  assert.equal(JSON.parse(second.stdout).remainingUnreconciled, 0);
  await f.credentials.set("token:p", "FAKE-TOKEN");
  assert.equal(await f.credentials.get("token:p"), "FAKE-TOKEN");
  assert.equal(f.calls.set, 1);
  assert.equal(await backups(root).then((n) => n.length), 2);
});

function dirnameSafe(p) {
  const idx = p.lastIndexOf("/");
  return idx === -1 ? p : p.slice(0, idx);
}
