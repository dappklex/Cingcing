// Reviewed offline settlement of exactly one stuck "writing" credential
// intent (docs/superpowers/specs/2026-11-14-plugin-owner-boundary-design.md:
// 173-181 — "Only a separately reviewed settlement path may resolve the exact
// outstanding intent"). Run ONLY while no atomic instance is running for
// <stateDir> and only after a whole-host restart. The tool:
//   1. takes the tree's own atomic-writer interlock (writerExclusion, the
//      worker.lock used by stage close/seal) and holds it across the whole
//      read→precheck→backup→audit→write→rewrite, releasing it in a finally —
//      a quiescence check alone is not a lease;
//   2. proves no live writer of the journal (lsof writable-holders, as in
//      checkQuiescentHost);
//   3. fences on the host generation: --failed-stage names the failed P2
//      stage, whose site.json records stateDir, its own stage path, and the
//      home/hostProfile/hostPid of the host incarnation that received the
//      failed write, and whose candidate-attempt.json proves the failed
//      candidate actually loaded there and is not still running; the current
//      host status is read with that site's own identity (its HOME and
//      ORCA_USER_DATA_PATH — the same resolution hostQuery uses) via
//      `orca status --environment local --json`, and the SAME incarnation —
//      by runtimeId or by host pid — refuses: a plugin exit cancels response
//      delivery, not the pending host effect
//      (docs/superpowers/specs/2026-11-14-installed-orca-secrets-contract-review.md:
//      37-43,144-171), so settlement is legal only against a fresh host;
//   4. reads and rewrites the journal exclusively through
//      src/credential-journal.mjs's own guarded file protocol — never a bare
//      JSON parse or rewrite. Settlement keeps the intent's identity: epoch
//      and writeId are preserved and the phase reaches the reviewed terminal
//      state "unreconciled"; the uncertain host write is never acknowledged
//      or replayed, reads of that key refuse until a fresh replacement write
//      (epoch+1) completes.
// The backup is a byte copy taken before the module's durable write; the
// audit record beside it is the durable review chain, written as "attempted"
// BEFORE the module write and atomically rewritten to "abandoned" after it —
// so neither a crash nor an audit failure can leave a durable settlement
// unrecorded. Refusals before the backup leave the namespace exactly as
// found; after the backup only the backup and the attempted audit record
// remain. The journal holds nonsecret namespace metadata only: no credential
// value is ever read, printed or written by this tool, and every refusal is
// a static message.
//
// The whole settlement is importable as settle(argv, { runStatus }) for
// tests and rehearsals; runStatus stands in for the `orca status` read and
// receives { args, cwd, env }. There is deliberately no environment-variable
// injection: a stray value inherited from an operator's shell must never
// stand in for a host generation. The suite's evidence for that is a static
// zero-hits pin on this source plus module-path equivalence with a variable
// preloaded; its CLI case reaches only the usage refusal, never the status
// read.
//
// usage:
//   node scripts/release/settle-credential-intent.mjs <stateDir> <key> <writeId>
//     --failed-stage <abs p2-stage of the failed write> --confirm <sha256>
// <stateDir> is the namespace root (site.stateDir, absolute real path);
// <key>/<writeId> identify the outstanding writing intent (writeId is the
// journal's own UUID for that begin); --confirm is the operator's own sha256
// of the current credential-intents.json (e.g. shasum -a 256).
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cli, writableHolders, writerExclusion } from "./owner-pilot-site.mjs";
import {
  readCredentialIntentsFile,
  abandonWritingCredentialIntent,
} from "../../src/credential-journal.mjs";

const usage =
  "usage: node scripts/release/settle-credential-intent.mjs <stateDir> <key> <writeId> --failed-stage <abs p2-stage> --confirm <sha256-of-credential-intents.json>";
const hex64 = /^[0-9a-f]{64}$/;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export class Refusal extends Error {}

function refuse(message) {
  throw new Refusal(message);
}

function refusalFor(error) {
  const code = Object.getOwnPropertyDescriptor(error ?? {}, "code")?.value;
  if (code === "journal_intent_unavailable")
    return `refusing: ${
      {
        file_absent: "no credential-intents.json in stateDir",
        key_absent: "key has no entry in the journal",
        intent_phase: "key phase is not writing; nothing outstanding to settle",
        intent_mismatch:
          "writeId does not match the outstanding writing intent for this key",
        identity_changed:
          "journal changed since inspection; re-read it and confirm again",
      }[error.stage] ?? "no matching outstanding writing intent"
    }`;
  if (code === "journal_invalid")
    return "refusing: journal failed the module's integrity validation";
  if (code === "journal_durability_unconfirmed")
    return `refusing: settlement did not durably confirm (stage ${error.stage}); inspect the journal and its backup before any retry`;
  if (code === "journal_durability_unavailable")
    return `refusing: durable settlement is unsupported here (stage ${error.stage})`;
  return "refusing: journal module refused the operation";
}

// A new directory entry (backup, audit record, its atomic rewrite) is only
// durable once the directory itself is flushed.
async function syncDir(dir) {
  const handle = await fs.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    try {
      await handle.close();
    } catch {}
  }
}

// The current host incarnation, read exactly as the failed stage's hostQuery
// read it: with the failed site's own HOME and ORCA_USER_DATA_PATH. Returns
// null when the read fails: fail closed.
function readStatus(runStatus, stateDir, failed) {
  const env = {
    HOME: failed.home,
    ORCA_USER_DATA_PATH: failed.hostProfile,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: "en_US.UTF-8",
  };
  try {
    const data = JSON.parse(
      runStatus({
        args: ["status", "--environment", "local", "--json"],
        cwd: dirname(resolve(stateDir)),
        env,
      }),
    );
    const result = data?.ok === true ? data.result : undefined;
    const runtimeId = result?.runtime?.runtimeId;
    return typeof runtimeId === "string" && runtimeId
      ? { runtimeId, appPid: Number(result?.app?.pid) }
      : null;
  } catch {
    return null;
  }
}

function defaultRunStatus({ args, cwd, env }) {
  return execFileSync(cli, args, {
    cwd,
    timeout: 15000,
    maxBuffer: 4194304,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Read-only scan of the audit records left beside earlier backups.
function attemptedAudits(stateDir) {
  try {
    return readdirSync(stateDir).filter(
      (name) =>
        name.startsWith("credential-intents.backup.") &&
        name.endsWith(".audit.json"),
    );
  } catch {
    return [];
  }
}

// The whole reviewed settlement as one importable step: argv is the CLI
// argument list (without node and the script path); refusals are thrown as
// Refusal with a static message. Every parameter and evidence check — the
// failed stage's identity, its candidate-attempt record, the host-generation
// fence — happens BEFORE the writer interlock is taken, so a mistyped
// invocation never even transiently creates a worker.lock; the interlock is
// then held across the whole operation and released in a finally.
export async function settle(argv, { runStatus = defaultRunStatus } = {}) {
  // --- arguments; zero side effects ---
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--confirm") flags.confirm = argv[++i];
    else if (argv[i] === "--failed-stage") flags.failedStage = argv[++i];
    else positional.push(argv[i]);
  }
  if (positional.length !== 3 || !flags.confirm || !hex64.test(flags.confirm))
    refuse(usage);
  const [stateDir, key, writeId] = positional;
  if (resolve(stateDir) !== stateDir) refuse(usage);
  const failedStageArg = flags.failedStage;
  if (!failedStageArg || resolve(failedStageArg) !== failedStageArg)
    refuse(
      "refusing: --failed-stage must be the absolute path of the failed stage directory",
    );
  let realStage;
  try {
    realStage = realpathSync(failedStageArg);
  } catch {
    refuse("refusing: --failed-stage does not exist");
  }
  if (realStage !== failedStageArg)
    refuse(
      "refusing: --failed-stage must be the real absolute path of the failed stage directory",
    );

  // --- the failed stage names this namespace, its own host generation, and
  // the candidate that actually loaded there ---
  let failed;
  try {
    failed = JSON.parse(readFileSync(join(failedStageArg, "site.json"), "utf8"));
  } catch {
    refuse("refusing: --failed-stage has no readable site.json");
  }
  if (failed?.stateDir !== stateDir)
    refuse("refusing: the failed stage's site.json names a different stateDir");
  if (failed.stage !== failedStageArg)
    refuse(
      "refusing: the failed stage's site.json records a different stage directory",
    );
  if (typeof failed.runtimeId !== "string" || !failed.runtimeId)
    refuse("refusing: the failed stage's site.json records no runtimeId");
  for (const field of ["home", "hostProfile"])
    if (typeof failed[field] !== "string" || !failed[field])
      refuse(`refusing: the failed stage's site.json records no ${field}`);
  if (!Number.isSafeInteger(failed.hostPid) || failed.hostPid < 2)
    refuse("refusing: the failed stage's site.json records no hostPid");

  // The candidate's one-shot boot marker: proof this exact stage was loaded
  // by this exact host generation, and the pid of the candidate Main whose
  // unload must precede settlement.
  let attempt;
  try {
    attempt = JSON.parse(
      readFileSync(join(failedStageArg, "candidate-attempt.json"), "utf8"),
    );
  } catch {
    refuse(
      "refusing: the failed stage has no readable candidate-attempt.json; no candidate ever loaded there",
    );
  }
  if (Number(attempt?.hostPid) !== failed.hostPid)
    refuse(
      "refusing: the failed stage's candidate-attempt.json names a different host generation",
    );
  if (
    !Number.isInteger(attempt.pid) ||
    attempt.pid <= 0 ||
    attempt.pid > 0x7fffffff
  )
    refuse("refusing: candidate-attempt.json names no valid candidate pid");
  let candidateAlive = true;
  try {
    process.kill(attempt.pid, 0);
  } catch (error) {
    candidateAlive = error.code === "EPERM";
  }
  if (candidateAlive)
    refuse("refusing: the failed candidate is still running; unload it before settling");

  // --- fence on the host generation, read as the failed site itself would read it ---
  const current = readStatus(runStatus, stateDir, failed);
  if (!current)
    refuse(
      "refusing: cannot read the current host runtimeId; settle only after a verified whole-host restart",
    );
  if (current.runtimeId === failed.runtimeId || current.appPid === failed.hostPid)
    refuse(
      "refusing: the receiving host incarnation is still running; restart the whole Orca host before settling",
    );

  // --- the tree's own atomic-writer interlock, held across the whole
  // operation and released even on a refusal ---
  let lease;
  try {
    lease = writerExclusion(stateDir);
  } catch {
    refuse(
      "refusing: an atomic writer may own this namespace (worker.lock present or unavailable)",
    );
  }
  try {
    // --- no live writer of the journal ---
    const journalPath = join(stateDir, "credential-intents.json");
    let holders;
    try {
      holders = writableHolders(journalPath);
    } catch {
      refuse(
        "refusing: cannot prove the journal has no live writer (lsof unavailable)",
      );
    }
    if (holders.length)
      refuse(
        `refusing: credential-intents.json is still held open for writing by pid ${holders.join(",")}`,
      );

    // --- the operator's own confirmation must match the current bytes ---
    let before;
    try {
      before = await fs.readFile(journalPath);
    } catch {
      refuse("refusing: no credential-intents.json in stateDir");
    }
    if (sha256(before) !== flags.confirm)
      refuse(
        "refusing: --confirm digest does not match the current journal; re-read the file and confirm again",
      );

    // --- the module's own guarded read/validation of the exact intent ---
    let seen;
    try {
      seen = await readCredentialIntentsFile({ namespaceRoot: stateDir });
    } catch (error) {
      refuse(refusalFor(error));
    }
    if (!seen.bytes.equals(before))
      refuse(
        "refusing: journal changed while reading; re-run with a fresh --confirm",
      );
    const currentEntry = Object.hasOwn(seen.value.keys, key)
      ? seen.value.keys[key]
      : null;
    if (!currentEntry) refuse("refusing: key has no entry in the journal");
    if (currentEntry.phase !== "writing") {
      // An earlier run may have died after the durable write but before its
      // audit rewrite: point the operator at the attempted record.
      let attempted = "";
      for (const name of attemptedAudits(stateDir)) {
        try {
          const record = JSON.parse(
            readFileSync(join(stateDir, name), "utf8"),
          );
          if (
            record?.result === "attempted" &&
            record.key === key &&
            record.epoch === currentEntry.epoch &&
            record.writeId === writeId
          )
            attempted = `\nthis intent has an attempted settlement audit: ${join(stateDir, name)}`;
        } catch {}
      }
      refuse(
        `refusing: key phase is not writing; nothing outstanding to settle${attempted}`,
      );
    }
    if (currentEntry.writeId !== writeId)
      refuse(
        "refusing: writeId does not match the outstanding writing intent for this key",
      );

    // --- timestamped byte-identical backup next to the journal (0600) ---
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}Z$/, "Z");
    const backupPath = join(
      stateDir,
      // A short random tail: two settlements of different intents can land in
      // the same second, and the backup must never refuse for a name collision.
      `credential-intents.backup.${stamp}.${randomBytes(3).toString("hex")}.json`,
    );
    let backupHandle;
    try {
      backupHandle = await fs.open(backupPath, "wx", 0o600);
      await backupHandle.writeFile(before);
      await backupHandle.sync();
      await syncDir(stateDir);
    } catch {
      refuse("refusing: could not write the timestamped backup next to the journal");
    } finally {
      try {
        await backupHandle?.close();
      } catch {}
    }
    lease.check();

    // --- audit record, phase 1: "attempted", durable BEFORE the module
    // write — an audit failure must never leave a durable settlement
    // unrecorded ---
    const auditPath = `${backupPath}.audit.json`;
    const audit = {
      schema: "credential-intents.settlement-audit/1",
      at: new Date().toISOString(),
      key,
      epoch: currentEntry.epoch,
      writeId,
      fromPhase: "writing",
      toPhase: "unreconciled",
      journalSha256Before: flags.confirm,
      journalSha256After: null,
      backupPath,
      failedStage: failedStageArg,
      failedRuntimeId: failed.runtimeId,
      failedHostPid: failed.hostPid,
      currentRuntimeId: current.runtimeId,
      currentHostPid: Number.isNaN(current.appPid) ? null : current.appPid,
      failedCandidatePid: Number(attempt.pid),
      failedCandidateBirth: attempt.birth ?? null,
      toolSha256: sha256(readFileSync(fileURLToPath(import.meta.url))),
      operator: userInfo().username,
      result: "attempted",
    };
    try {
      const auditHandle = await fs.open(auditPath, "wx", 0o600);
      try {
        await auditHandle.writeFile(`${JSON.stringify(audit, null, 2)}\n`);
        await auditHandle.sync();
      } finally {
        try {
          await auditHandle.close();
        } catch {}
      }
      await syncDir(stateDir);
    } catch {
      refuse(
        "refusing: could not write the attempted audit record; nothing has been settled",
      );
    }

    // --- the module's own durable write protocol reaches the terminal phase ---
    let settled;
    try {
      settled = await abandonWritingCredentialIntent({
        namespaceRoot: stateDir,
        key,
        writeId,
        identity: seen.identity,
      });
    } catch (error) {
      // The backup and the attempted audit stay as the evidence of exactly
      // what was reviewed; thrown (not exit) so the finally still releases
      // the interlock.
      refuse(
        `${refusalFor(error)}\nbackup kept at ${backupPath}\nattempted audit kept at ${auditPath}`,
      );
    }

    // --- audit record, phase 2: "abandoned", atomically rewritten over the
    // attempted record ---
    const after = await fs.readFile(journalPath);
    const abandoned = {
      ...audit,
      at: new Date().toISOString(),
      journalSha256After: sha256(after),
      result: "abandoned",
    };
    const temp = join(
      stateDir,
      `.settlement-audit.${randomBytes(6).toString("hex")}.tmp`,
    );
    let tempCreated = false;
    try {
      const tempHandle = await fs.open(temp, "wx", 0o600);
      tempCreated = true;
      try {
        await tempHandle.writeFile(`${JSON.stringify(abandoned, null, 2)}\n`);
        await tempHandle.sync();
      } finally {
        try {
          await tempHandle.close();
        } catch {}
      }
      await fs.rename(temp, auditPath);
      await syncDir(stateDir);
    } catch {
      // The settlement itself is durable and correct; only the review
      // chain's final form is missing. The attempted record (journal
      // digest null) is the true state on disk. Best-effort remove this
      // tool's own temp file (ENOENT ignored after a successful rename) so
      // only the backup and the attempted audit record remain, as the
      // header promises — but only when this process actually created it:
      // an open refused with EEXIST leaves a pre-existing foreign file of
      // the same name untouched.
      if (tempCreated) {
        try {
          await fs.unlink(temp);
        } catch {}
      }
      refuse(
        `refusing: journal already abandoned; audit still reads attempted at ${auditPath}`,
      );
    }

    // --- static-format receipt; never any value ---
    return {
      ok: true,
      settled: key,
      writeId,
      epoch: currentEntry.epoch,
      toPhase: "unreconciled",
      backup: backupPath,
      audit: auditPath,
      journalSha256Before: flags.confirm,
      journalSha256After: abandoned.journalSha256After,
      remainingWriting: settled.remaining,
      next: "re-prepare the successor stage with a new stage directory, then the owner records the credential again via set-claude-credential",
    };
  } finally {
    try {
      lease.release();
    } catch {}
  }
}

// The entry guard compares file identity, not path strings. Node does not
// normalize process.argv[1], so the previous string comparison silently
// treated a call through a symlinked directory as a bare import: the CLI did
// nothing and exited 0 — for an operation that must happen, the worst
// failure mode. stat(2) follows symlinks, so dev/ino equality holds for any
// alias of this exact file; a failing stat (no argv[1], i.e. an import, or a
// vanished path) means the module was only imported. Case-insensitive
// volumes make a realpath comparison unreliable (a JS realpathSync preserves
// the input's case, so case variants would still mismatch), so no realpath
// is taken at all.
const invokedAsScript = (() => {
  try {
    const invoked = statSync(process.argv[1]);
    const self = statSync(fileURLToPath(import.meta.url));
    return invoked.dev === self.dev && invoked.ino === self.ino;
  } catch {
    return false;
  }
})();

if (invokedAsScript) {
  try {
    const receipt = await settle(process.argv.slice(2));
    console.log(JSON.stringify(receipt, null, 2));
  } catch (error) {
    if (error instanceof Refusal) console.error(error.message);
    else
      console.error(
        `refusing: settlement did not complete; inspect the journal and any backup (${error?.message ?? "unexpected failure"})`,
      );
    process.exit(1);
  }
}
