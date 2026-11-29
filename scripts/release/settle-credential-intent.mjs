// Reviewed offline settlement of exactly one stuck "writing" credential
// intent (docs/superpowers/specs/2026-11-14-plugin-owner-boundary-design.md:
// 173-181 — "Only a separately reviewed settlement path may resolve the exact
// outstanding intent"). Run ONLY while no atomic instance is running for
// <stateDir>: the tool first proves quiescence with this tree's own existing
// judgments (worker.lock absence as in checkQuiescentHost / the fallback
// entry, plus lsof writable-holders as in checkQuiescentHost), then reads and
// rewrites the journal exclusively through src/credential-journal.mjs's own
// guarded file protocol — never a bare JSON parse or rewrite. The backup is a
// byte copy taken before the module's durable write. The journal holds
// nonsecret namespace metadata only: no credential value is ever read,
// printed or written by this tool, and every refusal is a static message
// with zero writes.
//
// usage:
//   node scripts/release/settle-credential-intent.mjs <stateDir> <key> <writeId> --confirm <sha256>
// <stateDir> is the namespace root (site.stateDir, absolute real path);
// <key>/<writeId> identify the outstanding writing intent (writeId is the
// journal's own UUID for that begin); --confirm is the operator's own
// sha256 of the current credential-intents.json (e.g. shasum -a 256).
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { join } from "node:path";
import { absent, writableHolders } from "./owner-pilot-site.mjs";
import {
  readCredentialIntentsFile,
  settleWritingCredentialIntent,
} from "../../src/credential-journal.mjs";

const usage =
  "usage: node scripts/release/settle-credential-intent.mjs <stateDir> <key> <writeId> --confirm <sha256-of-credential-intents.json>";
const hex64 = /^[0-9a-f]{64}$/;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function refuse(message) {
  console.error(message);
  process.exit(1);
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

// --- arguments; zero side effects ---
const argv = process.argv.slice(2);
const positional = [];
let confirm;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--confirm") confirm = argv[++i];
  else positional.push(argv[i]);
}
if (positional.length !== 3 || !confirm || !hex64.test(confirm))
  refuse(usage);
const [stateDir, key, writeId] = positional;

// --- quiescence: no atomic writer may own this namespace ---
if (!absent(join(stateDir, "worker.lock")))
  refuse(
    "refusing: worker.lock still present in stateDir; an atomic writer may own this namespace",
  );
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
if (sha256(before) !== confirm)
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
const current = Object.hasOwn(seen.value.keys, key)
  ? seen.value.keys[key]
  : null;
if (!current) refuse("refusing: key has no entry in the journal");
if (current.phase !== "writing")
  refuse("refusing: key phase is not writing; nothing outstanding to settle");
if (current.writeId !== writeId)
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
  // A short random tail: two settlements of different intents can land in the
  // same second, and the backup must never refuse for a name collision.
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

// --- the module's own durable write protocol clears the exact intent ---
let settled;
try {
  settled = await settleWritingCredentialIntent({
    namespaceRoot: stateDir,
    key,
    writeId,
    identity: seen.identity,
  });
} catch (error) {
  console.error(
    `${refusalFor(error)}\nbackup kept at ${backupPath}`,
  );
  process.exit(1);
}

// --- static-format receipt; never any credential value ---
const after = await fs.readFile(journalPath);
console.log(
  JSON.stringify(
    {
      ok: true,
      settled: key,
      writeId,
      backup: backupPath,
      journalSha256Before: confirm,
      journalSha256After: sha256(after),
      remainingUnreconciled: settled.remaining,
      next: "re-prepare the successor stage, then the owner records the credential again via set-claude-credential",
    },
    null,
    2,
  ),
);
