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
//   Red control (4525e8a, before the fix, --p1-only): P1's REAL verify passes
//   (its retained list already included ordinaryR13) and P1's REAL seal
//   refuses with exactly "Existing reservation requires reconciliation",
//   zero-write. The same driver, the same synthetic site, the same sequence —
//   only the tree differs.
//
// Every refusal probe (structural r13 pin, post-archive r13, P2 pin
// derivation) is asserted zero-write. Synthetic site only: production is
// never touched; the three hash-pinned r13 archive files are copied read-only
// into the clone, which the stage tool's own pins demand.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const loader =
  "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js";
const helper =
  "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
const prodR13 =
  "/Users/shuli/orca/projects/Cingcing/.superpowers/releases/r13-diagnostics-280";
const RED_REV = "4525e8a";
const skip =
  process.platform !== "darwin" || !existsSync(loader) || !existsSync(helper) || !existsSync(prodR13)
    ? "requires the installed Orca loader and the local r13-diagnostics-280 archive records"
    : false;

function cloneFor(t, rev) {
  const dst = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-cli-seq-clone-")));
  t.after(() => rmSync(dst, { recursive: true, force: true }));
  execFileSync("git", ["clone", "--quiet", root, dst], { stdio: "pipe", timeout: 300000 });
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

test(
  "CLI sequence rehearsal: full P1+P2 order is green on this tree; probes refuse zero-write; the switch stops at the trusted-writer boundary",
  { skip, timeout: 2400000 },
  (t) => {
    const { r, reportPath } = runDriver(t, "HEAD");
    assert.equal(
      r.status,
      0,
      "driver green:\n-- stdout tail --\n" +
        (r.stdout ?? "").slice(-1500) +
        "\n-- stderr tail --\n" +
        (r.stderr ?? "").slice(-4000),
    );
    const report = JSON.parse(readFileSync(reportPath, "utf8"));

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
        "p2-pin-derivation-refusal",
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

    // Refusal probes: each recorded with its verbatim code and zero-write.
    const structural = report.steps.find((s) => s.step === "p1-prepare-structural-refusal");
    assert.equal(structural.refusal, "r13-diagnostics-280 physical ledger changed");
    assert.equal(structural.zeroWrite, true);
    const archived = report.steps.find((s) => s.step === "p1-prepare-after-archive-refusal");
    assert.match(archived.refusal, /ENOENT on the archived r13 ordinary package path/);
    assert.equal(archived.zeroWrite, true);
    const pinProbe = report.steps.find((s) => s.step === "p2-pin-derivation-refusal");
    assert.match(pinProbe.refusal, /derives no settlement pin/);
    assert.equal(pinProbe.zeroWrite, true);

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
  },
);

test(
  "CLI sequence rehearsal RED control (4525e8a, --p1-only): P1 verify passes, P1 seal refuses exactly 'Existing reservation requires reconciliation', zero-write",
  { skip, timeout: 2400000 },
  (t) => {
    execFileSync("git", ["cat-file", "-e", RED_REV + "^{commit}"], { stdio: "pipe" });
    const { r, reportPath } = runDriver(t, RED_REV, ["--p1-only"]);
    assert.equal(
      r.status,
      0,
      "the driver itself succeeds; the redness is the recorded seal verdict:\n" +
        (r.stderr ?? "").slice(-4000),
    );
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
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
    // The same tree's REAL verify is green — the defect is seal-specific.
    assert.equal(report.steps.find((s) => s.step === "p1-verify").green, true);
    // And the seal refuses with exactly the prescribed message, zero-write.
    const red = report.steps.find((s) => s.step === "p1-seal-RED");
    assert.equal(red.refusal, "Existing reservation requires reconciliation");
    assert.equal(red.zeroWrite, true);
    assert.match(red.redControl, /4525e8a/);
    // The structural refusal probe behaves identically on the old tree.
    assert.equal(
      report.steps.find((s) => s.step === "p1-prepare-structural-refusal").refusal,
      "r13-diagnostics-280 physical ledger changed",
    );
  },
);
