import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { build } from "esbuild";
import { identity, sha } from "../scripts/release/owner-pilot-site.mjs";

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
              : "export default async function(host){await host.openOrdinary()} export async function deactivate(){}",
            resolveDir: stage,
          }));
        },
      }],
    });
    const mod = await import(pathToFileURL(out));
    let opens = 0;
    const host = { openOrdinary() {
      opens++;
      assert.equal(identity(sql), site.sqliteId);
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
