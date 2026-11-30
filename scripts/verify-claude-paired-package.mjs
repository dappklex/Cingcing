// The actual paired release entries (bundleOwnerPair) for a synthetic site that
// carries one Claude private-chat proposal, loaded by Orca's installed worker
// loader. The site carries no release lineage and no production seal, so on
// this host both exact entries are expected to refuse at the host digest
// before any writer opens; the bundles themselves must carry the Claude
// wiring the candidate needs and the fallback must not inherit the proposal.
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
const stage = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-claude-paired-package-")));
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
  const proposal = {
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
    runtimeId: "offline-claude-pair",
    loaderHash: sha(readFileSync(loader)),
    manifestHash: sha(readFileSync(join(stock, "orca-plugin.json"))),
    cliHash: sha(readFileSync(join(stock, "cli.mjs"))),
    managedClaudeRouting: proposal,
  };
  renameSync(oldRoot, retiredRoot);
  await bundleOwnerPair(root, site);
  json(join(stage, "site.json"), site);
  json(join(stage, "artifacts.json"), { candidate: inventory(candidate), rollback: inventory(fallback) });

  // The candidate embeds the proposal and hands it to createAtomicPlugin; the
  // route stays a runtime import beside the entry and is never inlined.
  const entry = readFileSync(join(candidate, "main.mjs"), "utf8");
  assert.match(entry, /Unexpected production owner pilot loader/);
  assert.match(entry, /managedClaudeRouting:\s*\{\s*projects:\s*\[\s*\{\s*projectId:\s*"claude-fixture"/);
  assert.match(entry, /managedClaudeRouting:\s*\w+\.managedClaudeRouting/);
  assert.match(entry, /\.\/managed-claude-routing\.mjs/);
  // Narrowed suspension: only verifiable targets, refused as a whole otherwise
  // (the diagnostics are escaped non-ASCII in the bundle; anchor on code).
  assert.match(entry, /suspendedClaudeRouting/);
  assert.match(entry, /claudeNamedProjects/);
  assert.match(entry, /managed_claude_unavailable/);
  assert.doesNotMatch(entry, /Claude private-chat bindings required/);
  for (const folder of [candidate, fallback]) {
    const sidecar = readFileSync(join(folder, "managed-claude-routing.mjs"), "utf8");
    assert.match(sidecar, /Claude private-chat bindings required/);
    assert.match(sidecar, /isClaudeIdentity/);
    assert.ok(existsSync(join(folder, "context-worker.mjs")), folder + " context worker");
    // The credential face's acceptance module ships beside the bundle,
    // byte-identical to src, and every URL-literal neighbor the entry names
    // exists beside it.
    assert.ok(existsSync(join(folder, "claude-managed.mjs")), folder + " claude-managed module");
    assert.equal(
      sha(readFileSync(join(folder, "claude-managed.mjs"))),
      sha(readFileSync(join(root, "src/claude-managed.mjs"))),
      folder + " claude-managed module matches src",
    );
  }
  // Every URL-literal neighbor each entry names exists beside it; the
  // fallback's legacy `./v5/main.mjs` is the recorded lineage exception
  // (prepare copies the old pair into place for pre-v6 sites only).
  assertBundleNeighbors(candidate, ["main.mjs"]);
  assertBundleNeighbors(fallback, ["main.mjs"], ["v5/main.mjs"]);
  assert.equal(
    sha(readFileSync(join(candidate, "managed-claude-routing.mjs"))),
    sha(readFileSync(join(fallback, "managed-claude-routing.mjs"))),
  );
  // The fallback is the ordinary entry: it reads the state-directory selection
  // file and the residual ledger, and never inherits the site's proposal.
  const rollback = readFileSync(join(fallback, "main.mjs"), "utf8");
  assert.match(rollback, /Unexpected fallback loader/);
  assert.doesNotMatch(rollback, /Unexpected production owner pilot loader/);
  assert.match(rollback, /claude-routing\.json/);
  assert.match(rollback, /managed-claude\.sqlite/);
  assert.doesNotMatch(rollback, /managedClaudeRouting:\s*\w+\.managedClaudeRouting/);

  // Both exact entries load in the installed loader and refuse before any
  // writer opens. On this host the refusal is the pinned host digest.
  const before = inventory(stateDir);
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
  assert.equal(identity(sql), site.sqliteId);
  assert.equal(existsSync(join(stateDir, "managed-claude.sqlite")), false);
  console.log(
    JSON.stringify({
      candidate: { files: Object.keys(inventory(candidate)).length, main: sha(entry) },
      rollback: { files: Object.keys(inventory(fallback)).length, main: sha(rollback) },
      proposal,
      writerOpened: false,
    }),
  );
} finally {
  rmSync(stage, { recursive: true, force: true });
}
