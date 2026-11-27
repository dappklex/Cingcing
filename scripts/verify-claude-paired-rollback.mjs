// REFUSAL ONLY. This proves the installed loader's expected refusal of both
// exact paired entries on a site that carries a stopped two-ledger state: Core's
// conversations.sqlite, Claude's independent managed-claude.sqlite (one sent,
// one uncertain delivery and their claims) and a leftover claude-routing.json
// naming the rolled-back target. It does NOT prove the fallback's behaviour
// once a legitimate host has admitted it; that is test/claude-paired-fallback-
// entry.test.mjs (the formal entry as a process) and test/claude-paired-rollback
// .test.mjs (the product entry in-process).
//
// The site carries no release lineage and no production seal (no recoveredR8 /
// independent ops), so on this host both exact entries are expected to refuse at
// the host digest before any writer opens; nothing of the stopped site may
// change, no lock, no candidate attempt, and the Claude ledger keeps its rows.
//
// Run with the installed Orca Helper and ELECTRON_RUN_AS_NODE=1, as
// scripts/verify-claude-paired-package.mjs is run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ConversationStore } from "../src/conversation-store.mjs";
import { identity, loader, originalProcess, sha } from "./release/owner-pilot-site.mjs";
import { bundleOwnerPair } from "./release/bundle-owner-pair.mjs";
import { startInstalledLoader } from "./fixtures/installed-loader-client.mjs";
import { ledgerSnapshot } from "../test/fixtures/sqlite-ledger-dump.mjs";

assert.ok(process.versions.electron, "Run with the installed Orca Helper and ELECTRON_RUN_AS_NODE=1");
const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const executable =
  "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
const stage = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-claude-paired-rollback-")));
const json = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const inventory = (dir) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = join(entry.parentPath, entry.name);
        return [file.slice(dir.length + 1), sha(readFileSync(file))];
      }),
  );
try {
  const home = join(stage, "home"),
    stateDir = join(home, ".local/share/cingcing"),
    hostProfile = join(stage, "profile"),
    stock = join(stage, "stock"),
    candidate = join(stage, "candidate"),
    fallback = join(stage, "rollback"),
    oldRoot = join(stage, "original"),
    retiredRoot = join(stage, "original-retired");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(hostProfile, "plugins-data"), { recursive: true });
  mkdirSync(oldRoot);
  writeFileSync(
    join(hostProfile, "plugins-data/audit.log"),
    ["attempt", "ok"]
      .map((outcome) =>
        JSON.stringify({ actor: "plugin:local.cingcing", method: "secrets.set", summary: "offline", outcome }),
      )
      .join("\n"),
  );
  // The same default build a release stages, copied into both package roots.
  execFileSync(process.execPath, [join(root, "scripts/build.mjs")], {
    cwd: root,
    timeout: 35000,
    env: { ...process.env, CINGCING_BUILD_DIR: stock },
    stdio: "inherit",
  });
  for (const target of [candidate, fallback]) cpSync(stock, target, { recursive: true });
  const sql = join(stateDir, "conversations.sqlite");
  new ConversationStore(sql).close();
  new DatabaseSync(sql + ".owner.sqlite").close();
  // Claude's independent ledger as the candidate leaves it: one sent and one
  // uncertain delivery, the claims of their sources. Schema only; no route is
  // ever composed here (the refusal is what is under test).
  const claudeSql = join(stateDir, "managed-claude.sqlite");
  const claude = new DatabaseSync(claudeSql);
  claude.exec(`
    CREATE TABLE managed_deliveries (
      attempt_id TEXT PRIMARY KEY, project_id TEXT, source_message_id TEXT,
      state TEXT, external_message_id TEXT, receipt_id TEXT
    );
    INSERT INTO managed_deliveries VALUES
      ('at_sent', 'claude-fixture', 'om_sent', 'sent', 'om_out_sent', NULL),
      ('at_uncertain', 'claude-fixture', 'om_uncertain', 'uncertain', NULL, NULL);
    CREATE TABLE claude_dm_sources (
      message_id TEXT PRIMARY KEY, project_id TEXT, claimed_at INTEGER
    );
    INSERT INTO claude_dm_sources VALUES ('om_sent', 'claude-fixture', 1), ('om_uncertain', 'claude-fixture', 2);
  `);
  claude.close();
  // The leftover selection file naming the rolled-back target.
  const selection = {
    projects: [{ projectId: "claude-fixture", ownerId: "fixture-owner", appId: "fixture-app" }],
    profile: {
      id: "claude-loopback",
      provider: "claude",
      mode: "fixture",
      executable: "/opt/homebrew/bin/claude",
      model: "claude-sonnet-4-6",
      contractVersion: "claude-dm-v1",
      contract: "You answer the project owner's current Feishu message using only this conversation.",
      endpoint: "http://127.0.0.1:9",
    },
  };
  json(join(stateDir, "claude-routing.json"), selection);
  const oldPid = Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"], { timeout: 4000 }));
  // No recoveredR8 / independent lineage: the host digest below is expected
  // to refuse on an installed host other than the originally reviewed build.
  const site = {
    stage,
    home,
    hostProfile,
    oldRoot,
    retiredRoot,
    backup: join(stage, "stopped-backup"),
    stateDir,
    candidate,
    fallback,
    initialSchema: 6,
    retiredCandidate: join(stage, "candidate-retired"),
    oldRootId: identity(oldRoot, true),
    oldWorker: oldPid,
    oldContext: oldPid,
    candidateId: identity(candidate, true),
    stateDirId: identity(stateDir, true),
    sqliteId: identity(sql),
    hostPid: process.pid,
    hostProcess: originalProcess(process.pid),
    runtimeId: "offline-claude-pair-rollback",
    loaderHash: sha(readFileSync(loader)),
    manifestHash: sha(readFileSync(join(stock, "orca-plugin.json"))),
    cliHash: sha(readFileSync(join(stock, "cli.mjs"))),
    managedClaudeRouting: selection,
  };
  renameSync(oldRoot, retiredRoot);
  await bundleOwnerPair(root, site);
  json(join(stage, "site.json"), site);
  json(join(stage, "artifacts.json"), { candidate: inventory(candidate), rollback: inventory(fallback) });

  // Both exact entries load in the installed loader and refuse before any
  // writer opens. On this host the refusal is the pinned host digest.
  const before = inventory(stateDir);
  const claudeBefore = ledgerSnapshot(claudeSql);
  const refusal = /Orca host\/build changed since staging/;
  for (const [name, pluginRoot] of [
    ["candidate", candidate],
    ["rollback", fallback],
  ]) {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-claude-paired-loader-")));
    try {
      await assert.rejects(startInstalledLoader({ pluginRoot, loader, executable, home, dir: temp }), refusal);
      console.log(name, "exact entry refused before opening a writer:", refusal.source);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  assert.deepEqual(inventory(stateDir), before);
  assert.equal(existsSync(join(stateDir, "worker.lock")), false);
  assert.equal(existsSync(join(stage, "candidate-attempt.json")), false);
  assert.equal(existsSync(join(stage, "candidate-writer.json")), false);
  assert.equal(existsSync(join(stage, "fallback-established.json")), false);
  assert.equal(identity(sql), site.sqliteId);
  assert.equal(identity(claudeSql), claudeBefore.identity);
  assert.deepEqual(ledgerSnapshot(claudeSql), claudeBefore, "every Claude ledger row survives both refusals byte for byte");
  console.log(
    JSON.stringify({
      scope: "installed-loader refusal only; fallback behaviour is proven by test/claude-paired-fallback-entry.test.mjs and test/claude-paired-rollback.test.mjs",
      candidate: { files: Object.keys(inventory(candidate)).length },
      rollback: { files: Object.keys(inventory(fallback)).length },
      claudeLedger: { rows: Object.fromEntries(Object.entries(claudeBefore.tables).map(([k, v]) => [k, v.length])) },
      writerOpened: false,
    }),
  );
} finally {
  rmSync(stage, { recursive: true, force: true });
}
