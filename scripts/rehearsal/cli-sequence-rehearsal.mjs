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
//     --report <abs> [--p1-only [--red-control-seal]]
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { commonDirFor, insideWorkTree } from "./git-common-dir.mjs";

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

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const cloneRaw = arg("--clone");
const reportPath = arg("--report");
const p1Only = process.argv.includes("--p1-only");
const redControlSeal = process.argv.includes("--red-control-seal");
assert.ok(cloneRaw && cloneRaw.startsWith("/"), "--clone must be an absolute path");
assert.ok(reportPath && reportPath.startsWith("/"), "--report must be an absolute path");
const clone = realpathSync(cloneRaw);

// Startup guards: zero-write, before anything reads or mutates the clone.
assert.ok(
  !redControlSeal || p1Only,
  "--red-control-seal requires --p1-only: it recreates the seal defect that only the --p1-only red control records",
);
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonFile = (path, value) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
const writeFile = (path, value) => writeFileSync(path, value, { mode: 0o600 });
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const slice = (v) => (typeof v === "string" && v.length > 14 ? v.slice(0, 12) + "…" : v);

const report = {
  sensitivity:
    "SENSITIVE: this report carries real production ids (activation/message/project, truncated for display). It is written 0600 and must never be committed.",
  tree: {
    p1Only,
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
    productTransactions:
      "the settle is landed mechanically through the clone's real reconcileRetiredOwnerTail module (what the trusted close writes), the two writer processes are frozen (SIGSTOP) from the settle through P2 verify so the offline WS-flap persist cannot drop the settled facts (resumed before the stop), and the switch's trusted-writer Core decision is refused at the shim boundary (intent written, no switched receipt, Core untouched); all of it stays covered by the real-handler suites — first real runs on cutover day",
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
      "worker{lifecycle,startup,connections}, projects[connectionStatus], ownerPilotInspection, ownerPilotStartAvailable",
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
  const stage = (action, dir, flags = []) => {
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
    const state = readJson(stateJsonPath);
    // The rehearsal-only re-anchor (disclosed): the copy ledger's own identity.
    state.ownerPilotLedger.ledgerFileId = pilotLedgerFileId(ledgerFile);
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
    const stateSha = () => sha(readFileSync(stateJsonPath));
    async function boot(pluginRoot, label) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-cli-seq-loader-")));
      loaderDirs.push(dir);
      const worker = await startInstalledLoader({ pluginRoot, loader, executable, home, dir });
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
    const stderrBoth = (r) => (r.stderr ?? "").slice(0, 900) + "\n…\n" + (r.stderr ?? "").slice(-300);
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
    "rehearsal " + (p1Only ? "RED control" : "sequence") + " complete → " + reportPath + "\n",
  );
}
