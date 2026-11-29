// D9: scripts/release/loader-boundary-rehearsal.mjs isolated mode is wired
// to the real-workspace isolation layer (scripts/rehearsal/rehearsal-workspaces.mjs).
// The cutover-day offline backup names the real projects' workspacePaths
// exactly like production state — before this wiring the verbatim lab copy
// would have every loader boot write .cingcing/connection.json into the REAL
// project dirs. Pins:
//   - static: the four-function import, the rewrite→0600 write-back→
//     workspace-creation→prefix-collection block (order pinned), the
//     per-start refusal wrapper, the early 0600 "wx" report write (a dead
//     boot still leaves the isolation record), the final overwrite, and the
//     refusal path rewriting the report before rethrowing;
//   - behavioral (one-time tool copies, stubbed startInstalledLoader — the
//     real installed loader is NEVER started here): a synthetic offline
//     backup is copied, rewritten, materialized, the early report lands, and
//     the refusal direction is proven twice — the stub poisons the state
//     after the wrapper's assert passed (so the guard is load-bearing on the
//     NEXT start, proven by re-running the real assert on the poisoned
//     bytes), and a mutated copy without the rewrite refuses BEFORE the stub
//     ever runs.
// The real loader-boundary-rehearsal must still never be run on this machine
// with a real cutover-day backup: these copies use a synthetic source.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const toolPath = join(root, "scripts/release/loader-boundary-rehearsal.mjs");
const toolText = readFileSync(toolPath, "utf8");
const moduleText = readFileSync(join(root, "scripts/rehearsal/rehearsal-workspaces.mjs"), "utf8");

const syntheticProject = "/Users/fake-owner/fp/alpha";
const productionStateDir = "/Users/shuli/.local/share/cingcing";

test("the driver imports the isolation layer and collects prefixes against the real production state dir", () => {
  assert.match(
    toolText,
    /^import \{\s*assertRehearsalIsolated,\s*collectRehearsalIsolationPrefixes,\s*createRehearsalWorkspaces,\s*rewriteRehearsalWorkspaces,\s*\} from "\.\.\/rehearsal\/rehearsal-workspaces\.mjs";$/m,
  );
  assert.match(toolText, /^const productionStateDir = "\/Users\/shuli\/\.local\/share\/cingcing";$/m);
  // Prefixes come from the PRE-rewrite copy plus the production stateDir.
  assert.match(
    toolText,
    /collectRehearsalIsolationPrefixes\(rawState, \[productionStateDir\]\)/,
  );
});

test("the isolation block runs before anything reads the copy: rewrite → 0600 write-back → materialize → baseline", () => {
  const rewriteAt = toolText.indexOf("const isolatedState = rewriteRehearsalWorkspaces(rawState, { workRoot });");
  const writeBackAt = toolText.indexOf(
    'writeFileSync(join(state, "state.json"), JSON.stringify(isolatedState), { mode: 0o600 });',
  );
  const createAt = toolText.indexOf("createRehearsalWorkspaces(isolatedState, { workRoot })");
  const baselineAt = toolText.indexOf("const baseline = coreFacts(facts(join(state, \"state.json\")));");
  const prefixesAt = toolText.indexOf("collectRehearsalIsolationPrefixes(rawState, [productionStateDir])");
  assert.ok(rewriteAt !== -1 && writeBackAt !== -1 && createAt !== -1 && baselineAt !== -1 && prefixesAt !== -1);
  // Prefixes from the raw copy first, then rewrite, then the 0600 write-back,
  // and only then the baseline — the retained-facts comparison judges the
  // ISOLATED state. Materialization happens with the out.isolation record,
  // still before the first boot (pinned in the report-ordering test below).
  assert.ok(prefixesAt < rewriteAt, "prefixes must be collected from the pre-rewrite copy");
  assert.ok(rewriteAt < writeBackAt, "the rewritten state must be written back before any read");
  assert.ok(writeBackAt < baselineAt, "the baseline must read the isolated state");
  assert.ok(writeBackAt < createAt, "workspaces materialize after the write-back");
  // The work root is private and lives under the lab home.
  assert.match(toolText, /const workRoot = join\(home, "rehearsal-workspaces"\);/);
  assert.match(toolText, /mkdirSync\(workRoot, \{ recursive: true, mode: 0o700 \}\);/);
});

test("the isolation record and the per-start refusal wrapper are wired", () => {
  assert.match(toolText, /productionPathsAbsent: true, \/\/ stays true unless a boot-time refusal flips it/);
  assert.match(toolText, /disclosed:\s*\n\s*"every workspace the copied offline state resolved was rewritten/);
  // The wrapper refuses BEFORE startInstalledLoader — candidate, rollback and
  // the contender second instance all come through start().
  assert.match(
    toolText,
    /const start = \(pluginRoot\) => \{\s*\n\s*\/\/ Real-workspace gate: refuse before ANY loader start[\s\S]*?assertBootIsolated\("loader start " \+ pluginRoot\);\s*\n\s*return startInstalledLoader\(\{ pluginRoot, loader, executable, home, dir: lab \}\);/,
  );
  // A refusal flips the record and rewrites the report before rethrowing.
  assert.match(
    toolText,
    /catch \(error\) \{\s*\n\s*out\.isolation\.productionPathsAbsent = false;\s*\n\s*out\.isolation\.lastRefusal = \{ at, message: String\(error\.message\) \};[\s\S]*?writeFileSync\(report, JSON\.stringify\(out, null, 2\) \+ "\\n", \{ mode: 0o600 \}\);\s*\n\s*throw error;/,
  );
  // The assert re-reads the state.json FROM DISK (the runtime may have
  // written between boots — the pre-start bytes are what the next boot sees).
  assert.match(
    toolText,
    /assertRehearsalIsolated\(JSON\.parse\(readFileSync\(join\(state, "state\.json"\), "utf8"\)\), isolationPrefixes\);/,
  );
});

test("the report is written 0600 early (wx) before the first boot and overwritten at the end", () => {
  const earlyAt = toolText.indexOf('writeFileSync(report, JSON.stringify(out, null, 2) + "\\n", { mode: 0o600, flag: "wx" });');
  const firstRunAt = toolText.indexOf('await run("candidate"');
  assert.ok(earlyAt !== -1 && firstRunAt !== -1);
  assert.ok(earlyAt < firstRunAt, "the early evidence write must precede the first boot");
  assert.match(
    toolText,
    /out\.sourceUnchanged = true;\s*\n\s*out\.time = new Date\(\)\.toISOString\(\);\s*\n\s*\/\/ Overwrites the early evidence write below \(same 0600, now flag "w"\)\.\s*\n\s*writeFileSync\(report, JSON\.stringify\(out, null, 2\) \+ "\\n", \{ mode: 0o600 \}\);/,
  );
  assert.match(toolText, /\/\/ Real-workspace isolation \(the same fixture layer as the CLI sequence/);
});

// ---------- behavioral: one-time tool copies, stubbed loader ----------

const STUB = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const stateDir = process.env.LDR_STUB_STATE;
export async function startInstalledLoader(opts) {
  writeFileSync(join(stateDir, "stub-called.marker"), "start " + opts.pluginRoot + "\\n");
  // Poison: reintroduce a production-shaped workspace AFTER the wrapper's
  // assert passed — the wrapper's NEXT start must refuse on these bytes.
  const p = join(stateDir, "state.json");
  const st = JSON.parse(readFileSync(p, "utf8"));
  st.projects[0].workspacePath = process.env.LDR_STUB_POISON;
  writeFileSync(p, JSON.stringify(st));
  throw new Error("STUB-STOP");
}
`;

function makeSqlite(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE managed_launches (state TEXT, stop_receipt TEXT)");
    db.exec("CREATE TABLE managed_processes (exit_receipt TEXT)");
    db.exec("CREATE TABLE managed_workspace_reservations (id TEXT)");
    db.exec("CREATE TABLE managed_deliveries (id TEXT)");
    db.prepare("INSERT INTO managed_launches (state, stop_receipt) VALUES ('stopped', 'r')").run();
    db.prepare("INSERT INTO managed_processes (exit_receipt) VALUES (NULL)").run();
  } finally {
    db.close();
  }
}

// A synthetic offline backup shaped like the cutover-day source: four state
// files + handoff.json sha map, state naming a (fake) production-shaped
// workspace, a message-only path, and an attachment under the project.
function syntheticSource(dir) {
  mkdirSync(dir, { recursive: true });
  const state = {
    projects: [
      {
        id: "proj-1",
        workspacePath: syntheticProject,
        status: "active",
        connectionStatus: "connected",
      },
    ],
    messages: [
      {
        target: { workspacePath: "/Users/fake-owner/fp/beta" },
        attachment: { path: syntheticProject + "/reports/x.pdf", fileName: "x.pdf", sha256: "aa".repeat(32), size: 1 },
      },
    ],
    deliveries: [],
    decisions: [],
    events: [],
  };
  const files = {
    "state.json": JSON.stringify(state),
    "credential-intents.json": "[]",
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  makeSqlite(join(dir, "conversations.sqlite"));
  makeSqlite(join(dir, "conversations.sqlite.owner.sqlite"));
  const handoff = { files: {} };
  for (const name of ["state.json", "conversations.sqlite", "conversations.sqlite.owner.sqlite", "credential-intents.json"])
    handoff.files[name] = { sha256: createHash("sha256").update(readFileSync(join(dir, name))).digest("hex") };
  writeFileSync(join(dir, "handoff.json"), JSON.stringify(handoff));
  return state;
}

// One-time copy of the tool tree: the REAL isolation module beside a stubbed
// installed-loader-client (the real loader is never started). Deleted after.
function onetimeTree(mutate) {
  const tree = realpathSync(mkdtempSync(join("/private/tmp", "ldr-tree-")));
  mkdirSync(join(tree, "scripts/release"), { recursive: true });
  mkdirSync(join(tree, "scripts/fixtures"), { recursive: true });
  mkdirSync(join(tree, "scripts/rehearsal"), { recursive: true });
  let text = readFileSync(toolPath, "utf8");
  if (mutate) text = mutate(text);
  writeFileSync(join(tree, "scripts/release/loader-boundary-rehearsal.mjs"), text);
  copyFileSync(join(root, "scripts/rehearsal/rehearsal-workspaces.mjs"), join(tree, "scripts/rehearsal/rehearsal-workspaces.mjs"));
  writeFileSync(join(tree, "scripts/fixtures/installed-loader-client.mjs"), STUB);
  return tree;
}

function syntheticLab() {
  const lab = realpathSync(mkdtempSync(join("/private/tmp", "ldr-iso-")));
  mkdirSync(join(lab, "candidate"), { recursive: true });
  writeFileSync(join(lab, "candidate", "orca-plugin.json"), "{}");
  mkdirSync(join(lab, "rollback"), { recursive: true });
  writeFileSync(join(lab, "rollback", "orca-plugin.json"), "{}");
  return lab;
}

function runTool(tree, lab, report, source, env) {
  return spawnSync(
    process.execPath,
    [join(tree, "scripts/release/loader-boundary-rehearsal.mjs"), "isolated", lab, join(lab, "candidate"), join(lab, "rollback"), source, report],
    { encoding: "utf8", env: { ...process.env, ...env }, timeout: 120_000 },
  );
}

test("isolated flow on a synthetic backup: copy → rewrite → materialize → early report → per-start gate", async () => {
  const tree = onetimeTree(null);
  const lab = syntheticLab();
  const source = join(lab, "offline-source");
  const rawState = syntheticSource(source);
  const report = join(lab, "report.json");
  const stateDir = join(lab, "home", ".local/share/cingcing");
  try {
    const run = runTool(tree, lab, report, source, {
      LDR_STUB_STATE: stateDir,
      LDR_STUB_POISON: syntheticProject,
    });
    // The stub ends the first boot with STUB-STOP: everything before it ran.
    assert.ok(run.status !== 0, "the stub must stop the flow");
    assert.match(run.stderr, /STUB-STOP/);
    // The stub ran — the wrapper's assert had to pass first (on the un-mutated
    // copy the pre-rewrite state resolves the fake production path, so a
    // missing/late guard refuses before this marker ever lands).
    assert.ok(existsSync0(join(stateDir, "stub-called.marker")), "the stub must have been reached");
    // The early report (0600) carries the isolation record.
    const st = statSync(report);
    assert.equal(st.mode % 512, 0o600);
    const out = JSON.parse(readFileSync(report, "utf8"));
    assert.equal(out.isolation.productionPathsAbsent, true);
    assert.deepEqual(out.isolation.gitFailed, []);
    // Materialized dirs = the distinct workspace paths the ISOLATED state
    // resolves (project dir + the message-only unclaimed dir; attachment
    // subdirs are not workspace surfaces, so they are not pre-created).
    assert.equal(out.isolation.created, 2);
    assert.ok(out.isolation.gitInited >= 1, "the project workspace is git-inited");
    // The work root materialized under the lab home, 0700.
    const workRoot = join(lab, "home", "rehearsal-workspaces");
    assert.equal(statSync(workRoot).mode % 512, 0o700);
    // The claim shape keeps the original basename: <workRoot>/projects/<NNN>-<safe>/<origName>.
    const projectDir = join(workRoot, "projects", "000-alpha", "alpha");
    assert.ok(existsSync0(join(projectDir, ".git")), "the rewritten project workspace is a git repo");
    // Message-only path landed under unclaimed/ on disk; the attachment
    // file itself is NOT materialized (disclosed distortion).
    assert.ok(existsSync0(join(workRoot, "unclaimed", "beta", "beta")));
    assert.equal(existsSync0(join(projectDir, "attachments", "x.pdf")), false, "attachment files are NOT materialized");
    // The disk state: the stub's poison is the ONLY production-shaped string
    // left (it wrote after the gate); every other surface stayed rewritten.
    const diskState = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
    assert.equal(diskState.projects[0].workspacePath, syntheticProject);
    assert.match(diskState.messages[0].target.workspacePath, /^\/private\/tmp\/ldr-iso-[^"]*\/home\/rehearsal-workspaces\/unclaimed\//);
    assert.match(diskState.messages[0].attachment.path, /\/home\/rehearsal-workspaces\/projects\/000-alpha\/attachments\/x\.pdf$/);
    // The real module refuses the poisoned bytes — the wrapper's NEXT start
    // would flip productionPathsAbsent and refuse before startInstalledLoader.
    const { assertRehearsalIsolated, collectRehearsalIsolationPrefixes } = await import(
      "../scripts/rehearsal/rehearsal-workspaces.mjs"
    );
    const prefixes = collectRehearsalIsolationPrefixes(rawState, [productionStateDir]);
    assert.throws(() => assertRehearsalIsolated(diskState, prefixes), /Rehearsal state still resolves a production path/);
    // And passes the isolated bytes the gate actually saw.
    delete diskState.projects[0].workspacePath;
    assert.doesNotThrow(() => assertRehearsalIsolated(diskState, prefixes));
  } finally {
    rmSync(tree, { recursive: true, force: true });
    rmSync(lab, { recursive: true, force: true });
  }
});

test("red control: without the rewrite the gate refuses BEFORE the stub runs and the report records the refusal", () => {
  const tree = onetimeTree((text) =>
    text.replace(
      "const isolatedState = rewriteRehearsalWorkspaces(rawState, { workRoot });",
      "const isolatedState = rawState;",
    ),
  );
  const lab = syntheticLab();
  const source = join(lab, "offline-source");
  syntheticSource(source);
  const report = join(lab, "report.json");
  const stateDir = join(lab, "home", ".local/share/cingcing");
  try {
    const run = runTool(tree, lab, report, source, {
      LDR_STUB_STATE: stateDir,
      LDR_STUB_POISON: syntheticProject,
    });
    assert.ok(run.status !== 0);
    // The refusal, NOT the stub: the marker is absent, the refusal names the
    // residue, and the report was rewritten by the catch before the rethrow.
    assert.equal(existsSync0(join(stateDir, "stub-called.marker")), false, "the stub must NOT have been reached");
    assert.match(run.stderr, /Rehearsal state still resolves a production path/);
    assert.match(run.stderr, new RegExp(syntheticProject.replace(/[/.]/g, "\\$&")));
    const out = JSON.parse(readFileSync(report, "utf8"));
    assert.equal(out.isolation.productionPathsAbsent, false);
    assert.match(out.isolation.lastRefusal.at, /^loader start/);
    assert.match(out.isolation.lastRefusal.message, /Rehearsal state still resolves a production path/);
  } finally {
    rmSync(tree, { recursive: true, force: true });
    rmSync(lab, { recursive: true, force: true });
  }
});

function existsSync0(p) {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}
