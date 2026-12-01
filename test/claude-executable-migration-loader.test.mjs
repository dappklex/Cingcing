// The installed loader invokes the publisher's actual candidate entry. The
// disposable host replaces host attestation and injects a loopback composition
// harness. Both executable gates and Claude's spawn adapter run unchanged.
import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { startInstalledLoader } from "../scripts/fixtures/installed-loader-client.mjs";
import { localModel } from "../scripts/claude-validation/model.mjs";
import {
  claudeExecutableMigration, pinnedCliStore, readClaudeExecutableMigration,
} from "../scripts/release/claude-executable-migration.mjs";
import { identity, sha } from "../scripts/release/owner-pilot-site.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const evidence = process.env.CINGCING_CLI_EVIDENCE ?? "/private/tmp/cingcing-1caa85f-release.v2uYfc";
const entry = join(evidence, "version-store/2.1.81/node_modules/@anthropic-ai/claude-code/cli.js");
const loader = "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js";
const executable = "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";

function offlineHost() {
  const mock = new Map([
    ["scripts/release/owner-pilot-site.mjs", [
      'export * from ' + JSON.stringify(join(root, "scripts/release/owner-pilot-site.mjs")) + ';',
      "export const loader = process.argv[1];",
      ...["assertHost", "assertRetired", "assertPredecessorsExited", "auditBalances"].map((name) =>
        "export function " + name + "() {}"),
    ].join("\n")],
    ["src/plugin-owner-domain.mjs",
      "export function createOwnerDomainResolver() { return { resolveOwnerDomain() {}, qualifyOwnerDomain() {} }; }"],
    ["src/credential-bootstrap.mjs", "export function createCredentialBootstrapIssuer() {}"],
    ["src/codex-restricted-app-server-profile.mjs", [
      'import { statSync } from "node:fs";',
      "export const CODEX_RESTRICTED_170_LAUNCH = {",
      "executableIdentity: { realpath: process.execPath }, executableBytes: statSync(process.execPath).size };",
    ].join("\n")],
    ["src/main.mjs", [
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { claudeLiveGateway, openClaudeSession } from ' + JSON.stringify(join(root, "src/claude-managed.mjs")) + ';',
      "export function verifyWorkerOutboxState() {}",
      "export function createAtomicPlugin(_host, config) {",
      '  const facts = { credentialReads: 0, children: 0, turns: [], refusal: null };',
      "  const profile = config.managedClaudeRouting.profile;",
      "  const ready = (async () => {",
      "    let session;",
      "    try {",
      '      const wrongPath = process.env.CINGCING_LOADER_TEST_WRONG_PATH;',
      '      const loopback = process.env.CINGCING_LOADER_TEST_LOOPBACK;',
      "      session = await openClaudeSession({",
      "        cwd: process.env.HOME, executable: wrongPath || profile.executable,",
      "        assertExecutable: config.assertManagedClaudeExecutable,",
      "        model: profile.model, contract: profile.contract,",
      "        endpoint: wrongPath ? claudeLiveGateway.endpoint : loopback,",
      '        contextMcp: { endpoint: loopback + "/mcp", token: "fake-context-token" },',
      "        ...(wrongPath && { credential: {",
      '          projectId: "p", profileId: profile.id,',
      '          get() { facts.credentialReads++; return "fake-local-token"; },',
      "        } }),",
      "        processRegistry: { track() { facts.children++; }, assertStopped() {} },",
      "      });",
      '      for (const text of ["Remember synthetic-81.", "What was the token?"]) {',
      '        const result = await session.submit([{ type: "text", text }]);',
      "        facts.turns.push({ status: result.status, ...session.readTurn() });",
      "      }",
      "    } catch (error) {",
      "      facts.refusal = { code: error.code, outcome: error.outcome, neverStarted: error.neverStarted };",
      "    } finally {",
      "      await session?.close();",
      '      writeFileSync(join(process.env.HOME, "candidate-observation.json"), JSON.stringify(facts));',
      "    }",
      "  })();",
      "  return { ready, async close() {} };",
      "}",
    ].join("\n")],
  ]);
  return {
    name: "isolated-release-host",
    setup(b) {
      b.onResolve({ filter: /\.mjs$/ }, ({ path, importer, resolveDir }) => {
        if (!importer || !resolveDir) return;
        const key = [...mock.keys()].find((name) => resolve(root, name) === resolve(resolveDir, path));
        if (key && importer !== key) return { path: key, namespace: "fixture" };
      });
      b.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({
        contents: mock.get(path), resolveDir: root,
      }));
    },
  };
}

async function candidate(base, name) {
  const home = join(base, name), stage = join(home, "release");
  const stateDir = join(home, ".local/share/cingcing"), backup = join(stage, "stopped-backup");
  const candidate = join(stage, "candidate");
  for (const dir of [stateDir, backup, candidate]) mkdirSync(dir, { recursive: true });
  const anchor = { projectId: "p", ownerId: "owner", appId: "app", chatId: "oc_dm" };
  const state = {
    ownerPilotLedger: anchor,
    projects: [{ id: "p", ownerId: "owner", appId: "app", workspacePath: home, status: "active" }],
  };
  const stateBytes = JSON.stringify(state), ledger = join(stateDir, "managed-claude.sqlite");
  const db = join(stateDir, "conversations.sqlite");
  writeFileSync(ledger, "local synthetic ledger");
  writeFileSync(db, "local synthetic Core ledger");
  writeFileSync(join(stateDir, "state.json"), stateBytes);
  const predecessorStage = join(home, "predecessor");
  mkdirSync(predecessorStage);
  const predecessorSite = {
    stage: predecessorStage, claudeLedgerId: identity(ledger),
    managedClaudeRouting: {
      projects: [{ ...anchor, handoff: { version: 1 } }],
      profile: {
        id: "claude-live-glm-5.4", provider: "claude", mode: "live",
        executable: "/opt/homebrew/bin/claude", model: "glm-5.4",
        contractVersion: "claude-dm-v1", contract: "Only synthetic test input.",
        endpoint: "https://open.bigmodel.cn/api/anthropic",
      },
    },
  };
  const predecessorBytes = JSON.stringify(predecessorSite);
  writeFileSync(join(predecessorStage, "site.json"), predecessorBytes);
  const store = pinnedCliStore(entry);
  const predecessorSiteSha256 = sha(predecessorBytes);
  const json = JSON.stringify({
    version: 1, kind: "claude-executable-migration", predecessorStage, successorStage: stage,
    predecessorSiteSha256, executable: entry, entrySha256: store.entrySha256,
    cliTreeSha256: store.treeSha256, cliVersion: "2.1.81", packageIntegrity: store.packageIntegrity,
  });
  const reviewFile = { json, sha256: sha(json) };
  const { proposal, migration } = claudeExecutableMigration({
    review: readClaudeExecutableMigration(reviewFile, { predecessorStage, successorStage: stage }),
    reviewFile, predecessorSite, predecessorSiteSha256, stage, state, claudeLedgerId: identity(ledger),
  });
  const manifest = "{}";
  const site = {
    stage, candidate, backup, home, hostPid: process.pid, runtimeId: "offline-migration",
    stateDir, sqliteId: identity(db), manifestHash: sha(manifest), oldWorker: 0, oldContext: 0,
    claudeLedgerId: identity(ledger), managedClaudeRouting: proposal, managedClaudeMigration: migration,
  };
  const siteBytes = JSON.stringify(site);
  const pin = { siteSha256: sha(siteBytes), reviewSha256: reviewFile.sha256 };
  writeFileSync(join(stage, "site.json"), siteBytes);
  writeFileSync(join(stage, "prepared.json"), JSON.stringify({ managedClaudeMigration: pin }));
  writeFileSync(join(stage, "artifacts.json"), JSON.stringify({ managedClaudeMigration: pin }));
  writeFileSync(join(candidate, "orca-plugin.json"), manifest);
  const files = {};
  for (const key of ["state.json", "conversations.sqlite"]) {
    copyFileSync(join(stateDir, key), join(backup, key));
    files[key] = sha(readFileSync(join(backup, key)));
  }
  writeFileSync(join(backup, "handoff.json"), JSON.stringify({
    stage, runtimeId: site.runtimeId, oldWorker: 0, oldContext: 0, files,
    stableAdministratorInputs: true, independentConfigServer: "absent",
    managedClaudeMigration: pin,
  }));
  await build({
    absWorkingDir: root, entryPoints: ["scripts/release/owner-pilot-entry.mjs"],
    bundle: true, platform: "node", target: "node22", format: "esm",
    banner: {
      js: "import { createRequire as _require } from 'node:module';import {fileURLToPath as _path} from 'node:url';import {dirname as _dir} from 'node:path';const require=_require(import.meta.url),__filename=_path(import.meta.url),__dirname=_dir(__filename);",
    },
    define: { __CINGCING_OWNER_SITE__: siteBytes },
    outfile: join(candidate, "main.mjs"), plugins: [offlineHost()],
  });
  return { home, stage, candidate, site, siteBytes };
}

test("the formal candidate entry under the installed loader binds the review and the actual Claude spawn", {
  timeout: 120000,
  skip: ![entry, loader, executable, "/usr/bin/sandbox-exec"].every(existsSync),
}, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-cem-loader-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const model = await localModel((body) => {
    const text = JSON.stringify(body.messages);
    assert.match(text, /Remember synthetic-81/);
    return { type: "text", text: /What was the token/.test(text) ? "synthetic-81" : "stored" };
  });
  t.after(() => model.close());
  const start = (fixture, extraEnv = {}) => startInstalledLoader({
    pluginRoot: fixture.candidate, loader, executable, home: fixture.home, dir: fixture.home,
    env: {
      PATH: dirname(process.execPath) + ":/usr/bin:/bin",
      CINGCING_LOADER_TEST_LOOPBACK: model.endpoint,
      ...extraEnv,
    },
    wrap: ["/usr/bin/sandbox-exec", "-p",
      '(version 1) (allow default) (deny network*) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:*")) (allow network-bind (local ip "localhost:*"))',
      executable],
  });
  const observed = (f) => JSON.parse(readFileSync(join(f.home, "candidate-observation.json"), "utf8"));
  const valid = await candidate(base, "valid");
  const good = await start(valid);
  await good.stop();
  const successful = observed(valid);
  assert.equal(successful.refusal, null);
  assert.equal(successful.children, 1);
  assert.deepEqual(successful.turns.map((r) => r.status), ["completed", "completed"]);
  assert.deepEqual(successful.turns.map((r) => r.text), ["stored", "synthetic-81"]);
  assert.equal(new Set(successful.turns.map((r) => r.threadId)).size, 1);
  assert.equal(model.requests.length, 2);

  const changed = await candidate(base, "changed");
  const disk = JSON.parse(changed.siteBytes);
  disk.managedClaudeRouting.profile.executable = "/opt/homebrew/bin/claude";
  disk.managedClaudeMigration.to.executable = "/opt/homebrew/bin/claude";
  writeFileSync(join(changed.stage, "site.json"), JSON.stringify(disk));
  await assert.rejects(start(changed), /differs from the prepared site or review/);
  assert.equal(existsSync(join(changed.stage, "candidate-attempt.json")), false);
  assert.equal(existsSync(join(changed.home, "candidate-observation.json")), false);
  assert.equal(model.requests.length, 2);

  const wrong = await candidate(base, "wrong-launch");
  const wrongEntry = join(wrong.home, "unapproved-cli");
  writeFileSync(wrongEntry, '#!/bin/sh\n: > unapproved-version-ran\nprintf "%s\\n" "2.1.81 (Claude Code)"\n');
  chmodSync(wrongEntry, 0o500);
  const wrongHandle = await start(wrong, { CINGCING_LOADER_TEST_WRONG_PATH: wrongEntry });
  await wrongHandle.stop();
  assert.equal(existsSync(join(wrong.home, "unapproved-version-ran")), false);
  assert.deepEqual(observed(wrong), {
    credentialReads: 0, children: 0, turns: [],
    refusal: { code: "capability_unavailable", outcome: "not_submitted", neverStarted: true },
  });
  assert.equal(model.requests.length, 2);
});
