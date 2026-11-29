// Reviewed settlement of one stuck "writing" credential intent (offline tool).
// Settlement keeps the intent's identity (epoch/writeId preserved, phase
// "unreconciled"), denies reads of that key on the transport path, and lets a
// brand-new replacement write win at epoch+1 — never a delete-and-restart.
// Pure/temporary only: synthetic owner/journal fixture, never the production
// state directory, never a plugin unload/load, never a real stage action, and
// never a real `orca` invocation: settle() is imported directly and every
// call below injects a fake runStatus for the host-status read — the fake
// asserts the tool read the status with the failed site's own identity.
// There is no environment-variable injection anywhere: the tool removed it.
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
import { existsSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { fixture } from "./fixtures/credential-boundary.mjs";
import {
  readCredentialIntentsFile,
  abandonWritingCredentialIntent,
} from "../src/credential-journal.mjs";
import { assertSettledJournal } from "../scripts/release/owner-pilot-site.mjs";
import { settle, Refusal } from "../scripts/release/settle-credential-intent.mjs";

const script = fileURLToPath(
  new URL("../scripts/release/settle-credential-intent.mjs", import.meta.url),
);
const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
// A process that already exited and was reaped: its pid proves "not running"
// to the tool's process.kill(pid, 0) probe.
const deadPid = () =>
  spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" }).pid;
// A fake current-host pid that cannot collide with any recycled real pid.
const fakeAppPid = 4000001;
// settle() is imported directly: every call injects a fake runStatus — no
// test ever execs orca — and the fake asserts the tool read the host status
// with the failed site's own identity (HOME and ORCA_USER_DATA_PATH from the
// failed stage's site.json) whenever opts.expectEnv says so. The returned
// shape mirrors the CLI: refusals are { code: 1, stdout: "", stderr } with
// the static message; anything else throws (a bug must fail loudly).
const runTool = (stateDir, key, writeId, opts = {}) => {
  const result = opts.statusResult ?? {
    runtime: { runtimeId: opts.status ?? "rt-current" },
    app: { pid: fakeAppPid },
  };
  let statusCalls = 0;
  const runStatus = (request) => {
    statusCalls++;
    if (opts.expectEnv) {
      assert.equal(request.env.HOME, opts.expectEnv.home);
      assert.equal(request.env.ORCA_USER_DATA_PATH, opts.expectEnv.hostProfile);
      assert.deepEqual(request.args, [
        "status",
        "--environment",
        "local",
        "--json",
      ]);
    }
    return opts.statusJson ?? JSON.stringify({ ok: true, result });
  };
  const argv = [
    stateDir,
    key,
    writeId,
    ...(opts.confirm !== undefined ? ["--confirm", opts.confirm] : []),
    ...(opts.failedStage !== undefined
      ? ["--failed-stage", opts.failedStage]
      : []),
  ];
  return settle(argv, { runStatus }).then(
    (receipt) => ({
      code: 0,
      stdout: `${JSON.stringify(receipt, null, 2)}\n`,
      receipt,
      statusCalls,
    }),
    (error) => {
      if (error instanceof Refusal)
        return { code: 1, stdout: "", stderr: error.message, statusCalls };
      throw error;
    },
  );
};
// The real CLI entry: only for the entry-guard/usage path (which reads
// nothing — no orca, no journal) and, with a status-preload, for the full
// CLI settlement through a symlinked directory. The preload is a test
// fixture: it patches the child's child_process.execFileSync so the status
// read never touches a real orca, and records the request for the assertions.
const runCli = (args, extraEnv = {}, scriptPath = script) =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [scriptPath, ...args],
      { encoding: "utf8", env: { ...process.env, ...extraEnv } },
      (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : (error.code ?? 1), stdout, stderr }),
    );
  });
// A stand-in failed P2 stage: site.json names <root>, the retired generation
// (rt-failed), and the site's own home/hostProfile/hostPid identity the tool
// must read the current host status with; candidate-attempt.json is the
// one-shot boot marker of the candidate that loaded (and then failed) there —
// its Main process is long gone.
const failedStage = async (t, root, runtimeId = "rt-failed", opts = {}) => {
  const stage = realpathSync(await fs.mkdtemp(join(tmpdir(), "credential-settle-stage-")));
  t.after(() => fs.rm(stage, { recursive: true, force: true }));
  const hostPid = opts.hostPid ?? deadPid();
  const attempt = {
    pid: opts.attemptPid ?? deadPid(),
    birth: 123.5,
    hostPid: opts.attemptHostPid ?? hostPid,
  };
  if (opts.dropAttemptPid) delete attempt.pid;
  if (!opts.noAttempt)
    await fs.writeFile(
      join(stage, "candidate-attempt.json"),
      `${JSON.stringify(attempt, null, 2)}\n`,
      { mode: 0o600 },
    );
  const site = {
    stateDir: root,
    stage: opts.wrongStage ?? stage,
    runtimeId,
    home: opts.home ?? join(tmpdir(), "credential-settle-home"),
    hostProfile: opts.hostProfile ?? join(tmpdir(), "credential-settle-profile"),
    hostPid,
  };
  for (const field of opts.dropSiteFields ?? []) delete site[field];
  await fs.writeFile(join(stage, "site.json"), `${JSON.stringify(site, null, 2)}\n`, {
    mode: 0o600,
  });
  return { dir: stage, hostPid, attemptPid: attempt.pid, home: site.home, hostProfile: site.hostProfile };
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
      failedStage: stage.dir,
      status: "rt-current",
      expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
    });
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.settled, "app:p");
    assert.equal(receipt.writeId, stuck.writeId);
    assert.equal(receipt.epoch, stuck.epoch);
    assert.equal(receipt.toPhase, "unreconciled");
    assert.equal(receipt.journalSha256Before, confirm);
    assert.equal(receipt.remainingWriting, 0);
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
    assert.equal(audit.failedStage, stage.dir);
    assert.equal(audit.failedRuntimeId, "rt-failed");
    assert.equal(audit.failedHostPid, stage.hostPid);
    assert.equal(audit.currentRuntimeId, "rt-current");
    assert.equal(audit.currentHostPid, fakeAppPid);
    assert.equal(audit.failedCandidatePid, stage.attemptPid);
    assert.equal(audit.failedCandidateBirth, 123.5);
    assert.equal(audit.toolSha256, sha256(await fs.readFile(script)));
    assert.equal(audit.operator, userInfo().username);
    assert.equal(audit.result, "abandoned");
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
    const r = await runTool(root, key, writeId, {
      confirm,
      failedStage: stage.dir,
      expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
    });
    assert.equal(r.code, 1, `${key} ${writeId}: ${r.stdout}`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^refusing: /);
    // These refusals sit behind the host-generation fence: the status read
    // ran exactly once, with the failed site's own identity.
    assert.equal(r.statusCalls, 1, `${key} ${writeId}: status calls`);
  }
  assert.equal((await fs.readFile(journalPath)).equals(before), true);
  assert.deepEqual(await backups(root), []);
  // Settle token:p once, then the same invocation again is refused: the
  // intent is already at the terminal phase — and a completed settlement
  // leaves no attempted record to point at.
  const ok = await runTool(root, "token:p", snap.keys["token:p"].writeId, {
    confirm,
    failedStage: stage.dir,
  });
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
  const settled = await fs.readFile(journalPath);
  const again = await runTool(root, "token:p", snap.keys["token:p"].writeId, {
    confirm: sha256(settled),
    failedStage: stage.dir,
    expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
  });
  assert.equal(again.code, 1);
  assert.equal(again.stdout, "");
  assert.match(again.stderr, /^refusing: /);
  assert.equal(again.statusCalls, 1, "already-settled refusal: status calls");
  assert.equal(again.stderr.includes("attempted settlement audit"), false);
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
    failedStage: stage.dir,
    expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
  });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^refusing: /);
  assert.equal(r.statusCalls, 1, "stale-confirm refusal: status calls");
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
  const locked = await runTool(root, "app:p", writeId, {
    confirm,
    failedStage: stage.dir,
    expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
  });
  assert.equal(locked.code, 1);
  assert.equal(locked.stdout, "");
  assert.match(locked.stderr, /^refusing: /);
  assert.equal(locked.statusCalls, 1, "interlock-held refusal: status calls");
  await fs.rm(join(root, "worker.lock"));
  assert.equal((await fs.readFile(journalPath)).equals(before), true);
  assert.deepEqual(await backups(root), []);
  // A process still holding the journal open for writing (lsof writableHolders).
  const handle = await fs.open(journalPath, "r+");
  let held;
  try {
    held = await runTool(root, "app:p", writeId, {
      confirm,
      failedStage: stage.dir,
      expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
    });
  } finally {
    await handle.close();
  }
  assert.equal(held.code, 1);
  assert.equal(held.stdout, "");
  assert.match(held.stderr, /^refusing: /);
  assert.equal(held.statusCalls, 1, "journal-held refusal: status calls");
  assert.equal((await fs.readFile(journalPath)).equals(before), true);
  assert.deepEqual(await backups(root), []);
  // Quiescent again, the same invocation now settles.
  const ok = await runTool(root, "app:p", writeId, { confirm, failedStage: stage.dir });
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.equal(JSON.parse(ok.stdout).ok, true);
});

test("refuses missing and invalid journals with zero writes", async (t) => {
  const empty = await fs.mkdtemp(join(tmpdir(), "credential-settle-empty-"));
  const stage = await failedStage(t, empty);
  try {
    const r = await runTool(empty, "app:p", randomUUID(), {
      confirm: "0".repeat(64),
      failedStage: stage.dir,
      expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
    });
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^refusing: /);
    assert.equal(r.statusCalls, 1, "missing-journal refusal: status calls");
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
  const garbageStage = await failedStage(t, root);
  const r = await runTool(root, "app:p", randomUUID(), {
    confirm: sha256(garbage),
    failedStage: garbageStage.dir,
    expectEnv: { home: garbageStage.home, hostProfile: garbageStage.hostProfile },
  });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^refusing: /);
  assert.equal(r.statusCalls, 1, "invalid-journal refusal: status calls");
  assert.equal((await fs.readFile(journalPath)).equals(garbage), true);
});

test("refuses failed-stage mismatches, missing generation evidence, a live candidate and the same host generation with zero writes", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  const writeId = (await f.journal.read()).keys["app:p"].writeId;
  let before = await fs.readFile(journalPath);
  let confirm = sha256(before);
  const stage = await failedStage(t, root, "rt-failed");
  let expectedBackups = [];
  const refuse = async (opts, label) => {
    const r = await runTool(root, "app:p", writeId, {
      confirm,
      failedStage: stage.dir,
      ...opts,
    });
    assert.equal(r.code, 1, label);
    assert.equal(r.stdout, "", label);
    assert.match(r.stderr, /^refusing: /, label);
    assert.equal((await fs.readFile(journalPath)).equals(before), true, label);
    assert.deepEqual(await backups(root), expectedBackups, label);
    // Every refusal here happens before (or releases) the interlock: the
    // namespace never even transiently keeps a worker.lock.
    assert.equal(existsSync(join(root, "worker.lock")), false, label);
    // Refusals ahead of the host-generation fence read no host status at
    // all; the fence-internal refusals read it exactly once (and always
    // with the failed site's own identity — expectEnv).
    assert.equal(
      r.statusCalls,
      opts.expectedStatusCalls ?? 0,
      `${label}: status calls`,
    );
    return r;
  };
  // No --failed-stage at all (and a relative one, and a nonexistent stage).
  await refuse({ failedStage: undefined }, "missing --failed-stage");
  await refuse({ failedStage: "releases/relative-stage" }, "relative --failed-stage");
  const missing = join(tmpdir(), "credential-settle-stage-absent");
  await refuse({ failedStage: missing }, "nonexistent stage");
  await refuse(
    {
      failedStage: await (async () => {
        const other = realpathSync(await fs.mkdtemp(join(tmpdir(), "credential-settle-stage-")));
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
  // The stage's own site.json must name the very directory --failed-stage does.
  const wrongStage = await failedStage(t, root, "rt-failed", {
    wrongStage: join(tmpdir(), "credential-settle-not-this-stage"),
  });
  await refuse({ failedStage: wrongStage.dir }, "site.json records another stage");
  // An absolute but non-real path (through a symlink) refuses too.
  const link = join(tmpdir(), `credential-settle-stage-link-${Date.now()}`);
  const real = await fs.mkdtemp(join(tmpdir(), "credential-settle-stage-"));
  t.after(() => fs.rm(real, { recursive: true, force: true }));
  t.after(() => fs.rm(link, { force: true }));
  await fs.symlink(real, link, "dir");
  await fs.writeFile(
    join(link, "site.json"),
    `${JSON.stringify({ stateDir: root, stage: real, runtimeId: "rt-failed", home: "/h", hostProfile: "/p", hostPid: 2 }, null, 2)}\n`,
  );
  await refuse({ failedStage: link }, "non-real --failed-stage");
  // Generation evidence: the one-shot candidate-attempt marker.
  await refuse(
    { failedStage: (await failedStage(t, root, "rt-failed", { noAttempt: true })).dir },
    "no candidate-attempt.json",
  );
  await refuse(
    {
      failedStage: (
        await failedStage(t, root, "rt-failed", { attemptHostPid: 3999999 })
      ).dir,
    },
    "attempt names another host generation",
  );
  // A malformed candidate pid is not evidence of "not running": it refuses
  // before the interlock with exactly one static message. (The old tool
  // coerced pid with Number() into process.kill and read a type error as
  // "not alive", letting a stage with a missing, non-numeric, fractional or
  // non-positive pid settle; integers beyond the int32 pid range threw
  // ERR_OUT_OF_RANGE and were read the same way.)
  const noPid = await refuse(
    {
      failedStage: (
        await failedStage(t, root, "rt-failed", { dropAttemptPid: true })
      ).dir,
    },
    "attempt names no pid",
  );
  assert.equal(
    noPid.stderr,
    "refusing: candidate-attempt.json names no valid candidate pid",
    "attempt names no pid: exact stderr",
  );
  for (const badPid of ["abc", 1.5, 0, -1, 2 ** 31, 2 ** 40]) {
    const bad = await refuse(
      {
        failedStage: (
          await failedStage(t, root, "rt-failed", { attemptPid: badPid })
        ).dir,
      },
      `attempt pid ${JSON.stringify(badPid)} is not a candidate pid`,
    );
    assert.equal(
      bad.stderr,
      "refusing: candidate-attempt.json names no valid candidate pid",
      `attempt pid ${JSON.stringify(badPid)}: exact stderr`,
    );
  }
  // A candidate Main that is still running refuses; once it really exits the
  // same invocation settles.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const exited = new Promise((r) => child.on("exit", r));
  t.after(() => child.kill());
  await refuse(
    { failedStage: (await failedStage(t, root, "rt-failed", { attemptPid: child.pid })).dir },
    "failed candidate still running",
  );
  child.kill("SIGKILL");
  await exited;
  const ok = await runTool(root, "app:p", writeId, {
    confirm,
    failedStage: (await failedStage(t, root, "rt-failed", { attemptPid: child.pid })).dir,
  });
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
  // The namespace now carries the settled intent: later refusals compare
  // against these bytes, and their checks all fire before the confirmation.
  before = await fs.readFile(journalPath);
  confirm = sha256(before);
  expectedBackups = await backups(root);
  // Same host generation by runtimeId: the injected current runtimeId equals
  // the failed stage's recorded one. The fence sits behind exactly one host
  // status read, pinned to the failed site's own identity.
  await refuse(
    {
      status: "rt-failed",
      expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
      expectedStatusCalls: 1,
    },
    "same host generation",
  );
  // Same incarnation by host pid: a fresh runtimeId is not enough if the
  // status names the failed site's own hostPid.
  await refuse(
    {
      status: "rt-fresh",
      appPid: stage.hostPid,
      expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
      expectedStatusCalls: 1,
    },
    "same host generation by pid",
  );
  // A status read that fails (fail-closed) refuses too.
  await refuse(
    {
      statusJson: "not-json",
      expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
      expectedStatusCalls: 1,
    },
    "unparseable status",
  );
  await refuse(
    {
      statusJson: '{"ok":false}',
      expectEnv: { home: stage.home, hostProfile: stage.hostProfile },
      expectedStatusCalls: 1,
    },
    "refusing status",
  );
  // The failed site must carry the identity its status read is pinned with.
  for (const field of ["home", "hostProfile", "hostPid"]) {
    await refuse(
      {
        failedStage: (
          await failedStage(t, root, "rt-failed", { dropSiteFields: [field] })
        ).dir,
      },
      `site.json records no ${field}`,
    );
  }
});

test("the removed CINGCING_SETTLEMENT_STATUS_JSON seam is gone: zero static hits, module-path equivalence with the variable preloaded, and a CLI usage refusal", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  const writeId = (await f.journal.read()).keys["app:p"].writeId;
  const before = await fs.readFile(journalPath);
  // Static: the tool never reads the variable.
  const source = await fs.readFile(script, "utf8");
  assert.equal(source.includes("CINGCING_SETTLEMENT_STATUS_JSON"), false);
  const stage = await failedStage(t, root, "rt-failed");
  // Module: with the variable preloaded to a fake fresh generation, the
  // injected runStatus still decides — the same generation refuses, and the
  // namespace is untouched.
  process.env.CINGCING_SETTLEMENT_STATUS_JSON = JSON.stringify({
    ok: true,
    result: { runtime: { runtimeId: "rt-fresh" } },
  });
  try {
    const r = await runTool(root, "app:p", writeId, {
      confirm: sha256(before),
      failedStage: stage.dir,
      status: "rt-failed",
    });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /the receiving host incarnation is still running/);
    assert.equal((await fs.readFile(journalPath)).equals(before), true);
    assert.deepEqual(await backups(root), []);
    assert.equal(existsSync(join(root, "worker.lock")), false);
  } finally {
    delete process.env.CINGCING_SETTLEMENT_STATUS_JSON;
  }
  // CLI: the entry guard parses argv and refuses on usage before any status
  // read — this case proves the argv parse only, not env-inertness of the
  // status read (that is the static zero-hits pin plus the module-path
  // equivalence asserted above).
  const cli = await runCli(
    [root, "app:p", writeId],
    {
      CINGCING_SETTLEMENT_STATUS_JSON: JSON.stringify({
        ok: true,
        result: { runtime: { runtimeId: "rt-fresh" } },
      }),
    },
  );
  assert.equal(cli.code, 1);
  assert.match(cli.stderr, /^usage: /);
  assert.equal((await fs.readFile(journalPath)).equals(before), true);
  assert.deepEqual(await backups(root), []);
});

test("the entry guard compares file identity, not path strings: through a symlinked directory the CLI refuses on usage with no args, and a fully-evidenced invocation settles for real", async (t) => {
  // The old guard compared process.argv[1] with the module's real path as
  // strings; Node does not normalize argv[1], so a call through a symlinked
  // directory silently imported the module and exited 0 — for an operation
  // that must happen, the worst failure mode. The guard now compares
  // dev/ino of the invoked file and the module file (stat follows symlinks),
  // so any alias of this exact file is the entry point.
  const linkDir = join(tmpdir(), `settle-entry-link-${process.pid}-${Date.now()}`);
  symlinkSync(dirname(script), linkDir, "dir");
  t.after(() => fs.rm(linkDir, { force: true }));
  const linkScript = join(linkDir, basename(script));

  // (a) No arguments through the link: the CLI block must run and refuse on
  // usage (exit 1). Pre-fix this exited 0 with empty stdout and stderr.
  const usage = await runCli([], {}, linkScript);
  assert.equal(usage.code, 1, `usage through the link: ${JSON.stringify(usage)}`);
  assert.equal(usage.stdout, "");
  assert.match(usage.stderr, /^usage: /);

  // (b) A fully-evidenced invocation through the same link settles the real
  // fixture journal. The child's status read is the tool's own
  // defaultRunStatus — the test injects a --require preload that patches
  // execFileSync (the CJS exports object backs the ESM binding) so no real
  // orca is ever exec'd, and records the exact request for the assertions.
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  const stuck = (await f.journal.read()).keys["app:p"];
  const before = await fs.readFile(journalPath);
  const stage = await failedStage(t, root, "rt-failed");
  const probePath = join(linkDir, "..", `settle-entry-probe-${process.pid}.json`);
  const preloadPath = `${probePath}.cjs`;
  t.after(() => fs.rm(preloadPath, { force: true }));
  t.after(() => fs.rm(probePath, { force: true }));
  writeFileSync(
    preloadPath,
    `const cp = require("node:child_process");
const fs = require("node:fs");
const real = cp.execFileSync;
cp.execFileSync = (file, args, opts = {}) => {
  if (Array.isArray(args) && args[0] === "status") {
    fs.writeFileSync(process.env.SETTLE_ENTRY_PROBE, JSON.stringify({
      args, cwd: opts.cwd, env: opts.env,
    }));
    return JSON.stringify({ ok: true, result: {
      runtime: { runtimeId: "rt-current" }, app: { pid: ${fakeAppPid} },
    } });
  }
  return real(file, args, opts);
};
`,
    { mode: 0o600 },
  );
  const settled = await runCli(
    [
      root,
      "app:p",
      stuck.writeId,
      "--confirm",
      sha256(before),
      "--failed-stage",
      stage.dir,
    ],
    {
      NODE_OPTIONS: `--require ${preloadPath}`,
      SETTLE_ENTRY_PROBE: probePath,
    },
    linkScript,
  );
  assert.equal(
    settled.code,
    0,
    `settlement through the link:\n-- stdout --\n${settled.stdout}\n-- stderr --\n${settled.stderr}`,
  );
  const receipt = JSON.parse(settled.stdout);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.settled, "app:p");
  assert.equal(receipt.toPhase, "unreconciled");
  assert.equal(receipt.epoch, stuck.epoch);
  assert.equal(receipt.writeId, stuck.writeId);
  // The status read the CLI actually made: the failed site's own identity,
  // exactly as the module path is pinned to use.
  const probe = JSON.parse(await fs.readFile(probePath, "utf8"));
  assert.deepEqual(probe.args, ["status", "--environment", "local", "--json"]);
  assert.equal(probe.env.HOME, stage.home);
  assert.equal(probe.env.ORCA_USER_DATA_PATH, stage.hostProfile);
  assert.equal(probe.cwd, dirname(root));
  // The settlement is durable: the key reached the terminal phase with its
  // identity kept.
  const after = await readCredentialIntentsFile({ namespaceRoot: root });
  assert.deepEqual(after.value.keys["app:p"], {
    epoch: stuck.epoch,
    writeId: stuck.writeId,
    phase: "unreconciled",
  });
  assert.equal(after.bytes.equals(before), false);
});

test("an audit rewrite failure leaves the journal abandoned, the audit attempted, and says so; the re-run points at the attempted record", async (t) => {
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  const stuck = (await f.journal.read()).keys["app:p"];
  const before = await fs.readFile(journalPath);
  const confirm = sha256(before);
  const stage = await failedStage(t, root, "rt-failed");
  const pending = runTool(root, "app:p", stuck.writeId, {
    confirm,
    failedStage: stage.dir,
  });
  // Interleave exactly once: the moment the attempted audit record appears
  // (the tool is past its prechecks and before the module commit), replace
  // it with a directory so the final atomic rewrite must fail.
  let auditPath = null;
  for (let spins = 0; spins < 200000 && auditPath === null; spins++) {
    await new Promise((r) => setImmediate(r));
    const names = (await fs.readdir(root)).filter(
      (n) =>
        n.startsWith("credential-intents.backup.") && n.endsWith(".audit.json"),
    );
    if (names.length !== 1) continue;
    const path = join(root, names[0]);
    let record;
    try {
      record = JSON.parse(await fs.readFile(path, "utf8"));
    } catch {
      continue;
    }
    if (record?.result !== "attempted") continue;
    await fs.rename(path, `${path}.held`);
    await fs.mkdir(path);
    auditPath = path;
  }
  assert.notEqual(auditPath, null, "the tool finished before the interleave landed");
  const r = await pending;
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(
    r.stderr,
    /^refusing: journal already abandoned; audit still reads attempted at /,
  );
  assert.equal(r.stderr.includes(auditPath), true);
  // The tool's own rewrite temp did not survive the failure: only the
  // backup and the attempted audit (here held aside by the test) remain in
  // the namespace — no `.settlement-audit.*.tmp` residue.
  assert.deepEqual(
    (await fs.readdir(root)).filter((n) => n.endsWith(".tmp")),
    [],
  );
  // The settlement itself is durable: the allowed non-zero-write outcome.
  const after = await readCredentialIntentsFile({ namespaceRoot: root });
  assert.deepEqual(after.value.keys["app:p"], {
    epoch: stuck.epoch,
    writeId: stuck.writeId,
    phase: "unreconciled",
  });
  // Put the attempted record back where the tool left it and verify it.
  await fs.rm(auditPath, { recursive: true, force: true });
  await fs.rename(`${auditPath}.held`, auditPath);
  const audit = JSON.parse(await fs.readFile(auditPath, "utf8"));
  assert.equal(audit.result, "attempted");
  assert.equal(audit.journalSha256After, null);
  assert.equal(audit.key, "app:p");
  // The re-run is refused as already-settled — and points the operator at
  // the attempted record (read-only hint, zero writes).
  const again = await runTool(root, "app:p", stuck.writeId, {
    confirm: sha256(await fs.readFile(journalPath)),
    failedStage: stage.dir,
  });
  assert.equal(again.code, 1);
  assert.equal(again.stdout, "");
  assert.match(again.stderr, /^refusing: key phase is not writing/);
  assert.equal(again.stderr.includes("attempted settlement audit"), true);
  assert.equal(again.stderr.includes(auditPath), true);
  assert.deepEqual(await backups(root), [basename(auditPath.replace(/\.audit\.json$/, ""))]);
});

test("a foreign file at the audit rewrite temp's exact name survives the rewrite failure: the catch unlinks only a temp this process created", async (t) => {
  // The rewrite temp's name is 48 bits of randomBytes, unknowable in
  // advance, so the test does not force the name — it intercepts the
  // rewrite's open itself. The tool reaches fs.open through
  // `import fs from "node:fs/promises"` and a per-call property lookup on
  // the default-export object, which is exactly the CJS exports object
  // (`createRequire(...)("node:fs/promises")` returns that same object), so
  // a stub installed there is seen by every later fs.open the tool makes —
  // unlike named-import bindings, which are snapshotted at link time and
  // would not see any patch. For a "wx" open of a .settlement-audit.*.tmp
  // path — the rewrite temp, and nothing else in the settle flow — the
  // stub first writes the foreign bytes at that exact path and records it,
  // then delegates to the real open, which now fails with EEXIST. The
  // foreign file thus occupies the temp's name before the tool can create
  // it, and the failure path must leave it alone. The stub is restored in
  // a finally before any assertion runs.
  const requireCjs = createRequire(import.meta.url);
  const promisesCjs = requireCjs("node:fs/promises");
  const realOpen = promisesCjs.open;
  let foreignPath;
  promisesCjs.open = async function seededForeignOpen(path, flags, mode) {
    const p = String(path);
    if (
      flags === "wx" &&
      basename(p).startsWith(".settlement-audit.") &&
      basename(p).endsWith(".tmp")
    ) {
      foreignPath = p;
      writeFileSync(p, "foreign-bytes\n", { mode: 0o600 });
    }
    return realOpen.call(this, path, flags, mode);
  };
  const f = await fixture(t);
  const root = f.domain.namespaceRoot;
  const journalPath = join(root, "credential-intents.json");
  await f.journal.begin("app:p");
  const stuck = (await f.journal.read()).keys["app:p"];
  const before = await fs.readFile(journalPath);
  const stage = await failedStage(t, root, "rt-failed");
  let r;
  try {
    r = await runTool(root, "app:p", stuck.writeId, {
      confirm: sha256(before),
      failedStage: stage.dir,
    });
  } finally {
    promisesCjs.open = realOpen;
  }
  t.after(() => foreignPath && fs.rm(foreignPath, { force: true }));
  // The rewrite failed (EEXIST), so the outcome is the allowed
  // non-zero-write one: journal already abandoned, audit still attempted.
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(
    r.stderr,
    /^refusing: journal already abandoned; audit still reads attempted at /,
  );
  // The settlement itself is durable and the attempted record stays.
  const after = await readCredentialIntentsFile({ namespaceRoot: root });
  assert.deepEqual(after.value.keys["app:p"], {
    epoch: stuck.epoch,
    writeId: stuck.writeId,
    phase: "unreconciled",
  });
  const backupsAfter = await backups(root);
  assert.equal(backupsAfter.length, 1);
  const audit = JSON.parse(
    await fs.readFile(join(root, `${backupsAfter[0]}.audit.json`), "utf8"),
  );
  assert.equal(audit.result, "attempted");
  assert.equal(audit.journalSha256After, null);
  // The stub must actually have fired; otherwise nothing below proves
  // anything about the collision path.
  assert.match(foreignPath, /^.+\.settlement-audit\.[0-9a-f]{12}\.tmp$/);
  assert.equal(dirname(foreignPath), root);
  // The foreign file is intact, byte for byte, and it is the only .tmp in
  // the namespace — the tool's catch must never delete a file it did not
  // itself create. (The pre-fix catch unlinked the path unconditionally and
  // destroyed the foreign file here.)
  assert.equal(await fs.readFile(foreignPath, "utf8"), "foreign-bytes\n");
  assert.deepEqual(
    (await fs.readdir(root)).filter((n) => n.endsWith(".tmp")),
    [basename(foreignPath)],
  );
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
    { confirm: sha256(await fs.readFile(journalPath)), failedStage: stage.dir },
  );
  assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`);
  assert.equal(JSON.parse(first.stdout).remainingWriting, 1);
  // token:p is still writing: the whole namespace still refuses.
  await assert.rejects(f.credentials.set("token:p", "FAKE-TOKEN"), {
    code: "credential_write_unreconciled",
  });
  assert.equal(f.calls.set, 0);
  const second = await runTool(
    root, "token:p", snap.keys["token:p"].writeId,
    { confirm: sha256(await fs.readFile(journalPath)), failedStage: stage.dir },
  );
  assert.equal(second.code, 0, `${second.stdout}\n${second.stderr}`);
  assert.equal(JSON.parse(second.stdout).remainingWriting, 0);
  await f.credentials.set("token:p", "FAKE-TOKEN");
  assert.equal(await f.credentials.get("token:p"), "FAKE-TOKEN");
  assert.equal(f.calls.set, 1);
  assert.equal(await backups(root).then((n) => n.length), 2);
});
