// The reviewed migration loaded through Orca's REAL installed plugin loader.
// The synthetic candidate only proves the frozen proposal can cross the loader
// boundary against the signed 2.1.81 tree; product turns and rollback behaviour
// are proven by claude-routing-entry.test.mjs and claude-paired-rollback.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { startInstalledLoader } from "../scripts/fixtures/installed-loader-client.mjs";
import {
  assertFrozenExecutableMigration,
  claudeExecutableMigration,
  pinnedCliStore,
  readClaudeExecutableMigration,
} from "../scripts/release/claude-executable-migration.mjs";
import { identity, sha } from "../scripts/release/owner-pilot-site.mjs";

const evidenceRoot =
  process.env.CINGCING_CLI_EVIDENCE ??
  "/private/tmp/cingcing-1caa85f-release.v2uYfc";
const loader =
  "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js";
const executable =
  "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";

test(
  "the exact frozen migration crosses the installed loader and an old-generation loader plugin needs no 2.1.81 import",
  { timeout: 120000, skip: !existsSync(evidenceRoot) || !existsSync(loader) || !existsSync(executable) },
  async (t) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-cem-loader-")));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const home = join(base, "home");
    const stateDir = join(home, ".local", "share", "cingcing");
    const workspace = join(base, "workspace");
    for (const dir of [home, stateDir, workspace]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entry = join(
      evidenceRoot,
      "version-store/2.1.81/node_modules/@anthropic-ai/claude-code/cli.js",
    );
    const store = pinnedCliStore(entry);
    const anchor = {
      projectId: "p",
      ownerId: "owner",
      appId: "app",
      chatId: "oc_dm",
    };
    const state = {
      ownerPilotLedger: anchor,
      projects: [{
        id: anchor.projectId,
        ownerId: anchor.ownerId,
        appId: anchor.appId,
        workspacePath: workspace,
        status: "active",
      }],
    };
    const predecessorStage = join(base, "predecessor");
    const successorStage = join(base, "successor");
    mkdirSync(predecessorStage);
    mkdirSync(successorStage);
    const ledger = join(stateDir, "managed-claude.sqlite");
    writeFileSync(ledger, "loader evidence");
    const predecessorSite = {
      stage: predecessorStage,
      claudeLedgerId: identity(ledger),
      managedClaudeRouting: {
        projects: [{ ...anchor, handoff: { version: 1 } }],
        profile: {
          id: "claude-live-glm-5.4",
          provider: "claude",
          mode: "live",
          executable: "/opt/homebrew/bin/claude",
          model: "glm-5.4",
          contractVersion: "claude-dm-v1",
          contract:
            "You answer the project owner's current Feishu message using only this conversation.",
          endpoint: "https://open.bigmodel.cn/api/anthropic",
        },
      },
    };
    writeFileSync(
      join(predecessorStage, "site.json"),
      JSON.stringify(predecessorSite),
    );
    const proof = {
      version: 1,
      kind: "claude-executable-migration",
      predecessorStage,
      successorStage,
      predecessorSiteSha256: sha(readFileSync(join(predecessorStage, "site.json"))),
      executable: entry,
      entrySha256: store.entrySha256,
      cliTreeSha256: store.treeSha256,
      cliVersion: "2.1.81",
      packageIntegrity: store.packageIntegrity,
    };
    const json = JSON.stringify(proof, null, 2) + "\n";
    const reviewFile = { json, sha256: sha(json) };
    const review = readClaudeExecutableMigration(reviewFile, {
      predecessorStage,
      successorStage,
    });
    const { proposal, migration } = claudeExecutableMigration({
      review,
      reviewFile,
      predecessorSite,
      predecessorSiteSha256: proof.predecessorSiteSha256,
      stage: successorStage,
      state,
      claudeLedgerId: identity(ledger),
    });
    const spec = {
      stage: successorStage,
      stateDir,
      claudeLedgerId: identity(ledger),
      managedClaudeRouting: proposal,
      managedClaudeMigration: migration,
    };
    writeFileSync(join(home, "migration-spec.json"), JSON.stringify(spec));
    writeFileSync(join(home, "migration-state.json"), JSON.stringify(state));

    const candidate = join(base, "candidate");
    mkdirSync(candidate);
    await build({
      absWorkingDir: process.cwd(),
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      outfile: join(candidate, "main.mjs"),
      stdin: {
        resolveDir: process.cwd(),
        contents: `
          import { readFileSync, writeFileSync } from "node:fs";
          import { join } from "node:path";
          import { assertFrozenExecutableMigration } from ${JSON.stringify(join(process.cwd(), "scripts/release/claude-executable-migration.mjs"))};
          const home = process.env.HOME;
          export default async function activate() {
            const spec = JSON.parse(readFileSync(join(home, "migration-spec.json"), "utf8"));
            const state = JSON.parse(readFileSync(join(home, "migration-state.json"), "utf8"));
            const checked = assertFrozenExecutableMigration(spec, { state });
            writeFileSync(join(home, "candidate-loaded.json"), JSON.stringify({ checked, pid: process.pid }));
            return { async close() {} };
          }
        `,
      },
    });
    const candidateHandle = await startInstalledLoader({
      pluginRoot: candidate,
      loader,
      executable,
      home,
      dir: base,
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
    });
    try {
      await candidateHandle.stop();
    } finally {}
    const loaded = JSON.parse(readFileSync(join(home, "candidate-loaded.json"), "utf8"));
    assert.equal(loaded.checked.executable, entry);
    assert.equal(loaded.checked.entrySha256, store.entrySha256);

    // Old-generation fallback proof at the loader boundary: once the successor
    // is absent, a loader plugin that imports neither the new migration module
    // nor the 2.1.81 tree still starts. The capability range of the real
    // product fallback is covered by the paired rollback suites.
    const rollback = join(base, "rollback");
    mkdirSync(rollback);
    writeFileSync(
      join(rollback, "main.mjs"),
      `import { writeFileSync } from "node:fs";
export default async function activate() {
  writeFileSync(process.env.HOME + "/rollback-loaded.json", JSON.stringify({ loaded: true }));
  return { async close() {} };
}
`,
    );
    const rollbackHandle = await startInstalledLoader({
      pluginRoot: rollback,
      loader,
      executable,
      home,
      dir: base,
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
    });
    await rollbackHandle.stop();
    assert.deepEqual(
      JSON.parse(readFileSync(join(home, "rollback-loaded.json"), "utf8")),
      { loaded: true },
    );
  },
);
