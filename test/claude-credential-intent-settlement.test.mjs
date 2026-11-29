// Reviewed settlement of one stuck "writing" credential intent (offline tool).
// Settlement keeps the intent's identity (epoch/writeId preserved, phase
// "unreconciled"), denies reads of that key on the transport path, and lets a
// brand-new replacement write win at epoch+1 — never a delete-and-restart.
// Pure/temporary only: synthetic owner/journal fixture, never the production
// state directory, never a plugin unload/load, never a real stage action, and
// never a real `orca` invocation: the tool's host-status read is injected via
// CINGCING_SETTLEMENT_STATUS_JSON for every call below.
//
// P1-shape composition equivalence: the startup admission read
// (src/main.mjs:5930-5939) is journal.read() with no phase gate, and every
// credential I/O of any composition goes through transport-credentials
// metadata — so the fixture's real journal module + real transport path below
// is the whole behavior surface: with an unreconciled key present the journal
// read passes (readCredentialIntentsFile below), other keys' get/set work,
// and the abandoned key's reads refuse with zero host I/O.
import test from "node:test";
import fs from "node:fs/promises";
import { join, basename, dirname } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { fixture } from "./fixtures/credential-boundary.mjs";
import {
  readCredentialIntentsFile,
  abandonWritingCredentialIntent,
} from "../src/credential-journal.mjs";
import { assertSettledJournal } from "../scripts/release/owner-pilot-site.mjs";

const script = fileURLToPath(
  new URL("../scripts/release/settle-credential-intent.mjs", import.meta.url),
);
const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
// Every invocation injects the host-status read: no test ever execs orca.
const runTool = (stateDir, key, writeId, opts = {}) =>
  new Promise((resolve) => {
    const args = [script, stateDir, key, writeId];
    if (opts.confirm !== undefined) args.push("--confirm", opts.confirm);
    if (opts.failedStage !== undefined)
      args.push("--failed-stage", opts.failedStage);
    const statusJson =
      opts.statusJson ??
      JSON.stringify({ ok: true, result: { runtime: { runtimeId: opts.status ?? "rt-current" } } });
    const env = { ...process.env, CINGCING_SETTLEMENT_STATUS_JSON: statusJson };
    execFile(process.execPath, args, { encoding: "utf8", env }, (error, stdout, stderr) =>
      resolve({ code: error === null ? 0 : (error.code ?? 1), stdout, stderr }),
    );
  });
// A stand-in failed P2 stage whose site.json names <root> and the runtimeId
// of the (now retired) host generation that received the failed write.
const failedStage = async (t, root, runtimeId = "rt-failed") => {
  const dir = await fs.mkdtemp(join(tmpdir(), "credential-settle-stage-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    join(dir, "site.json"),
    `${JSON.stringify({ stateDir: root, runtimeId }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return dir;
};
const backups = async (root) =>
  (await fs.readdir(root))
    .filter(
      (name) =>
        name.startsWith("credential-intents.backup.") &&
        !name.endsWith(".audit.json"),
    )
    .sort();
const junk = async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "credential-settle-gate-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};

test(
  "abandons the exact writing intent keeping its identity; the key stays read-denied, the namespace works again, a fresh write wins at epoch+1",
  async (t) => {
    const f = await fixture(t);
    const root = f.domain.namespaceRoot;
    const journalPath = join(root, "credential-intents.json");
    // Residue of a failed host-side write: a durable writing intent that no
    // in-process API can reach any more (fresh journal instance, no intent
    // object).
    const intent = await f.journal.begin("app:p");
    const stuck = (await f.journal.read()).keys["app:p"];
    const before = await fs.readFile(journalPath);
    const confirm = sha256(before);
    assert.equal(stuck.phase, "writing");
    // Before settlement the whole namespace refuses before any host I/O.
    await assert.rejects(f.credentials.get("app:p"), {
      code: "credential_write_unreconciled",
    });
    await assert.rejects(f.credentials.set("app:p", "FAKE-A"), {
      code: "credential_write_unreconciled",
    });
    await assert.rejects(f.credentials.get("token:p"), {
      code: "credential_write_unreconciled",
    });
    await assert.rejects(f.credentials.set("token:p", "FAKE-T"), {
      code: "credential_write_unreconciled",
    });
    assert.equal(f.calls.get, 0);
    assert.equal(f.calls.set, 0);
    // The module's own offline read validates the file and exposes the exact intent.
    const seen = await readCredentialIntentsFile({ namespaceRoot: root });
    assert.deepEqual(seen.value.keys["app:p"], {
      epoch: stuck.epoch,
      writeId: stuck.writeId,
      phase: "writing",
    });
    assert.equal(seen.bytes.equals(before), true);
    const stage = await failedStage(t, root, "rt-failed");
    const result = await runTool(root, "app:p", stuck.writeId, {
      confirm,
      failedStage: stage,
      status: "rt-current",
    });
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.settled, "app:p");
    assert.equal(receipt.writeId, stuck.writeId);
    assert.equal(receipt.epoch, stuck.epoch);
    assert.equal(receipt.toPhase, "unreconciled");
    assert.equal(receipt.journalSha256Before, confirm);
    assert.equal(receipt.remainingUnreconciled, 0);
    assert.match(
      basename(receipt.backup),
      /^credential-intents\.backup\.\d{8}T\d{6}Z\.[0-9a-f]{6}\.json$/,
    );
    assert.equal(dirname(receipt.backup), root);
    // Backup is byte-identical to the pre-settlement journal and mode 0600.
    assert.equal((await fs.readFile(receipt.backup)).equals(before), true);
    assert.equal(((await fs.stat(receipt.backup)).mode & 0o777), 0o600);
    // The audit record sits beside the backup, mode 0600, and carries the
    // whole review chain — never the credential value or its hash.
    assert.equal(basename(receipt.audit), `${basename(receipt.backup)}.audit.json`);
    assert.equal(((await fs.stat(receipt.audit)).mode & 0o777), 0o600);
    const audit = JSON.parse(await fs.readFile(receipt.audit, "utf8"));
    assert.equal(audit.schema, "credential-intents.settlement-audit/1");
    assert.match(audit.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(audit.key, "app:p");
    assert.equal(audit.epoch, stuck.epoch);
    assert.equal(audit.writeId, stuck.writeId);
    assert.equal(audit.fromPhase, "writing");
    assert.equal(audit.toPhase, "unreconciled");
    assert.equal(audit.journalSha256Before, confirm);
    assert.equal(audit.journalSha256After, receipt.journalSha256After);
    assert.equal(audit.backupPath, receipt.backup);
    assert.equal(audit.failedStage, stage);
    assert.equal(audit.failedRuntimeId, "rt-failed");
    assert.equal(audit.currentRuntimeId, "rt-current");
    assert.equal(audit.toolSha256, sha256(await fs.readFile(script)));
    assert.equal(audit.operator, userInfo().username);
    assert.equal(audit.result, "settled");
    assert.equal(JSON.stringify(audit).includes("FAKE"), false);
    // The journal keeps the exact intent's identity at the terminal phase.
    const after = await readCredentialIntentsFile({ namespaceRoot: root });
    assert.deepEqual(after.value.keys["app:p"], {
      epoch: stuck.epoch,
      writeId: stuck.writeId,
      phase: "unreconciled",
    });
    assert.equal(after.bytes.equals(before), false);
    // Release-gate semantics of the single shared implementation:
    // unreconciled and acknowledged pass, writing (or any foreign phase) refuses.
    const gate = await junk(t);
    await fs.writeFile(
      join(gate, "credential-intents.json"),
      `${JSON.stringify({ version: 1, keys: { "app:p": { epoch: 1, writeId: randomUUID(), phase: "unreconciled" } } })}\n`,
    );
    assertSettledJournal(gate);
    await fs.writeFile(
      join(gate, "credential-intents.json"),
      `${JSON.stringify({ version: 1, keys: { "app:p": { epoch: 1, writeId: randomUUID(), phase: "acknowledged" } } })}\n`,
    );
    assertSettledJournal(gate);
    for (const phase of ["writing", "pending"]) {
      await fs.writeFile(
        join(gate, "credential-intents.json"),
        `${JSON.stringify({ version: 1, keys: { "app:p": { epoch: 1, writeId: randomUUID(), phase } } })}\n`,
      );
      assert.throws(() => assertSettledJournal(gate), /writing intent/);
    }
    // The abandoned key stays read-denied on the real transport, with zero
    // host I/O.
    await assert.rejects(f.credentials.get("app:p"), {
      code: "credential_write_unreconciled",
    });
    assert.equal(f.calls.get, 0);
    // Every other key of the namespace is usable again.
    await f.credentials.set("token:p", "FAKE-T");
    assert.equal(await f.credentials.get("token:p"), "FAKE-T");
    // A brand-new write over the abandoned key now succeeds end to end: a
    // fresh intent at epoch+1 with a new writeId, the host set runs, the
    // journal reaches acknowledged, and reads serve the new value.
    await f.credentials.set("app:p", "FAKE-A");
    assert.equal(await f.credentials.get("app:p"), "FAKE-A");
    assert.equal(f.calls.set, 2);
    const final = (await f.journal.read()).keys["app:p"];
    assert.equal(final.phase, "acknowledged");
    assert.equal(final.epoch, stuck.epoch + 1);
    assert.notEqual(final.writeId, stuck.writeId);
    void intent;
  },
);

test("refuses wrong writeId, unknown key, acknowledged and already-abandoned phases with zero writes", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.credentials.set("app:p", "FAKE-A"); // real path: acknowledged
  await f.journal.begin("token:p"); // stuck writing
  const snap = await f.journal.read();
  const before = await fs.readFile(journalPath);
  const confirm = sha256(before);
  const stage = await failedStage(t, root);
  for (const [key, writeId] of [
    ["token:p", randomUUID()], // wrong writeId
    ["nope:p", snap.keys["token:p"].writeId], // unknown key
    ["app:p", snap.keys["app:p"].writeId], // acknowledged phase
  ]) {
    const r = await runTool(root, key, writeId, { confirm, failedStage: stage });
    assert.equal(r.code, 1, `${key} ${writeId}: ${r.stdout}`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^refusing: /);
  }
  assert.equal((await fs.readFile(journalPath)).equals(before), true);
  assert.deepEqual(await backups(root), []);
  // Settle token:p once, then the same invocation again is refused: the
  // intent is already at the terminal phase.
  const ok = await runTool(root, "token:p", snap.keys["token:p"].writeId, {
    confirm,
    failedStage: stage,
  });
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
  const settled = await fs.readFile(journalPath);
  const again = await runTool(root, "token:p", snap.keys["token:p"].writeId, {
    confirm: sha256(settled),
    failedStage: stage,
  });
  assert.equal(again.code, 1);
  assert.equal(again.stdout, "");
  assert.match(again.stderr, /^refusing: /);
  assert.equal((await fs.readFile(journalPath)).equals(settled), true);
  assert.equal((await backups(root)).length, 1);
  // Module-level: any other shape of input is refused before touching the file.
  await assert.rejects(
    abandonWritingCredentialIntent({
      namespaceRoot: root,
      key: "token:p",
      writeId: randomUUID(),
      identity: "x",
    }),
    { code: "journal_intent_unavailable" },
  );
  await assert.rejects(
    abandonWritingCredentialIntent({
      namespaceRoot: root,
      key: "token:p",
      writeId: randomUUID(),
      identity: sha256(settled),
    }),
    { code: "journal_intent_unavailable" },
  );
  await assert.rejects(abandonWritingCredentialIntent({ namespaceRoot: root }), {
    code: "journal_invalid",
  });
  await assert.rejects(
    readCredentialIntentsFile({
      namespaceRoot: join(tmpdir(), "credential-settlement-absent"),
    }),
    { code: "journal_unavailable" },
  );
});

test("refuses a stale --confirm digest and a changed file with zero writes", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  const staleConfirm = sha256(await fs.readFile(journalPath));
  const staleIdentity = (
    await readCredentialIntentsFile({ namespaceRoot: root })
  ).identity;
  const staleWriteId = (await f.journal.read()).keys["app:p"].writeId;
  // The file moves underneath the confirmation: a second begin on another key.
  await f.journal.begin("token:p");
  const now = await fs.readFile(journalPath);
  const stage = await failedStage(t, root);
  const r = await runTool(root, "app:p", staleWriteId, {
    confirm: staleConfirm,
    failedStage: stage,
  });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^refusing: /);
  assert.equal((await fs.readFile(journalPath)).equals(now), true);
  assert.deepEqual(await backups(root), []);
  // Module-level parallel: a settlement pinned to the stale identity refuses.
  await assert.rejects(
    abandonWritingCredentialIntent({
      namespaceRoot: root,
      key: "app:p",
      writeId: staleWriteId,
      identity: staleIdentity,
    }),
    { code: "journal_intent_unavailable" },
  );
  assert.equal((await fs.readFile(journalPath)).equals(now), true);
});

test("refuses while the namespace is not quiescent: the writer interlock held or the journal held open; then settles", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  const writeId = (await f.journal.read()).keys["app:p"].writeId;
  const before = await fs.readFile(journalPath);
  const confirm = sha256(before);
  const stage = await failedStage(t, root);
  // The atomic-writer interlock of this tree: worker.lock (writerExclusion).
  await fs.writeFile(join(root, "worker.lock"), `${process.pid}\n`, { mode: 0o600 });
  const locked = await runTool(root, "app:p", writeId, { confirm, failedStage: stage });
  assert.equal(locked.code, 1);
  assert.equal(locked.stdout, "");
  assert.match(locked.stderr, /^refusing: /);
  await fs.rm(join(root, "worker.lock"));
  assert.equal((await fs.readFile(journalPath)).equals(before), true);
  assert.deepEqual(await backups(root), []);
  // A process still holding the journal open for writing (lsof writableHolders).
  const handle = await fs.open(journalPath, "r+");
  let held;
  try {
    held = await runTool(root, "app:p", writeId, { confirm, failedStage: stage });
  } finally {
    await handle.close();
  }
  assert.equal(held.code, 1);
  assert.equal(held.stdout, "");
  assert.match(held.stderr, /^refusing: /);
  assert.equal((await fs.readFile(journalPath)).equals(before), true);
  assert.deepEqual(await backups(root), []);
  // Quiescent again, the same invocation now settles.
  const ok = await runTool(root, "app:p", writeId, { confirm, failedStage: stage });
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.equal(JSON.parse(ok.stdout).ok, true);
});

test("refuses missing and invalid journals with zero writes", async (t) => {
  const empty = await fs.mkdtemp(join(tmpdir(), "credential-settle-empty-"));
  const stage = await failedStage(t, empty);
  try {
    const r = await runTool(empty, "app:p", randomUUID(), {
      confirm: "0".repeat(64),
      failedStage: stage,
    });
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
  const r = await runTool(root, "app:p", randomUUID(), {
    confirm: sha256(garbage),
    failedStage: await failedStage(t, root),
  });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^refusing: /);
  assert.equal((await fs.readFile(journalPath)).equals(garbage), true);
});

test("refuses failed-stage mismatches and the same host generation with zero writes", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  const writeId = (await f.journal.read()).keys["app:p"].writeId;
  const before = await fs.readFile(journalPath);
  const confirm = sha256(before);
  const stage = await failedStage(t, root, "rt-failed");
  const refuse = async (opts, label) => {
    const r = await runTool(root, "app:p", writeId, { confirm, failedStage: stage, ...opts });
    assert.equal(r.code, 1, label);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^refusing: /);
    assert.equal((await fs.readFile(journalPath)).equals(before), true, label);
    assert.deepEqual(await backups(root), [], label);
  };
  // No --failed-stage at all (and a relative one, and a nonexistent stage).
  await refuse({ failedStage: undefined, confirm }, "missing --failed-stage");
  const missing = join(tmpdir(), "credential-settle-stage-absent");
  await refuse({ failedStage: missing }, "nonexistent stage");
  await refuse(
    {
      failedStage: await (async () => {
        const other = await fs.mkdtemp(join(tmpdir(), "credential-settle-stage-"));
        t.after(() => fs.rm(other, { recursive: true, force: true }));
        await fs.writeFile(
          join(other, "site.json"),
          `${JSON.stringify({ stateDir: join(tmpdir(), "elsewhere"), runtimeId: "rt-failed" }, null, 2)}\n`,
        );
        return other;
      })(),
    },
    "site.json names a different stateDir",
  );
  // Same host generation: the injected current runtimeId equals the failed
  // stage's recorded one — the receiving incarnation may still be running.
  await refuse({ status: "rt-failed" }, "same host generation");
  // A status read that fails (fail-closed) refuses too.
  await refuse({ statusJson: "not-json" }, "unparseable status");
  await refuse({ statusJson: '{"ok":false}' }, "refusing status");
  void writeId;
});

test("one unresolved intent keeps blocking the namespace until each intent is abandoned", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  await f.journal.begin("token:p");
  const snap = await f.journal.read();
  const stage = await failedStage(t, root);
  const first = await runTool(
    root, "app:p", snap.keys["app:p"].writeId,
    { confirm: sha256(await fs.readFile(journalPath)), failedStage: stage },
  );
  assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`);
  assert.equal(JSON.parse(first.stdout).remainingUnreconciled, 1);
  // token:p is still writing: the whole namespace still refuses.
  await assert.rejects(f.credentials.set("token:p", "FAKE-TOKEN"), {
    code: "credential_write_unreconciled",
  });
  assert.equal(f.calls.set, 0);
  const second = await runTool(
    root, "token:p", snap.keys["token:p"].writeId,
    { confirm: sha256(await fs.readFile(journalPath)), failedStage: stage },
  );
  assert.equal(second.code, 0, `${second.stdout}\n${second.stderr}`);
  assert.equal(JSON.parse(second.stdout).remainingUnreconciled, 0);
  await f.credentials.set("token:p", "FAKE-TOKEN");
  assert.equal(await f.credentials.get("token:p"), "FAKE-TOKEN");
  assert.equal(f.calls.set, 1);
  assert.equal(await backups(root).then((n) => n.length), 2);
});
