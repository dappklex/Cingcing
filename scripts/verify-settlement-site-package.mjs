// The actual paired release entries (bundleOwnerPair) for a synthetic site
// that carries the retired tail's seven-field settlement pin. Rehearsal
// facts only: synthetic authorization, no release lineage, no production
// seal — so on this host both exact entries must refuse at the host digest
// before any writer opens. The candidate's bundle must hand the site's pin
// to createAtomicPlugin; the fallback never composes the plugin and must
// not inherit it.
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
import { assertBundleNeighbors } from "./release/bundle-neighbors.mjs";
import { startInstalledLoader } from "./fixtures/installed-loader-client.mjs";

assert.ok(process.versions.electron, "Run with the installed Orca Helper and ELECTRON_RUN_AS_NODE=1");
const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const executable =
  "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
const stage = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-settlement-package-")));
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
  const oldPid = Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"], { timeout: 4000 }));
  // The rehearsal pin: synthetic values for every one of the seven fields,
  // shaped exactly as prepare's derivation composes them. No production id.
  const ownerPilotSettlementSite = {
    projectId: "settlement-fixture",
    activationId: "op_settlement_fixture_renewal",
    ledgerFileId: "a".repeat(64),
    ownerId: "fixture-owner",
    chatId: "oc_dm_fixture",
    messageId: "m_settlement_fixture_authorized",
    feishuMessageId: "om_settlement_fixture",
  };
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
    runtimeId: "offline-settlement-pair",
    loaderHash: sha(readFileSync(loader)),
    manifestHash: sha(readFileSync(join(stock, "orca-plugin.json"))),
    cliHash: sha(readFileSync(join(stock, "cli.mjs"))),
    ownerPilotSettlementSite,
  };
  renameSync(oldRoot, retiredRoot);
  await bundleOwnerPair(root, site);
  json(join(stage, "site.json"), site);
  json(join(stage, "artifacts.json"), { candidate: inventory(candidate), rollback: inventory(fallback) });

  // The candidate embeds the pin whole and hands it to createAtomicPlugin;
  // the fallback never composes the plugin and never inherits the pin.
  const entry = readFileSync(join(candidate, "main.mjs"), "utf8");
  assert.match(entry, /Unexpected production owner pilot loader/);
  assert.match(
    entry,
    /ownerPilotSettlementSite:\s*\{\s*projectId:\s*"settlement-fixture",\s*activationId:\s*"op_settlement_fixture_renewal",\s*ledgerFileId:\s*"a{64}",\s*ownerId:\s*"fixture-owner",\s*chatId:\s*"oc_dm_fixture",\s*messageId:\s*"m_settlement_fixture_authorized",\s*feishuMessageId:\s*"om_settlement_fixture"\s*\}/,
  );
  assert.match(entry, /ownerPilotSettlementSite:\s*\w+\.ownerPilotSettlementSite/);
  assert.match(entry, /close-owner-pilot/);
  // (1) Provenance: the only pin in the candidate is the site encapsulation's
  // — the bundled close handler compares against the composition input, never
  // reads a pin out of Core state, so a forged key in state.json alone cannot
  // settle (the real-handler P3 case proves that refusal at runtime).
  const statePinReads = entry.match(/(state|raw)\.ownerPilotSettlementSite/g) ?? [];
  assert.deepEqual(statePinReads, []);
  // (2) The refusal codes are carried whole in the artifact, not degraded to
  // pin-less: the composition still validates the pin's exact seven-field
  // shape (missing field → composition unavailable) and still refuses a pin
  // that names another physical ledger before anything is read.
  assert.match(entry, /pilot_settlement_unpinned/);
  assert.match(
    entry,
    /pilotShape\(settlementSite,\s*\[\s*"projectId",\s*"activationId",\s*"ledgerFileId",\s*"ownerId",\s*"chatId",\s*"messageId",\s*"feishuMessageId",?\s*\]\)/,
  );
  assert.match(entry, /ledgerFileId\d* !== site\d*\.ledgerFileId/);
  const rollback = readFileSync(join(fallback, "main.mjs"), "utf8");
  assert.match(rollback, /Unexpected fallback loader/);
  // The site define is inlined into both bundles (as with every site key), so
  // the pin's values ride in the data literal; what must not exist is a
  // member-access hand-off — the fallback never composes the plugin.
  assert.doesNotMatch(rollback, /\w+\.ownerPilotSettlementSite/);
  assert.equal(entry.includes("om_settlement_fixture"), true);

  // The credential face's acceptance module ships beside both package roots,
  // byte-identical to src, and every URL-literal neighbor each entry names
  // exists beside it; the fallback's legacy `./v5/main.mjs` is the recorded
  // lineage exception (prepare copies the old pair into place for pre-v6
  // sites only).
  for (const folder of [candidate, fallback]) {
    assert.ok(existsSync(join(folder, "claude-managed.mjs")), folder + " claude-managed module");
    assert.equal(
      sha(readFileSync(join(folder, "claude-managed.mjs"))),
      sha(readFileSync(join(root, "src/claude-managed.mjs"))),
      folder + " claude-managed module matches src",
    );
  }
  assertBundleNeighbors(candidate, ["main.mjs"]);
  assertBundleNeighbors(fallback, ["main.mjs"], ["v5/main.mjs"]);

  // Both exact entries load in the installed loader and refuse before any
  // writer opens. On this host the refusal is the pinned host digest: the
  // pin changes nothing about the gate.
  const before = inventory(stateDir);
  const refusal = /Orca host\/build changed since staging/;
  for (const [name, pluginRoot] of [
    ["candidate", candidate],
    ["rollback", fallback],
  ]) {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-settlement-loader-")));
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
  assert.equal(identity(sql), site.sqliteId);
  console.log(
    JSON.stringify({
      candidate: { files: Object.keys(inventory(candidate)).length, main: sha(entry) },
      rollback: { files: Object.keys(inventory(fallback)).length, main: sha(rollback) },
      ownerPilotSettlementSite,
      writerOpened: false,
    }),
  );
} finally {
  rmSync(stage, { recursive: true, force: true });
}
