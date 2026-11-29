// Reviewed offline settlement of exactly one stuck "writing" credential
// intent (docs/superpowers/specs/2026-11-14-plugin-owner-boundary-design.md:
// 173-181 — "Only a separately reviewed settlement path may resolve the exact
// outstanding intent"). Run ONLY while no atomic instance is running for
// <stateDir> and only after a whole-host restart. The tool:
//   1. takes the tree's own atomic-writer interlock (writerExclusion, the
//      worker.lock used by stage close/seal) and holds it across the whole
//      read→precheck→backup→write→audit, releasing it in a finally — a
//      quiescence check alone is not a lease;
//   2. proves no live writer of the journal (lsof writable-holders, as in
//      checkQuiescentHost);
//   3. fences on the host generation: --failed-stage names the failed P2
//      stage, whose site.json records stateDir and the runtimeId of the host
//      incarnation that received the failed write; the current runtimeId is
//      read from `orca status --environment local --json` (in rehearsals and
//      tests via CINGCING_SETTLEMENT_STATUS_JSON — never set by an operator),
//      and the SAME incarnation refuses: a plugin exit cancels response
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
// audit record beside it is the durable review chain. The journal holds
// nonsecret namespace metadata only: no credential value is ever read,
// printed or written by this tool, and every refusal is a static message
// that leaves the namespace exactly as found.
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
import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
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

class Refusal extends Error {}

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

// The current host incarnation. Injected (tests/rehearsal only) via
// CINGCING_SETTLEMENT_STATUS_JSON, else `orca status` exactly as
// hostQuery invokes it. Returns null when the read fails: fail closed.
function currentRuntimeId(stateDir) {
  const read = (stdout) => {
    const data = JSON.parse(stdout);
    const id =
      data?.ok === true ? data.result?.runtime?.runtimeId : undefined;
    return typeof id === "string" && id ? id : null;
  };
  const injected = process.env.CINGCING_SETTLEMENT_STATUS_JSON;
  if (injected !== undefined) {
    try {
      return read(injected);
    } catch {
      return null;
    }
  }
  try {
    return read(
      execFileSync(cli, ["status", "--environment", "local", "--json"], {
        cwd: dirname(resolve(stateDir)),
        timeout: 15000,
        maxBuffer: 4194304,
        env: {
          HOME: homedir(),
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          LANG: "en_US.UTF-8",
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  } catch {
    return null;
  }
}

// --- arguments; zero side effects ---
async function main() {
  const argv = process.argv.slice(2);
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
    await settle(stateDir, key, writeId, flags, failedStageArg, lease);
  } finally {
    try {
      lease.release();
    } catch {}
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof Refusal) console.error(error.message);
  else
    console.error(
      `refusing: settlement did not complete; inspect the journal and any backup (${error?.message ?? "unexpected failure"})`,
    );
  process.exit(1);
}

async function settle(stateDir, key, writeId, flags, failedStageArg, lease) {
  // --- the failed stage names this namespace and the retired host generation ---
  let failed;
  try {
    failed = JSON.parse(readFileSync(join(failedStageArg, "site.json"), "utf8"));
  } catch {
    refuse("refusing: --failed-stage has no readable site.json");
  }
  if (failed?.stateDir !== stateDir)
    refuse("refusing: the failed stage's site.json names a different stateDir");
  if (typeof failed.runtimeId !== "string" || !failed.runtimeId)
    refuse("refusing: the failed stage's site.json records no runtimeId");
  const current = currentRuntimeId(stateDir);
  if (!current)
    refuse(
      "refusing: cannot read the current host runtimeId; settle only after a verified whole-host restart",
    );
  if (current === failed.runtimeId)
    refuse(
      "refusing: the receiving host incarnation is still running; restart the whole Orca host before settling",
    );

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
  if (currentEntry.phase !== "writing")
    refuse("refusing: key phase is not writing; nothing outstanding to settle");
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
  } catch {
    refuse("refusing: could not write the timestamped backup next to the journal");
  } finally {
    try {
      await backupHandle?.close();
    } catch {}
  }
  lease.check();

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
    // The backup stays as the evidence of exactly what was reviewed; thrown
    // (not exit) so the finally still releases the interlock.
    refuse(`${refusalFor(error)}\nbackup kept at ${backupPath}`);
  }

  // --- static-format receipt and the durable audit record; never any value ---
  const after = await fs.readFile(journalPath);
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
    journalSha256After: sha256(after),
    backupPath,
    failedStage: failedStageArg,
    failedRuntimeId: failed.runtimeId,
    currentRuntimeId: current,
    toolSha256: sha256(readFileSync(fileURLToPath(import.meta.url))),
    operator: userInfo().username,
    result: "settled",
  };
  let auditHandle;
  try {
    auditHandle = await fs.open(auditPath, "wx", 0o600);
    await auditHandle.writeFile(`${JSON.stringify(audit, null, 2)}\n`);
    await auditHandle.sync();
  } catch {
    refuse(
      "refusing: settlement is durable but the audit record could not be written; the journal now holds the unreconciled intent — keep the backup and investigate before proceeding",
    );
  } finally {
    try {
      await auditHandle?.close();
    } catch {}
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        settled: key,
        writeId,
        epoch: currentEntry.epoch,
        toPhase: "unreconciled",
        backup: backupPath,
        audit: auditPath,
        journalSha256Before: flags.confirm,
        journalSha256After: audit.journalSha256After,
        remainingUnreconciled: settled.remaining,
        next: "re-prepare the successor stage with a new stage directory, then the owner records the credential again via set-claude-credential",
      },
      null,
      2,
    ),
  );
}
