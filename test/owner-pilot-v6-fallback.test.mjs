import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { build } from "esbuild";
import { identity, sha } from "../scripts/release/owner-pilot-site.mjs";

async function bundleFallback(entry, siteModule, out, site) {
  await build({
    entryPoints: [entry], outfile: out, bundle: true, platform: "node", format: "esm",
    define: { __CINGCING_OWNER_SITE__: JSON.stringify(site) },
    plugins: [{
      name: "offline-ordinary-loader",
      setup(b) {
        b.onResolve({ filter: /^\.\/owner-pilot-site\.mjs$/ }, () => ({ path: "site", namespace: "fixture" }));
        b.onResolve({ filter: /^\.\.\/\.\.\/src\/main\.mjs$/ }, () => ({ path: "ordinary", namespace: "fixture" }));
        b.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({
          contents: path === "site"
            ? `export * from ${JSON.stringify(siteModule)};export const loader=process.argv[1];export function assertHost(){}`
            : `export default async function(host){await host.openOrdinary()}
               export async function activatePlugin(host, options = {}){await host.openOrdinary(options); return {async close(){}}}
               export async function deactivate(){}
               export async function readClaudeRoutingSelection(directory){
                 try { var raw = await (await import("node:fs/promises")).readFile(await (await import("node:path")).join(directory, "claude-routing.json"), "utf8"); }
                 catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
                 const selection = JSON.parse(raw);
                 if (!selection || Array.isArray(selection) || !Array.isArray(selection.projects)) throw new Error("shape");
                 return selection;
               }`,
          resolveDir: dirname(out),
        }));
      },
    }],
  });
}

for (const attempted of [false, true]) {
  test(`R4 ordinary v6 predecessor, candidate attempted=${attempted}: admit same-ledger rollback only with its handoff`, async (t) => {
    const stage = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-v6-fallback-")));
    t.after(() => rmSync(stage, { recursive: true, force: true }));
    const stateDir = join(stage, "data"), backup = join(stage, "postpilot-backup");
    const candidate = join(stage, "candidate"), fallback = join(stage, "rollback");
    const oldRoot = join(stage, "predecessor"), auditDir = join(stage, "plugins-data");
    for (const dir of [stateDir, backup, candidate, fallback, oldRoot, auditDir]) mkdirSync(dir);
    const json = (path, value) => writeFileSync(path, JSON.stringify(value));
    const sql = join(stateDir, "conversations.sqlite");
    const db = new DatabaseSync(sql);
    db.exec("PRAGMA user_version=6; CREATE TABLE receipt(id TEXT PRIMARY KEY); INSERT INTO receipt VALUES ('retained')");
    db.close();
    json(join(stateDir, "state.json"), {});
    json(join(stateDir, "credential-intents.json"), { version: 1, keys: {} });
    const priorPid = Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"]));
    const site = {
      stage, home: realpathSync(homedir()), hostPid: process.ppid, hostProfile: stage,
      runtimeId: "fixture", initialSchema: 6, stateDir, stateDirId: identity(stateDir, true),
      sqliteId: identity(sql), oldWorker: priorPid, oldContext: priorPid,
      claudeLedgerId: null,
      candidate, candidateId: identity(candidate, true), retiredCandidate: join(stage, "retired-candidate"),
      fallback, oldRoot, oldRootId: identity(oldRoot, true), retiredRoot: join(stage, "retired-old"),
    };
    renameSync(oldRoot, site.retiredRoot);
    renameSync(candidate, site.retiredCandidate);
    writeFileSync(join(auditDir, "audit.log"), ["attempt", "ok"].map(outcome =>
      JSON.stringify({ actor: "plugin:local.cingcing", method: "secrets.set", summary: "fixture", outcome })
    ).join("\n"));
    const files = {};
    for (const name of ["state.json", "conversations.sqlite", "credential-intents.json"]) {
      copyFileSync(join(stateDir, name), join(backup, name));
      files[name] = sha(readFileSync(join(backup, name)));
    }
    if (attempted) {
      json(join(stage, "candidate-attempt.json"), { pid: priorPid });
      json(join(stage, "candidate-writer.json"), { stage, sqliteId: site.sqliteId, pid: priorPid, contextPid: priorPid });
    }
    const receipt = { stage, runtimeId: site.runtimeId, files, attempted, schema: 6 };
    json(join(backup, "handoff.json"), receipt);
    const siteModule = fileURLToPath(new URL("../scripts/release/owner-pilot-site.mjs", import.meta.url));
    const entry = fileURLToPath(new URL("../scripts/release/owner-pilot-fallback.mjs", import.meta.url));
    const out = join(fallback, "main.mjs");
    await bundleFallback(entry, siteModule, out, site);
    const mod = await import(pathToFileURL(out));
    let opens = 0;
    const host = { openOrdinary(options) {
      opens++;
      assert.equal(identity(sql), site.sqliteId);
      assert.equal(options?.claudeRouting, false, "no ledger and no selection compose nothing");
      const retained = new DatabaseSync(sql, { readOnly: true });
      try {
        assert.equal(retained.prepare("PRAGMA user_version").get().user_version, 6);
        assert.equal(retained.prepare("SELECT id FROM receipt").get().id, "retained");
      } finally { retained.close(); }
    } };
    json(join(stateDir, "credential-intents.json"), { version: 1, keys: { fixture: { phase: "pending" } } });
    await assert.rejects(mod.default(host), /Handoff backup/);
    assert.equal(opens, 0);
    copyFileSync(join(backup, "credential-intents.json"), join(stateDir, "credential-intents.json"));
    await mod.default(host);
    assert.equal(opens, 1);
    await mod.deactivate();
  });
}

// A real route-shaped ledger the candidate writer could have published: the
// conversation structure plus the claimed-source tables the rollback guards.
function createRouteLedger(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE agents (project TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(project,id));
    CREATE TABLE channels (project TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL,
      main_agent TEXT NOT NULL, PRIMARY KEY(project,id));
    CREATE TABLE conversations (id TEXT PRIMARY KEY, project TEXT NOT NULL,
      channel TEXT NOT NULL, agent TEXT NOT NULL);
    CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
      project TEXT NOT NULL, channel TEXT NOT NULL, source_key TEXT NOT NULL,
      conversation TEXT NOT NULL, agent TEXT NOT NULL, actor TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, message TEXT UNIQUE NOT NULL, status TEXT NOT NULL);
    CREATE TABLE claude_dm_sources (project TEXT NOT NULL, channel TEXT NOT NULL,
      message_id TEXT NOT NULL, event_id TEXT NOT NULL, actor_id TEXT NOT NULL,
      claimed_at INTEGER NOT NULL, PRIMARY KEY(project,message_id));
    CREATE TABLE claude_fenced_sources (project TEXT NOT NULL, channel TEXT NOT NULL,
      message_id TEXT NOT NULL, event_id TEXT NOT NULL, reason TEXT NOT NULL,
      fenced_at INTEGER NOT NULL, PRIMARY KEY(project,message_id));
    CREATE TABLE claude_withdrawn_turns (project TEXT NOT NULL, turn_id TEXT NOT NULL,
      kind TEXT NOT NULL, source_key TEXT, settled_at INTEGER NOT NULL,
      PRIMARY KEY(project,turn_id));
  `);
  db.close();
}

// The fallback's Claude ledger and scope evidence, per the rollback ruling:
// a ledger nobody staged, a replaced old ledger, a receipt that disagrees
// with Core or the actual file, a ledger Core still records that is gone
// (a residual selection naming an independent project must not compose its
// old sources against a fresh file), a ledger unreadable as a database or
// without this route's structure, and a selection the record cannot
// attribute each refuse activation — while a candidate-created ledger with
// the unoverwritable seal receipt, Core's own fixed fileId and retired
// writer activates, never re-composes this round's target, and keeps the
// other authorized routes.
for (const scenario of [
  "never-created",
  "candidate-created-qualified",
  "late-unqualified-file",
  "old-ledger-replaced",
  "receipt-contradicts-core",
  "scope-attribution",
  "gone-while-core-records",
  "integrity-unreadable",
  "structure-unexpected",
]) {
  test(`fallback Claude ledger evidence: ${scenario}`, async (t) => {
    const stage = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-v6-ledger-")));
    t.after(() => rmSync(stage, { recursive: true, force: true }));
    const stateDir = join(stage, "data"), backup = join(stage, "postpilot-backup");
    const candidate = join(stage, "candidate"), fallback = join(stage, "rollback");
    const oldRoot = join(stage, "predecessor"), auditDir = join(stage, "plugins-data");
    for (const dir of [stateDir, backup, candidate, fallback, oldRoot, auditDir]) mkdirSync(dir);
    const json = (path, value) => writeFileSync(path, JSON.stringify(value));
    const sql = join(stateDir, "conversations.sqlite");
    const db = new DatabaseSync(sql);
    db.exec("PRAGMA user_version=6; CREATE TABLE receipt(id TEXT PRIMARY KEY); INSERT INTO receipt VALUES ('retained')");
    db.close();
    const ledgerPath = join(stateDir, "managed-claude.sqlite");
    const priorPid = Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"]));
    const oldLedgerId = scenario === "old-ledger-replaced" ? (() => {
      writeFileSync(ledgerPath, "old");
      const id = identity(ledgerPath);
      return id;
    })() : null;
    if (oldLedgerId && scenario === "old-ledger-replaced") {
      rmSync(ledgerPath);
      writeFileSync(ledgerPath, "replaced");
    }
    const state = {};
    // The qualified shapes: a real route-shaped ledger Core fixed to the
    // very file at the path, or a file that only fails the later physical
    // verification (unreadable, wrong structure).
    const qualifiedFile = [
      "candidate-created-qualified",
      "scope-attribution",
      "receipt-contradicts-core",
      "integrity-unreadable",
      "structure-unexpected",
    ].includes(scenario);
    let qualifiedFileId = null;
    if (scenario === "candidate-created-qualified" || scenario === "scope-attribution") {
      createRouteLedger(ledgerPath);
      qualifiedFileId = sha(identity(ledgerPath));
      state.claudeLedger = { fileId: qualifiedFileId };
    }
    if (scenario === "receipt-contradicts-core") {
      writeFileSync(ledgerPath, "candidate-era ledger");
      state.claudeLedger = { fileId: "0".repeat(64) };
    }
    if (scenario === "integrity-unreadable") {
      writeFileSync(ledgerPath, "not a database at all");
      qualifiedFileId = sha(identity(ledgerPath));
      state.claudeLedger = { fileId: qualifiedFileId };
    }
    if (scenario === "structure-unexpected") {
      const other = new DatabaseSync(ledgerPath);
      other.exec("CREATE TABLE unrelated (x)");
      other.close();
      qualifiedFileId = sha(identity(ledgerPath));
      state.claudeLedger = { fileId: qualifiedFileId };
    }
    if (scenario === "gone-while-core-records") {
      // The q counterexample: no file at the path, but Core's record says a
      // ledger was fixed there — its claimed-source denials are gone with it.
      state.claudeLedger = { fileId: "1".repeat(64) };
    }
    if (scenario === "late-unqualified-file") {
      writeFileSync(ledgerPath, "late unqualified file");
    }
    json(join(stateDir, "state.json"), state);
    json(join(stateDir, "credential-intents.json"), { version: 1, keys: {} });
    const site = {
      stage, home: realpathSync(homedir()), hostPid: process.ppid, hostProfile: stage,
      runtimeId: "fixture", initialSchema: 6, stateDir, stateDirId: identity(stateDir, true),
      sqliteId: identity(sql), oldWorker: priorPid, oldContext: priorPid,
      claudeLedgerId: scenario === "old-ledger-replaced" ? oldLedgerId : null,
      projectId: "p-target", activeProjects: ["p-target", "p-other"],
      ...((scenario === "scope-attribution" || scenario === "gone-while-core-records")
        ? { claudeRoutingSelection: ["p-target", "p-other"] }
        : {}),
      candidate, candidateId: identity(candidate, true), retiredCandidate: join(stage, "retired-candidate"),
      fallback, oldRoot, oldRootId: identity(oldRoot, true), retiredRoot: join(stage, "retired-old"),
    };
    renameSync(oldRoot, site.retiredRoot);
    renameSync(candidate, site.retiredCandidate);
    writeFileSync(join(auditDir, "audit.log"), ["attempt", "ok"].map(outcome =>
      JSON.stringify({ actor: "plugin:local.cingcing", method: "secrets.set", summary: "fixture", outcome })
    ).join("\n"));
    const files = {};
    for (const name of ["state.json", "conversations.sqlite", "credential-intents.json"]) {
      copyFileSync(join(stateDir, name), join(backup, name));
      files[name] = sha(readFileSync(join(backup, name)));
    }
    json(join(stage, "candidate-attempt.json"), { pid: priorPid });
    json(join(stage, "candidate-writer.json"), { stage, sqliteId: site.sqliteId, pid: priorPid, contextPid: priorPid });
    json(join(backup, "handoff.json"), { stage, runtimeId: site.runtimeId, files, attempted: true, schema: 6 });
    if (qualifiedFile)
      json(join(stage, "claude-ledger-evidence.json"), {
        stage, stateDirId: site.stateDirId, sqliteId: site.sqliteId, runtimeId: site.runtimeId,
        ledgerFileId: qualifiedFileId ?? sha(identity(ledgerPath)),
        writer: { pid: priorPid, contextPid: priorPid },
      });
    if (scenario === "scope-attribution" || scenario === "gone-while-core-records")
      json(join(stateDir, "claude-routing.json"), {
        projects: [
          { projectId: "p-target", ownerId: "o", appId: "a" },
          { projectId: "p-other", ownerId: "o", appId: "a" },
        ],
        profile: { id: "fixture" },
      });
    const siteModule = fileURLToPath(new URL("../scripts/release/owner-pilot-site.mjs", import.meta.url));
    const entry = fileURLToPath(new URL("../scripts/release/owner-pilot-fallback.mjs", import.meta.url));
    const out = join(fallback, "main.mjs");
    await bundleFallback(entry, siteModule, out, site);
    const mod = await import(pathToFileURL(out));
    const seen = [];
    const host = { openOrdinary(options) { seen.push(options?.claudeRouting); } };
    if (scenario === "never-created" || scenario === "candidate-created-qualified") {
      await mod.default(host);
      if (scenario === "never-created") assert.deepEqual(seen, [false]);
      else assert.deepEqual(seen, [false], "a ledger without a selection composes nothing");
      await mod.deactivate();
      return;
    }
    if (scenario === "scope-attribution") {
      await mod.default(host);
      assert.deepEqual(
        seen.map((routing) => routing?.projects?.map((p) => p.projectId)),
        [["p-other"]],
        "this round's target is dropped, the other authorized route survives",
      );
      await mod.deactivate();
      return;
    }
    const refused = {
      "late-unqualified-file": /lacks qualified evidence/,
      "old-ledger-replaced": /Fallback Claude ledger identity changed/,
      "receipt-contradicts-core": /disagrees with Core/,
      "gone-while-core-records": /gone while Core still records it/,
      "integrity-unreadable": /cannot be read as a database/,
      "structure-unexpected": /structure is not this route's ledger/,
    }[scenario];
    await assert.rejects(mod.default(host), refused);
    assert.deepEqual(seen, [], "a refused fallback composes nothing");
  });
}
