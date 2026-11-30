// The CLI-level sequence rehearsal (scripts/rehearsal/cli-sequence-rehearsal.mjs
// with scripts/rehearsal/orca-shim.mjs): the REAL stage-owner-pilot.mjs
// executable driven with real argument shapes on a synthetic site, in order —
// P1 (r13 ordinary predecessor) and P2 (settled-predecessor Claude handover)
// — with the synthetic host-observation shim reached through a disclosed
// overlay commit inside a throwaway clone.
//
//   Green (this tree): the whole sequence runs; P1's REAL seal is green after
//   49163c2's ordinaryR13 retained-arg fix; P2's REAL prepare-after-settlement
//   binds the settled P1 candidate and carries the pin; the switch stops
//   exactly at the trusted-writer boundary.
//
//   Red control (--p1-only --red-control-seal): the driver injects the
//   historical 4525e8a defect into the HEAD clone as a second disclosed
//   overlay commit — the 49163c2 seal retained-arg fix reversed (seal's
//   pilotProject drops || spec.ordinaryR13 || spec.ownerPilotSettledCandidate;
//   verify's retained list untouched). P1's REAL verify passes and P1's REAL
//   seal refuses with exactly "Existing reservation requires reconciliation",
//   zero-write. The same driver, the same synthetic site, the same sequence —
//   only the injected defect differs. No historical-tree cloning: the pinned
//   4525e8a clone died on this generation's host pins (assertHost refused
//   before the seal), so the defect is recreated on the current tree instead;
//   a missing injection fails loudly (the green seal trips the red-tree
//   assertion).
//
// Every refusal probe (structural r13 pin, post-archive r13,
// p2-prepare-flag-refusal: the settlement flag refused before any read or
// stage mkdir) is asserted zero-write. Synthetic site only: production is
// never touched; the three hash-pinned r13 archive files are copied read-only
// into the clone, which the stage tool's own pins demand.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { commonDirFor } from "../scripts/rehearsal/git-common-dir.mjs";

const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const loader =
  "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js";
const helper =
  "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
const prodR13 =
  "/Users/shuli/orca/projects/Cingcing/.superpowers/releases/r13-diagnostics-280";
const prodP2Stage =
  "/Users/shuli/orca/projects/Cingcing/.superpowers/releases/p2-handover-43ff618";
// Exact driver gate line (scripts/rehearsal/cli-sequence-rehearsal.mjs): when
// production matches the settled post-cutover signature (pilot settled, tail
// route blocked/closed) every chain-running invocation refuses pre-write with
// exit 4 and exactly this line on stderr. The three site cases map that
// outcome to t.skip — the post-cutover successor path has its own --p3-only
// case below.
const P3_GATE_LINE =
  "P1 chain needs a pre-settlement production state; this site is post-cutover — use --p3-only";
const skip =
  process.platform !== "darwin" || !existsSync(loader) || !existsSync(helper) || !existsSync(prodR13)
    ? "requires the installed Orca loader and the local r13-diagnostics-280 archive records"
    : false;

function cloneFor(t, rev) {
  const dst = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-cli-seq-clone-")));
  t.after(() => rmSync(dst, { recursive: true, force: true }));
  execFileSync("git", ["clone", "--quiet", root, dst], { cwd: root, stdio: "pipe", timeout: 300000 });
  execFileSync("git", ["checkout", "--quiet", rev], { cwd: dst, stdio: "pipe" });
  // node_modules is left to the driver: it copies a REAL directory (build.mjs's
  // dependency-boundary gate rejects a symlinked resolution path).
  return dst;
}

function runDriver(t, rev, extra = []) {
  const clone = cloneFor(t, rev);
  const reportPath = join(clone, "rehearsal-report.json");
  const r = spawnSync(
    process.execPath,
    [
      join(root, "scripts/rehearsal/cli-sequence-rehearsal.mjs"),
      "--clone",
      clone,
      "--report",
      reportPath,
      ...extra,
    ],
    { encoding: "utf8", timeout: 2400000, maxBuffer: 33554432 },
  );
  return { r, reportPath };
}

// ---- real-workspace isolation pins (shared by the driver-run cases) ----
// The driver-run report must prove the fixture rewrote every production
// workspace into its rehearsal-private work root (report.isolation) and
// that no real workspace path leaked anywhere into the report text. The
// real projects live under /Users/shuli/orca/projects/ — every string
// there is refused unless it is the sanctioned read-only surface
// (.superpowers). The two always-real prefixes (stateDir, host profile)
// are refused outright.
const REHEARSAL_WORK_ROOT_SHAPE = /cingcing-cli-seq-site-[^/]+[/\\]workspaces$/;
const REAL_PATH_FORBIDDEN = [
  "/Users/shuli/.local/share/cingcing",
  "/Users/shuli/Library/Application Support/orca",
];
const REAL_ORCA_PROJECTS = "/Users/shuli/orca/projects/";
const REAL_ORCA_PROJECTS_ALLOWED = "/Users/shuli/orca/projects/Cingcing/.superpowers/";

function walkReportStrings(node, at, visit) {
  if (typeof node === "string") {
    visit(node, at);
    return;
  }
  if (Array.isArray(node)) {
    for (const [i, v] of node.entries()) walkReportStrings(v, `${at}[${i}]`, visit);
    return;
  }
  if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) walkReportStrings(v, at === "" ? k : `${at}.${k}`, visit);
}

function assertIsolationRecord(report, extraRealPrefixes = []) {
  assert.ok(report.isolation, "the report carries the isolation record");
  assert.equal(report.isolation.productionPathsAbsent, true, "the fixture rewrote the copied production state");
  assert.match(report.isolation.workRoot, REHEARSAL_WORK_ROOT_SHAPE, "workRoot sits under the rehearsal site work dir");
  assert.ok(report.isolation.projects >= 1, "every rostered project was rewritten");
  assert.ok(Number.isInteger(report.isolation.nativeSessionAnchors), "the report counts the native session anchors (the third real-path surface)");
  assert.ok(Number.isInteger(report.isolation.messageTargets), "the report counts the message routing targets (the fourth real-path surface)");
  assert.ok(Number.isInteger(report.isolation.messageAttachments), "the report counts the message attachment references (the fifth real-path surface)");
  assert.ok(Number.isInteger(report.isolation.nativeAlertAnchors), "the report counts the nativeAlert session anchors (the exact-match tier)");
  const hits = [];
  walkReportStrings(report, "", (s, at) => {
    for (const p of REAL_PATH_FORBIDDEN) if (s.includes(p)) hits.push(at + " :: " + p);
    if (s.includes(REAL_ORCA_PROJECTS) && !s.includes(REAL_ORCA_PROJECTS_ALLOWED)) hits.push(at + " :: " + s.slice(0, 60));
    for (const p of extraRealPrefixes) if (s.includes(p)) hits.push(at + " :: " + p);
  });
  assert.deepEqual(hits, [], "no real workspace path leaks into the report: " + hits.join(" | "));
}

test(
  "isolation report pin discriminates (red control): a pre-fix report, an unisolated report, a leaking report and a foreign workRoot all fail the pin",
  { timeout: 30000 },
  () => {
    // Red control without running the old driver: each shape below is what
    // the pre-isolation driver produced (no isolation record at all) or a
    // regression shape — the pin must refuse every one of them.
    assert.throws(() => assertIsolationRecord({}, []), /isolation record/);
    assert.throws(
      () =>
        assertIsolationRecord(
          { isolation: { productionPathsAbsent: false, workRoot: "/x/cingcing-cli-seq-site-abc/workspaces", projects: 3 } },
          [],
        ),
      /rewrote the copied production state/,
    );
    assert.throws(
      () =>
        assertIsolationRecord(
          {
            isolation: { productionPathsAbsent: true, workRoot: "/x/cingcing-cli-seq-site-abc/workspaces", projects: 3, nativeSessionAnchors: 3, messageTargets: 2, messageAttachments: 4, nativeAlertAnchors: 1 },
            steps: [{ step: "s", note: "kept workspace /Users/shuli/orca/projects/proj-x as-is" }],
          },
          [],
        ),
      /no real workspace path leaks/,
    );
    assert.throws(
      () => assertIsolationRecord({ isolation: { productionPathsAbsent: true, workRoot: "/somewhere/else/workspaces", projects: 3 } }, []),
      /workRoot/,
    );
    // A pre-native-sessions report shape (no anchor count) also fails the
    // pin — the anchor surface is a pinned part of the isolation record.
    assert.throws(
      () =>
        assertIsolationRecord(
          { isolation: { productionPathsAbsent: true, workRoot: "/x/cingcing-cli-seq-site-abc/workspaces", projects: 3 } },
          [],
        ),
      /native session anchors/,
    );
    // Green control: the fixed report shape passes (sanctioned .superpowers
    // strings are allowed to mention the read-only surface).
    assertIsolationRecord(
      {
        isolation: {
          productionPathsAbsent: true,
          workRoot: "/private/var/folders/x/T/cingcing-cli-seq-site-abc/workspaces",
          projects: 9,
          targets: 4,
          nativeSessionAnchors: 5,
          messageTargets: 7,
          messageAttachments: 11,
          nativeAlertAnchors: 3,
        },
        steps: [{ step: "site", surface: "/Users/shuli/orca/projects/Cingcing/.superpowers/releases/p2-handover-43ff618 census unchanged" }],
      },
      [],
    );
  },
);

test(
  "fixture isolation wiring: both state-copy chains rewrite before their write-back and boot() asserts before every loader start",
  { timeout: 30000 },
  () => {
    // Static pins on the committed driver (no driver execution): the
    // isolation layer must sit between "production state copied" and
    // "first boot", and boot() must refuse before startInstalledLoader.
    const src = readFileSync(join(root, "scripts/rehearsal/cli-sequence-rehearsal.mjs"), "utf8");
    assert.match(src, /from "\.\/rehearsal-workspaces\.mjs"/, "the driver imports the isolation module");
    assert.match(
      src,
      /state = isolateProductionState\(state, "p1-p2-chain"\);\s*\n\s*writeFile\(stateJsonPath, JSON\.stringify\(state\)\)/,
      "the P1/P2 chain rewrites before its state.json write-back",
    );
    assert.match(
      src,
      /fixtureState = isolateProductionState\(fixtureState, "p3-chain"\)/,
      "the p3 chain rewrites before its fixture assembly completes",
    );
    assert.match(
      src,
      /writeFile\(stateJsonPath, JSON\.stringify\(fixtureState\)\)/,
      "the p3 chain writes the isolated fixture state back",
    );
    const bootBody = src.slice(src.indexOf("async function boot("), src.indexOf("async function stop("));
    const gateAt = bootBody.indexOf("bootAssertIsolated(label);");
    const startAt = bootBody.indexOf("startInstalledLoader({");
    assert.ok(gateAt >= 0 && startAt > gateAt, "boot() asserts the isolation BEFORE startInstalledLoader");
    // WHAT the gate evaluates: state.json RE-READ FROM DISK at every boot —
    // the runtime may have written between boots, so a gate over an in-memory
    // object captured at the copy step (mutation M7) judges stale bytes. The
    // position pin above is necessary but not sufficient without this.
    assert.match(
      src,
      /assertRehearsalIsolated\(readJson\(stateJsonPath\), isolationPrefixes\)/,
      "bootAssertIsolated re-reads state.json from disk at every boot",
    );
    assert.match(src, /collectRehearsalIsolationPrefixes\(state, \[prod, join\(homedir\(\), "\.local\/share\/cingcing"\)\]\)/, "the production stateDir and the real HOME's cingcing dir are forbidden prefixes");
    assert.match(src, /report\.isolation\.lastRefusal = \{ at: label, message: String\(error\.message\) \}/, "a boot-time refusal is recorded in the report");
    assert.match(src, /writeFile\(reportPath, JSON\.stringify\(report, null, 2\)\);\s*\n\s*chmodSync\(reportPath, 0o600\)/, "the refusal writes the 0600 report before the nonzero exit");
    assert.ok(!src.includes("isolationAllowlist"), "no isolation allowlist exists — every production-path residue must throw");
    assert.doesNotMatch(src, /neither is a path the rehearsal tools resolve/, "the wrong comment about workspace records is gone");
    assert.match(src, /nativeSessionAnchors: isolated\.projects\.reduce\(/, "the report counts the rewritten native session anchors");
    assert.match(src, /messageTargets: \(isolated\.messages \?\? \[\]\)\.filter\(/, "the report counts the rewritten message routing targets");
    assert.match(src, /messageAttachments: \(isolated\.messages \?\? \[\]\)\.filter\(/, "the report counts the rewritten message attachments");
    assert.match(src, /nativeAlertAnchors: \(isolated\.messages \?\? \[\]\)\.filter\(/, "the report counts the rewritten nativeAlert anchors");
    assert.match(src, /nativeSessions\[<key>\]\.anchor\.workspacePath session anchor/, "the disclosure names the native session anchor surface");
    assert.match(src, /messages\[\]\.target\.workspacePath routing target/, "the disclosure names the message routing target surface");
    assert.match(src, /messages\[\]\.attachment\.path file reference/, "the disclosure names the attachment file surface");
    assert.match(src, /generic exact-match tier/, "the disclosure names the generic exact-match tier");
    assert.match(src, /equality-preserving/, "the disclosure names the equality-preserving map");
    assert.match(
      src,
      /handoff: \{ \.\.\.p\.handoff, anchorDigest: dNew, activationsDigest: dAct \} \}/,
      "the baked routing handoff re-points BOTH digests — the isolation rewrite changes the activations' workspaceRealpath surfaces, so the production routing digest would refuse the route as stale",
    );
    // The p2-copy boot diagnostic must survive a boot refused BEFORE the
    // loader client ever opened its stderr file (the isolation gate sits
    // inside boot()): an unconditional readFileSync there would ENOENT and
    // REPLACE the refusal as the reported failure (review N4/E5).
    assert.match(
      src,
      /p2-copy boot diagnostic — stderr tail: " \+\s*\n\s*\(existsSync\(p3BootStderr\)\s*\n\s*\? readFileSync\(p3BootStderr, "utf8"\)\.slice\(-2500\)\s*\n\s*: "\(no boot stderr file\)"\)/,
      "the p2-copy boot diagnostic guards the stderr tail read with existsSync",
    );
  },
);

test(
  "CLI sequence rehearsal: full P1+P2 order is green on this tree; probes refuse zero-write; the switch stops at the trusted-writer boundary",
  { skip, timeout: 2400000 },
  (t) => {
    const { r, reportPath } = runDriver(t, "HEAD");
    if (r.status === 4 && (r.stderr ?? "").trimEnd() === P3_GATE_LINE)
      return t.skip(
        "production is post-cutover (pilot settled, tail blocked/closed): the P1 chain needs a pre-settlement state; the post-cutover successor path is covered by the --p3-only case",
      );
    assert.equal(
      r.status,
      0,
      "driver green:\n-- stdout tail --\n" +
        (r.stdout ?? "").slice(-1500) +
        "\n-- stderr tail --\n" +
        (r.stderr ?? "").slice(-4000),
    );
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assertIsolationRecord(report); // real-workspace isolation held for the P1/P2 chain fixture

    // The whole true order, in sequence.
    assert.deepEqual(
      report.steps.map((s) => s.step),
      [
        "site",
        "p1-boot-ordinary",
        "p1-prepare-structural-refusal",
        "p1-assembly",
        "p1-verify",
        "p1-archive-rename",
        "p1-seal",
        "p1-load",
        "p1-record-candidate",
        "p1-prepare-after-archive-refusal",
        "p2-mechanical-settle",
        "p2-prepare-flag-refusal",
        "p2-prepare",
        "p2-verify",
        "p2-archive-rename",
        "p2-seal",
        "p2-load",
        "p2-record-candidate",
        "p2-switch-boundary",
        "final",
      ],
      "the full true order ran",
    );

    // Refusal probes: each recorded with its verbatim code and zero-write —
    // the zero-write census covers the writer-stable site-tree subset
    // (credential-intents.json + hostProfile; state.json / conversations.sqlite* /
    // worker.lock / shim state are the live writer's domain, out of scope).
    const structural = report.steps.find((s) => s.step === "p1-prepare-structural-refusal");
    assert.equal(structural.refusal, "r13-diagnostics-280 physical ledger changed");
    assert.equal(structural.zeroWrite, true);
    assert.match(structural.census, /census held/);
    const archived = report.steps.find((s) => s.step === "p1-prepare-after-archive-refusal");
    assert.match(archived.refusal, /ENOENT on the archived r13 ordinary package path/);
    assert.equal(archived.zeroWrite, true);
    assert.match(archived.census, /census held/);
    // Probe 3 is named for what it is: the unconditional argument-validation
    // refusal of the r13-era flag, before any read or stage mkdir.
    const flagProbe = report.steps.find((s) => s.step === "p2-prepare-flag-refusal");
    assert.equal(flagProbe.refusal, "prepare-after-settlement derives no settlement pin");
    assert.match(flagProbe.gate, /unconditional flag refusal/);
    assert.equal(flagProbe.zeroWrite, true);
    assert.match(flagProbe.census, /census held/);

    // Real stage greens on this tree.
    const p1Verify = report.steps.find((s) => s.step === "p1-verify");
    assert.equal(p1Verify.green, true);
    const p1Seal = report.steps.find((s) => s.step === "p1-seal");
    assert.equal(p1Seal.green, true, "P1 seal green after the ordinaryR13 retained-arg fix");
    const p1Record = report.steps.find((s) => s.step === "p1-record-candidate");
    assert.equal(p1Record.real, true);
    const p2Prepare = report.steps.find((s) => s.step === "p2-prepare");
    assert.equal(p2Prepare.real, true, "P2 prepare-after-settlement ran end-to-end");
    assert.equal(p2Prepare.carriedPin, true);
    const p2Seal = report.steps.find((s) => s.step === "p2-seal");
    assert.equal(p2Seal.green, true);

    // The switch stops exactly at the trusted-writer boundary.
    const boundary = report.steps.find((s) => s.step === "p2-switch-boundary");
    assert.equal(boundary.code, "rehearsal_product_transaction_boundary");
    assert.equal(boundary.intentWritten, true);
    assert.equal(boundary.switchedAbsent, true);
    assert.equal(boundary.coreUntouched, true);

    // Disclosed mechanisms are in the report.
    for (const key of [
      "syntheticSite",
      "p1Assembly",
      "shimHostObservation",
      "productTransactions",
      "candidateAttemptReceipt",
      "trueOrder",
    ])
      assert.ok(report.declarations[key], "declaration: " + key);
    assert.ok(report.shimFacts.connectionRepairs.length >= 3, "each boot recorded its connection repair");
    assert.ok(report.shimFacts.approvalFingerprints.length === 3, "all three packages went through the real approval flow");
    // Sensitive report: real production ids, written 0600, never committed.
    assert.match(report.sensitivity, /0600/);
    assert.match(report.sensitivity, /never be committed/);
    const stat = spawnSync("/usr/bin/stat", ["-f", "%Lp", reportPath], { encoding: "utf8" });
    assert.equal(stat.stdout.trim(), "600", "report file is 0600");
  },
);

test(
  "CLI sequence rehearsal RED control (HEAD + injected reversed seal fix, --p1-only): P1 verify passes, P1 seal refuses exactly 'Existing reservation requires reconciliation', zero-write",
  { skip, timeout: 2400000 },
  (t) => {
    const { r, reportPath } = runDriver(t, "HEAD", ["--p1-only", "--red-control-seal"]);
    if (r.status === 4 && (r.stderr ?? "").trimEnd() === P3_GATE_LINE)
      return t.skip(
        "production is post-cutover (pilot settled, tail blocked/closed): the P1 chain needs a pre-settlement state; the post-cutover successor path is covered by the --p3-only case",
      );
    assert.equal(
      r.status,
      0,
      "the driver itself succeeds; the redness is the recorded seal verdict:\n" +
        (r.stderr ?? "").slice(-4000),
    );
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    // The injection is disclosed in the report: a second overlay commit on
    // top of the cli-redirect overlay, distinct from it.
    assert.equal(report.tree.redControlSeal, true);
    assert.ok(report.tree.sealInjectionCommit, "injection commit recorded");
    assert.ok(report.tree.overlayCommit, "cli-redirect overlay recorded");
    assert.notEqual(report.tree.sealInjectionCommit, report.tree.overlayCommit);
    assert.deepEqual(
      report.steps.map((s) => s.step),
      [
        "site",
        "p1-boot-ordinary",
        "p1-prepare-structural-refusal",
        "p1-assembly",
        "p1-verify",
        "p1-archive-rename",
        "p1-seal-RED",
      ],
      "the red control stops after the seal verdict",
    );
    // The same (injected) tree's REAL verify is green — the defect is
    // seal-specific: the injection touched only seal's retained expression.
    assert.equal(report.steps.find((s) => s.step === "p1-verify").green, true);
    // And the seal refuses with exactly the prescribed message, zero-write.
    const red = report.steps.find((s) => s.step === "p1-seal-RED");
    assert.equal(red.refusal, "Existing reservation requires reconciliation");
    assert.equal(red.zeroWrite, true);
    assert.match(red.redControl, /4525e8a/);
    // The structural refusal probe behaves identically on the injected tree.
    assert.equal(
      report.steps.find((s) => s.step === "p1-prepare-structural-refusal").refusal,
      "r13-diagnostics-280 physical ledger changed",
    );
  },
);

test(
  "CLI rehearsal driver startup guards: refuses this repository, a linked worktree of it, a symlink to it, and --red-control-seal without --p1-only — all zero-write, in seconds",
  { timeout: 120000 },
  (t) => {
    const refuse = (clonePath, extra = []) => {
      const scratch = mkdtempSync(join(tmpdir(), "cingcing-csr-guard-"));
      t.after(() => rmSync(scratch, { recursive: true, force: true }));
      const r = spawnSync(
        process.execPath,
        [
          join(root, "scripts/rehearsal/cli-sequence-rehearsal.mjs"),
          "--clone",
          clonePath,
          "--report",
          join(scratch, "report.json"),
          ...extra,
        ],
        { encoding: "utf8", timeout: 60000, maxBuffer: 33554432 },
      );
      assert.equal(
        r.status,
        1,
        "driver must refuse with exit 1, stdout tail: " + (r.stdout ?? "").slice(-300),
      );
      return r;
    };

    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const porcelainBefore = spawnSync("git", ["status", "--porcelain"], {
      cwd: root,
      encoding: "utf8",
    }).stdout;

    // (i) --clone = the real repository root itself: refused, and the repo is
    // untouched — HEAD unchanged (no overlay commit), working tree exactly as
    // before the refusal (compared against the pre-refusal snapshot so the
    // zero-write proof holds even if the operator's tree carries unrelated
    // uncommitted edits; on a clean tree porcelain is simply empty).
    const ownRepo = refuse(root);
    assert.match(ownRepo.stderr, /--clone must not be this repository or any of its worktrees/);
    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      headBefore,
      "HEAD unchanged after the refusal (no overlay commit landed)",
    );
    assert.equal(
      spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout,
      porcelainBefore,
      "working tree unchanged by the refusal (zero-write)",
    );

    // (ii) --clone = a temporary linked worktree of the same repository (they
    // share the common dir): refused, worktree HEAD unchanged.
    const wtScratch = mkdtempSync(join(tmpdir(), "cingcing-csr-wt-"));
    const wt = join(wtScratch, "wt");
    execFileSync("git", ["worktree", "add", "--detach", wt, headBefore], {
      cwd: root,
      stdio: "pipe",
    });
    t.after(() => {
      execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: root, stdio: "pipe" });
      rmSync(wtScratch, { recursive: true, force: true });
    });
    const inWt = refuse(wt);
    assert.match(inWt.stderr, /--clone must not be this repository or any of its worktrees/);
    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt, encoding: "utf8" }).trim(),
      headBefore,
      "worktree HEAD unchanged after the refusal",
    );

    // (iii) --clone = a symlink pointing at the repository root (the driver's
    // realpathSync resolves it): refused with the same message.
    const scratch3 = mkdtempSync(join(tmpdir(), "cingcing-csr-guard-"));
    t.after(() => rmSync(scratch3, { recursive: true, force: true }));
    const link = join(scratch3, "repo-link");
    symlinkSync(root, link, "dir");
    const viaLink = refuse(link);
    assert.match(viaLink.stderr, /--clone must not be this repository or any of its worktrees/);

    // (iv) --red-control-seal without --p1-only: refused at startup, before
    // any clone work (checked first, so it fires even with a refused target).
    const flagOnly = refuse(scratch3, ["--red-control-seal"]);
    assert.match(flagOnly.stderr, /--red-control-seal requires --p1-only/);

    // (v) the MAIN repository root (this worktree is a linked worktree of a
    // larger checkout, and the owner's main checkout carries uncommitted
    // edits): the guard must refuse it too. Pre-fix, this slipped through —
    // `git -C <main-root> rev-parse --git-common-dir` prints a relative
    // ".git" for main worktree roots and the old code resolved it against the
    // driver's cwd, so the comparison never met. Snapshot-compare HEAD and
    // porcelain (never assert empty — the main checkout is not ours).
    const mainRoot = dirname(commonDirFor(root));
    if (mainRoot !== root) {
      const mainHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: mainRoot,
        encoding: "utf8",
      }).trim();
      // GIT_OPTIONAL_LOCKS=0: the snapshot read must never take the main
      // checkout's index.lock — the snapshot is a read, not a writer.
      const mainPorcelain = spawnSync(
        "git",
        ["status", "--porcelain"],
        {
          cwd: mainRoot,
          encoding: "utf8",
          env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        },
      ).stdout;
      const mainRefused = refuse(mainRoot);
      assert.match(
        mainRefused.stderr,
        /--clone must not be this repository or any of its worktrees/,
      );
      assert.equal(
        execFileSync("git", ["rev-parse", "HEAD"], { cwd: mainRoot, encoding: "utf8" }).trim(),
        mainHead,
        "main repo HEAD unchanged after the refusal",
      );
      assert.equal(
        spawnSync("git", ["status", "--porcelain"], {
          cwd: mainRoot,
          encoding: "utf8",
          env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        }).stdout,
        mainPorcelain,
        "main repo working tree unchanged after the refusal (snapshot compare)",
      );
    }
    // If this tree IS the main repository root, (v) degenerates to (i) —
    // nothing extra to refuse.
  },
);

test(
  "git-common-dir resolution: plain repo root, its linked worktree, and a subdirectory all resolve to the same real common dir",
  { timeout: 60000 },
  (t) => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-csr-cd-")));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const repo = join(scratch, "T");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "config", "user.name", "t"], { stdio: "pipe" });
    writeFileSync(join(repo, "f.txt"), "x\n");
    execFileSync("git", ["-C", repo, "add", "f.txt"], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"], { stdio: "pipe" });
    const wt = join(scratch, "W");
    execFileSync("git", ["-C", repo, "worktree", "add", "--detach", wt], { stdio: "pipe" });
    const sub = join(repo, "sub");
    mkdirSync(sub);
    const fromRoot = commonDirFor(repo);
    const fromWorktree = commonDirFor(wt);
    const fromSub = commonDirFor(sub);
    // All three paths exercise the resolve(dir, out) fix: the main root and
    // the subdirectory both get relative ".git"-style output, the linked
    // worktree gets an absolute path.
    assert.equal(fromRoot, fromWorktree, "worktree resolves to the same common dir");
    assert.equal(fromRoot, fromSub, "subdirectory resolves to the same common dir");
    assert.equal(realpathSync(fromRoot), fromRoot, "common dir is already a real path");
    assert.match(fromRoot, /\/T\/\.git$/, "the common dir is the main repo's .git");
  },
);

test(
  "startup guard identity: a case-variant path to the main repository is the same repository — commonDirFor canonicalizes and the driver refuses it zero-write",
  { timeout: 120000 },
  (t) => {
    // D1 (freeze-281 review R1): a JS realpathSync preserves the input's
    // case, so on this case-insensitive volume a --clone spelled with a
    // different case resolved to ITSELF (not the canonical path), and the
    // common-dir comparison compared a case-variant string against the
    // canonical one — the guard missed, and the rehearsal would have
    // overlay-committed into the owner's real checkout. The red-first
    // tripwire below is the UNIT fact: pre-fix, commonDirFor of the
    // case-variant path differs from commonDirFor of the canonical path,
    // which is exactly why the old guard passed the clone through. That
    // assertion runs BEFORE the driver is ever spawned, so on a pre-fix
    // tree this test fails without letting the driver write into the real
    // repository. Post-fix (realpathSync.native) both sides canonicalize
    // and the behavioral half proves the driver refuses, zero-write.
    const mainRoot = dirname(commonDirFor(root));
    const flip = (s) =>
      (s[0] === s[0].toLowerCase() ? s[0].toUpperCase() : s[0].toLowerCase()) +
      s.slice(1);
    const parts = mainRoot.split("/");
    parts[parts.length - 1] = flip(parts[parts.length - 1]);
    const variant = parts.join("/");
    assert.notEqual(variant, mainRoot, "the variant must differ textually");
    assert.equal(
      commonDirFor(variant),
      commonDirFor(mainRoot),
      "case-variant of the main repository root resolves to the SAME common dir (pre-fix: JS realpathSync preserved the input's case and this comparison failed — that mismatch was the hole)",
    );
    // Behavioral: the driver must refuse the case-variant root in seconds,
    // and the MAIN checkout must be untouched (HEAD + porcelain snapshot;
    // never assert empty — the main checkout is not ours).
    const scratch = mkdtempSync(join(tmpdir(), "cingcing-csr-case-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const mainHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: mainRoot,
      encoding: "utf8",
    }).trim();
    const mainPorcelain = spawnSync("git", ["status", "--porcelain"], {
      cwd: mainRoot,
      encoding: "utf8",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).stdout;
    const r = spawnSync(
      process.execPath,
      [
        join(root, "scripts/rehearsal/cli-sequence-rehearsal.mjs"),
        "--clone",
        variant,
        "--report",
        join(scratch, "report.json"),
      ],
      { encoding: "utf8", timeout: 60000, maxBuffer: 33554432 },
    );
    assert.equal(r.status, 1, "driver must refuse the case-variant root");
    assert.match(
      r.stderr,
      /--clone must not be this repository or any of its worktrees/,
    );
    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: mainRoot, encoding: "utf8" }).trim(),
      mainHead,
      "HEAD unchanged after the refusal (no overlay commit landed)",
    );
    assert.equal(
      spawnSync("git", ["status", "--porcelain"], {
        cwd: mainRoot,
        encoding: "utf8",
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      }).stdout,
      mainPorcelain,
      "main checkout unchanged by the refusal (zero-write, snapshot compare)",
    );
  },
);

test(
  "startup guard: --clone must be a working-tree checkout — a bare repository is refused before any write",
  { timeout: 300000 },
  (t) => {
    // D3: the rehearsal overlay-commits into --clone and reads tracked
    // files through its working tree; a bare repository has neither. The
    // old guard's only clone-side probe was the common-dir comparison, and
    // a bare repo's common dir is itself — never equal to this repo's — so
    // the guard passed a bare clone through and the driver began writing
    // into it (the node_modules copy lands first). Red on a pre-fix tree:
    // the driver does NOT refuse (no working-tree message), and whatever
    // it managed to write into the bare repo shows in the census.
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-csr-bare-")));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const bare = join(scratch, "bare.git");
    execFileSync("git", ["init", "--bare", "-q", bare], { stdio: "pipe" });
    const censusBefore = readdirSync(bare).sort();
    const r = spawnSync(
      process.execPath,
      [
        join(root, "scripts/rehearsal/cli-sequence-rehearsal.mjs"),
        "--clone",
        bare,
        "--report",
        join(scratch, "report.json"),
      ],
      { encoding: "utf8", timeout: 240000, maxBuffer: 33554432 },
    );
    assert.equal(r.status, 1, "driver must refuse with exit 1");
    assert.match(
      r.stderr,
      /--clone must be a working-tree checkout/,
      "the refusal names the missing working tree (pre-fix: no such check — the driver crashed later on an unrelated error instead)",
    );
    assert.deepEqual(
      readdirSync(bare).sort(),
      censusBefore,
      "bare repo untouched by the refusal (zero-write)",
    );
  },
);

test(
  "startup guard: a driver copy invoked from inside its own --clone is refused (no overlay commit lands in the sim repo)",
  { timeout: 120000 },
  (t) => {
    // D4: the guard compares --clone against the DRIVER's own repository —
    // so a copied-in driver running from inside the clone must refuse its
    // own host: driverRoot resolves to the clone, both common dirs are the
    // clone's, and the comparison fires. Green on both trees (the guard
    // exists on the baseline); this pins the self-invocation shape that
    // D1's canonicalization must keep refusing.
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-csr-self-")));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const sim = join(scratch, "sim");
    mkdirSync(join(sim, "scripts/rehearsal"), { recursive: true });
    execFileSync("git", ["init", "-q", sim], { stdio: "pipe" });
    execFileSync("git", ["-C", sim, "config", "user.email", "t@example.invalid"], { stdio: "pipe" });
    execFileSync("git", ["-C", sim, "config", "user.name", "t"], { stdio: "pipe" });
    // The copied driver must carry every one of its scripts/rehearsal sibling
    // imports — since the gate-predicate extraction it also imports
    // p3-cross-generation-gate.mjs statically, and since the real-workspace
    // isolation it also imports rehearsal-workspaces.mjs statically; a copy
    // without either dies at module load (ERR_MODULE_NOT_FOUND) instead of
    // reaching the own-repo guard this test pins.
    for (const name of [
      "cli-sequence-rehearsal.mjs",
      "git-common-dir.mjs",
      "p3-cross-generation-gate.mjs",
      "rehearsal-workspaces.mjs",
    ])
      copyFileSync(join(root, "scripts/rehearsal", name), join(sim, "scripts/rehearsal", name));
    execFileSync("git", ["-C", sim, "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", sim, "commit", "-q", "-m", "init"], { stdio: "pipe" });
    const headBefore = execFileSync("git", ["-C", sim, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const censusBefore = readdirSync(sim).sort();
    const r = spawnSync(
      process.execPath,
      [
        join(sim, "scripts/rehearsal/cli-sequence-rehearsal.mjs"),
        "--clone",
        sim,
        "--report",
        join(scratch, "report.json"),
      ],
      { encoding: "utf8", timeout: 60000, maxBuffer: 33554432 },
    );
    assert.equal(r.status, 1, "the self-hosted driver must refuse");
    assert.match(
      r.stderr,
      /--clone must not be this repository or any of its worktrees/,
    );
    assert.equal(
      execFileSync("git", ["-C", sim, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      headBefore,
      "no overlay commit landed in the sim repo",
    );
    assert.deepEqual(readdirSync(sim).sort(), censusBefore, "sim tree untouched");
  },
);

test(
  "CLI rehearsal: a failure inside the settle freeze window leaves zero frozen orphans (finally resumes SIGCONT, stops and awaits every frozen writer)",
  { skip, timeout: 2400000 },
  (t) => {
    // Red control (recorded, pre-fix e686a8e): the same injected in-window
    // failure left the two frozen writers as T-state orphans (the old finally
    // only removed directories, and a kill loop placed AFTER the assertions
    // never ran — the assertion threw first, so that red demo was cleaned up
    // BY HAND). On this tree the automatic path is the t.after below,
    // registered before any assertion: even when a red assertion throws, the
    // test itself SIGCONTs and SIGKILLs every frozen pid. A manual red
    // control on an unfixed tree still relies on human cleanup.
    const { r } = runDriver(t, "HEAD", ["--fault", "settle-window"]);
    if (r.status === 4 && (r.stderr ?? "").trimEnd() === P3_GATE_LINE)
      return t.skip(
        "production is post-cutover (pilot settled, tail blocked/closed): the P1 chain needs a pre-settlement state; the post-cutover successor path is covered by the --p3-only case",
      );
    const pidLine = (r.stdout ?? "")
      .split("\n")
      .find((l) => l.startsWith("frozen-orphan-pids "));
    const pids = pidLine
      ? pidLine
          .slice("frozen-orphan-pids ".length)
          .split(",")
          .map((s) => Number(s.trim()))
      : [];
    // Belt and braces for the machine, never a pass condition — and reachable
    // on the red path too, because t.after callbacks run after a failed test.
    t.after(() => {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGCONT");
        } catch {}
      }
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    });
    assert.notEqual(r.status, 0, "the injected fault fails the driver");
    assert.match(r.stderr ?? "", /injected fault in the settle freeze window/);
    assert.ok(pidLine, "the driver printed the frozen pids before failing");
    assert.equal(pids.length, 2, "the P1 writer pair was frozen");
    // Zero residue: both resumed processes are stopped by the finally and
    // gone — poll ps until absent (bounded), then assert.
    const alive = () =>
      spawnSync("/bin/ps", ["-axo", "pid="], { encoding: "utf8" })
        .stdout.split("\n")
        .map((s) => s.trim())
        .filter(Number);
    for (let i = 0; i < 60; i++) {
      const remaining = pids.filter((pid) => alive().includes(String(pid)));
      if (remaining.length === 0) break;
      spawnSync("/bin/sleep", ["1"]);
    }
    const still = pids.filter((pid) => alive().includes(String(pid)));
    assert.deepEqual(still, [], "no frozen orphan survives the driver's finally");
  },
);

test(
  "CLI sequence rehearsal --p3-only: the post-cutover successor prepare-after-handover path runs the dead-predecessor arm to a sealed P4 against the synthetic host",
  { timeout: 2400000 },
  (t) => {
    // The fixture is built by the driver from production read-only copies
    // (the settled P2 stage) — if those are absent this machine cannot build
    // the "P2 in effect" state, so skip rather than fake.
    if (!existsSync("/Users/shuli/.local/share/cingcing/state.json") || !existsSync(prodP2Stage))
      return t.skip("requires the production state.json and the p2-handover-43ff618 stage records");
    const { r, reportPath } = runDriver(t, "HEAD", ["--p3-only"]);
    if (r.status === 4 && (r.stderr ?? "").trimEnd() === P3_GATE_LINE)
      return t.skip("production has not reached the settled post-cutover signature yet");
    assert.equal(
      r.status,
      0,
      "p3-only driver green:\n-- stdout tail --\n" +
        (r.stdout ?? "").slice(-1500) +
        "\n-- stderr tail --\n" +
        (r.stderr ?? "").slice(-4000),
    );
    assert.match(r.stdout ?? "", /rehearsal p3-sequence complete/);
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assertIsolationRecord(report); // real-workspace isolation held for the p3 chain fixture
    assert.equal(report.tree.p3Only, true, "the report marks the p3-only tree");
    const steps = report.steps.map((s) => s.step);
    for (const step of [
      "p3-fixture",
      "p2-copy-boot",
      "p3-fixture-zero-hits",
      "p2-copy-record-candidate",
      "p2-copy-switch",
      "p2-copy-switch-again",
      "p2-inspect-live",
      "p3-prepare-red-control",
      "p3-prepare",
      "p3-verify",
      "p2-copy-archive",
      "p3-seal",
      "p3-live-chain",
      "p3-kill-quiesce",
      "inspect-same-host-refusal",
      "host-swap-dead-rewrite",
      "inspect-registration-refusal",
      "inspect-dead",
      "p4-prepare",
      "p4-verify",
      "p3-archive",
      "p4-seal",
      "p4-live-chain",
      "final",
    ])
      assert.ok(steps.includes(step), "missing step " + step + " in " + JSON.stringify(steps));
    // The driver's record() lays the facts flat on the step object
    // ({ step, refusal, ... }) — there is no nested detail key.
    assert.equal(
      report.steps.find((s) => s.step === "p3-prepare-red-control").refusal,
      "evidence changed since inspect",
    );
    const p4Seal = report.steps.find((s) => s.step === "p4-seal");
    assert.ok(
      Number.isInteger(p4Seal.staleLockRetired) && p4Seal.staleLockRetired > 0,
      "the P3 writer's stale lock was retired into the P4 stage",
    );
    assert.equal(
      report.steps.find((s) => s.step === "inspect-dead").mode,
      "dead",
      "the inspect reached after the host swap records the dead mode",
    );
    // Only the three p3 packages were ever dev-loaded: no r13-ordinary, no P1.
    assert.deepEqual(
      report.shimFacts.approvalFingerprints.map((f) => f.package),
      ["p2-copy", "p3-candidate", "p4-candidate"],
    );
    assert.match(
      JSON.stringify(report.steps.find((s) => s.step === "final")),
      /P2 stage census \+ releases listing unchanged/,
      "the production pins are recorded in the final step",
    );
  },
);

test(
  "orca-shim snapshot carries the p3 driver's startAvailable/handover fields; the default shape stays byte-identical for P1/P2",
  { timeout: 30000 },
  (t) => {
    // Pure node against the checked-in shim: no Orca loader, no clone, no
    // production read. The shim resolves its state file from the cwd, so each
    // leg runs in its own temp directory (spawned via process.execPath — the
    // worktree shim keeps its literal shebang; only the driver's overlay
    // rewrites it).
    const shimPath = join(root, "scripts/rehearsal/orca-shim.mjs");
    const snapshot = (state) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-shim-snap-")));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(
        join(dir, ".orca-rehearsal-shim-state.json"),
        JSON.stringify({
          hostPid: process.pid,
          runtimeId: "shim-snap-" + Math.random().toString(16).slice(2),
          appVersion: "1.4.281",
          projectId: "proj",
          refusedDecisions: [],
          ...state,
        }),
      );
      const r = spawnSync(
        process.execPath,
        [shimPath, "plugin", "dev", "request", "/some/dir", "snapshot", "--environment", "local", "--json"],
        { cwd: dir, encoding: "utf8" },
      );
      assert.equal(r.status, 0, "shim snapshot green: " + (r.stderr ?? ""));
      // The shim wraps the snapshot in the request reply envelope:
      // {ok, result: {result: snapshot}} — parse through both layers.
      return JSON.parse((r.stdout ?? "").trim().split("\n").pop()).result.result;
    };
    // p3 leg: the driver's fixture state — the post-cutover writer shape
    // (start NOT available because the handover is already in effect
    // (main.mjs ownerPilotStartAvailable: !handover), plus the carried
    // handover for the switch step's inEffect branch).
    const handover = { projectId: "proj", decidedAt: 1700000000000, notBefore: 1700000001000 };
    const p3 = snapshot({ loaded: "/some/dir", startAvailable: false, handover });
    assert.equal(p3.ownerPilotStartAvailable, false);
    assert.deepEqual(p3.ownerPilotClaudeHandover, handover);
    assert.equal(p3.ownerPilotInspection, true);
    // Default leg: no startAvailable/handover keys — the P1/P2 snapshot is
    // unchanged (start available, no handover field at all).
    const plain = snapshot({ loaded: "/some/dir" });
    assert.equal(plain.ownerPilotStartAvailable, true);
    assert.equal("ownerPilotClaudeHandover" in plain, false);
  },
);

test(
  "stage verify's handover predecessor branch reads the predecessor stage's own inventory and is terminal over the settled branch",
  { timeout: 30000 },
  () => {
    // Behavioral reds on the pre-fix tree (both found by the --p3-only
    // sequence): the inventory read used join(dirname(handover.stage), ...)
    // — the releases PARENT, never written by any prepare — so live verify
    // died on ENOENT (run 27); and without a terminal return the settled
    // branch also ran for the handover-successor site, comparing the P2
    // stage's inventory sha against the P1-recorded artifactsSha — a
    // mismatch by construction ("Settled predecessor inventory changed",
    // run 29). handover.stage IS the predecessor stage (unlike the settled
    // branch's oldRoot, a candidate dir whose dirname is the stage), and a
    // handover site's settled pin names the P1 stage two generations back —
    // not verify's business, which judges the immediate predecessor.
    const src = readFileSync(join(root, "scripts/stage-owner-pilot.mjs"), "utf8");
    const branch = src.slice(
      src.indexOf("function verifyLivePackage"),
      src.indexOf("function verifyStartingJournal"),
    );
    assert.match(
      branch,
      /const inventory = readFileSync\(join\(handover\.stage, "artifacts\.json"\)\);/,
      "the handover branch reads the predecessor stage's own artifacts.json",
    );
    assert.doesNotMatch(
      branch,
      /readFileSync\(join\(dirname\(handover\.stage\)/,
      "no parent-directory inventory read remains",
    );
    assert.match(
      branch,
      /assert\.deepEqual\(manifest\(handover\.candidate\), JSON\.parse\(inventory\)\.candidate\);\s*\n\s*return;/,
      "the handover branch returns before the settled branch",
    );
  },
);
