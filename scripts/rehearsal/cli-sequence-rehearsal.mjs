// CLI-level sequence rehearsal on a synthetic site: the REAL
// scripts/stage-owner-pilot.mjs executable is driven with real argument
// shapes, in order, against a throwaway clone of this tree whose only changes
// are disclosed mechanical overlay commits — always the first (the `cli`
// constant in the clone's scripts/release/owner-pilot-site.mjs is redirected
// to scripts/rehearsal/orca-shim.mjs, the synthetic host-observation shim),
// and with --red-control-seal a second that injects the reversed 49163c2
// seal retained-arg fix into the clone's stage tool (guards refuse any
// --clone that is this repository or one of its worktrees; the installed
// `orca` CLI and the real host are never touched).
//
// Sequence (true order — seal's assertRetired requires the archive rename to
// have happened, so unload → 归档改名 → seal, not seal → 归档改名):
//   P1  boot r13 ordinary → [probe] prepare-after-r13-diagnostics refuses
//       structurally (the r13 reservation is pinned to the PRODUCTION
//       physical ledger; on a synthetic site identity(db) can never match —
//       stage :648-654, before any mkdirSync: zero-write) → the P1 stage is
//       assembled mechanically, replicating prepare's post-gate writes
//       (:759-812) with the pin derived by the REAL
//       ownerPilotSettlementSite module → verify (real, green) → unload →
//       archive rename → seal (real; GREEN on this tree after 49163c2's
//       ordinaryR13 fix; under the red control it refuses with "Existing
//       reservation requires reconciliation" — the 4525e8a defect re-injected
//       reversed on HEAD as the second overlay commit, 4525e8a being only the
//       defect's provenance, not the tree under test)
//       → load (real approval_required → approve receipt shapes) → boot P1
//       candidate → record-candidate (real) → [probe] r13 action on the
//       archived-r13 site refuses (live writer, archive binding) → the
//       settled output is landed into state.json mechanically through the
//       REAL reconcile module
//   P2  prepare-after-settlement (REAL end-to-end: the live writer IS the
//       settled P1 candidate) → verify → unload → archive rename → seal →
//       load → boot P2 candidate → record-candidate → switch-claude-handover
//       → reaches the trusted-writer boundary: the shim refuses the product
//       transaction (intent written, no switched receipt, Core untouched).
//
// Boundaries: synthetic site under a private mktemp HOME; the production
// read surface is the three hash-pinned r13 archive files PLUS byte copies
// of four state files (state.json, conversations.sqlite,
// conversations.sqlite.owner.sqlite, credential-intents.json) — the
// -wal/-shm/-journal sidecars are never copied, and the copies' consistency
// with the live production moment is NOT proven; no Feishu, no model, no
// second Orca app instance (the loader runs as a forked child, the same
// offline boot the settlement rehearsal proved); close/settle and the switch
// decision are product transactions covered by the real-handler suites — the
// rehearsal records where they begin, never simulates them.
//
// Usage:
//   node scripts/rehearsal/cli-sequence-rehearsal.mjs --clone <abs> \
//     --report <abs> [--p1-only [--red-control-seal] | --p3-only]
//
// --p3-only (post-cutover successor sequence): the P1→P2 chain cannot run on
// the post-cutover site (its pin derivation requires the tail still enabled),
// so the chain invocations refuse at a production-state gate (exact stderr
// line, exit 4, 0600 gate report — see the gate below). --p3-only instead
// builds the "P2 in effect" fixture from the production read-only surface
// (the four state files plus a copy of the production P2 stage, bridged and
// re-anchored, its site-bound candidate pair re-bundled from the clone under
// test — see p3Sequence) and really runs inspect-handover-predecessor
// / prepare-after-handover / verify / seal for the live successor and the
// dead-predecessor recovery (--failed-stage) through to the P4 candidate.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { commonDirFor, insideWorkTree } from "./git-common-dir.mjs";
import { P3_GATE_LINE, p3GateVerdict } from "./p3-cross-generation-gate.mjs";
import {
  assertRehearsalIsolated,
  collectRehearsalIsolationPrefixes,
  createRehearsalWorkspaces,
  rewriteRehearsalWorkspaces,
} from "./rehearsal-workspaces.mjs";

const driverRoot = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const executable =
  "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
// Production is only ever read here: the three hash-pinned r13 archive files
// (release-site.json, verified-baseline.json, ordinary/) the stage tool's own
// pins demand, plus byte copies of four state files (state.json,
// conversations.sqlite, conversations.sqlite.owner.sqlite,
// credential-intents.json) — the -wal/-shm/-journal sidecars are never
// copied, and the copies' consistency with the live production moment is NOT
// proven. No production path is written, opened as SQLite, or renamed.
const prodR13 =
  "/Users/shuli/orca/projects/Cingcing/.superpowers/releases/r13-diagnostics-280";
// --p3-only: the production P2 stage ("P2 in effect" fixture source) and the
// releases root whose top-level listing must stay unchanged. Read-only
// toward production, like prodR13 above.
const prodP2Stage =
  "/Users/shuli/orca/projects/Cingcing/.superpowers/releases/p2-handover-43ff618";
const prodReleases = "/Users/shuli/orca/projects/Cingcing/.superpowers/releases";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const cloneRaw = arg("--clone");
const reportPath = arg("--report");
const p1Only = process.argv.includes("--p1-only");
const p3Only = process.argv.includes("--p3-only");
const redControlSeal = process.argv.includes("--red-control-seal");
assert.ok(cloneRaw && cloneRaw.startsWith("/"), "--clone must be an absolute path");
assert.ok(reportPath && reportPath.startsWith("/"), "--report must be an absolute path");
const clone = realpathSync(cloneRaw);

// Startup guards: zero-write, before anything reads or mutates the clone.
assert.ok(
  !redControlSeal || p1Only,
  "--red-control-seal requires --p1-only: it recreates the seal defect that only the --p1-only red control records",
);
assert.ok(
  !p3Only || (!p1Only && !redControlSeal),
  "--p3-only runs the post-cutover successor sequence alone; it excludes --p1-only/--red-control-seal",
);

// The post-cutover gate itself sits AFTER the clone-quality guards below —
// their refusals (own repo / bare / linked worktree) must keep their own
// exit-1 messages. Its helpers are declared here because the gate runs
// during module evaluation and a later const would be TDZ.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonFile = (path, value) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
const writeFile = (path, value) => writeFileSync(path, value, { mode: 0o600 });
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const slice = (v) => (typeof v === "string" && v.length > 14 ? v.slice(0, 12) + "…" : v);
const stderrBoth = (r) => (r.stderr ?? "").slice(0, 900) + "\n…\n" + (r.stderr ?? "").slice(-300);
// --clone must not be this driver's own repository or any of its linked
// worktrees: the rehearsal commits disclosed overlay commits into its
// target, and on a real tree that would rewrite the checked-out branch.
// Linked worktrees of one repository share its common dir, so comparing
// the common dirs refuses the repo root and every worktree of it; a
// symlink to either resolves through realpathSync above. commonDirFor
// resolves git's output against the probed directory (git prints a
// relative ".git" for main worktree roots — resolving it against the
// process cwd instead once let a linked-worktree driver wave the main
// checkout through and falsely refuse plain clones).
const driverCommonDir = commonDirFor(driverRoot);
const cloneCommonDir = commonDirFor(clone);
assert.notEqual(
  cloneCommonDir,
  driverCommonDir,
  "--clone must not be this repository or any of its worktrees — the rehearsal commits disclosed overlays into its target; clone a throwaway copy instead",
);
// --clone must be a working-tree CHECKOUT: the rehearsal overlay-commits
// into it and reads tracked files through its working tree. A bare
// repository has neither — the old guard's only clone-side probe was the
// common-dir comparison above, and a bare repo's common dir is itself
// (never equal to this repo's), so a bare clone passed the guard and the
// driver began writing into it (the node_modules copy landed first).
assert.ok(
  insideWorkTree(clone),
  "--clone must be a working-tree checkout (git rev-parse --is-inside-work-tree answered false): a bare repository has no working tree to overlay-commit into or read tracked files from",
);
// The driver's own git calls (overlay add/commit, the clean-tree checks,
// the rev-parse bookkeeping) must not inherit GIT_DIR / GIT_WORK_TREE /
// GIT_INDEX_FILE / GIT_COMMON_DIR from the operator's shell: any of them
// would redirect the overlay commits or the clean checks away from the
// clone. The startup guards already strip through commonDirFor /
// insideWorkTree.
const gitEnv = () => {
  const env = { ...process.env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
  ])
    delete env[name];
  return env;
};

// ---------- post-cutover gate ----------
// The P1→P2 chain derives its release pin while the production tail is still
// enabled; on the post-cutover site (the pilot settled, its tail route
// blocked and closed) that chain is impossible. The pure decision lives in
// p3-cross-generation-gate.mjs (importable, unit-pinned); the driver keeps
// the mechanics: every chain invocation with a LEGITIMATE throwaway clone
// refuses HERE — before the four-file copy and any synthetic site write —
// with the exact one-line stderr and exit 4, after writing a 0600 gate
// report. Only that exact signature refuses: a pre-settlement state (or no
// readable production state.json) proceeds unchanged. --p3-only is the
// post-cutover path and skips the gate.
const prodStateJson = "/Users/shuli/.local/share/cingcing/state.json";
if (!p3Only && existsSync(prodStateJson)) {
  // Loaded here, only when the gate actually evaluates — after the
  // clone-quality guards: a copied-out driver (the self-invocation sim) has
  // no src/ beside it and must still refuse on its own-repo guard instead of
  // dying on a missing module before any guard runs.
  const { independentLoginRenewal } = await import(
    pathToFileURL(join(driverRoot, "src/managed-owner-pilot-contract.mjs"))
  );
  const bytes = readFileSync(prodStateJson, "utf8");
  const verdict = p3GateVerdict(bytes, { independentLoginRenewal });
  if (verdict) {
    const gateDir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-p3-gate-")));
    const gateReport = join(gateDir, "report.json");
    writeFile(
      gateReport,
      JSON.stringify(
        {
          refusal: P3_GATE_LINE,
          site: verdict,
        },
        null,
        2,
      ) + "\n",
    );
    chmodSync(gateReport, 0o600);
    process.stdout.write("p3 gate report → " + gateReport + "\n");
    process.stderr.write(P3_GATE_LINE + "\n");
    process.exit(4);
  }
}

const report = {
  sensitivity:
    "SENSITIVE: this report carries real production ids (activation/message/project, truncated for display). It is written 0600 and must never be committed.",
  tree: {
    p1Only,
    p3Only,
    redControlSeal,
    cloneHead: null,
    overlayCommit: null,
    sealInjectionCommit: null,
  },
  declarations: {
    syntheticSite:
      "production read surface = the three hash-pinned r13 archive files (release-site.json, verified-baseline.json, ordinary/) plus byte copies of four state files (state.json, conversations.sqlite, conversations.sqlite.owner.sqlite, credential-intents.json); -wal/-shm/-journal sidecars are never copied, and the copies' consistency with the live production moment is NOT proven (production carried a hot owner journal at the 1i copy time); the report's activation/message/project ids are REAL production ids (truncated for display); no ~/.orca, no socket, no production profile path is read or written",
    p1Assembly:
      "prepare-after-r13-diagnostics structurally refuses on any synthetic site (the r13 reservation is pinned to the production ledger's dev/ino/birthtimeNs identity, stage :648-654, before any mkdirSync); the P1 stage is assembled mechanically replicating prepare's post-gate writes (:759-812), with the settlement pin derived by the clone's real ownerPilotSettlementSite module while the tail is still enabled",
    shimHostObservation:
      "host observation is synthetic: scripts/rehearsal/orca-shim.mjs reached through a disclosed overlay commit redirecting only the clone's cli const; approval fingerprints are sha256('dev:'+dir)[0:32] prefixed ap1- (shim facts); after each offline boot the synthetic connected roster and worker health are re-asserted in state.json (shim-fact domain, before/after recorded)",
    p3Fixture:
      "--p3-only: the 'P2 in effect' fixture is built by DRIVER CODE from the production read-only surface — byte copies of the four state files plus a copy of the production P2 stage — with disclosed mechanical bridges: the anchor's ledgerFileId re-pointed at the copy ledger (rehearsal-only, D' = handoverDigest of the re-anchored anchor) and the Core settlement's ledgerFileId carried with it (core.mjs settlement validation requires settlement.ledgerFileId === anchor.ledgerFileId); Core's handover entry re-anchored to D' with production decidedAt/notBefore kept AND stripped to exactly the four entry keys (the production reissued receipt carries receipt-level extras — projectId, routing — that Core's validateOwnerPilotHandover refuses, so the bridge re-derives the Core-form entry and the projectId travels separately); Core's claudeLedger record removed so the REAL writer's first route assembly creates and fixes the synthetic managed-claude.sqlite itself (product-verified stamping); the site config baked in main.mjs's managedClaudeRouting.projects[].handoff anchorDigest re-pointed to D' AND activationsDigest re-pointed at the fixture's current activations digest (pilotHandoff re-derives both from the live snapshot every boot — 'Claude handoff anchor changed' / 'Owner pilot route is not formally closed as recorded'; the isolation rewrite changes the activations' workspaceRealpath surfaces, so the production routing digest would refuse as stale); the P2 stage's site record re-derived for the synthetic site (stage/candidate/identities/host facts recomputed, retired-predecessor placeholder, settled-candidate self-pin, managedClaudeHandover re-derived via claudeHandoverRecord on the bridged Core (D' + the CURRENT activations digest — the successor prepare re-derives and compares, so switch-time production digests would refuse as stale) with the in-effect entry appended for the rehearsal's own P2-copy steps) and the candidate/rollback main.mjs re-bundled from the clone under test with that record via the clone's own bundleOwnerPair — the production candidate is site-bound at build (activate pins loader argv/ppid/candidate dir) so a verbatim copy can never boot; the production static assets (orca-plugin.json, context-worker.mjs) stay the copied originals; prepared.json/stopped-backup stage fields re-pointed, the backup's pinned state-file copies + digest entries re-pointed at the fixture's current bytes (production drifted since the cutover backup; activate re-runs assertBackup against the live stateDir files), and artifacts.json's candidate/rollback manifest maps re-pinned to the re-bundled pair (verifyManifests compares BOTH packages against this map on record-candidate/verify/seal — prepare pins the map it builds the same way, and the verbatim production pins can never match a re-bundle); the four candidate records and the switched receipt deleted so the real steps rewrite them; a post-bridge zero-hits scan proves no DRIVER-WRITTEN synthetic .json names the production .superpowers path (the three verbatim production-state copies — artifacts.json's release-identity fields and the state/credential copies in the stateDir and stopped backup — are exempted as the same disclosed class as syntheticSite); the production P2 stage tree and the releases top-level listing are census-pinned unchanged before/after; the shim serves startAvailable:false plus the carried handover so the snapshot mirrors the post-cutover writer precedent (main.mjs ownerPilotStartAvailable: !handover) and the switch's inEffect branch runs against a live writer; the offline writer's WS-flap persist is mitigated the disclosed way — applyHealth before every stage invocation, flap-refusal retries, and SIGSTOP/SIGCONT of the rehearsal's own writer pair across the four state.json-reading invocations (record-candidate ×3, live verify; shimFacts.writerFreezes), the boot's loader stderr captured through the fixture's stderrPath for diagnostics",
    productTransactions:
      "the settle is landed mechanically through the clone's real reconcileRetiredOwnerTail module (what the trusted close writes), the two writer processes are frozen (SIGSTOP) from the settle through P2 verify so the offline WS-flap persist cannot drop the settled facts (resumed before the stop), and the switch's trusted-writer Core decision is refused at the shim boundary (intent written, no switched receipt, Core untouched); all of it stays covered by the real-handler suites — first real runs on cutover day",
    workspaceIsolation:
      "every state assembled from production bytes (the P1/P2 chain copy and the --p3-only P2-stage chain copy) has its projects' / targets' / connectionWorkspacePath values, its nativeSessions[<key>].anchor.workspacePath session anchors, its messages[].target.workspacePath routing targets, its messages[].attachment.path file references and every other exact copy of a claimed original anywhere in the state (nativeAlert session anchors, delivery targets/anchors — generic exact-match tier) rewritten into rehearsal-private 0700 git repos under the work root BEFORE the state.json write-back (scripts/rehearsal/rehearsal-workspaces.mjs; the booted Runtime otherwise writes connection files into the real project dirs via src/runtime.mjs writeConnection; the rewrite runs through one equality-preserving map — identical originals land on identical paths, so the production path equalities the routing relies on keep holding, src/native.mjs sessionAnchor + src/runtime.mjs targetProject; attachment files are not materialized — the state's real sha256 digests stay, a re-delivery read would ENOENT; the anchors' transcriptPath stays a read-only verbatim reference, outside the forbidden prefix set), and boot() refuses any state that still resolves a production workspace, the production stateDir or the real HOME's .local/share/cingcing before every loader start (refusal names every residue field path = report.isolation.lastRefusal, 0600 report, nonzero exit); the rewritten workspaces are fresh empty git repos — rehearsal distortion, disclosed in report.isolation",
    candidateAttemptReceipt:
      "candidate-attempt.json is written mechanically per boot — the {stage, pid, hostPid} receipt record-candidate's candidateGeneration cross-checks",
    trueOrder:
      "unload → 归档改名 → seal for both P1 and P2 (seal's assertRetired requires the rename done; a listed 'seal → 归档改名' order would refuse)",
    redControlSeal:
      "--red-control-seal only: the driver recreates the historical 4525e8a seal defect on the current generation's tree — the 49163c2 seal retained-arg fix reversed, i.e. seal's pilotProject retained arg drops || spec.ordinaryR13 || spec.ownerPilotSettledCandidate — as a second disclosed overlay commit on top of the cli-redirect overlay; verify's identical-looking retained expression (trailing &&, not the seal's trailing comma) is anchored separately and asserted untouched; no historical-tree cloning (the pinned 4525e8a clone dies on this generation's host pins before seal)",
  },
  site: {},
  steps: [],
  shimFacts: {
    connectionRepairs: [],
    approvalFingerprints: [],
    snapshotShape:
      "worker{lifecycle,startup,connections}, projects[connectionStatus], ownerPilotInspection, ownerPilotStartAvailable (state.startAvailable ?? true), ownerPilotClaudeHandover{projectId,decidedAt,notBefore} (only when the shim state carries a handover)",
  },
};
const record = (step, facts) => {
  report.steps.push({ step, ...facts });
  process.stdout.write("· " + step + "\n");
};

await main();

async function main() {
  // ---------- clone preparation: node_modules, r13 archive, overlay commit ----
  // A REAL node_modules directory (not a symlink): scripts/build.mjs's
  // dependency-boundary gate (:195-205) requires every bundled input outside
  // the three ws sources to sit under node_modules/, and a symlinked tree
  // resolves through esbuild to paths outside the clone.
  const nm = join(clone, "node_modules");
  if (!existsSync(nm))
    cpSync(realpathSync(join(driverRoot, "node_modules")), nm, { recursive: true });
  const releaseParent = join(clone, ".superpowers/releases");
  const r13 = join(releaseParent, "r13-diagnostics-280");
  mkdirSync(r13, { recursive: true });
  for (const name of ["release-site.json", "verified-baseline.json"])
    cpSync(join(prodR13, name), join(r13, name));
  cpSync(join(prodR13, "ordinary"), join(r13, "ordinary"), { recursive: true });
  const git = (args) =>
    execFileSync("git", args, { cwd: clone, encoding: "utf8", env: gitEnv() }).trim();
  // gitignored node_modules never shows anyway; --untracked-files=no plus the
  // explicit `git diff --quiet HEAD` mirror exactly the stage tool's own gate.
  const dirty = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd: clone,
    encoding: "utf8",
    env: gitEnv(),
  });
  assert.equal((dirty.stdout ?? "").trim(), "", "clone must be clean before the overlay commit");
  assert.equal(
    spawnSync("git", ["diff", "--quiet", "HEAD"], { cwd: clone, env: gitEnv() }).status,
    0,
    "clone diff --quiet HEAD",
  );
  // Overlay 1: redirect ONLY the cli constant in the clone's copy.
  const siteModule = join(clone, "scripts/release/owner-pilot-site.mjs");
  const originalConst =
    'export const cli = "/Applications/Orca.app/Contents/Resources/bin/orca";';
  const shimPath = join(clone, "scripts/rehearsal/orca-shim.mjs");
  let siteSrc = readFileSync(siteModule, "utf8");
  assert.equal(
    siteSrc.split(originalConst).length,
    2,
    "exactly one cli constant to redirect",
  );
  siteSrc = siteSrc.replace(originalConst, `export const cli = ${JSON.stringify(shimPath)};`);
  writeFile(siteModule, siteSrc);
  // Overlay 2: install the shim with an absolute-node shebang (the stage tool's
  // hostQuery child PATH is /usr/bin:/bin:..., where `env node` would not find
  // this machine's node).
  mkdirSync(join(clone, "scripts/rehearsal"), { recursive: true });
  const shimBanner = "#!/usr/bin/env node\n";
  let shimSrc = readFileSync(join(driverRoot, "scripts/rehearsal/orca-shim.mjs"), "utf8");
  assert.ok(shimSrc.startsWith(shimBanner), "shim shebang line");
  shimSrc = "#!" + process.execPath + "\n" + shimSrc.slice(shimBanner.length);
  writeFile(shimPath, shimSrc);
  chmodSync(shimPath, 0o755);
  git(["add", "scripts/release/owner-pilot-site.mjs", "scripts/rehearsal/orca-shim.mjs"]);
  git([
    "commit",
    "-m",
    "rehearsal overlay: redirect the host cli observation to the synthetic shim (mechanical, disclosed; never on the integration line)",
  ]);
  report.tree.overlayCommit = slice(git(["rev-parse", "HEAD"]));
  report.tree.cloneHead = slice(git(["rev-parse", "HEAD~1"]));

  // Red-control injection (--red-control-seal): recreate the historical
  // 4525e8a seal defect on this generation's tree — the 49163c2 fix reversed,
  // i.e. seal's pilotProject retained arg loses || spec.ordinaryR13
  // || spec.ownerPilotSettledCandidate. Verify's identical-looking retained
  // expression is anchored separately by its terminator (&&, not the seal's
  // trailing comma) and asserted untouched. Any absent or ambiguous anchor
  // fails loudly here — the control never skips silently.
  if (redControlSeal) {
    const stageFile = join(clone, "scripts/stage-owner-pilot.mjs");
    const stageSrc = readFileSync(stageFile, "utf8");
    const sealAnchor =
      "pilotProject(state, (spec.atomicPredecessor || spec.recoveredR8 || spec.ordinaryR13 || spec.ownerPilotSettledCandidate) && spec.sqliteId).scopeDigest === spec.scopeDigest,";
    const verifyAnchor = sealAnchor.slice(0, -1) + " &&";
    const injected = sealAnchor.replace(
      " || spec.ordinaryR13 || spec.ownerPilotSettledCandidate",
      "",
    );
    assert.equal(
      stageSrc.split(verifyAnchor).length,
      2,
      "exactly one verify retained expression (injection anchor sanity)",
    );
    assert.equal(
      stageSrc.split(sealAnchor).length,
      2,
      "exactly one seal retained expression to inject the defect into",
    );
    assert.notEqual(injected, sealAnchor, "injection must change the anchor");
    writeFile(stageFile, stageSrc.split(sealAnchor).join(injected));
    assert.equal(
      readFileSync(stageFile, "utf8").split(verifyAnchor).length,
      2,
      "verify's retained expression untouched by the injection",
    );
    git(["add", "scripts/stage-owner-pilot.mjs"]);
    git([
      "commit",
      "-m",
      "rehearsal overlay (red control): reverse the 49163c2 seal retained-arg fix — seal's pilotProject drops || spec.ordinaryR13 || spec.ownerPilotSettledCandidate (mechanical, disclosed; never on the integration line)",
    ]);
    report.tree.sealInjectionCommit = slice(git(["rev-parse", "HEAD"]));
  }

  // ---------- clone module imports (per-tree consistency) ----------
  const im = (p) => import(pathToFileURL(join(clone, p)).href);
  const {
    absent,
    auditBalances,
    connectedProjects,
    exited,
    identity,
    loader,
    ordinary281HostHash,
    originalProcess,
    sha,
    writableHolders,
  } = await im("scripts/release/owner-pilot-site.mjs");
  const { bundleOwnerPair } = await im("scripts/release/bundle-owner-pair.mjs");
  const { ownerPilotSettlementSite } = await im("scripts/release/owner-pilot-settlement-site.mjs");
  const { pilotLedgerFileId, pilotSettlement } = await im("scripts/release/pilot-settlement.mjs");
  const { claudeHandoverRecord } = await im("scripts/release/claude-handover-proposal.mjs");
  const { inspectRetiredTail } = await im("src/owner-pilot-successor-ledger.mjs");
  const { reconcileRetiredOwnerTail, ownerSettlementAuthorizationText } = await im(
    "src/managed-owner-pilot-contract.mjs",
  );
  const { handoverDigest, projectActivations } = await im("src/managed-owner-pilot-handover.mjs");
  const { CODEX_RESTRICTED_170_LAUNCH: launch } = await im(
    "src/codex-restricted-app-server-profile.mjs",
  );
  const { startInstalledLoader } = await im("scripts/fixtures/installed-loader-client.mjs");
  const h = await im("test/fixtures/retired-tail-close-helpers.mjs");

  // ---------- shim-fact-domain health helpers (main scope: stage uses them) ----
  const healthy = (s) =>
    s.worker?.lifecycle === "running" &&
    s.worker?.startup === "complete" &&
    s.projects.every((p) => p.status !== "active" || p.connectionStatus === "connected");
  function applyHealth(s) {
    const before = {
      worker: s.worker
        ? { lifecycle: s.worker.lifecycle ?? null, startup: s.worker.startup ?? null }
        : null,
      connections: Object.fromEntries(
        s.projects
          .filter((p) => p.status === "active")
          .map((p) => [p.id, p.connectionStatus ?? null]),
      ),
    };
    let changed = false;
    if (s.worker?.lifecycle !== "running") {
      s.worker = { ...(s.worker ?? {}), lifecycle: "running" };
      changed = true;
    }
    if (s.worker?.startup !== "complete") {
      s.worker = { ...(s.worker ?? {}), startup: "complete" };
      changed = true;
    }
    for (const p of s.projects)
      if (p.status === "active" && p.connectionStatus !== "connected") {
        p.connectionStatus = "connected";
        changed = true;
      }
    return { changed, before };
  }
  async function repairConnections(label) {
    const first = readJson(stateJsonPath);
    const { changed, before } = applyHealth(first);
    if (changed) writeFile(stateJsonPath, JSON.stringify(first));
    for (let i = 0; i < 6; i++) {
      const now = readJson(stateJsonPath);
      if (healthy(now)) {
        const repair = { boot: label, restored: changed, before };
        report.shimFacts.connectionRepairs.push(repair);
        return repair;
      }
      const { changed: c2 } = applyHealth(now);
      if (c2) writeFile(stateJsonPath, JSON.stringify(now));
      await sleep(1500);
    }
    assert.fail(label + ": synthetic connection health did not hold");
  }

  // ---------- freeze-window bookkeeping (SIGSTOP orphans) ----------
  // The settle freezes the P1 writer pair from the mechanical settle through
  // P2 verify. A failure inside that window must not leave T-state orphans:
  // every frozen boot is tracked so the finally below can resume (SIGCONT),
  // stop and await each process before removing the site. The injection knob
  // (--fault settle-window) exists only for the orphan test; it injects the
  // in-window failure the red control needs.
  const fault = arg("--fault");
  const frozenPids = [];
  const frozenBoots = [];
  const freezeBoot = (b) => {
    for (const pid of [b.contextPid, b.pid]) process.kill(pid, "SIGSTOP");
    frozenPids.push(b.contextPid, b.pid);
    frozenBoots.push(b);
  };
  const resumeFrozen = () => {
    for (const pid of frozenPids) {
      try {
        process.kill(pid, "SIGCONT");
      } catch {}
    }
    frozenPids.length = 0;
  };
  const stopFrozen = async () => {
    resumeFrozen();
    for (const b of frozenBoots.splice(0)) {
      // A boot the sequence itself already stopped has a torn-down IPC
      // channel; calling stop() again would emit an unhandled 'error' event
      // on the dead ChildProcess (not catchable here). Skip those, and skip
      // anything whose main is already gone.
      if (!b.workerStopped && !exited(b.pid)) {
        try {
          await b.worker.stop();
        } catch {}
      }
      for (const pid of [b.contextPid, b.pid]) {
        for (let i = 0; i < 30 && !exited(pid); i++) await sleep(500);
        try {
          if (!exited(pid)) process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  };

  const stageScript = join(clone, "scripts/stage-owner-pilot.mjs");
  report.shimFacts.stageFlapRetries = [];
  report.shimFacts.writerFreezes = [];
  // The offline worker flaps its synthetic connection health (its WS retry
  // loop cannot connect); the stage actions read state.json directly, so
  // every invocation first re-asserts the roster (shim-fact domain,
  // recorded), and a refused action whose refusal is exactly the
  // roster/connection gate is retried twice — those refusals are zero-write
  // for verify/seal/record-candidate. The switch's product-boundary refusal
  // never matches and is never retried.
  const rosterFlap =
    /connections have not all recovered|roster or worker has not recovered|pilot_site_roster_changed|pilot_feishu_unavailable/;
  const stageOnce = (action, dir, flags) => {
    const pre = readJson(stateJsonPath);
    const { changed, before } = applyHealth(pre);
    if (changed) {
      writeFile(stateJsonPath, JSON.stringify(pre));
      report.shimFacts.connectionRepairs.push({ boot: action, restored: true, before, phase: action });
    }
    const r = spawnSync(process.execPath, [stageScript, action, dir, ...flags], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  // The retries alone raced the flap cadence (run 28: record-candidate lost
  // three times in a row). Connection-sensitive invocations additionally
  // SIGSTOP the rehearsal's own writer pair for the call — the flap cannot
  // run while the tool reads state.json — and SIGCONT it in finally. Only
  // driver-booted pids are ever frozen; each freeze is recorded.
  const stage = (action, dir, flags = [], freeze = []) => {
    const stopped = [];
    for (const pid of freeze) {
      try {
        process.kill(pid, "SIGSTOP");
        stopped.push(pid);
      } catch {}
    }
    if (stopped.length)
      report.shimFacts.writerFreezes.push({ action, pids: stopped });
    try {
      let r = stageOnce(action, dir, flags);
      for (let attempt = 1; r.status !== 0 && attempt < 3 && rosterFlap.test(r.stderr); attempt++) {
        report.shimFacts.stageFlapRetries.push({
          action,
          attempt,
          refusal: ((r.stderr.match(/Error: [^\n]+/) ?? [""])[0] ?? "").slice(0, 200),
        });
        r = stageOnce(action, dir, flags);
      }
      return r;
    } finally {
      for (const pid of stopped) {
        try {
          process.kill(pid, "SIGCONT");
        } catch {}
      }
    }
  };
  const shim = (args) => {
    const r = spawnSync(shimPath, [...args, "--environment", "local", "--json"], {
      cwd: hostQueryDir,
      encoding: "utf8",
    });
    return {
      status: r.status,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      parsed: r.stdout ? JSON.parse(r.stdout) : null,
    };
  };
  const shimStatePath = () => join(hostQueryDir, ".orca-rehearsal-shim-state.json");
  const readShimState = () => readJson(shimStatePath());

  // ---------- the rehearsal site ----------
  // A read-only copy of the real state dir at a synthetic path (the prior
  // rehearsal's coordinator-approved construction), with ONLY the anchor's
  // recorded physical ledger identity re-pointed at the copy db's own
  // (dev, ino, birthtime) identity — routes, the six-row chain, the
  // authorization message, decisions, history and the project roster stay
  // real. Rehearsal-only: never valid for production, where the anchor keeps
  // pointing at the one real ledger file. No worker.lock is copied.
  const prod = "/Users/shuli/.local/share/cingcing";
  const work = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-cli-seq-site-")));
  const home = join(work, "home");
  const stateDir = join(home, ".local/share/cingcing");
  const hostQueryDir = join(home, ".local/share");
  const hostProfile = join(home, "Library/Application Support/orca");
  const stateJsonPath = join(stateDir, "state.json");
  const ledgerFile = join(stateDir, "conversations.sqlite");
  const loaderDirs = [];
  // ---------- real-workspace isolation (fixture composition layer) ----------
  // A verbatim production state.json names the REAL projects' workspace
  // paths, and the booted candidate's Runtime writes connection files into
  // exactly those paths (src/runtime.mjs writeConnection →
  // writeConnectionFile). Every state assembled from production bytes is
  // therefore rewritten into private dirs under this work root (before the
  // state.json write-back, before the first boot), and boot() refuses to
  // start the loader while the state still resolves any production path.
  const isolationWorkRoot = join(work, "workspaces");
  const isolationPrefixes = []; // production prefixes, filled at each copy site
  const rewriteCount = (state, field) =>
    state.projects.filter((p) => typeof p?.[field] === "string" && p[field].startsWith(isolationWorkRoot + "/")).length;
  const isolateProductionState = (state, chain) => {
    isolationPrefixes.length = 0;
    isolationPrefixes.push(
      ...collectRehearsalIsolationPrefixes(state, [prod, join(homedir(), ".local/share/cingcing")]),
    );
    const isolated = rewriteRehearsalWorkspaces(state, { workRoot: isolationWorkRoot });
    const created = createRehearsalWorkspaces(isolated, { workRoot: isolationWorkRoot });
    report.isolation = {
      workRoot: isolationWorkRoot,
      productionPathsAbsent: false,
      projects: rewriteCount(isolated, "workspacePath"),
      connectionWorkspacePaths: rewriteCount(isolated, "connectionWorkspacePath"),
      targets: isolated.projects.reduce(
        (n, p) => n + (p.targets ?? []).filter((t) => typeof t?.workspacePath === "string" && t.workspacePath.startsWith(isolationWorkRoot + "/")).length,
        0,
      ),
      nativeSessionAnchors: isolated.projects.reduce(
        (n, p) => n + Object.values(p?.nativeSessions ?? {}).filter((e) => typeof e?.anchor?.workspacePath === "string").length,
        0,
      ),
      messageTargets: (isolated.messages ?? []).filter((m) => typeof m?.target?.workspacePath === "string" && m.target.workspacePath.startsWith(isolationWorkRoot + "/")).length,
      messageAttachments: (isolated.messages ?? []).filter((m) => typeof m?.attachment?.path === "string" && m.attachment.path.startsWith(isolationWorkRoot + "/")).length,
      nativeAlertAnchors: (isolated.messages ?? []).filter((m) => typeof m?.nativeAlert?.sessionAnchor?.workspacePath === "string" && m.nativeAlert.sessionAnchor.workspacePath.startsWith(isolationWorkRoot + "/")).length,
      createdWorkspaces: created.created,
      gitInited: created.gitInited,
      gitFailed: created.gitFailed,
      disclosed:
        "every project/target/connectionWorkspacePath, nativeSessions[<key>].anchor.workspacePath session anchor, messages[].target.workspacePath routing target, messages[].attachment.path file reference and every other exact copy of a claimed original anywhere in the state (nativeAlert session anchors, delivery targets/anchors — generic exact-match tier) the copied production state resolved was rewritten into private 0700 git repos under the work root through one equality-preserving map — identical originals land on identical paths, so the production path equalities (target≡project, anchor≡project, message routed at a project's path) keep holding (rehearsal distortion: fresh empty repos, not the real trees; attachment files are not materialized — the state's real sha256 digests stay, a re-delivery read would ENOENT); the anchors' transcriptPath stays the verbatim production reference (read-only, outside the forbidden prefix set); production prefixes collected pre-rewrite; boot() asserts the isolation before every loader start — a refusal names every residue field path, writes this 0600 report and exits nonzero",
      chain,
    };
    if (created.gitFailed.length > 0)
      process.stdout.write(
        "rehearsal isolation: git init failed for " +
          created.gitFailed.length +
          " workspace(s) — plain dirs, disclosed in report.isolation.gitFailed\n",
      );
    return isolated;
  };
  const bootAssertIsolated = (label) => {
    try {
      assertRehearsalIsolated(readJson(stateJsonPath), isolationPrefixes);
    } catch (error) {
      report.isolation.productionPathsAbsent = false;
      report.isolation.lastRefusal = { at: label, message: String(error.message) };
      writeFile(reportPath, JSON.stringify(report, null, 2));
      chmodSync(reportPath, 0o600); // sensitive: real production ids (see report.sensitivity)
      throw error;
    }
    report.isolation.productionPathsAbsent = true;
  };
  // ---------- zero-write census (writer-stable product state) ----------
  // The refusal probes' zero-write assertion is a full-tree census of the
  // synthetic site home (relative path → sha256 of the bytes), minus the
  // files the live writer legitimately rewrites: state.json, both SQLite
  // databases and their sidecars, worker.lock, and the shim's own state
  // file. What remains — credential-intents.json and the whole hostProfile
  // tree — is byte-stable while a writer is alive, so a refusal that wrote
  // ANY of it fails the probe. The excluded files are a live writer's domain
  // and are honestly out of census scope (recorded in the report and the
  // runbook).
  const censusExcluded = (rel) =>
    rel.endsWith("/state.json") ||
    rel.includes("conversations.sqlite") ||
    rel.endsWith("/worker.lock") ||
    rel.endsWith(".orca-rehearsal-shim-state.json");
  const census = () => {
    const out = {};
    const walk = (dir, base) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path, base);
        else {
          const rel = path.slice(base.length + 1);
          if (!censusExcluded(rel)) out[rel] = sha(readFileSync(path));
        }
      }
    };
    walk(home, home);
    return out;
  };
  const assertCensusHolds = (label, before) =>
    assert.deepEqual(census(), before, label + ": site-tree product-state census unchanged");
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(hostProfile, "plugins-data"), { recursive: true, mode: 0o700 });
    // Balanced historical credential audit (attempt + ok, same key) —
    // auditBalances demands >0 attempts and every outcome correlated.
    writeFile(
      join(hostProfile, "plugins-data", "audit.log"),
      ["attempt", "ok"]
        .map((outcome) =>
          JSON.stringify({
            actor: "plugin:local.cingcing",
            method: "secrets.set",
            summary: "offline",
            outcome,
          }),
        )
        .join("\n"),
    );

    // Hoisted above the p3-only branch: boot() (a hoisted declaration) reads
    // it, and p3Sequence runs before this block's own const lines evaluate.
    const stateSha = () => sha(readFileSync(stateJsonPath));
    if (p3Only) {
      await p3Sequence();
      finish();
      return;
    }
    const copied = [];
    for (const f of [
      "state.json",
      "conversations.sqlite",
      "conversations.sqlite.owner.sqlite",
      "credential-intents.json",
    ]) {
      if (!existsSync(join(prod, f))) continue;
      cpSync(join(prod, f), join(stateDir, f));
      copied.push(f);
    }
    // Hot-journal sidecars are never copied (a live production write can leave
    // one mid-transaction); verify's ledger gate also demands their absence.
    for (const ext of ["-wal", "-shm", "-journal"])
      assert.ok(absent(ledgerFile + ext), "copied ledger carries a hot " + ext);
    let state = readJson(stateJsonPath);
    // The rehearsal-only re-anchor (disclosed): the copy ledger's own identity.
    state.ownerPilotLedger.ledgerFileId = pilotLedgerFileId(ledgerFile);
    // Real-workspace isolation (before the write-back): the verbatim copy
    // names the real projects' workspaces — rewrite them into the private
    // work root and collect the production prefixes boot() will refuse on,
    // or the booted Runtime would write connection files into the real
    // project directories (src/runtime.mjs writeConnection).
    state = isolateProductionState(state, "p1-p2-chain");
    writeFile(stateJsonPath, JSON.stringify(state));

    const anchor = state.ownerPilotLedger;
    const projectId = anchor.projectId;
    const project = state.projects.find((p) => p.id === projectId);
    assert.ok(project, "anchor project in the copied roster");
    // The unique whole authorization on the original binding (the same
    // locator the prior rehearsal used).
    const matches = state.messages.filter(
      (m) =>
        m.direction === "inbound" &&
        m.status === "received" &&
        m.source?.source === "feishu" &&
        m.source.chatType === "p2p" &&
        m.source.chatId === anchor.chatId &&
        m.source.actorId === anchor.ownerId &&
        m.source.senderType === "user" &&
        m.text === ownerSettlementAuthorizationText,
    );
    assert.equal(matches.length, 1, "the unique authorization message");
    const authMessage = matches[0];

    // The pin, derived by the clone's REAL module while the tail is enabled.
    const pin = ownerPilotSettlementSite({
      state,
      projectId,
      ledgerFile,
      messageId: authMessage.id,
    });

    // The copied ledger's own schema version (verify compares it).
    const schemaRo = new h.DatabaseSync(ledgerFile, { readOnly: true });
    const initialSchema = schemaRo.prepare("PRAGMA user_version").get().user_version;
    schemaRo.close();
    assert.equal(initialSchema, 6, "copied ledger schema");

    // pilotProject's two wanted decisions (stage :283-355) — their message
    // chat must be the anchor chat, asserted here so a scopeDigest replica
    // divergence fails loudly at assembly instead of inside verify.
    for (const decisionId of [
      "e9b86a3d-495f-4114-9b3e-8cc4eb794881",
      "38c2f6b4-6d13-4289-836a-d664870e89be",
    ]) {
      const dm = state.messages.filter(
        (m) =>
          m.kind === "decision" &&
          m.direction === "inbound" &&
          m.source?.actorId === anchor.ownerId &&
          m.source?.value?.decisionId === decisionId,
      );
      assert.equal(dm.length, 1, "decision message " + decisionId);
      assert.equal(dm[0].source.chatId, anchor.chatId, "decision chat is the anchor chat");
    }
    assert.ok(
      !project.allowedChatIds?.includes(anchor.chatId),
      "anchor chat not in allowedChatIds",
    );

    writeFile(
      shimStatePath(),
      JSON.stringify({
        hostPid: process.pid, // the driver forks the loader, so it IS the host (prior-driver precedent)
        runtimeId: "cli-seq-" + randomUUID().slice(0, 8),
        appVersion: "1.4.281",
        projectId,
        loaded: null,
        refusedDecisions: [],
      }),
    );

    report.site = {
      runtimeId: readShimState().runtimeId,
      construction:
        "read-only copy of the real state dir at a synthetic path; only the anchor's ledgerFileId re-pointed at the copy db (rehearsal-only)",
      copiedFiles: copied,
      projectId: slice(projectId),
      chatId: slice(anchor.chatId),
      activeProjects: state.projects.filter((p) => p.status === "active").length,
      sqliteId: slice(identity(ledgerFile)),
      stateDirId: slice(identity(stateDir, true)),
      schema: initialSchema,
      chainRows: 6,
      pin: {
        projectId: slice(pin.projectId),
        activationId: slice(pin.activationId),
        ledgerFileId: slice(pin.ledgerFileId),
        ownerId: slice(pin.ownerId),
        chatId: slice(pin.chatId),
        messageId: slice(pin.messageId),
        feishuMessageId: pin.feishuMessageId,
      },
    };
    record("site", { tailEnabledAtPinDerivation: true });

    // ---------- boot / repair / stop helpers ----------
    async function boot(pluginRoot, label, opts = {}) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-cli-seq-loader-")));
      loaderDirs.push(dir);
      // Real-workspace isolation gate (before every loader start): refuse to
      // boot a state that still resolves any production workspace / stateDir
      // path — the Runtime would write connection files into the real
      // project dirs. A refusal records report.isolation.lastRefusal, writes
      // the 0600 report and exits nonzero.
      bootAssertIsolated(label);
      const worker = await startInstalledLoader({
        pluginRoot,
        loader,
        executable,
        home,
        dir,
        ...(opts.stderrPath ? { stderrPath: opts.stderrPath } : {}),
      });
      let startup;
      for (let i = 0; i < 45; i++) {
        const s = readJson(stateJsonPath);
        if (s.worker?.startup === "complete" || s.worker?.startup === "failed") {
          startup = s.worker.startup;
          break;
        }
        await sleep(1000);
      }
      assert.equal(startup, "complete", label + ": offline startup");
      // Settle window: wait until state.json holds steady across 1.5 s.
      let s0 = stateSha();
      for (let i = 0; i < 20; i++) {
        await sleep(1500);
        const n = stateSha();
        if (n === s0) break;
        s0 = n;
      }
      const ps = execFileSync("/bin/ps", ["-ww", "-axo", "pid=,ppid=,command="], {
        encoding: "utf8",
      });
      const line = ps
        .split("\n")
        .find(
          (l) =>
            Number(l.trim().split(/\s+/)[1]) === worker.pid &&
            l.trimEnd().endsWith(" " + join(pluginRoot, "context-worker.mjs")),
        );
      assert.ok(line, label + ": context worker found");
      const contextPid = Number(line.trim().split(/\s+/)[0]);
      let holders = writableHolders(ledgerFile);
      for (let i = 0; i < 10 && JSON.stringify(holders) !== JSON.stringify([contextPid]); i++) {
        await sleep(1000);
        holders = writableHolders(ledgerFile);
      }
      assert.deepEqual(holders, [contextPid], label + ": ledger writer");
      assert.deepEqual(
        writableHolders(join(stateDir, "conversations.sqlite.owner.sqlite")),
        [contextPid],
        label + ": ownership db writer",
      );
      assert.equal(
        readFileSync(join(stateDir, "worker.lock"), "utf8"),
        String(worker.pid),
        label + ": writer lock",
      );
      const repair = repairConnections(label);
      return { worker, pid: worker.pid, contextPid, pluginRoot, repair };
    }
    async function stop(booted, label) {
      await booted.worker.stop();
      booted.workerStopped = true;
      assert.ok(exited(booted.pid), label + ": main exited");
      assert.ok(exited(booted.contextPid), label + ": context exited");
      assert.ok(absent(join(stateDir, "worker.lock")), label + ": writer lock released");
      assert.deepEqual(writableHolders(ledgerFile), [], label + ": ledger writers gone");
      assert.deepEqual(
        writableHolders(join(stateDir, "conversations.sqlite.owner.sqlite")),
        [],
        label + ": ownership writers gone",
      );
      const r = shim(["plugin", "dev", "unload", booted.pluginRoot]);
      assert.equal(r.status, 0, label + ": shim unload");
    }

    // ================= --p3-only: the post-cutover successor sequence ========
    // The "P2 in effect" fixture (see declarations.p3Fixture for the disclosed
    // bridge set), then the successor chain — really, through the clone's own
    // tools — for the live successor (P3: inspect → prepare → verify → seal →
    // load/boot/record/switch) and the dead-predecessor recovery (P4: kill →
    // fence probes → host swap → --failed-stage prepare → verify → archive →
    // seal with the stale-lock retirement → P4 candidate).
    async function p3Sequence() {
      // ---------- production read-only census pins ----------
      const censusTree = (root) => {
        const out = {};
        const walk = (dir) => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) walk(path);
            else out[path.slice(root.length + 1)] = sha(readFileSync(path));
          }
        };
        walk(root);
        return out;
      };
      const prodP2Census = censusTree(prodP2Stage);
      const prodReleasesListing = readdirSync(prodReleases).sort();
      const prodSuperpowers = "/Users/shuli/orca/projects/Cingcing/.superpowers";

      // ---------- fixture assembly ----------
      const p2copy = join(releaseParent, "p2-handover-copy");
      const p3Stage = join(releaseParent, "p3-handover-successor");
      const p4Stage = join(releaseParent, "p4-handover-successor");
      const claudeLedgerPath = join(stateDir, "managed-claude.sqlite");
      mkdirSync(p2copy, { mode: 0o700 });
      for (const name of ["candidate", "rollback", "stopped-backup"])
        cpSync(join(prodP2Stage, name), join(p2copy, name), { recursive: true });
      cpSync(join(prodP2Stage, "artifacts.json"), join(p2copy, "artifacts.json"));
      const prodSite = readJson(join(prodP2Stage, "site.json"));
      const prodSwitched = readJson(join(prodP2Stage, "claude-handover-switched.json"));
      const prodEntry = prodSwitched.entry;
      assert.ok(
        prodEntry?.projectId !== undefined && prodEntry.decidedAt && prodEntry.notBefore,
        "production switched receipt entry",
      );
      // Four state files (sidecars never copied) + the disclosed bridges.
      const copiedP3 = [];
      for (const f of [
        "state.json",
        "conversations.sqlite",
        "conversations.sqlite.owner.sqlite",
        "credential-intents.json",
      ]) {
        assert.ok(existsSync(join(prod, f)), "production state file " + f);
        cpSync(join(prod, f), join(stateDir, f));
        copiedP3.push(f);
      }
      for (const ext of ["-wal", "-shm", "-journal"])
        assert.ok(absent(ledgerFile + ext), "copied ledger carries a hot " + ext);
      let fixtureState = readJson(stateJsonPath);
      fixtureState.ownerPilotLedger.ledgerFileId = pilotLedgerFileId(ledgerFile);
      // Real-workspace isolation (before the write-back below): same layer
      // as the P1/P2 chain — the verbatim copy names the real projects'
      // workspaces; rewrite them into the private work root and collect the
      // production prefixes boot() will refuse on, or the booted Runtime
      // would write connection files into the real project directories
      // (src/runtime.mjs writeConnection).
      fixtureState = isolateProductionState(fixtureState, "p3-chain");
      // The settlement seals the anchor's physical ledger (core.mjs settlement
      // validation: settlement.ledgerFileId === anchor.ledgerFileId) — the
      // anchor re-point therefore carries the settlement record with it, or
      // store-load refuses with "Invalid owner pilot settlement".
      if (fixtureState.ownerPilotSettlement !== undefined)
        fixtureState.ownerPilotSettlement = {
          ...fixtureState.ownerPilotSettlement,
          ledgerFileId: fixtureState.ownerPilotLedger.ledgerFileId,
        };
      const dNew = handoverDigest(fixtureState.ownerPilotLedger);
      // The activations digest the CURRENT fixture state computes. The
      // successor prepare re-derives the handover from the live Core and
      // checks the in-effect entry against the recomputed digests, so the
      // switch-time production value would refuse as stale.
      const dAct = handoverDigest(
        projectActivations(fixtureState, fixtureState.ownerPilotLedger.projectId),
      );
      // The receipt's entry may carry receipt-level extras (the production
      // reissued entry has projectId and routing) — the Core state record's
      // handover entries admit exactly the four keys, so the bridge strips to
      // those and re-points both digests at the fixture's Core.
      const bridgedEntry = {
        decidedAt: prodEntry.decidedAt,
        notBefore: prodEntry.notBefore,
        anchorDigest: dNew,
        activationsDigest: dAct,
      };
      fixtureState.ownerPilotClaudeHandover = {
        ...(fixtureState.ownerPilotClaudeHandover ?? {}),
        handovers: [bridgedEntry],
      };
      // The synthetic site never created a Claude ledger; carrying production's
      // fixed record would block the path forever (a fixed record is never
      // adopted). Removing it lets the REAL writer's first route assembly
      // create and fix the synthetic managed-claude.sqlite itself.
      delete fixtureState.claudeLedger;
      writeFile(stateJsonPath, JSON.stringify(fixtureState));
      const projectId3 = fixtureState.ownerPilotLedger.projectId;
      const activeRoster3 = fixtureState.projects
        .filter((p) => p.status === "active")
        .map((p) => p.id);
      const shimRuntimeId1 = "cli-seq-p3-" + randomUUID().slice(0, 8);
      writeFile(
        shimStatePath(),
        JSON.stringify({
          hostPid: process.pid, // the driver forks the loader, so it IS the host
          runtimeId: shimRuntimeId1,
          appVersion: "1.4.281",
          projectId: projectId3,
          loaded: null,
          refusedDecisions: [],
          startAvailable: false,
          handover: {
            projectId: projectId3,
            decidedAt: bridgedEntry.decidedAt,
            notBefore: bridgedEntry.notBefore,
          },
        }),
      );
      // prepared.json: only .source is consumed (the ancestor check); the
      // stage/identity fields are re-pointed so no synthetic json names a
      // production path.
      const prodPrepared = readJson(join(prodP2Stage, "prepared.json"));
      jsonFile(join(p2copy, "prepared.json"), {
        ...prodPrepared,
        runtimeId: shimRuntimeId1,
        oldRoot: join(p2copy, "candidate"),
      });
      const prodHandoff = readJson(join(prodP2Stage, "stopped-backup", "handoff.json"));
      // The copied seal pins the production state-file digests as of the
      // CUTOVER stop — and activate re-runs assertBackup, which compares
      // backup copy, handoff digest entry and the live stateDir file for
      // every pinned name. The production originals have drifted since that
      // stop (conversations.sqlite carries post-cutover turns; state.json is
      // additionally bridged below), so no digest can match both sides: the
      // backup's pinned copies AND their digest entries are re-pointed at the
      // fixture's current bytes. The asserted invariant becomes the fixture's
      // internal stopped-state consistency, not production history — the
      // cutover-day authority stays the real site's post-stop backup (§4.6).
      const bridgedFiles = { ...prodHandoff.files };
      for (const name of ["state.json", "conversations.sqlite", "credential-intents.json"]) {
        if (prodHandoff.files?.[name] === undefined) continue;
        const bytes = readFileSync(join(stateDir, name));
        writeFile(join(p2copy, "stopped-backup", name), bytes);
        bridgedFiles[name] = sha(bytes);
      }
      writeFile(
        join(p2copy, "stopped-backup", "handoff.json"),
        JSON.stringify({
          ...prodHandoff,
          stage: p2copy,
          runtimeId: shimRuntimeId1,
          files: bridgedFiles,
        }),
      );
      // Retired-predecessor placeholder: assertRetired hashes the archive
      // directory before the absent oldRoot short-circuits; a synthetic empty
      // dir gives that identity check something real to hash.
      mkdirSync(join(p2copy, "retired-predecessor"), { mode: 0o700 });
      assert.deepEqual(
        censusTree(prodP2Stage),
        prodP2Census,
        "production P2 stage census unchanged after the fixture copy",
      );
      record("p3-fixture", {
        copiedStateFiles: copiedP3,
        copiedStageEntries: ["candidate", "rollback", "stopped-backup", "artifacts.json", "prepared.json"],
        bridges: [
          "ledgerFileId re-anchor (D' = handoverDigest of the re-anchored anchor)",
          "handover entry re-anchored to D', production decidedAt/notBefore kept",
          "claudeLedger record removed (the writer stamps the synthetic ledger)",
          "projects/targets/connectionWorkspacePath, the nativeSessions session anchors' workspacePath, the message routing targets' workspacePath, the message attachment file paths and every other exact copy of a claimed original (nativeAlert anchors, delivery targets/anchors) rewritten into the rehearsal-private work root before the state.json write-back, through one equality-preserving map (report.isolation; boot() refuses any state still resolving a production path)",
          "prepared/handoff stage fields re-pointed",
          "stopped-backup pinned copies + handoff digest entries re-pointed at the fixture's current state bytes (production drifted since the cutover backup; activate re-runs assertBackup)",
          "site record re-derived pre-boot and re-bundled into candidate/rollback main.mjs via the clone's bundleOwnerPair (the production candidate is site-bound at build); claudeLedgerId added to the stage record after the boot; candidate records + switched receipt left absent",
          "zero-hits scan exempts the verbatim production copies: artifacts.json (existence-checked only), the copied state.json and credential-intents.json's remaining verbatim production-record fields — the state.json workspace surface itself is rewritten pre-write-back and boot-asserted (isolation bridge above)",
          "artifacts.json's candidate/rollback manifest maps re-pinned to the re-bundled pair (verifyManifests compares both packages against this map; prepare pins it the same way)",
        ],
        productionP2Census: "unchanged",
      });

      // ---------- P2 copy site record, re-derived BEFORE the boot ----------
      // Candidates are site-bound at build (activate pins argv[1] === loader,
      // process.ppid === site.hostPid and dirname(import.meta.url) ===
      // site.candidate), so the verbatim production copy can never boot on
      // the synthetic site. The site record is therefore assembled first and
      // the pair re-bundled from the CLONE UNDER TEST with it — exactly what
      // prepare itself bakes — keeping the production static assets already
      // copied into place (orca-plugin.json / context-worker.mjs, pinned
      // shas, so the successor's byte-identity check still compares the real
      // artifact).
      const p2copyCandidate = join(p2copy, "candidate");
      assert.ok(
        Number.isSafeInteger(prodSite.oldWorker) && Number.isSafeInteger(prodSite.oldContext),
        "production site carries the predecessor writer pids",
      );
      const siteCore = {
        ...prodSite,
        stage: p2copy,
        candidate: p2copyCandidate,
        fallback: join(p2copy, "rollback"),
        backup: join(p2copy, "stopped-backup"),
        retiredCandidate: join(p2copy, "retired-pilot-root"),
        retiredRoot: join(p2copy, "retired-predecessor"),
        oldRoot: join(p2copy, "never-predecessor"),
        oldRootId: identity(join(p2copy, "retired-predecessor"), true),
        // Production values, NOT the copy's future pids: activate re-checks
        // the copied seal's oldWorker/oldContext against this record, and
        // assertPredecessorsExited passes because the production writers are
        // long dead. The copy's own live pids live only in the candidate
        // records the real steps rewrite below.
        oldWorker: prodSite.oldWorker,
        oldContext: prodSite.oldContext,
        home,
        hostProfile,
        stateDir,
        stateDirId: identity(stateDir, true),
        sqliteId: identity(ledgerFile),
        hostPid: process.pid,
        hostProcess: originalProcess(process.pid),
        runtimeId: shimRuntimeId1,
        loaderHash: sha(readFileSync(loader)),
        activeProjects: activeRoster3,
        connectedAtPrepare: connectedProjects(readJson(stateJsonPath)),
        candidateId: identity(p2copyCandidate, true),
        ownerPilotSettledCandidate: {
          stage: p2copy,
          candidate: p2copyCandidate,
          artifactsSha: sha(readFileSync(join(p2copy, "artifacts.json"))),
        },
        managedClaudeHandover: {
          // The record exactly as claudeHandoverProposal derives it on the
          // bridged Core (current digests, this ledger's settlement facts) —
          // what a real P2 site record carries — plus the in-effect entry the
          // rehearsal's P2-copy steps re-enact (record-candidate's start gate
          // and the switch's "verified in effect" branch). The P3 prepare
          // re-derives the record from this same Core and compares digests,
          // so any drift refuses instead of carrying a stale handover.
          ...claudeHandoverRecord({
            state: fixtureState,
            projectId: projectId3,
            settlement: pilotSettlement({ ledgerFile, state: fixtureState, projectId: projectId3 }),
          }),
          inEffect: { decidedAt: bridgedEntry.decidedAt, notBefore: bridgedEntry.notBefore },
        },
        // The baked routing config carries the per-project handoff the entry
        // passes to the route assembly; pilotHandoff re-derives the anchor
        // digest from the LIVE ledger each boot ("Claude handoff anchor
        // changed"), so every binding's handoff re-points with D' as well —
        // and the activations digest re-points with the fixture's CURRENT
        // activations: the isolation rewrite changes the activations'
        // workspaceRealpath surfaces, so the production routing digest would
        // refuse the route as stale ("Owner pilot route is not formally
        // closed as recorded").
        managedClaudeRouting: {
          ...prodSite.managedClaudeRouting,
          projects: (prodSite.managedClaudeRouting?.projects ?? []).map((p) => ({
            ...p,
            ...(p.handoff
              ? { handoff: { ...p.handoff, anchorDigest: dNew, activationsDigest: dAct } }
              : {}),
          })),
        },
      };
      // Re-bundle the entry+fallback pair from the clone under test (esbuild
      // resolves through the clone's own node_modules). claudeLedgerId is
      // absent here on purpose: the synthetic managed-claude.sqlite does not
      // exist until the REAL writer's route assembly creates it during the
      // boot below — it is added to the stage site record right after.
      const { bundleOwnerPair } = await im("scripts/release/bundle-owner-pair.mjs");
      await bundleOwnerPair(clone, siteCore);
      // The re-bundled pair is pinned into artifacts.json exactly as prepare
      // pins the package it builds: verifyManifests (record-candidate, verify,
      // seal all re-run it) compares candidate AND rollback against this map,
      // and the production pins can never match a re-bundled main.mjs. The
      // release-identity fields stay verbatim; only the two package maps are
      // refreshed from the packages as they now stand.
      const manifestOf = (folder) => {
        const out = {};
        const walk = (dir) => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) {
              if (!/\/\.orca$/.test(path)) walk(path);
            } else out[path.slice(folder.length + 1)] = sha(readFileSync(path));
          }
        };
        walk(folder);
        return out;
      };
      const artifactsP2 = readJson(join(p2copy, "artifacts.json"));
      writeFile(
        join(p2copy, "artifacts.json"),
        JSON.stringify({
          ...artifactsP2,
          candidate: manifestOf(p2copyCandidate),
          rollback: manifestOf(join(p2copy, "rollback")),
        }),
      );

      // ---------- P2 copy: load, boot (the live "P2 in effect") ----------
      const loadP2Refused = shim(["plugin", "dev", "load", p2copyCandidate]);
      assert.equal(loadP2Refused.status, 3, "p2copy load refusal exits 3");
      const fpP2 = loadP2Refused.parsed.error.data.approvalFingerprint;
      report.shimFacts.approvalFingerprints.push({ package: "p2-copy", fingerprint: fpP2 });
      assert.equal(
        shim(["plugin", "dev", "load", p2copyCandidate, "--approve", fpP2]).status,
        0,
        "p2copy load --approve",
      );
      let p2Boot;
      const p3BootStderr = join(releaseParent, "boot-stderr.log");
      try {
        p2Boot = await boot(p2copyCandidate, "p2-copy", { stderrPath: p3BootStderr });
      } catch (error) {
        // The loader client carries only error.message; the writer's own
        // diagnostic stderr and its state.json record are the surfaces. The
        // stderr file exists only once the loader client opened it — a boot
        // refused before that (the isolation gate, the spawn itself) has no
        // file, and a diagnostic ENOENT here would REPLACE the refusal.
        process.stderr.write(
          "p2-copy boot diagnostic — worker record: " +
            JSON.stringify(readJson(stateJsonPath).worker ?? null) +
            "\np2-copy boot diagnostic — stderr tail: " +
            (existsSync(p3BootStderr)
              ? readFileSync(p3BootStderr, "utf8").slice(-2500)
              : "(no boot stderr file)") +
            "\n",
        );
        throw error;
      }
      frozenBoots.push(p2Boot); // orphan cleanup via the main finally
      // The route assembly under the bridged handover creates and fixes the
      // synthetic Claude ledger — the trusted writer's own stamping.
      const stamped = readJson(stateJsonPath).claudeLedger;
      assert.ok(
        stamped?.fileId && stamped.fileId === sha(identity(claudeLedgerPath)),
        "writer fixed the synthetic claude ledger during the boot",
      );
      record("p2-copy-boot", {
        pid: p2Boot.pid,
        contextPid: p2Boot.contextPid,
        claudeLedgerFixedBy: "writer route assembly",
      });

      // Stage site record: the boot-derived ledger identity is the only
      // post-boot field; the baked record inside main.mjs predates it.
      const siteP2 = { ...siteCore, claudeLedgerId: identity(claudeLedgerPath) };
      jsonFile(join(p2copy, "site.json"), siteP2);
      // Zero-hits: no DRIVER-WRITTEN .json may name a production path (the
      // release archive or the real state/profile dirs) — scanned only after
      // every bridge, including the post-boot site record, is in place. The
      // verbatim production copies are exempt by disclosure: artifacts.json is
      // existence-checked only (liveHandoverPredecessor never compares its
      // content, which names the production archive by design), and the
      // copied state.json + credential-intents.json are the same verbatim
      // production-record class. The writer-facing workspace surface is
      // separately clean: every project/target/connectionWorkspacePath,
      // nativeSessions[<key>].anchor.workspacePath session anchor and
      // messages[].target.workspacePath routing target was rewritten
      // into the rehearsal-private work root before the state.json
      // write-back (report.isolation; equality-preserving map,
      // transcriptPath stays a read-only verbatim
      // reference), and boot() refused any state still
      // resolving a production path before every loader start — the Runtime
      // resolves connection-file paths only from that rewritten state
      // (src/runtime.mjs writeConnection).
      const zeroHits = [];
      const prodPathNeedles = [
        prodSuperpowers,
        "/Users/shuli/.local/share/cingcing",
        "/Users/shuli/Library/Application Support/orca",
      ];
      const scanJson = (root, skipNames = []) => {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          const path = join(root, entry.name);
          if (entry.isDirectory()) {
            if (!["candidate", "rollback", "retired-predecessor"].includes(entry.name))
              scanJson(path, skipNames);
          } else if (entry.name.endsWith(".json") && !skipNames.includes(entry.name)) {
            const text = readFileSync(path, "utf8");
            for (const needle of prodPathNeedles)
              if (text.includes(needle))
                zeroHits.push(path.slice(root.length + 1) + " :: " + needle);
          }
        }
      };
      // The stopped-backup's bridged state/credential copies are the same
      // verbatim production-state class as the stateDir's own.
      scanJson(p2copy, ["artifacts.json", "state.json", "credential-intents.json"]);
      scanJson(stateDir, ["state.json", "credential-intents.json"]);
      assert.deepEqual(
        zeroHits,
        [],
        "no driver-written synthetic json names a production path: " + zeroHits.join(" | "),
      );
      record("p3-fixture-zero-hits", { needles: prodPathNeedles.length, hits: 0 });

      writeFile(
        join(p2copy, "candidate-attempt.json"),
        JSON.stringify({ stage: p2copy, pid: p2Boot.pid, hostPid: process.pid }),
      );
      // The offline fixture's writer cannot hold real WS connections and
      // flips the state's connection labels back offline within seconds of
      // the boot's repair — the same disclosed synthetic-host limitation the
      // P1 sequence repairs before every connection-sensitive step
      // (shimFacts.connectionRepairs records each repair).
      await repairConnections("p2-copy-record-candidate");
      const p2Record = stage("record-candidate", p2copy, [], [p2Boot.pid, p2Boot.contextPid]);
      assert.equal(p2Record.status, 0, "p2copy record-candidate: " + stderrBoth(p2Record));
      record("p2-copy-record-candidate", { real: true, pid: p2Boot.pid, contextPid: p2Boot.contextPid });

      // ---------- P2 copy switch: the inEffect branch (no decide call) --------
      const p2Switch = stage("switch-claude-handover", p2copy);
      assert.equal(p2Switch.status, 0, "p2copy switch green: " + stderrBoth(p2Switch));
      assert.match(p2Switch.stdout, /verified in effect/, "inEffect switch prints verified in effect");
      const switchedP2 = readJson(join(p2copy, "claude-handover-switched.json"));
      assert.equal(switchedP2.entry.anchorDigest, dNew, "switched entry carries D'");
      assert.equal(readShimState().refusedDecisions.length, 0, "no decide call at the inEffect switch");
      assert.ok(absent(join(p2copy, "claude-handover-intent.json")), "no intent for the inEffect switch");
      record("p2-copy-switch", { real: true, mode: "verified in effect", entryAnchorDigest: "D'" });
      const p2SwitchAgain = stage("switch-claude-handover", p2copy);
      assert.notEqual(p2SwitchAgain.status, 0, "p2copy second switch must refuse");
      assert.match(p2SwitchAgain.stderr, /already/i, "already-switched refusal");
      record("p2-copy-switch-again", { refusal: "already switched" });

      // ---------- P3: inspect → red control → prepare → verify ---------------
      const inspectInto = (dir, flags = []) => {
        const r = stage("inspect-handover-predecessor", dir, flags);
        assert.equal(r.status, 0, "inspect green: " + stderrBoth(r));
        return JSON.parse(r.stdout.trim().split("\n").at(-1));
      };
      const live1 = inspectInto(p3Stage);
      assert.equal(live1.mode, "live", "inspect mode live");
      const dLive = live1.digest;
      record("p2-inspect-live", { mode: "live", digest: slice(dLive) });

      // Red control: flip an evidence byte after inspect → prepare refuses
      // zero-write on the digest mismatch; restore byte-exact.
      const artifactsPath = join(p2copy, "artifacts.json");
      const artifactsBytes = readFileSync(artifactsPath);
      writeFile(artifactsPath, Buffer.concat([artifactsBytes, Buffer.from("x")]));
      const p3PrepareRed = stage("prepare-after-handover", p3Stage, ["--confirm", dLive]);
      assert.notEqual(p3PrepareRed.status, 0, "red control prepare must refuse");
      assert.match(p3PrepareRed.stderr, /evidence changed since inspect/, "red control refusal");
      assert.ok(absent(p3Stage), "red control prepare zero-write");
      writeFile(artifactsPath, artifactsBytes);
      assert.equal(inspectInto(p3Stage).digest, dLive, "restored evidence digest unchanged");
      record("p3-prepare-red-control", {
        refusal: "evidence changed since inspect",
        zeroWrite: true,
        restored: true,
      });

      const p3Prepare = stage("prepare-after-handover", p3Stage, ["--confirm", dLive]);
      assert.equal(p3Prepare.status, 0, "p3 prepare green: " + stderrBoth(p3Prepare));
      const p3Prepared = JSON.parse(p3Prepare.stdout.trim().split("\n").at(-1));
      assert.equal(p3Prepared.mode, "live", "p3 prepare live mode");
      assert.equal(p3Prepared.stage, p3Stage, "p3 stage path");
      record("p3-prepare", { real: true, mode: "live", digest: slice(dLive) });
      const p3Verify = stage("verify", p3Stage, [], [p2Boot.pid, p2Boot.contextPid]);
      assert.equal(p3Verify.status, 0, "p3 verify green: " + stderrBoth(p3Verify));
      record("p3-verify", { green: true, branch: "live" });

      // ---------- P2 copy stop + archive; P3 seal -----------------------------
      await stop(p2Boot, "p3-unload");
      const p2Retired = join(p2copy, "retired-pilot-root");
      renameSync(p2copyCandidate, p2Retired);
      rmSync(join(p2Retired, "orca-plugin.json"));
      rmSync(join(p2Retired, "main.mjs"));
      assert.equal(identity(p2Retired, true), siteP2.candidateId, "p2copy archive preserves identity");
      record("p2-copy-archive", { retiredRoot: "p2-copy/retired-pilot-root", identityPreserved: true });
      const p3Seal = stage("seal", p3Stage, [
        "--stable-administrator-inputs",
        "--no-independent-config-server",
      ]);
      assert.equal(p3Seal.status, 0, "p3 seal green: " + stderrBoth(p3Seal));
      assert.ok(existsSync(join(p3Stage, "stopped-backup", "handoff.json")), "p3 handoff written");
      record("p3-seal", { green: true });

      // ---------- P3 candidate: load/boot/record/switch -----------------------
      const p3Candidate = join(p3Stage, "candidate");
      const loadP3Refused = shim(["plugin", "dev", "load", p3Candidate]);
      assert.equal(loadP3Refused.status, 3, "p3 load refusal");
      const fpP3 = loadP3Refused.parsed.error.data.approvalFingerprint;
      report.shimFacts.approvalFingerprints.push({ package: "p3-candidate", fingerprint: fpP3 });
      assert.equal(shim(["plugin", "dev", "load", p3Candidate, "--approve", fpP3]).status, 0, "p3 load --approve");
      const p3Boot = await boot(p3Candidate, "p3-candidate");
      frozenBoots.push(p3Boot); // orphan cleanup via the main finally
      writeFile(
        join(p3Stage, "candidate-attempt.json"),
        JSON.stringify({ stage: p3Stage, pid: p3Boot.pid, hostPid: process.pid }),
      );
      await repairConnections("p3-record-candidate");
      const p3Record = stage("record-candidate", p3Stage, [], [p3Boot.pid, p3Boot.contextPid]);
      assert.equal(p3Record.status, 0, "p3 record-candidate: " + stderrBoth(p3Record));
      const p3WriterRecord = readJson(join(p3Stage, "candidate-writer.json"));
      const p3Switch = stage("switch-claude-handover", p3Stage);
      assert.equal(p3Switch.status, 0, "p3 switch green: " + stderrBoth(p3Switch));
      assert.match(p3Switch.stdout, /verified in effect/, "p3 switch inEffect");
      assert.equal(readShimState().refusedDecisions.length, 0, "no decide call across P3");
      const p3SwitchAgain = stage("switch-claude-handover", p3Stage);
      assert.notEqual(p3SwitchAgain.status, 0, "p3 second switch must refuse");
      record("p3-live-chain", {
        loadBootRecordSwitch: true,
        pid: p3Boot.pid,
        contextPid: p3Boot.contextPid,
      });

      // ---------- dead phase: kill the pair, prove the fences, recover --------
      process.kill(p3Boot.pid, "SIGKILL");
      process.kill(p3Boot.contextPid, "SIGKILL");
      // Gone for good: drop from the orphan-cleanup list so the finally's
      // SIGKILL fallback can never hit a reused pid.
      frozenBoots.splice(frozenBoots.indexOf(p3Boot), 1);
      for (const [label, pid] of [["main", p3Boot.pid], ["context", p3Boot.contextPid]]) {
        for (let i = 0; i < 20 && !exited(pid); i++) await sleep(500);
        assert.ok(exited(pid), "p3 " + label + " killed");
      }
      for (const name of ["conversations.sqlite", "conversations.sqlite.owner.sqlite", "managed-claude.sqlite"]) {
        for (let i = 0; i < 10 && writableHolders(join(stateDir, name)).length; i++) await sleep(1000);
        assert.deepEqual(writableHolders(join(stateDir, name)), [], name + " writers gone");
      }
      assert.equal(
        readFileSync(join(stateDir, "worker.lock"), "utf8"),
        String(p3Boot.pid),
        "the dead writer's worker.lock remains as residue",
      );
      // Disclosed mechanical quiesce: a killed writer can leave SQLite
      // sidecars; the whole-host restart this dead phase models guarantees a
      // standalone site (the restarted app's first open checkpoints and
      // removes them). The driver removes them with no writer alive and
      // records what it removed; the settlement and seal gates then judge the
      // ledger for real.
      const removedSidecars = [];
      for (const name of ["conversations.sqlite", "managed-claude.sqlite"])
        for (const ext of ["-wal", "-shm", "-journal"]) {
          const p = join(stateDir, name + ext);
          if (!absent(p)) {
            removedSidecars.push(name + ext);
            rmSync(p);
          }
        }
      record("p3-kill-quiesce", {
        pid: p3Boot.pid,
        contextPid: p3Boot.contextPid,
        staleLock: true,
        removedSidecars,
      });

      // Fence probe 1: the failed site still names the host in hand (the
      // dead arm — the host fence lives in deadHandoverPredecessor, so the
      // probe passes --failed-stage).
      const inspect1 = stage("inspect-handover-predecessor", p4Stage, [
        "--failed-stage",
        p3Stage,
      ]);
      assert.notEqual(inspect1.status, 0, "inspect on the same host must refuse");
      assert.match(
        inspect1.stderr,
        /predecessor died on this host|predecessor_died_on_current_host/,
        "same-host refusal",
      );
      assert.ok(absent(p4Stage), "inspect refusal zero-write");
      record("inspect-same-host-refusal", { code: "predecessor_died_on_current_host", zeroWrite: true });

      // Host swap + disclosed dead-mode rewrite of the P3 stage records: the
      // failed site now names the dead writer's host incarnation, never the
      // host in hand. The rehearsal's live host pid must stay the driver's
      // (candidateGeneration pins the writer's ppid to site.hostPid, so a
      // shim hostPid swap would refuse every later live phase); the new host
      // generation is carried by the runtimeId and the rewritten dead
      // predecessor hostPid.
      const shimRuntimeId2 = "cli-seq-p4-host-" + randomUUID().slice(0, 8);
      writeFile(shimStatePath(), JSON.stringify({ ...readShimState(), runtimeId: shimRuntimeId2 }));
      const site3Path = join(p3Stage, "site.json");
      const site3 = readJson(site3Path);
      const attempt3Path = join(p3Stage, "candidate-attempt.json");
      const attempt3 = readJson(attempt3Path);
      const complete3Path = join(p3Stage, "candidate-complete.json");
      const complete3 = readJson(complete3Path);
      const deadPid = p3Boot.pid;
      site3.hostPid = deadPid;
      site3.hostProcess = p3WriterRecord.mainProcess;
      attempt3.hostPid = deadPid;
      complete3.generation.hostPid = deadPid;
      writeFile(attempt3Path, JSON.stringify(attempt3));
      complete3.generation.attemptHash = sha(readFileSync(attempt3Path));
      writeFile(complete3Path, JSON.stringify(complete3));
      // The switched receipt must keep describing THIS candidate start: the
      // predecessor binding compares the receipt's generation with the
      // completion record's, so the rewrite carries the receipt with it.
      const switched3Path = join(p3Stage, "claude-handover-switched.json");
      const switched3 = readJson(switched3Path);
      switched3.generation = complete3.generation;
      writeFile(switched3Path, JSON.stringify(switched3));
      site3.ownerPilotSettledCandidate = {
        stage: p3Stage,
        candidate: site3.candidate,
        artifactsSha: sha(readFileSync(join(p3Stage, "artifacts.json"))),
      };
      writeFile(site3Path, JSON.stringify(site3));
      record("host-swap-dead-rewrite", {
        newRuntimeId: shimRuntimeId2,
        liveHostPid: "driver (unchanged — ppid pin)",
        deadPredecessorHostPid: deadPid,
        rewritten: [
          "site.hostPid/hostProcess",
          "attempt.hostPid",
          "complete.generation.hostPid",
          "complete.generation.attemptHash",
          "switched.generation (kept identical to the rewritten completion record)",
          "ownerPilotSettledCandidate self-pin",
        ],
      });

      // Fence probe 2: the failed candidate's registration is still loaded
      // (dead arm again — the host fence now passes on the rewritten dead
      // predecessor, and the residual registration refuses).
      const inspect2 = stage("inspect-handover-predecessor", p4Stage, [
        "--failed-stage",
        p3Stage,
      ]);
      assert.notEqual(inspect2.status, 0, "inspect with the registration still present must refuse");
      assert.match(inspect2.stderr, /predecessor registration still present/, "registration refusal");
      assert.ok(absent(p4Stage), "inspect refusal zero-write");
      record("inspect-registration-refusal", { zeroWrite: true });
      assert.equal(shim(["plugin", "dev", "unload", p3Candidate]).status, 0, "shim unload of the dead registration");
      const dead1 = inspectInto(p4Stage, ["--failed-stage", p3Stage]);
      assert.equal(dead1.mode, "dead", "inspect mode dead");
      const dDead = dead1.digest;
      record("inspect-dead", { mode: "dead", digest: slice(dDead), staleLock: true });

      // ---------- P4: prepare --failed-stage → verify → archive → seal --------
      const p4Prepare = stage("prepare-after-handover", p4Stage, [
        "--failed-stage",
        p3Stage,
        "--confirm",
        dDead,
      ]);
      assert.equal(p4Prepare.status, 0, "p4 prepare green: " + stderrBoth(p4Prepare));
      const p4Prepared = JSON.parse(p4Prepare.stdout.trim().split("\n").at(-1));
      assert.equal(p4Prepared.mode, "dead", "p4 prepare dead mode");
      const site4 = readJson(join(p4Stage, "site.json"));
      assert.equal(site4.ownerPilotHandoverPredecessor.mode, "dead", "P4 predecessor pin dead");
      assert.equal(site4.ownerPilotHandoverPredecessor.stage, p3Stage, "P4 predecessor stage");
      record("p4-prepare", { real: true, mode: "dead", failedStage: "p3 stage" });
      const p4Verify = stage("verify", p4Stage);
      assert.equal(p4Verify.status, 0, "p4 verify green: " + stderrBoth(p4Verify));
      record("p4-verify", { green: true, branch: "dead" });
      const p3Retired = join(p3Stage, "retired-pilot-root");
      renameSync(p3Candidate, p3Retired);
      rmSync(join(p3Retired, "orca-plugin.json"));
      rmSync(join(p3Retired, "main.mjs"));
      assert.equal(identity(p3Retired, true), site3.candidateId, "p3 archive preserves identity");
      record("p3-archive", { retiredRoot: "p3/retired-pilot-root", identityPreserved: true });
      const p4Seal = stage("seal", p4Stage, [
        "--stable-administrator-inputs",
        "--no-independent-config-server",
      ]);
      assert.equal(p4Seal.status, 0, "p4 seal green: " + stderrBoth(p4Seal));
      assert.equal(
        readFileSync(join(p4Stage, "stale-worker-lock.json"), "utf8").trim(),
        String(p3Boot.pid),
        "seal retired the stale lock by rename, content preserved",
      );
      assert.ok(existsSync(join(p4Stage, "stopped-backup", "handoff.json")), "p4 handoff written");
      record("p4-seal", { green: true, staleLockRetired: p3Boot.pid });

      // ---------- P4 candidate: load/boot/record/switch -----------------------
      const p4Candidate = join(p4Stage, "candidate");
      const loadP4Refused = shim(["plugin", "dev", "load", p4Candidate]);
      assert.equal(loadP4Refused.status, 3, "p4 load refusal");
      const fpP4 = loadP4Refused.parsed.error.data.approvalFingerprint;
      report.shimFacts.approvalFingerprints.push({ package: "p4-candidate", fingerprint: fpP4 });
      assert.equal(shim(["plugin", "dev", "load", p4Candidate, "--approve", fpP4]).status, 0, "p4 load --approve");
      const p4Boot = await boot(p4Candidate, "p4-candidate");
      frozenBoots.push(p4Boot); // orphan cleanup via the main finally
      writeFile(
        join(p4Stage, "candidate-attempt.json"),
        JSON.stringify({ stage: p4Stage, pid: p4Boot.pid, hostPid: process.pid }),
      );
      await repairConnections("p4-record-candidate");
      const p4Record = stage("record-candidate", p4Stage, [], [p4Boot.pid, p4Boot.contextPid]);
      assert.equal(p4Record.status, 0, "p4 record-candidate: " + stderrBoth(p4Record));
      const p4Switch = stage("switch-claude-handover", p4Stage);
      assert.equal(p4Switch.status, 0, "p4 switch green: " + stderrBoth(p4Switch));
      assert.match(p4Switch.stdout, /verified in effect/, "p4 switch inEffect");
      const p4SwitchAgain = stage("switch-claude-handover", p4Stage);
      assert.notEqual(p4SwitchAgain.status, 0, "p4 second switch must refuse");
      record("p4-live-chain", { loadBootRecordSwitch: true, pid: p4Boot.pid, contextPid: p4Boot.contextPid });

      await stop(p4Boot, "p4-final-stop");
      assert.equal(readShimState().loaded, null, "shim registry empty at the end");
      assert.deepEqual(
        censusTree(prodP2Stage),
        prodP2Census,
        "production P2 stage census unchanged at the end",
      );
      assert.deepEqual(readdirSync(prodReleases).sort(), prodReleasesListing, "production releases listing unchanged");
      record("final", {
        workersStopped: true,
        shimLoaded: null,
        productionPins: "P2 stage census + releases listing unchanged",
      });
    }

    // ================= P1 =================
    const oldRoot = realpathSync(join(r13, "ordinary"));
    const oldRootId = identity(oldRoot, true);
    // The true operator order: the ordinary package is dev-loaded through the
    // real approval receipt shapes before prepare, boot and verify.
    const loadOrdinaryRefused = shim(["plugin", "dev", "load", oldRoot]);
    assert.equal(loadOrdinaryRefused.status, 3, "ordinary load without approval exits 3");
    assert.equal(
      loadOrdinaryRefused.parsed.error.code,
      "approval_required",
      "ordinary load refusal code",
    );
    const fpOrdinary = loadOrdinaryRefused.parsed.error.data.approvalFingerprint;
    report.shimFacts.approvalFingerprints.push({ package: "r13-ordinary", fingerprint: fpOrdinary });
    assert.equal(
      shim(["plugin", "dev", "load", oldRoot, "--approve", fpOrdinary]).status,
      0,
      "ordinary load --approve",
    );
    const ordinary = await boot(oldRoot, "ordinary-p1");
    record("p1-boot-ordinary", { pid: ordinary.pid, contextPid: ordinary.contextPid });

    // [Probe 1] structural refusal — zero-write, before any mkdirSync.
    const p1Stage = join(releaseParent, "owner-pilot-rehearsal-p1");
    const probe1Census = census();
    const probe1 = stage("prepare-after-r13-diagnostics", p1Stage, [
      "--owner-settlement-message-id",
      authMessage.id,
    ]);
    assert.notEqual(probe1.status, 0, "probe 1 must refuse");
    assert.match(probe1.stderr, /r13-diagnostics-280 physical ledger changed/, "probe 1 refusal message");
    assert.ok(absent(p1Stage), "probe 1 must be zero-write");
    assertCensusHolds("probe 1", probe1Census);
    record("p1-prepare-structural-refusal", {
      refusal: "r13-diagnostics-280 physical ledger changed",
      zeroWrite: true,
      census:
        "site-tree product-state census held (writer-stable subset; state.json / conversations.sqlite* / worker.lock / shim state are the live writer's domain and out of census scope)",
      gate:
        "the r13 reservation is pinned to the production ledger identity (stage :648-654); every earlier production gate (live writer, archive record hashes, pilotProject scope, the real pin derivation) passed first",
    });

    // Mechanical P1 assembly (disclosed): prepare's post-gate writes.
    mkdirSync(p1Stage, { mode: 0o700, recursive: true });
    const fallback = join(p1Stage, "rollback");
    const candidate = join(p1Stage, "candidate");
    const buildDir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-cli-seq-build-")));
    const build = spawnSync(process.execPath, ["scripts/build.mjs"], {
      cwd: clone,
      encoding: "utf8",
      timeout: 180000,
      env: {
        PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        LANG: "en_US.UTF-8",
        HOME: home,
        CINGCING_BUILD_DIR: buildDir,
      },
    });
    assert.equal(build.status, 0, "p1 build: " + (build.stderr ?? "").slice(-400));
    cpSync(buildDir, fallback, { recursive: true });
    rmSync(buildDir, { recursive: true, force: true });
    cpSync(fallback, candidate, { recursive: true });
    const candidateId = identity(candidate, true);
    const shimStatus = shim(["status"]);
    assert.equal(shimStatus.status, 0, "shim status");
    const runtimeId = shimStatus.parsed.result.runtime.runtimeId;
    const record0 = readJson(join(r13, "release-site.json"));
    // pilotProject's scopeDigest formula (stage :283-355) evaluated on the
    // copied site's own facts.
    const scopeDigest = sha(
      JSON.stringify([
        projectId,
        project.appId,
        project.ownerId,
        anchor.chatId,
        project.bindingRevision ?? 0,
      ]),
    );
    const prepareState = readJson(stateJsonPath);
    const connectedAtPrepare = connectedProjects(prepareState);
    // The site's activeProjects is the FULL active roster (checkProjectRecovery
    // requires active.length === enabled.size); the anchor project is the
    // release target inside it.
    const activeRoster = prepareState.projects
      .filter((p) => p.status === "active")
      .map((p) => p.id);
    const siteRecord = {
      initialSchema,
      claudeLedgerId: null,
      connectedAtPrepare,
      activeProjects: activeRoster,
      restrictedExecutable: launch.executableIdentity,
      stage: p1Stage,
      home,
      hostProfile,
      oldRoot,
      oldWorker: ordinary.pid,
      oldContext: ordinary.contextPid,
      hostPid: process.pid,
      hostProcess: originalProcess(process.pid),
      loaderHash: sha(readFileSync(loader)),
      stateDir,
      stateDirId: identity(stateDir, true),
      sqliteId: identity(ledgerFile),
      oldRootId,
      manifestHash: sha(readFileSync(join(oldRoot, "orca-plugin.json"))),
      cliHash: sha(readFileSync(join(oldRoot, "cli.mjs"))),
      retiredCandidate: join(p1Stage, "retired-pilot-root"),
      retiredRoot: join(p1Stage, "retired-prepilot-root"),
      candidate,
      candidateId,
      backup: join(p1Stage, "stopped-backup"),
      fallback,
      ordinaryR13: {
        release: "r13-diagnostics-280",
        commit: "772e40ff4f91552cea720e6feeba85532e088571",
        approvalFingerprint: record0.approval.fingerprint,
        asarSha256: ordinary281HostHash,
      },
      ownerPilotSettlementSite: pin,
      projectId,
      scopeDigest,
      runtimeId,
    };
    await bundleOwnerPair(clone, siteRecord);
    jsonFile(join(p1Stage, "site.json"), siteRecord);
    const manifest = (folder) => {
      const names = execFileSync(
        "/usr/bin/find",
        [folder, "-type", "f", "!", "-path", "*/.orca/*"],
        { encoding: "utf8" },
      )
        .trim()
        .split("\n");
      return Object.fromEntries(
        names.sort().map((path) => [path.slice(folder.length + 1), sha(readFileSync(path))]),
      );
    };
    jsonFile(join(p1Stage, "artifacts.json"), {
      candidate: manifest(candidate),
      rollback: manifest(fallback),
    });
    jsonFile(join(p1Stage, "prepared.json"), {
      base: "f1b361dfbd96d2d0d40990621e3be6cc9c98fd5a",
      source: git(["rev-parse", "HEAD"]),
      runtimeId,
      oldWorker: ordinary.pid,
      oldContext: ordinary.contextPid,
      oldRoot,
      oldManifestSha256: "c4e9fd57e2e965920f80a2a64b75ca964b817e25383a37cf355ff0c0f10d27e7",
      audit: auditBalances(hostProfile),
      projects: prepareState.projects.length,
      active: prepareState.projects.filter((p) => p.status === "active").length,
      connected: prepareState.projects.filter((p) => p.connectionStatus === "connected")
        .length,
      sqlite: initialSchema,
    });
    record("p1-assembly", {
      declaration:
        "mechanical replication of prepare's post-gate writes (:759-812); pin derived by the real module",
      candidateMain: slice(sha(readFileSync(join(candidate, "main.mjs")))),
    });

    const p1Verify = stage("verify", p1Stage);
    assert.equal(p1Verify.status, 0, "p1 verify green: " + stderrBoth(p1Verify));
    const p1VerifyOut = JSON.parse(
      p1Verify.stdout.split("\n").find((l) => l.includes('"hostPid"')),
    );
    assert.equal(p1VerifyOut.connected, p1VerifyOut.active, "p1 verify fully connected roster");
    assert.equal(p1VerifyOut.targetTransport, "connected", "p1 verify target transport");
    record("p1-verify", {
      green: true,
      hostPid: p1VerifyOut.hostPid,
      active: p1VerifyOut.active,
      connected: p1VerifyOut.connected,
    });

    await stop(ordinary, "p1-unload");

    const retiredPrepilot = join(p1Stage, "retired-prepilot-root");
    renameSync(oldRoot, retiredPrepilot);
    rmSync(join(retiredPrepilot, "orca-plugin.json"));
    rmSync(join(retiredPrepilot, "main.mjs"));
    assert.equal(identity(retiredPrepilot, true), oldRootId, "rename preserves the directory identity");
    record("p1-archive-rename", { retiredRoot: "retired-prepilot-root", identityPreserved: true });

    const p1Seal = stage("seal", p1Stage, [
      "--stable-administrator-inputs",
      "--no-independent-config-server",
    ]);
    const sealExpected = "Existing reservation requires reconciliation";
    if (p1Only) {
      // RED CONTROL: verify passed above (its retained list still includes
      // ordinaryR13 — untouched by the injection). With --red-control-seal the
      // driver reversed the 49163c2 fix in the clone as a disclosed overlay
      // commit, so seal's pilotProject retained arg omits ordinaryR13 → the
      // else-branch refuses exactly here, before any mkdirSync. Without the
      // flag a plain --p1-only on this green tree makes the seal SUCCEED and
      // the assertion below fails loudly — that mismatch is itself the
      // missing-injection control.
      assert.notEqual(
        p1Seal.status,
        0,
        "red tree: p1 seal must refuse — status 0 means the injection is missing (pass --red-control-seal) or the retained fix regressed: " +
          stderrBoth(p1Seal),
      );
      assert.match(
        p1Seal.stderr,
        new RegExp(sealExpected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
        "red seal message",
      );
      assert.ok(absent(join(p1Stage, "stopped-backup")), "red seal must be zero-write");
      record("p1-seal-RED", {
        refusal: sealExpected,
        zeroWrite: true,
        redControl:
          "4525e8a seal retained-arg defect, re-injected reversed on HEAD as a disclosed overlay commit (--red-control-seal)",
      });
      finish();
      return;
    }
    assert.equal(p1Seal.status, 0, "green tree: p1 seal green: " + stderrBoth(p1Seal));
    assert.ok(existsSync(join(p1Stage, "stopped-backup", "handoff.json")), "p1 seal wrote the handoff");
    record("p1-seal", { green: true, backup: "stopped-backup/handoff.json" });

    // Real approval flow through the shim: refused first, then the exact flag.
    const loadRefused = shim(["plugin", "dev", "load", candidate]);
    assert.equal(loadRefused.status, 3, "load without approval exits 3");
    assert.equal(loadRefused.parsed.error.code, "approval_required", "load refusal code");
    const fp = loadRefused.parsed.error.data.approvalFingerprint;
    assert.match(fp, /^ap1-/, "fingerprint shape");
    report.shimFacts.approvalFingerprints.push({ package: "p1-candidate", fingerprint: fp });
    const loadOk = shim(["plugin", "dev", "load", candidate, "--approve", fp]);
    assert.equal(loadOk.status, 0, "load --approve");
    assert.equal(loadOk.parsed.result.plugin.status, "running", "load receipt plugin running");
    record("p1-load", { approvalRequiredThenApproved: true, fingerprint: slice(fp) });

    const p1Boot = await boot(candidate, "p1-candidate");
    // candidate-attempt.json — the mechanical per-boot receipt candidateGeneration cross-checks.
    writeFile(
      join(p1Stage, "candidate-attempt.json"),
      JSON.stringify({ stage: p1Stage, pid: p1Boot.pid, hostPid: process.pid }),
    );
    const p1Record = stage("record-candidate", p1Stage);
    assert.equal(p1Record.status, 0, "p1 record-candidate: " + stderrBoth(p1Record));
    const p1Receipt = JSON.parse(p1Record.stdout.trim().split("\n").at(-1));
    assert.equal(p1Receipt.startup, "complete", "recorded startup complete");
    assert.equal(p1Receipt.pid, p1Boot.pid, "recorded main pid");
    assert.ok(existsSync(join(p1Stage, "candidate-writer.json")), "candidate-writer.json written (real)");
    assert.ok(existsSync(join(p1Stage, "candidate-complete.json")), "candidate-complete.json written (real)");
    record("p1-record-candidate", {
      real: true,
      pid: p1Receipt.pid,
      contextPid: p1Receipt.contextPid,
      sqliteId: slice(p1Receipt.sqliteId),
    });

    // [Probe 2] r13 action on the archived-r13 site, live writer: the archive
    // binding itself refuses — the ordinary package is gone from its recorded
    // path (verifyLivePackage :420-421 file hashes).
    const archiveProbeDir = join(releaseParent, "owner-pilot-rehearsal-archive-probe");
    const probe2Census = census();
    const archiveProbe = stage(
      "prepare-after-r13-diagnostics",
      archiveProbeDir,
      ["--owner-settlement-message-id", authMessage.id],
    );
    assert.notEqual(archiveProbe.status, 0, "archive probe must refuse");
    assert.match(
      archiveProbe.stderr,
      /ENOENT: no such file or directory, lstat '.*r13-diagnostics-280\/ordinary'/,
      "archive probe refuses at the archived package path",
    );
    assert.ok(absent(archiveProbeDir), "archive probe zero-write");
    assertCensusHolds("probe 2", probe2Census);
    record("p1-prepare-after-archive-refusal", {
      refusal: "ENOENT on the archived r13 ordinary package path (prepare oldRoot realpath)",
      zeroWrite: true,
      census: "site-tree product-state census held (writer-stable subset)",
      liveWriter: p1Boot.pid,
    });

    // Mechanical settle through the REAL reconcile module (disclosed).
    // The offline worker rewrites state.json from memory on every WS-flap,
    // which would drop the settled facts before P2 prepare reads them; from
    // here through P2 verify the two writer processes are frozen (SIGSTOP —
    // pids, open fds and ps lines are unaffected) and resumed (SIGCONT) right
    // before the P2 stop. Disclosed process control; no product code touched.
    freezeBoot(p1Boot);
    if (fault === "settle-window") {
      process.stdout.write(
        "frozen-orphan-pids " + [p1Boot.contextPid, p1Boot.pid].join(",") + "\n",
      );
      throw new Error("injected fault in the settle freeze window (--fault settle-window)");
    }
    const stateNow = readJson(stateJsonPath);
    const ro = new h.DatabaseSync(ledgerFile, { readOnly: true });
    const inspected = inspectRetiredTail(ro, projectId);
    ro.close();
    assert.equal(inspected.history.length, 6, "six-row chain");
    assert.equal(inspected.code, "auth_grant_deadline", "tail zero-submission code");
    const settledClone = structuredClone(stateNow);
    const settleRecord = reconcileRetiredOwnerTail(settledClone, inspected.history, {
      authorizationMessageId: authMessage.id,
      ledgerFileId: pin.ledgerFileId,
    });
    const cloneSettlement = pilotSettlement({ ledgerFile, state: settledClone, projectId });
    assert.equal(cloneSettlement.settled, true, "reconciled clone settles");
    assert.equal(settledClone.managedRuntimeRoutes.activations.at(-1).state, "blocked", "tail blocked");
    assert.equal(settledClone.managedRuntimeRoutes.activations.at(-1).code, "closed", "tail closed");
    // Persist with a bounded hold loop: the live writer may rewrite health keys.
    writeFile(stateJsonPath, JSON.stringify(settledClone));
    let settledHeld = false;
    for (let i = 0; i < 6; i++) {
      await sleep(1500);
      const now = readJson(stateJsonPath);
      const okNow =
        now.ownerPilotSettlement &&
        now.managedRuntimeRoutes.activations.at(-1).code === "closed" &&
        now.projects.every((p) => p.status !== "active" || p.connectionStatus === "connected");
      if (okNow) {
        settledHeld = true;
        break;
      }
      const { changed } = applyHealth(now);
      if (!now.ownerPilotSettlement) writeFile(stateJsonPath, JSON.stringify(settledClone));
      else if (changed) writeFile(stateJsonPath, JSON.stringify(now));
    }
    assert.ok(settledHeld, "settlement persisted and held beside the live writer");
    assert.deepEqual(writableHolders(ledgerFile), [p1Boot.contextPid], "settle never touched the ledger writers");
    const settleCheck = pilotSettlement({ ledgerFile, state: readJson(stateJsonPath), projectId });
    assert.equal(settleCheck.settled, true, "persisted state settles");
    record("p2-mechanical-settle", {
      real: "reconcileRetiredOwnerTail + pilotSettlement from the clone",
      diffs: ["ownerPilotSettlement added", "route tail enabled→blocked/closed"],
      held: true,
      writersFrozen: true,
      settledAt: settleRecord.settledAt != null,
    });

    // [Probe 3] the r13-era settlement flag on prepare-after-settlement: an
    // UNCONDITIONAL argument-validation refusal ("prepare-after-settlement
    // derives no settlement pin") that fires before any read or stage mkdir
    // — not a pin-derivation probe; the action never derives a pin at all
    // (it carries P1's).
    const pinProbeDir = join(releaseParent, "owner-pilot-rehearsal-pin-probe");
    const probe3Census = census();
    const pinRefusal = stage(
      "prepare-after-settlement",
      pinProbeDir,
      ["--owner-settlement-message-id", authMessage.id],
    );
    assert.notEqual(pinRefusal.status, 0, "pin refusal probe must refuse");
    assert.match(
      pinRefusal.stderr,
      /prepare-after-settlement derives no settlement pin/,
      "pin refusal message",
    );
    assert.ok(absent(pinProbeDir), "pin refusal probe zero-write");
    assertCensusHolds("probe 3", probe3Census);
    record("p2-prepare-flag-refusal", {
      refusal: "prepare-after-settlement derives no settlement pin",
      gate:
        "unconditional flag refusal (prepare-after-settlement accepts no --owner-settlement-message-id), before any read or stage mkdir",
      zeroWrite: true,
      census: "site-tree product-state census held (writer-stable subset)",
    });

    // ================= P2 (REAL end-to-end prepare) =================
    const p2Stage = join(releaseParent, "owner-pilot-rehearsal-p2");
    const proposalFile = join(work, "claude-proposal.json");
    writeFile(
      proposalFile,
      JSON.stringify({
        version: 1,
        projectId,
        profile: { id: "rehearsal-claude", provider: "claude", executable: process.execPath },
      }),
    );
    const p2Prepare = stage("prepare-after-settlement", p2Stage, [
      "--managed-claude-proposal",
      proposalFile,
    ]);
    assert.equal(p2Prepare.status, 0, "p2 prepare real green: " + stderrBoth(p2Prepare));
    const p2Site = readJson(join(p2Stage, "site.json"));
    assert.deepEqual(p2Site.ownerPilotSettlementSite, pin, "P2 carries P1's pin field-for-field");
    assert.equal(p2Site.ownerPilotSettledCandidate.stage, p1Stage, "settled predecessor stage");
    assert.equal(p2Site.ownerPilotSettledCandidate.candidate, candidate, "settled predecessor candidate");
    assert.equal(
      p2Site.ownerPilotSettledCandidate.artifactsSha,
      sha(readFileSync(join(p1Stage, "artifacts.json"))),
      "P1 inventory sha",
    );
    assert.equal(p2Site.retiredRoot, join(p1Stage, "retired-pilot-root"), "P2 retired root is the P1 stage");
    assert.equal(p2Site.oldRoot, candidate, "P2 predecessor is the live P1 candidate");
    assert.ok(p2Site.managedClaudeHandover, "handover candidate staged");
    assert.ok(p2Site.managedClaudeRouting, "routing proposal staged");
    assert.equal(p2Site.oldWorker, p1Boot.pid, "P2 live writer is P1's main");
    assert.equal(
      p2Site.managedClaudeHandover.activationsDigest,
      handoverDigest(projectActivations(readJson(stateJsonPath), projectId)),
      "P2 candidate derived from the live settled activations",
    );
    record("p2-prepare", {
      real: true,
      carriedPin: true,
      settledCandidate: slice(p2Site.ownerPilotSettledCandidate.candidate),
      retiredRoot: "p1-stage/retired-pilot-root",
    });

    const p2Verify = stage("verify", p2Stage);
    assert.equal(p2Verify.status, 0, "p2 verify green: " + stderrBoth(p2Verify));
    record("p2-verify", { green: true });

    resumeFrozen();
    await sleep(500);
    await stop(p1Boot, "p2-unload");
    // A graceful stop persists the frozen worker's stale in-memory state;
    // the settled facets are re-asserted (merged into the newest file) while
    // no writer is alive, so the P2 boot reads a settled tail.
    const postStop = readJson(stateJsonPath);
    if (!postStop.ownerPilotSettlement) {
      postStop.ownerPilotSettlement = settledClone.ownerPilotSettlement;
      postStop.managedRuntimeRoutes = settledClone.managedRuntimeRoutes;
      writeFile(stateJsonPath, JSON.stringify(postStop));
    }
    assert.equal(
      pilotSettlement({ ledgerFile, state: readJson(stateJsonPath), projectId }).settled,
      true,
      "settlement survived the P1 stop",
    );
    const p2Retired = join(p1Stage, "retired-pilot-root");
    renameSync(candidate, p2Retired);
    rmSync(join(p2Retired, "orca-plugin.json"));
    rmSync(join(p2Retired, "main.mjs"));
    assert.equal(identity(p2Retired, true), candidateId, "P2 rename preserves identity");
    record("p2-archive-rename", { retiredRoot: "p1-stage/retired-pilot-root", identityPreserved: true });

    const p2Seal = stage("seal", p2Stage, [
      "--stable-administrator-inputs",
      "--no-independent-config-server",
    ]);
    assert.equal(p2Seal.status, 0, "p2 seal green: " + stderrBoth(p2Seal));
    assert.ok(existsSync(join(p2Stage, "stopped-backup", "handoff.json")), "p2 handoff written");
    record("p2-seal", { green: true });

    const p2Candidate = join(p2Stage, "candidate");
    const load2Refused = shim(["plugin", "dev", "load", p2Candidate]);
    assert.equal(load2Refused.status, 3, "p2 load refusal");
    const fp2 = load2Refused.parsed.error.data.approvalFingerprint;
    report.shimFacts.approvalFingerprints.push({ package: "p2-candidate", fingerprint: fp2 });
    const load2Ok = shim(["plugin", "dev", "load", p2Candidate, "--approve", fp2]);
    assert.equal(load2Ok.status, 0, "p2 load --approve");
    record("p2-load", { approvalRequiredThenApproved: true });

    const p2Boot = await boot(p2Candidate, "p2-candidate");
    writeFile(
      join(p2Stage, "candidate-attempt.json"),
      JSON.stringify({ stage: p2Stage, pid: p2Boot.pid, hostPid: process.pid }),
    );
    const p2Record = stage("record-candidate", p2Stage);
    assert.equal(p2Record.status, 0, "p2 record-candidate: " + stderrBoth(p2Record));
    // The activation digest the switch verifies (stage :270) must still be the
    // one the candidate was derived from; the P2 boot is the only writer since.
    const digestBeforeSwitch = handoverDigest(
      projectActivations(readJson(stateJsonPath), projectId),
    );
    assert.equal(
      digestBeforeSwitch,
      p2Site.managedClaudeHandover.activationsDigest,
      "activation history stable across the P2 boot (candidate-derived digest)",
    );
    record("p2-record-candidate", {
      real: true,
      pid: p2Boot.pid,
      contextPid: p2Boot.contextPid,
      activationsDigestStable: true,
    });

    // ================= P2 switch — the trusted-writer boundary =================
    const p2Switch = stage("switch-claude-handover", p2Stage);
    assert.notEqual(p2Switch.status, 0, "switch must stop at the product boundary");
    // hostQuery's receipt wrapper (owner-pilot-site.mjs): the shim's nonzero
    // exit is caught, its stdout receipt parsed, and the refusal surfaces as
    // "Original host receipt unavailable: <code> (exit N)" with the receipt
    // verbatim beneath — the same wrapper now covers nonzero exits, not just
    // exit-0-with-ok-false receipts.
    assert.match(
      p2Switch.stderr,
      /Original host receipt unavailable: rehearsal_product_transaction_boundary \(exit 5\)/,
      "switch reached the decide call (the shim's boundary receipt exits 5)",
    );
    assert.match(p2Switch.stderr, /rehearsal_product_transaction_boundary/, "boundary code surfaced verbatim");
    const shimAfter = readShimState();
    assert.equal(shimAfter.refusedDecisions.length, 1, "exactly one refused decision");
    assert.deepEqual(shimAfter.refusedDecisions[0].input, { projectId }, "refused decision input");
    const intentPath = join(p2Stage, "claude-handover-intent.json");
    assert.ok(existsSync(intentPath), "switch intent written before the boundary");
    assert.ok(absent(join(p2Stage, "claude-handover-switched.json")), "no switched receipt");
    assert.equal(readJson(stateJsonPath).ownerPilotClaudeHandover, undefined, "Core handover untouched");
    record("p2-switch-boundary", {
      boundary: "trusted-writer-decision",
      code: "rehearsal_product_transaction_boundary",
      surface:
        "hostQuery receipt wrapper on the shim's exit-5 receipt (code + exit in the first line, receipt verbatim beneath, cause preserved)",
      intentWritten: true,
      switchedAbsent: true,
      coreUntouched: true,
    });

    await stop(p2Boot, "p2-final-stop");
    assert.equal(readShimState().loaded, null, "shim registry empty at the end");
    record("final", { workersStopped: true, shimLoaded: null, refusedDecisions: 1 });
    finish();
  } finally {
    // No SIGSTOPped writer may outlive the driver: resume (SIGCONT) every
    // frozen process, stop it gracefully, and wait for exit (SIGKILL only as
    // the bounded fallback) before the site is removed.
    await stopFrozen();
    for (const d of loaderDirs) rmSync(d, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
}

function finish() {
  writeFile(reportPath, JSON.stringify(report, null, 2));
  chmodSync(reportPath, 0o600); // sensitive: real production ids (see report.sensitivity)
  process.stdout.write(
    "rehearsal " +
      (p1Only ? "RED control" : p3Only ? "p3-sequence" : "sequence") +
      " complete → " +
      reportPath +
      "\n",
  );
}
